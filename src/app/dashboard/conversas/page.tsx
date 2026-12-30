import { createClient } from '@/lib/supabase-server'
import { redirect } from 'next/navigation'
import { isPro } from '@/lib/plan'
import ConversasListClient, { type ConversaListItem } from './ConversasListClient'

export const dynamic = 'force-dynamic'

export default async function ConversasPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const { data: userData } = await supabase
    .from('users').select('barbershop_id, barbershops(plano)').eq('id', user!.id).single()

  const plano = (userData?.barbershops as unknown as { plano: string | null } | null)?.plano
  if (!isPro(plano)) redirect('/dashboard')

  const { data: conversas } = await supabase
    .from('conversations')
    .select('id, client_nome, client_whatsapp, status, mode, last_message_at, messages(content, role, created_at)')
    .eq('barbershop_id', userData?.barbershop_id)
    .order('last_message_at', { ascending: false })

  return (
    <ConversasListClient
      barbershopId={userData?.barbershop_id || ''}
      initialConversas={(conversas ?? []) as ConversaListItem[]}
    />
  )
}
