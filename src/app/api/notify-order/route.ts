import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import crypto from 'crypto'

const META_API_BASE = 'https://graph.facebook.com/v21.0'

const META_CONFIGS: Record<string, { phoneNumberId: string; accessToken: string }> = {
  'd9f37169-8894-461c-96c2-8d4ec54dfb78': {
    phoneNumberId: process.env.META_PHONE_NUMBER_ID_PINGO_DOCE || '',
    accessToken: process.env.META_ACCESS_TOKEN_PINGO_DOCE || '',
  },
}

const SECRET = process.env.NOTIFY_ORDER_SECRET || ''
if (!SECRET) throw new Error('NOTIFY_ORDER_SECRET environment variable is required')

const ALLOWED_ORIGINS = [
  'https://attendeai.ia.br',
  'https://web-pink-eta-99.vercel.app',
]

// Rate limiting: max 20 requests per minute per IP
const rateLimitMap = new Map<string, { count: number; resetAt: number }>()
const RATE_LIMIT = 20
const RATE_WINDOW = 60_000 // 1 minute

function isRateLimited(ip: string): boolean {
  const now = Date.now()
  const entry = rateLimitMap.get(ip)

  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(ip, { count: 1, resetAt: now + RATE_WINDOW })
    return false
  }

  entry.count++
  return entry.count > RATE_LIMIT
}

// Cleanup stale entries every 5 minutes
setInterval(() => {
  const now = Date.now()
  for (const [key, val] of rateLimitMap) {
    if (now > val.resetAt) rateLimitMap.delete(key)
  }
}, 300_000)

async function trackMetaUsage(barbershopId: string, type: 'template' | 'sent') {
  try {
    if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return
    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
    )
    await supabase.rpc('increment_meta_usage', {
      p_barbershop_id: barbershopId,
      p_type: type,
    })
  } catch {
    // non-critical
  }
}

export async function POST(req: Request) {
  const origin = req.headers.get('origin') || ''
  const referer = req.headers.get('referer') || ''
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
  const body = await req.json()
  const { secret, barbershop_id, number, template, params, fallback_text } = body

  // Auth: either valid secret (server-to-server) or exact allowed origin (browser)
  let hasValidSecret = false
  if (secret && typeof secret === 'string' && secret.length === SECRET.length) {
    hasValidSecret = crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(SECRET))
  }
  const hasAllowedOrigin = ALLOWED_ORIGINS.some(o => origin === o || referer.startsWith(o + '/'))

  if (!hasValidSecret && !hasAllowedOrigin) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  // Rate limit
  if (isRateLimited(ip)) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429 })
  }

  if (!number) return NextResponse.json({ error: 'Missing number' }, { status: 400 })
  if (!barbershop_id) return NextResponse.json({ error: 'Missing barbershop_id' }, { status: 400 })

  const meta = META_CONFIGS[barbershop_id]
  if (!meta) return NextResponse.json({ error: 'Agent not configured' }, { status: 404 })
  if (!meta.phoneNumberId || !meta.accessToken) {
    return NextResponse.json({ error: 'Meta API not configured' }, { status: 500 })
  }

  const phone = String(number).replace(/\D/g, '')
  const metaHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${meta.accessToken}`,
  }

  // 1. Try sending approved WhatsApp template directly via Meta Cloud API
  if (template) {
    try {
      const components = Array.isArray(params) && params.length > 0
        ? [{
            type: 'body',
            parameters: params.map((p: unknown) => ({ type: 'text', text: String(p) })),
          }]
        : []

      const res = await fetch(`${META_API_BASE}/${meta.phoneNumberId}/messages`, {
        method: 'POST',
        headers: metaHeaders,
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: phone,
          type: 'template',
          template: { name: template, language: { code: 'pt_BR' }, components },
        }),
        signal: AbortSignal.timeout(10000),
      })

      const data = await res.json() as { messages?: unknown[]; error?: { message: string } }
      if (res.ok && data.messages) {
        await trackMetaUsage(barbershop_id, 'template')
        return NextResponse.json({ ok: true, status: 'enviado', data })
      }
      console.error('[notify-order] Template failed, trying fallback:', data?.error?.message)
    } catch (e: unknown) {
      console.error('[notify-order] Template exception:', e instanceof Error ? e.message : String(e))
    }
  }

  // 2. Fallback to plain text message if template failed or wasn't provided
  if (fallback_text) {
    try {
      const res = await fetch(`${META_API_BASE}/${meta.phoneNumberId}/messages`, {
        method: 'POST',
        headers: metaHeaders,
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: phone,
          type: 'text',
          text: { preview_url: false, body: String(fallback_text) },
        }),
        signal: AbortSignal.timeout(10000),
      })
      const data = await res.json() as { messages?: unknown[]; error?: { message: string } }
      if (res.ok && data.messages) {
        await trackMetaUsage(barbershop_id, 'sent')
        return NextResponse.json({ ok: true, status: 'enviado_fallback', data })
      }
      console.error('[notify-order] Fallback failed:', data?.error?.message)
      return NextResponse.json({ error: data?.error?.message || 'Failed to send' }, { status: 502 })
    } catch (e: unknown) {
      console.error('[notify-order] Fallback exception:', e instanceof Error ? e.message : String(e))
      return NextResponse.json({ error: 'Failed to send' }, { status: 502 })
    }
  }

  return NextResponse.json({ error: 'Failed to send template' }, { status: 502 })
}
