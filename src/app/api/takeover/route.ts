import { createClient } from '@/lib/supabase-server'
import { createClient as createSupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'

const AGENT_URL = process.env.AGENT_URL || 'https://bia.swipee.com.br'
const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || ''

async function getAuthenticatedContext(req: Request) {
  const authHeader = req.headers.get('authorization')
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null

  if (token) {
    const sbAuth = createSupabaseClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    )
    const { data: { user } } = await sbAuth.auth.getUser(token)
    if (!user) return null
    const supabase = createSupabaseClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    )
    return { supabase, user }
  }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return null
  return { supabase, user }
}

export async function POST(req: Request) {
  const ctx = await getAuthenticatedContext(req)
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { supabase, user } = ctx

  const { conversation_id, mode } = await req.json()
  if (!['bot', 'human'].includes(mode)) return NextResponse.json({ error: 'Invalid mode' }, { status: 400 })

  const { data: userData } = await supabase
    .from('users').select('barbershop_id').eq('id', user.id).single()
  if (!userData?.barbershop_id) return NextResponse.json({ error: 'No barbershop' }, { status: 400 })

  // Update mode in Supabase
  const { error } = await supabase
    .from('conversations')
    .update({ mode })
    .eq('id', conversation_id)
    .eq('barbershop_id', userData.barbershop_id)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // Notify the VPS agent to invalidate its cache immediately
  try {
    const { data: conv } = await supabase
      .from('conversations')
      .select('client_whatsapp')
      .eq('id', conversation_id)
      .single()

    if (conv?.client_whatsapp && INTERNAL_API_KEY) {
      fetch(`${AGENT_URL}/set-mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': INTERNAL_API_KEY },
        body: JSON.stringify({ whatsapp: conv.client_whatsapp, mode }),
      }).catch(() => {}) // fire-and-forget
    }
  } catch {
    // non-blocking — DB update already succeeded
  }

  return NextResponse.json({ ok: true })
}
