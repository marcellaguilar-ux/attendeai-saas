import { createClient } from '@/lib/supabase-server'
import { createClient as createSupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'

const META_PHONE_NUMBER_ID = process.env.META_PHONE_NUMBER_ID_PINGO_DOCE || ''
const META_ACCESS_TOKEN = process.env.META_ACCESS_TOKEN_PINGO_DOCE || ''
const META_API = 'https://graph.facebook.com/v21.0'

function getAuthToken(req: Request): string | null {
  const h = req.headers.get('authorization')
  return h?.startsWith('Bearer ') ? h.slice(7) : null
}

async function getAuthedUser(req: Request) {
  const token = getAuthToken(req)
  if (token) {
    const sb = createSupabaseClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    )
    const { data: { user } } = await sb.auth.getUser(token)
    if (user) return user
  }
  const sbServer = await createClient()
  const { data: { user } } = await sbServer.auth.getUser()
  return user
}

export async function POST(req: Request) {
  const user = await getAuthedUser(req)
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const supabase = createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )

  const { conversation_id, text, save_message, reply_to_message_id, is_correction } = await req.json()
  if (!conversation_id || !text?.trim()) return NextResponse.json({ error: 'Missing fields' }, { status: 400 })

  const isSuper = user.email === 'attendeai.ia@gmail.com'
  const { data: userData } = await supabase
    .from('users').select('barbershop_id').eq('id', user.id).single()

  let convQuery = supabase
    .from('conversations')
    .select('id, client_whatsapp, barbershop_id')
    .eq('id', conversation_id)
  if (!isSuper) {
    convQuery = convQuery.eq('barbershop_id', userData?.barbershop_id)
  }
  const { data: conv } = await convQuery.single()

  if (!conv) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 })

  if (!META_PHONE_NUMBER_ID || !META_ACCESS_TOKEN) {
    return NextResponse.json({ error: 'Meta API not configured' }, { status: 500 })
  }

  // Se estiver corrigindo ou respondendo uma mensagem anterior, busca o wamid original para citar no WhatsApp
  let replyWaMessageId: string | null = null
  if (reply_to_message_id) {
    const { data: origMsg } = await supabase
      .from('messages')
      .select('id, wa_message_id')
      .eq('id', reply_to_message_id)
      .eq('conversation_id', conversation_id)
      .maybeSingle()
    if (origMsg?.wa_message_id) {
      replyWaMessageId = origMsg.wa_message_id
    }
  }

  const phone = conv.client_whatsapp.replace(/\D/g, '')
  const trimmed = text.trim()
  const finalBody = is_correction === true && !trimmed.startsWith('*Correção:*')
    ? `*Correção:* ${trimmed}`
    : trimmed

  const metaPayload: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: phone,
    type: 'text',
    text: { body: finalBody },
  }
  if (replyWaMessageId) {
    metaPayload.context = { message_id: replyWaMessageId }
  }

  try {
    const res = await fetch(`${META_API}/${META_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${META_ACCESS_TOKEN}`,
      },
      body: JSON.stringify(metaPayload),
      signal: AbortSignal.timeout(10000),
    })

    const data = await res.json() as { messages?: Array<{ id?: string }>; error?: { message: string } }

    if (!res.ok || !data.messages) {
      console.error('[send-message] Meta API error:', data)
      return NextResponse.json({ error: data.error?.message || 'Failed to send' }, { status: 502 })
    }

    const waMessageId = data.messages[0]?.id || null

    if (is_correction === true && reply_to_message_id) {
      await supabase
        .from('messages')
        .update({
          edited_content: trimmed,
          edited_at: new Date().toISOString(),
        })
        .eq('id', reply_to_message_id)
        .eq('conversation_id', conversation_id)
    }

    let savedMessage = null
    if (save_message === true) {
      const { data: inserted } = await supabase
        .from('messages')
        .insert({
          conversation_id,
          role: 'human',
          content: finalBody,
          wa_message_id: waMessageId,
        })
        .select('*')
        .single()
      savedMessage = inserted ?? null

      await supabase
        .from('conversations')
        .update({ last_message_at: new Date().toISOString() })
        .eq('id', conversation_id)
    }

    return NextResponse.json({
      ok: true,
      wa_message_id: waMessageId,
      quoted_original: Boolean(replyWaMessageId),
      message: savedMessage,
    })
  } catch (e) {
    console.error('[send-message] Error:', e)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}
