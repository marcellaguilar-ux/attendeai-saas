import { createClient } from '@/lib/supabase-server'
import { createClient as createSupabaseClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse } from 'next/server'
import { embed, chunkText } from '@/lib/embed'

async function getAuthenticatedContext(req: NextRequest) {
  const authHeader = req.headers.get('authorization')
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null

  if (token) {
    const sbAuth = createSupabaseClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    )
    const { data: { user } } = await sbAuth.auth.getUser(token)
    if (!user) return null
    const supabase = createSupabaseClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    )
    return { supabase, user }
  }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return null
  return { supabase, user }
}

export async function POST(req: NextRequest) {
  const ctx = await getAuthenticatedContext(req)
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { supabase, user } = ctx

  const { data: userData } = await supabase
    .from('users').select('barbershop_id').eq('id', user.id).single()
  if (!userData?.barbershop_id) return NextResponse.json({ error: 'No barbershop' }, { status: 400 })

  const { doc_name, content } = await req.json()
  if (!doc_name?.trim() || !content?.trim()) {
    return NextResponse.json({ error: 'doc_name e content são obrigatórios' }, { status: 400 })
  }

  // Limit content size to 500KB to prevent abuse
  if (content.length > 500_000) {
    return NextResponse.json({ error: 'Conteúdo excede o limite de 500KB' }, { status: 413 })
  }
  if (doc_name.length > 200) {
    return NextResponse.json({ error: 'Nome do documento excede 200 caracteres' }, { status: 400 })
  }

  const rawChunks = chunkText(content)
  const chunks = rawChunks.length > 0 ? rawChunks : [content.trim()]

  // Embeddings em paralelo (máx 5 simultâneos para não estourar rate limit)
  const rows: { barbershop_id: string; doc_name: string; content: string; embedding: string }[] = []
  for (let i = 0; i < chunks.length; i += 5) {
    const batch = chunks.slice(i, i + 5)
    const embeddings = await Promise.all(batch.map(c => embed(c)))
    for (let j = 0; j < batch.length; j++) {
      rows.push({
        barbershop_id: userData.barbershop_id,
        doc_name: doc_name.trim(),
        content: batch[j],
        embedding: JSON.stringify(embeddings[j]),
      })
    }
  }

  // Replace existing chunks if a document with the same name already exists
  await supabase
    .from('knowledge_chunks')
    .delete()
    .eq('barbershop_id', userData.barbershop_id)
    .eq('doc_name', doc_name.trim())

  const { error } = await supabase.from('knowledge_chunks').insert(rows)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  return NextResponse.json({ ok: true, chunks: rows.length })
}
