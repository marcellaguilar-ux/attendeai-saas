import { createClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'

const ALLOWED_RPCS = new Set([
  'get_conversation_mode',
  'create_whatsapp_order',
  'get_whatsapp_order_status',
  'upsert_conversation',
  'insert_message',
  'increment_meta_usage',
  'get_delivery_knowledge_chunks',
  'get_store_status',
])

export async function POST(req: NextRequest) {
  const expectedKey = process.env.INTERNAL_API_KEY || process.env.VPS_API_KEY || ''
  if (!expectedKey) {
    console.error('[agent/rpc] INTERNAL_API_KEY not configured')
    return NextResponse.json({ error: 'Service not configured' }, { status: 500 })
  }

  const apiKey = req.headers.get('x-api-key') || ''
  if (
    !apiKey ||
    apiKey.length !== expectedKey.length ||
    !crypto.timingSafeEqual(Buffer.from(apiKey), Buffer.from(expectedKey))
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const body = await req.json().catch(() => null) as { fn?: string; params?: Record<string, unknown> } | null
  const fn = body?.fn
  const params = body?.params ?? {}

  if (!fn || typeof fn !== 'string' || !ALLOWED_RPCS.has(fn)) {
    return NextResponse.json({ error: 'RPC not allowed' }, { status: 403 })
  }

  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )

  const { data, error } = await supabase.rpc(fn, params)
  if (error) {
    console.error('[agent/rpc] Error:', fn, error.message)
    return NextResponse.json({ error: 'RPC execution failed' }, { status: 500 })
  }

  return NextResponse.json({ data })
}
