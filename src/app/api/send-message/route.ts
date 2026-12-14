import { createClient as createSupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'

function getEnvOrThrow(key: string): string {
  const val = process.env[key]
  if (!val) throw new Error(`${key} environment variable is required`)
  return val
}

const VPS_URL = process.env.VPS_SEND_URL || 'https://bia.swipee.com.br/send'
const VPS_API_KEY = process.env.INTERNAL_API_KEY || process.env.VPS_API_KEY || ''

async function getAuthenticatedUser(req: Request) {
  const authHeader = req.headers.get('authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return null
  }
  const token = authHeader.slice(7)
  const sb = createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  )
  const { data: { user } } = await sb.auth.getUser(token)
  return user
}

function getServiceClient() {
  return createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )
}

export async function POST(req: Request) {
  const user = await getAuthenticatedUser(req)
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const supabase = getServiceClient()

  const { conversation_id, text } = await req.json()
  if (!conversation_id || !text?.trim()) return NextResponse.json({ error: 'Missing fields' }, { status: 400 })

  const { data: userData } = await supabase
    .from('users').select('barbershop_id').eq('id', user.id).single()

  const { data: conv } = await supabase
    .from('conversations')
    .select('client_whatsapp')
    .eq('id', conversation_id)
    .eq('barbershop_id', userData?.barbershop_id)
    .single()

  if (!conv) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 })

  // Envia pelo WhatsApp via VPS
  let vpsStatus = 'ok'
  let vpsBody = ''
  try {
    const vpsRes = await fetch(VPS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': VPS_API_KEY },
      body: JSON.stringify({ number: conv.client_whatsapp, text: text.trim() }),
      signal: AbortSignal.timeout(8000),
    })
    vpsBody = await vpsRes.text()
    vpsStatus = `${vpsRes.status}: ${vpsBody}`
  } catch (e) {
    vpsStatus = `error: ${(e as Error).message}`
    console.error('[send-message] VPS error:', e)
  }

  return NextResponse.json({ ok: true, vps: vpsStatus, url: VPS_URL })
}
