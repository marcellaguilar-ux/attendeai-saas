import { createClient } from '@/lib/supabase-server'
import { notFound } from 'next/navigation'
import ConversaDetailClient, { type ConversaRow, type MessageRow } from './ConversaDetailClient'

export const dynamic = 'force-dynamic'

export default async function ConversaPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const { data: userData } = await supabase
    .from('users').select('barbershop_id').eq('id', user!.id).single()

  const { data: conversa } = await supabase
    .from('conversations')
    .select('id, barbershop_id, client_nome, client_whatsapp, status, mode, last_message_at')
    .eq('id', id)
    .eq('barbershop_id', userData?.barbershop_id)
    .single()

  if (!conversa) notFound()

  const { data: mensagens } = await supabase
    .from('messages')
    .select('id, conversation_id, role, content, created_at')
    .eq('conversation_id', id)
    .order('created_at', { ascending: true })

  return (
    <ConversaDetailClient
      initialConversa={conversa as ConversaRow}
      initialMessages={(mensagens ?? []) as MessageRow[]}
    />
  )
}
