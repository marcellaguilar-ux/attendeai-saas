import { createClient as createBrowserClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'

function getEnvOrThrow(key: string): string {
  const val = process.env[key]
  if (!val) throw new Error(`${key} environment variable is required`)
  return val
}

const META_PHONE_NUMBER_ID = getEnvOrThrow('META_PHONE_NUMBER_ID_PINGO_DOCE')
const META_ACCESS_TOKEN = getEnvOrThrow('META_ACCESS_TOKEN_PINGO_DOCE')
const META_API = 'https://graph.facebook.com/v21.0'

async function getAuthenticatedUser(req: Request) {
  const authHeader = req.headers.get('authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return null
  }
  const token = authHeader.slice(7)
  const sb = createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  )
  const { data: { user } } = await sb.auth.getUser(token)
  return user
}

function getServiceClient() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )
}

export async function POST(req: Request) {
  const user = await getAuthenticatedUser(req)
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const supabase = getServiceClient()

  const { data: userData } = await supabase
    .from('users').select('barbershop_id').eq('id', user.id).single()

  const formData = await req.formData()
  const file = formData.get('file') as File | null
  const conversationId = formData.get('conversation_id') as string | null
  const caption = (formData.get('caption') as string | null)?.trim() || ''

  if (!file || !conversationId) {
    return NextResponse.json({ error: 'Missing file or conversation_id' }, { status: 400 })
  }

  // Verify conversation belongs to user's barbershop
  const { data: conv } = await supabase
    .from('conversations')
    .select('client_whatsapp')
    .eq('id', conversationId)
    .eq('barbershop_id', userData?.barbershop_id)
    .single()

  if (!conv) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 })

  const phone = conv.client_whatsapp.replace(/\D/g, '')

  // Determine media type for WhatsApp
  const mimeType = file.type
  const isImage = mimeType.startsWith('image/')
  const whatsappType = isImage ? 'image' : 'document'

  try {
    // Step 1: Upload media to Meta via Resumable Upload API
    // Create upload session
    const sessionRes = await fetch(
      `${META_API}/app/uploads?file_length=${file.size}&file_type=${encodeURIComponent(mimeType)}&access_token=${META_ACCESS_TOKEN}`,
      { method: 'POST' },
    )
    const sessionData = await sessionRes.json() as { id?: string; error?: { message: string } }
    if (!sessionData.id) {
      console.error('[send-file] Upload session failed:', sessionData)
      return NextResponse.json({ error: 'Failed to create upload session' }, { status: 502 })
    }

    // Upload file bytes
    const fileBuffer = Buffer.from(await file.arrayBuffer())
    const uploadRes = await fetch(sessionData.id, {
      method: 'POST',
      headers: {
        'Authorization': `OAuth ${META_ACCESS_TOKEN}`,
        'file_offset': '0',
        'Content-Type': mimeType,
      },
      body: fileBuffer,
    })
    const uploadData = await uploadRes.json() as { h?: string; error?: { message: string } }
    if (!uploadData.h) {
      console.error('[send-file] File upload failed:', uploadData)
      return NextResponse.json({ error: 'Failed to upload file' }, { status: 502 })
    }

    // Step 2: Send media message via WhatsApp
    const messagePayload: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: phone,
      type: whatsappType,
    }

    if (isImage) {
      messagePayload.image = { id: uploadData.h, ...(caption ? { caption } : {}) }
    } else {
      messagePayload.document = {
        id: uploadData.h,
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
      return NextResponse.json({ error: 'Failed to send WhatsApp message' }, { status: 502 })
    }

    return NextResponse.json({ ok: true })
  } catch (e) {
    console.error('[send-file] Error:', e)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}
