import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'

const BUCKET = 'chat-media'
const ALLOWED_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'application/pdf',
  'audio/ogg',
  'audio/opus',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/amr',
  'audio/webm',
  'audio/wav',
])
const MAX_BYTES = 16 * 1024 * 1024 // 16MB (limite WhatsApp)

let bucketEnsured = false

async function ensureBucket(supabase: SupabaseClient) {
  if (bucketEnsured) return
  const { data: buckets } = await supabase.storage.listBuckets()
  const exists = buckets?.some(b => b.name === BUCKET)
  if (!exists) {
    await supabase.storage.createBucket(BUCKET, {
      public: true,
      fileSizeLimit: MAX_BYTES,
      allowedMimeTypes: Array.from(ALLOWED_MIMES),
    })
  } else {
    await supabase.storage.updateBucket(BUCKET, {
      public: true,
      fileSizeLimit: MAX_BYTES,
      allowedMimeTypes: Array.from(ALLOWED_MIMES),
    })
  }
  bucketEnsured = true
}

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

  const { barbershop_id, mime_type, filename, base64 } = await req.json()
  if (!barbershop_id || !mime_type || !base64) {
    return NextResponse.json({ error: 'barbershop_id, mime_type e base64 são obrigatórios' }, { status: 400 })
  }

  const normalizedMime = String(mime_type).split(';')[0].trim().toLowerCase()
  if (!ALLOWED_MIMES.has(normalizedMime)) {
    return NextResponse.json({ error: `Tipo não suportado: ${normalizedMime}` }, { status: 415 })
  }

  const buffer = Buffer.from(base64, 'base64')
  if (buffer.length > MAX_BYTES) {
    return NextResponse.json({ error: 'Arquivo excede limite de 16MB' }, { status: 413 })
  }

  const extMap: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'application/pdf': 'pdf',
    'audio/ogg': 'ogg',
    'audio/opus': 'ogg',
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/mp4': 'm4a',
    'audio/m4a': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/aac': 'aac',
    'audio/amr': 'amr',
    'audio/webm': 'webm',
    'audio/wav': 'wav',
  }
  const rawName = String(filename || `arquivo.${extMap[normalizedMime] || 'bin'}`)
  const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120)
  const path = `${barbershop_id}/${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safeName}`

  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )

  try {
    await ensureBucket(supabase)
    const { error } = await supabase.storage
      .from(BUCKET)
      .upload(path, buffer, { contentType: normalizedMime, upsert: false })

    if (error) {
      console.error('[agent/media] Upload error:', error.message)
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    const { data: pub } = supabase.storage.from(BUCKET).getPublicUrl(path)
    return NextResponse.json({
      ok: true,
      url: pub.publicUrl,
      mime_type: normalizedMime,
      filename: safeName,
    })
  } catch (e) {
    console.error('[agent/media] Error:', e)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}
