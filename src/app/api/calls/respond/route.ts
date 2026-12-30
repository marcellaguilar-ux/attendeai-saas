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

function normalizeSdpForMeta(rawSdp: string): string {
  // Meta exige RFC 8866 (CRLF) e SHA-256 em maiusculo no fingerprint
  const normalized = rawSdp
    .replace(/\r?\n/g, '\r\n')
    .replace(/a=fingerprint:sha-256/g, 'a=fingerprint:SHA-256')
  return normalized.endsWith('\r\n') ? normalized : `${normalized}\r\n`
}

async function sendMetaCallAction(payload: Record<string, unknown>) {
  const res = await fetch(`${META_API}/${META_PHONE_NUMBER_ID}/calls`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${META_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      ...payload,
    }),
    signal: AbortSignal.timeout(10000),
  })
  const data = await res.json().catch(() => ({})) as { success?: boolean; error?: { message?: string; code?: number } }
  return { ok: res.ok && !data.error, status: res.status, data }
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const m = Math.floor(s / 60).toString().padStart(2, '0')
  const rem = (s % 60).toString().padStart(2, '0')
  return `${m}:${rem}`
}

export async function POST(req: Request) {
  const user = await getAuthedUser(req)
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  if (!META_PHONE_NUMBER_ID || !META_ACCESS_TOKEN) {
    return NextResponse.json({ error: 'Meta API not configured' }, { status: 500 })
  }

  const supabase = createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )

  const { data: userData } = await supabase
    .from('users')
    .select('barbershop_id')
    .eq('id', user.id)
    .single()

  if (!userData?.barbershop_id) {
    return NextResponse.json({ error: 'No barbershop' }, { status: 400 })
  }

  const { call_id, action, sdp_answer } = await req.json() as {
    call_id?: string
    action?: 'accept' | 'reject' | 'terminate'
    sdp_answer?: string
  }

  if (!call_id || !action || !['accept', 'reject', 'terminate'].includes(action)) {
    return NextResponse.json({ error: 'call_id e action (accept|reject|terminate) são obrigatórios' }, { status: 400 })
  }

  const { data: call } = await supabase
    .from('whatsapp_calls')
    .select('*')
    .eq('call_id', call_id)
    .eq('barbershop_id', userData.barbershop_id)
    .single()

  if (!call) {
    return NextResponse.json({ error: 'Chamada não encontrada' }, { status: 404 })
  }

  try {
    if (action === 'accept') {
      if (!sdp_answer?.trim()) {
        return NextResponse.json({ error: 'sdp_answer obrigatório para atender chamada' }, { status: 400 })
      }
      const sdp = normalizeSdpForMeta(sdp_answer)

      // 1. pre_accept (estabelece midia WebRTC rapido sem cortar inicio do audio)
      const pre = await sendMetaCallAction({
        call_id,
        action: 'pre_accept',
        session: { sdp_type: 'answer', sdp },
      })
      if (!pre.ok) {
        console.warn('[calls/respond] pre_accept warning:', pre.data)
      }

      // 2. accept (atende oficialmente a chamada)
      const acc = await sendMetaCallAction({
        call_id,
        action: 'accept',
        session: { sdp_type: 'answer', sdp },
      })
      if (!acc.ok) {
        console.error('[calls/respond] accept failed:', acc.data)
        return NextResponse.json(
          { error: acc.data?.error?.message || 'Falha ao atender chamada na Meta API' },
          { status: 502 },
        )
      }

      const nowIso = new Date().toISOString()
      await supabase
        .from('whatsapp_calls')
        .update({ status: 'accepted', sdp_answer: sdp, answered_at: nowIso })
        .eq('id', call.id)

      if (call.conversation_id) {
        await supabase.from('messages').insert({
          conversation_id: call.conversation_id,
          role: 'human',
          content: '📞 Chamada de voz atendida',
        })
        await supabase
          .from('conversations')
          .update({ last_message_at: nowIso })
          .eq('id', call.conversation_id)
      }

      return NextResponse.json({ ok: true, status: 'accepted' })
    }

    if (action === 'reject') {
      const rej = await sendMetaCallAction({ call_id, action: 'reject' })
      if (!rej.ok) {
        console.warn('[calls/respond] reject Meta warning:', rej.data)
      }

      const nowIso = new Date().toISOString()
      await supabase
        .from('whatsapp_calls')
        .update({ status: 'rejected', ended_at: nowIso })
        .eq('id', call.id)

      if (call.conversation_id) {
        await supabase.from('messages').insert({
          conversation_id: call.conversation_id,
          role: 'human',
          content: '📞 Chamada de voz recusada',
        })
        await supabase
          .from('conversations')
          .update({ last_message_at: nowIso })
          .eq('id', call.conversation_id)
      }

      return NextResponse.json({ ok: true, status: 'rejected' })
    }

    // terminate
    const term = await sendMetaCallAction({ call_id, action: 'terminate' })
    if (!term.ok) {
      console.warn('[calls/respond] terminate Meta warning:', term.data)
    }

    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    await supabase
      .from('whatsapp_calls')
      .update({ status: 'ended', ended_at: nowIso })
      .eq('id', call.id)

    if (call.conversation_id && call.status === 'accepted') {
      const startMs = call.answered_at ? new Date(call.answered_at).getTime() : nowMs
      const dur = formatDuration((nowMs - startMs) / 1000)
      await supabase.from('messages').insert({
        conversation_id: call.conversation_id,
        role: 'human',
        content: `📞 Chamada encerrada (${dur})`,
      })
      await supabase
        .from('conversations')
        .update({ last_message_at: nowIso })
        .eq('id', call.conversation_id)
    }

    return NextResponse.json({ ok: true, status: 'ended' })
  } catch (e) {
    console.error('[calls/respond] Error:', e)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}
