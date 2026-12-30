import { createClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'

export async function POST(req: NextRequest) {
  const expectedKey = process.env.INTERNAL_API_KEY || process.env.VPS_API_KEY
  if (!expectedKey) {
    return NextResponse.json({ error: 'Service not configured' }, { status: 500 })
  }
  const apiKey = req.headers.get('x-api-key') || ''
  if (!apiKey || apiKey.length !== expectedKey.length ||
      !crypto.timingSafeEqual(Buffer.from(apiKey), Buffer.from(expectedKey))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const body = await req.json()
  const {
    barbershop_id,
    call_id,
    event,
    from_whatsapp,
    caller_name,
    sdp_offer,
    status: metaStatus,
  } = body as {
    barbershop_id?: string
    call_id?: string
    event?: string
    from_whatsapp?: string
    caller_name?: string
    sdp_offer?: string
    status?: string
  }

  if (!barbershop_id || !call_id) {
    return NextResponse.json({ error: 'barbershop_id e call_id são obrigatórios' }, { status: 400 })
  }

  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )

  const phone = String(from_whatsapp || '').replace(/\D/g, '')

  // Evento de chamada recebida (connect com SDP offer)
  if (event === 'connect') {
    let conversationId: string | null = null

    if (phone) {
      const { data: existingConv } = await supabase
        .from('conversations')
        .select('id, client_nome')
        .eq('barbershop_id', barbershop_id)
        .eq('client_whatsapp', phone)
        .order('last_message_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      if (existingConv?.id) {
        conversationId = existingConv.id
        await supabase
          .from('conversations')
          .update({ last_message_at: new Date().toISOString() })
          .eq('id', existingConv.id)
      } else {
        const { data: createdConv } = await supabase
          .from('conversations')
          .insert({
            barbershop_id,
            client_whatsapp: phone,
            client_nome: caller_name || null,
            status: 'open',
            mode: 'bot',
            last_message_at: new Date().toISOString(),
          })
          .select('id')
          .single()
        conversationId = createdConv?.id ?? null
      }
    }

    const { data: callRow, error } = await supabase
      .from('whatsapp_calls')
      .upsert(
        {
          barbershop_id,
          conversation_id: conversationId,
          call_id,
          from_whatsapp: phone || 'desconhecido',
          caller_name: caller_name || null,
          direction: 'inbound',
          status: 'ringing',
          sdp_offer: sdp_offer || null,
          started_at: new Date().toISOString(),
        },
        { onConflict: 'call_id' },
      )
      .select('id, call_id, status, conversation_id')
      .single()

    if (error) {
      console.error('[agent/calls] upsert error:', error.message)
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    if (conversationId) {
      await supabase.from('messages').insert({
        conversation_id: conversationId,
        role: 'user',
        content: '📞 Chamada de voz recebida',
      })
    }

    return NextResponse.json({ ok: true, call: callRow })
  }

  // Evento de encerramento ou status final vindo da Meta
  const normalizedEvent = (event || metaStatus || '').toLowerCase()
  if (['terminate', 'terminated', 'missed', 'rejected', 'ended', 'failed'].includes(normalizedEvent)) {
    const { data: existing } = await supabase
      .from('whatsapp_calls')
      .select('id, status, conversation_id')
      .eq('call_id', call_id)
      .eq('barbershop_id', barbershop_id)
      .maybeSingle()

    if (!existing) {
      return NextResponse.json({ ok: true, ignored: true })
    }

    // Se ainda estava tocando e o cliente desligou, marca como perdida
    const wasRinging = existing.status === 'ringing'
    const finalStatus = normalizedEvent === 'rejected'
      ? 'rejected'
      : wasRinging
        ? 'missed'
        : 'ended'

    await supabase
      .from('whatsapp_calls')
      .update({
        status: finalStatus,
        ended_at: new Date().toISOString(),
      })
      .eq('id', existing.id)

    if (wasRinging && existing.conversation_id) {
      await supabase.from('messages').insert({
        conversation_id: existing.conversation_id,
        role: 'assistant',
        content: '📞 Chamada de voz perdida',
      })
      await supabase
        .from('conversations')
        .update({ last_message_at: new Date().toISOString() })
        .eq('id', existing.conversation_id)
    }

    return NextResponse.json({ ok: true, status: finalStatus })
  }

  return NextResponse.json({ ok: true, ignored: true })
}
