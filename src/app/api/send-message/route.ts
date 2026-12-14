import { createClient } from '@/lib/supabase-server'
import { NextResponse } from 'next/server'

const META_PHONE_NUMBER_ID = process.env.META_PHONE_NUMBER_ID_PINGO_DOCE || ''
const META_ACCESS_TOKEN = process.env.META_ACCESS_TOKEN_PINGO_DOCE || ''
const META_API = 'https://graph.facebook.com/v21.0'

export async function POST(req: Request) {
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (!user) {
    console.error('[send-message] Auth failed:', authError?.message || 'no user')
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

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

  if (!META_PHONE_NUMBER_ID || !META_ACCESS_TOKEN) {
    return NextResponse.json({ error: 'Meta API not configured' }, { status: 500 })
  }

  const phone = conv.client_whatsapp.replace(/\D/g, '')

  try {
    const res = await fetch(`${META_API}/${META_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${META_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: phone,
        type: 'text',
        text: { body: text.trim() },
      }),
      signal: AbortSignal.timeout(10000),
    })

    const data = await res.json() as { messages?: unknown[]; error?: { message: string } }

    if (!res.ok || !data.messages) {
      console.error('[send-message] Meta API error:', data)
      return NextResponse.json({ error: data.error?.message || 'Failed to send' }, { status: 502 })
    }

    return NextResponse.json({ ok: true })
  } catch (e) {
    console.error('[send-message] Error:', e)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}
