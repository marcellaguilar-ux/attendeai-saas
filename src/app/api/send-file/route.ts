import { createClient } from '@/lib/supabase-server'
import { createClient as createSupabaseClient, type SupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'
import crypto from 'crypto'

const META_PHONE_NUMBER_ID = process.env.META_PHONE_NUMBER_ID_PINGO_DOCE || ''
const META_ACCESS_TOKEN = process.env.META_ACCESS_TOKEN_PINGO_DOCE || ''
const META_API = 'https://graph.facebook.com/v21.0'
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
])

const META_AUDIO_MIME_MAP: Record<string, string> = {
  'audio/ogg': 'audio/ogg',
  'audio/opus': 'audio/ogg',
  'audio/mpeg': 'audio/mpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/mp4': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/aac': 'audio/aac',
  'audio/amr': 'audio/amr',
}

let bucketEnsured = false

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

async function uploadToStorage(
  supabase: SupabaseClient,
  barbershopId: string,
  buffer: Buffer,
  mimeType: string,
  fileName: string,
): Promise<string | null> {
  try {
    if (!bucketEnsured) {
      const { data: buckets } = await supabase.storage.listBuckets()
      if (!buckets?.some(b => b.name === BUCKET)) {
        await supabase.storage.createBucket(BUCKET, {
          public: true,
          fileSizeLimit: 16 * 1024 * 1024,
          allowedMimeTypes: Array.from(ALLOWED_MIMES),
        })
      } else {
        await supabase.storage.updateBucket(BUCKET, {
          public: true,
          fileSizeLimit: 16 * 1024 * 1024,
          allowedMimeTypes: Array.from(ALLOWED_MIMES),
        })
      }
      bucketEnsured = true
    }
    const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120)
    const path = `${barbershopId}/${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safeName}`
    const { error } = await supabase.storage
      .from(BUCKET)
      .upload(path, buffer, { contentType: mimeType, upsert: false })
    if (error) {
      console.error('[send-file] Storage upload failed:', error.message)
      return null
    }
    const { data: pub } = supabase.storage.from(BUCKET).getPublicUrl(path)
    return pub.publicUrl
  } catch (e) {
    console.error('[send-file] Storage error:', e)
    return null
  }
}

