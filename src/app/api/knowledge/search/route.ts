import { createClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { embed } from '@/lib/embed'

// Endpoint usado pelo agente VPS para busca semantica
// Autenticado via x-api-key (timingSafeEqual)
export async function POST(req: NextRequest) {
  const expectedKey = process.env.INTERNAL_API_KEY || process.env.VPS_API_KEY
  if (!expectedKey) {
    console.error('[knowledge/search] INTERNAL_API_KEY not configured')
    return NextResponse.json({ error: 'Service not configured' }, { status: 500 })
  }
  const apiKey = req.headers.get('x-api-key') || ''
  if (!apiKey || apiKey.length !== expectedKey.length ||
      !crypto.timingSafeEqual(Buffer.from(apiKey), Buffer.from(expectedKey))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { query, barbershop_id, limit = 4 } = await req.json()
  if (!query || !barbershop_id) {
    return NextResponse.json({ error: 'query e barbershop_id obrigatórios' }, { status: 400 })
  }

  let queryEmbedding: number[]
  try {
    queryEmbedding = await embed(query)
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    return NextResponse.json({ error: `Embed failed: ${msg}` }, { status: 500 })
  }

  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )

  const { data, error } = await supabase.rpc('match_knowledge_chunks', {
    query_embedding: JSON.stringify(queryEmbedding),
    match_barbershop_id: barbershop_id,
    match_count: limit,
    match_threshold: 0.4,
  })

  if (error) {
    console.error('[knowledge/search] DB error:', error.message)
    return NextResponse.json({ error: 'Search failed' }, { status: 500 })
  }

  return NextResponse.json({ chunks: data ?? [] })
}
