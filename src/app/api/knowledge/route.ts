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

async function getAuthedBarbershop(req: NextRequest) {
  const ctx = await getAuthenticatedContext(req)
  if (!ctx) return { supabase: null, barbershopId: null, status: 401 as const }

  const { data: userData } = await ctx.supabase
    .from('users').select('barbershop_id').eq('id', ctx.user.id).single()
  if (!userData?.barbershop_id) return { supabase: ctx.supabase, barbershopId: null, status: 400 as const }

  return { supabase: ctx.supabase, barbershopId: userData.barbershop_id as string, status: 200 as const }
}

// GET — lista documentos da barbearia (agrupados por doc_name)
// ou, se ?doc_name=... for passado, retorna os chunks daquele documento
export async function GET(req: NextRequest) {
  const { supabase, barbershopId, status } = await getAuthedBarbershop(req)
  if (status === 401 || !supabase) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!barbershopId) return NextResponse.json({ docs: [], chunks: [] })

  const docName = req.nextUrl.searchParams.get('doc_name')
  if (docName) {
    const { data, error } = await supabase
      .from('knowledge_chunks')
      .select('id, doc_name, content, created_at')
      .eq('barbershop_id', barbershopId)
      .eq('doc_name', docName)
      .order('created_at', { ascending: true })

    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ doc_name: docName, chunks: data ?? [] })
  }

  const { data } = await supabase
    .from('knowledge_chunks')
    .select('doc_name, created_at')
    .eq('barbershop_id', barbershopId)
    .order('created_at', { ascending: false })

  // Agrupa por doc_name com contagem de chunks e data mais recente
  const map = new Map<string, { doc_name: string; chunks: number; created_at: string }>()
  for (const row of data ?? []) {
    if (!map.has(row.doc_name)) {
      map.set(row.doc_name, { doc_name: row.doc_name, chunks: 0, created_at: row.created_at })
    }
    map.get(row.doc_name)!.chunks++
  }

  return NextResponse.json({ docs: Array.from(map.values()) })
}

// PATCH — edita o conteudo de um chunk especifico e gera novo embedding
export async function PATCH(req: NextRequest) {
  const { supabase, barbershopId, status } = await getAuthedBarbershop(req)
  if (status === 401 || !supabase) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!barbershopId) return NextResponse.json({ error: 'No barbershop' }, { status: 400 })

  const { id, content } = await req.json()
  const trimmed = typeof content === 'string' ? content.trim() : ''
  if (!id || !trimmed) {
    return NextResponse.json({ error: 'id e content são obrigatórios' }, { status: 400 })
  }
  if (trimmed.length > 50_000) {
    return NextResponse.json({ error: 'Conteúdo do chunk excede o limite' }, { status: 413 })
  }

  // Verifica se o chunk pertence a esta barbearia
  const { data: existing, error: fetchErr } = await supabase
    .from('knowledge_chunks')
    .select('id, doc_name')
    .eq('id', id)
    .eq('barbershop_id', barbershopId)
    .single()

  if (fetchErr || !existing) {
    return NextResponse.json({ error: 'Chunk não encontrado' }, { status: 404 })
  }

  let embedding: number[]
  try {
    embedding = await embed(trimmed)
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    return NextResponse.json({ error: `Falha ao gerar embedding: ${msg}` }, { status: 500 })
  }

  // Tenta UPDATE direto; se RLS bloquear UPDATE, faz DELETE + INSERT
  const { data: updated, error: updateErr } = await supabase
    .from('knowledge_chunks')
    .update({ content: trimmed, embedding: JSON.stringify(embedding) })
    .eq('id', id)
    .eq('barbershop_id', barbershopId)
    .select('id, doc_name, content, created_at')

  if (!updateErr && updated && updated.length > 0) {
    return NextResponse.json({ ok: true, chunk: updated[0] })
  }

  const { error: delErr } = await supabase
    .from('knowledge_chunks')
    .delete()
    .eq('id', id)
    .eq('barbershop_id', barbershopId)

  if (delErr) return NextResponse.json({ error: delErr.message }, { status: 500 })

  const { data: inserted, error: insErr } = await supabase
    .from('knowledge_chunks')
    .insert({
      barbershop_id: barbershopId,
      doc_name: existing.doc_name,
      content: trimmed,
      embedding: JSON.stringify(embedding),
    })
    .select('id, doc_name, content, created_at')
    .single()

  if (insErr) return NextResponse.json({ error: insErr.message }, { status: 500 })
  return NextResponse.json({ ok: true, chunk: inserted })
}

// PUT — edita documento inteiro (renomeia e/ou re-chunka + re-embeda)
export async function PUT(req: NextRequest) {
  const { supabase, barbershopId, status } = await getAuthedBarbershop(req)
  if (status === 401 || !supabase) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!barbershopId) return NextResponse.json({ error: 'No barbershop' }, { status: 400 })

  const { original_doc_name, doc_name, content } = await req.json()
  const targetName = typeof doc_name === 'string' ? doc_name.trim() : ''
  const oldName = typeof original_doc_name === 'string' ? original_doc_name.trim() : targetName
  const trimmed = typeof content === 'string' ? content.trim() : ''

  if (!oldName || !targetName || !trimmed) {
    return NextResponse.json({ error: 'doc_name e content são obrigatórios' }, { status: 400 })
  }
  if (trimmed.length > 500_000) {
    return NextResponse.json({ error: 'Conteúdo excede o limite de 500KB' }, { status: 413 })
  }
  if (targetName.length > 200) {
    return NextResponse.json({ error: 'Nome do documento excede 200 caracteres' }, { status: 400 })
  }

  let chunks = chunkText(trimmed)
  if (chunks.length === 0) chunks = [trimmed]

  const rows: { barbershop_id: string; doc_name: string; content: string; embedding: string }[] = []
  try {
    for (let i = 0; i < chunks.length; i += 5) {
      const batch = chunks.slice(i, i + 5)
      const embeddings = await Promise.all(batch.map(c => embed(c)))
      for (let j = 0; j < batch.length; j++) {
        rows.push({
          barbershop_id: barbershopId,
          doc_name: targetName,
          content: batch[j],
          embedding: JSON.stringify(embeddings[j]),
        })
      }
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    return NextResponse.json({ error: `Falha ao gerar embeddings: ${msg}` }, { status: 500 })
  }

  const { error: delErr } = await supabase
    .from('knowledge_chunks')
    .delete()
    .eq('barbershop_id', barbershopId)
    .eq('doc_name', oldName)

  if (delErr) return NextResponse.json({ error: delErr.message }, { status: 500 })

  const { error: insErr } = await supabase.from('knowledge_chunks').insert(rows)
  if (insErr) return NextResponse.json({ error: insErr.message }, { status: 500 })

  return NextResponse.json({ ok: true, doc_name: targetName, chunks: rows.length })
}

// DELETE — remove todos os chunks de um documento (doc_name) ou um chunk especifico (id)
export async function DELETE(req: NextRequest) {
  const { supabase, barbershopId, status } = await getAuthedBarbershop(req)
  if (status === 401 || !supabase) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!barbershopId) return NextResponse.json({ error: 'No barbershop' }, { status: 400 })

  const { doc_name, id } = await req.json()
  if (!doc_name && !id) {
    return NextResponse.json({ error: 'doc_name ou id obrigatório' }, { status: 400 })
  }

  let query = supabase
    .from('knowledge_chunks')
    .delete()
    .eq('barbershop_id', barbershopId)

  query = id ? query.eq('id', id) : query.eq('doc_name', doc_name)

  const { error } = await query
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