export async function POST(req: Request) {
  const user = await getAuthedUser(req)
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const supabase = createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )

  const { data: userData } = await supabase
    .from('users').select('barbershop_id').eq('id', user.id).single()

  const formData = await req.formData()
  const file = formData.get('file') as File | null
  const conversationId = formData.get('conversation_id') as string | null
  const caption = (formData.get('caption') as string | null)?.trim() || ''
  const saveMessage = formData.get('save_message') === 'true'

  if (!file || !conversationId) {
    return NextResponse.json({ error: 'Missing file or conversation_id' }, { status: 400 })
  }

  const rawMime = (file.type || '').split(';')[0].trim().toLowerCase()
  const ext = (file.name.split('.').pop() || '').toLowerCase()
  const extFallbackMime: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    pdf: 'application/pdf',
    ogg: 'audio/ogg',
    opus: 'audio/ogg',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    mp4: 'audio/mp4',
    aac: 'audio/aac',
    amr: 'audio/amr',
    webm: 'audio/webm',
  }
  const normalizedMime = ALLOWED_MIMES.has(rawMime) ? rawMime : (extFallbackMime[ext] || rawMime)
  if (!ALLOWED_MIMES.has(normalizedMime)) {
    return NextResponse.json({ error: 'Formato não suportado. Envie PNG, JPG, PDF ou áudio (OGG, MP3, M4A, AAC).' }, { status: 415 })
  }

  // Verify conversation belongs to user's barbershop
  const { data: conv } = await supabase
    .from('conversations')
    .select('client_whatsapp')
    .eq('id', conversationId)
    .eq('barbershop_id', userData?.barbershop_id)
    .single()

  if (!conv) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 })

  if (!META_PHONE_NUMBER_ID || !META_ACCESS_TOKEN) {
    return NextResponse.json({ error: 'Meta API not configured' }, { status: 500 })
  }

  const phone = conv.client_whatsapp.replace(/\D/g, '')

  // Determine media type for WhatsApp
  const isImage = normalizedMime.startsWith('image/')
  const isAudio = normalizedMime.startsWith('audio/')
  const metaMime = isAudio ? (META_AUDIO_MIME_MAP[normalizedMime] || '') : normalizedMime
  if (isAudio && !metaMime) {
    return NextResponse.json(
      { error: 'Formato de áudio não aceito pelo WhatsApp (use navegador atualizado ou envie MP3/OGG/M4A/AAC).' },
      { status: 415 },
    )
  }
  const whatsappType = isImage ? 'image' : isAudio ? 'audio' : 'document'

  try {
    const fileBuffer = Buffer.from(await file.arrayBuffer())

    // Step 1: Upload media via WhatsApp Media API + Supabase Storage em paralelo
    const uploadForm = new FormData()
    uploadForm.append('messaging_product', 'whatsapp')
    uploadForm.append('type', metaMime)
    uploadForm.append('file', new Blob([fileBuffer], { type: metaMime }), file.name)

    const [uploadRes, mediaUrl] = await Promise.all([
      fetch(`${META_API}/${META_PHONE_NUMBER_ID}/media`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${META_ACCESS_TOKEN}` },
        body: uploadForm,
      }),
      uploadToStorage(supabase, userData!.barbershop_id, fileBuffer, metaMime, file.name),
    ])

    const uploadData = await uploadRes.json() as { id?: string; error?: { message: string } }
    if (!uploadData.id) {
      console.error('[send-file] Media upload failed:', uploadData)
      return NextResponse.json({ error: uploadData.error?.message || 'Failed to upload media' }, { status: 502 })
    }

    // Step 2: Send media message via WhatsApp
    const messagePayload: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: phone,
      type: whatsappType,
    }

    if (isImage) {
      messagePayload.image = { id: uploadData.id, ...(caption ? { caption } : {}) }
    } else if (isAudio) {
      // Meta Cloud API nao permite caption em mensagens de audio
      messagePayload.audio = { id: uploadData.id }
    } else {
      messagePayload.document = {
        id: uploadData.id,
        filename: file.name,
        ...(caption ? { caption } : {}),
      }
    }

    const sendRes = await fetch(`${META_API}/${META_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${META_ACCESS_TOKEN}`,
      },
      body: JSON.stringify(messagePayload),
    })

    const sendData = await sendRes.json() as { messages?: unknown[]; error?: { message: string } }
    if (!sendData.messages) {
      console.error('[send-file] WhatsApp send failed:', sendData)
      return NextResponse.json({ error: sendData.error?.message || 'Failed to send WhatsApp message' }, { status: 502 })
    }

    const safeDisplayName = file.name.replace(/[|\[\]\r\n]/g, '_')
    const mediaTag = mediaUrl
      ? `[MEDIA:${metaMime}|${safeDisplayName}|${mediaUrl}]`
      : isAudio ? `🎙️ ${file.name}` : `📎 ${file.name}`
    const content = (!isAudio && caption) ? `${mediaTag}\n${caption}` : mediaTag

    let savedMessage = null
    if (saveMessage) {
      const { data: inserted } = await supabase.from('messages').insert({
        conversation_id: conversationId,
        role: 'human',
        content,
      }).select('*').single()
      savedMessage = inserted ?? null

      await supabase.from('conversations')
        .update({ last_message_at: new Date().toISOString() })
        .eq('id', conversationId)
    }

    return NextResponse.json({
      ok: true,
      message: savedMessage,
      media_url: mediaUrl,
      mime_type: metaMime,
      file_name: file.name,
      content,
    })
  } catch (e) {
    console.error('[send-file] Error:', e)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}
