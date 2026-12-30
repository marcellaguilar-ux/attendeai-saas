'use client'
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { MessageCircle, Clock } from 'lucide-react'
import { createClient } from '@/lib/supabase'

export type ConversaListItem = {
  id: string
  client_nome: string | null
  client_whatsapp: string
  status: string
  mode: string | null
  last_message_at: string
  messages?: { content: string; role: string; created_at: string }[]
}

const card: React.CSSProperties = {
  background: 'var(--dash-bg-card)',
  border: '1px solid var(--dash-border)',
  borderRadius: 14,
  overflow: 'hidden',
}

function timeAgo(date: string) {
  const diff = Date.now() - new Date(date).getTime()
  const min = Math.floor(diff / 60000)
  if (min < 1) return 'agora'
  if (min < 60) return `${min}min atrás`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h}h atrás`
  const d = Math.floor(h / 24)
  return `${d}d atrás`
}

function formatLastPreview(content: string): string {
  if (!content) return ''
  if (/\[MEDIA:audio\//i.test(content)) return '🎙️ Áudio'
  if (/\[MEDIA:image\//i.test(content)) return '📷 Imagem'
  if (/\[MEDIA:application\/pdf/i.test(content)) return '📄 Documento PDF'
  return content.replace(/\[MEDIA:[^\]]+\]/g, '').trim()
}

export default function ConversasListClient({
  barbershopId,
  initialConversas,
}: {
  barbershopId: string
  initialConversas: ConversaListItem[]
}) {
  const [conversas, setConversas] = useState<ConversaListItem[]>(initialConversas)
  const [realtimeLive, setRealtimeLive] = useState(false)

  useEffect(() => {
    if (!barbershopId) return
    const supabase = createClient()
    let isMounted = true
    let realtimeConnected = false

    async function syncList() {
      const { data, error } = await supabase
        .from('conversations')
        .select('id, client_nome, client_whatsapp, status, mode, last_message_at, messages(content, role, created_at)')
        .eq('barbershop_id', barbershopId)
        .order('last_message_at', { ascending: false })

      if (isMounted && !error && data) {
        setConversas(data as ConversaListItem[])
      }
    }

    const channel = supabase
      .channel(`conversas-list:${barbershopId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'conversations',
          filter: `barbershop_id=eq.${barbershopId}`,
        },
        () => {
          if (isMounted) syncList()
        },
      )
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'messages',
        },
        () => {
          if (isMounted) syncList()
        },
      )
      .subscribe((status) => {
        if (!isMounted) return
        realtimeConnected = status === 'SUBSCRIBED'
        setRealtimeLive(realtimeConnected)
        if (realtimeConnected) syncList()
      })

    let tick = 0
    const pollId = window.setInterval(() => {
      if (!isMounted || document.visibilityState !== 'visible') return
      tick++
      if (!realtimeConnected || tick % 3 === 0) {
        syncList()
      }
    }, 4000)

    const handleResume = () => {
      if (document.visibilityState === 'visible') syncList()
    }
    document.addEventListener('visibilitychange', handleResume)
    window.addEventListener('focus', handleResume)
    window.addEventListener('online', handleResume)

    return () => {
      isMounted = false
      window.clearInterval(pollId)
      document.removeEventListener('visibilitychange', handleResume)
      window.removeEventListener('focus', handleResume)
      window.removeEventListener('online', handleResume)
      supabase.removeChannel(channel)
    }
  }, [barbershopId])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 28, maxWidth: 800 }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div>
          <h1 style={{ fontSize: 24, fontWeight: 600, color: 'var(--dash-text)', letterSpacing: '-0.025em', lineHeight: 1.15 }}>
            Conversas
          </h1>
          <p style={{ color: 'var(--dash-text-muted)', fontSize: 13.5, marginTop: 4, letterSpacing: '-0.01em' }}>
            Histórico de atendimentos da Bia
          </p>
        </div>
        <span style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '5px 11px',
          borderRadius: 100,
          fontSize: 11.5,
          fontWeight: 500,
          background: realtimeLive ? 'rgba(0,229,160,0.08)' : 'rgba(251,191,36,0.08)',
          color: realtimeLive ? 'var(--dash-accent)' : '#fbbf24',
          border: `1px solid ${realtimeLive ? 'rgba(0,229,160,0.2)' : 'rgba(251,191,36,0.2)'}`,
        }}>
          <span style={{
            width: 6, height: 6, borderRadius: '50%',
            background: realtimeLive ? 'var(--dash-accent)' : '#fbbf24',
          }} />
          {realtimeLive ? 'Tempo real ativo' : 'Sincronizando'}
        </span>
      </div>

      {/* Stats */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 16 }}>
        {[
          { label: 'Total de conversas', value: conversas.length, color: 'var(--dash-accent)' },
          { label: 'Abertas', value: conversas.filter(c => c.status === 'open').length, color: '#5b9cff' },
          { label: 'Encerradas', value: conversas.filter(c => c.status === 'closed').length, color: 'var(--dash-text-muted)' },
        ].map(({ label, value, color }) => (
          <div key={label} style={{ background: 'var(--dash-bg-card)', border: '1px solid var(--dash-border)', borderRadius: 14, padding: 24 }}>
            <p style={{ color: 'var(--dash-text-muted)', fontSize: 12.5, fontWeight: 500, letterSpacing: '-0.01em' }}>{label}</p>
            <p style={{ fontSize: 36, fontWeight: 600, color, letterSpacing: '-0.04em', lineHeight: 1.1, marginTop: 8 }}>
              {value}
            </p>
          </div>
        ))}
      </div>

      {/* List */}
      <div style={card}>
        <div style={{ padding: '20px 24px', borderBottom: '1px solid var(--dash-border)', display: 'flex', alignItems: 'center', gap: 8 }}>
          <MessageCircle style={{ width: 15, height: 15, color: 'var(--dash-accent)' }} />
          <span style={{ color: 'var(--dash-text)', fontSize: 14, fontWeight: 600, letterSpacing: '-0.02em' }}>
            Todas as conversas
          </span>
        </div>

        {!conversas.length ? (
          <div style={{ textAlign: 'center', padding: '60px 0' }}>
            <MessageCircle style={{ width: 36, height: 36, color: 'var(--dash-border-input)', margin: '0 auto 12px' }} />
            <p style={{ color: 'var(--dash-text-muted)', fontSize: 13.5 }}>Nenhuma conversa ainda</p>
            <p style={{ color: 'var(--dash-text-dim)', fontSize: 12.5, marginTop: 4 }}>As conversas da Bia aparecerão aqui</p>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {conversas.map((c, i) => {
              const msgs = [...(c.messages ?? [])]
              const lastMsg = msgs.sort((a, b) =>
                new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
              )[0]

              return (
                <Link
                  key={c.id}
                  href={`/dashboard/conversas/${c.id}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '16px 24px',
                    borderBottom: i < conversas.length - 1 ? '1px solid var(--dash-border)' : 'none',
                    textDecoration: 'none',
                    transition: 'background .15s',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                    <div style={{
                      width: 40,
                      height: 40,
                      borderRadius: '50%',
                      background: 'rgba(0,229,160,0.1)',
                      border: '1px solid rgba(0,229,160,0.2)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                      fontSize: 15,
                      fontWeight: 600,
                      color: 'var(--dash-accent)',
                      letterSpacing: '-0.02em',
                    }}>
                      {(c.client_nome || c.client_whatsapp)[0].toUpperCase()}
                    </div>
                    <div>
                      <p style={{ color: 'var(--dash-text)', fontSize: 13.5, fontWeight: 500, letterSpacing: '-0.01em' }}>
                        {c.client_nome || c.client_whatsapp}
                      </p>
                      <p style={{ color: 'var(--dash-text-muted)', fontSize: 12, marginTop: 2, maxWidth: 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {lastMsg
                          ? `${lastMsg.role === 'assistant' ? 'Bia: ' : lastMsg.role === 'human' ? 'Você: ' : ''}${formatLastPreview(lastMsg.content)}`
                          : 'Sem mensagens'}
                      </p>
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6, flexShrink: 0, marginLeft: 16 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, color: 'var(--dash-text-muted)', fontSize: 12 }}>
                      <Clock style={{ width: 11, height: 11 }} />
                      {timeAgo(c.last_message_at)}
                    </div>
                    <span style={{
                      padding: '3px 10px',
                      borderRadius: 100,
                      fontSize: 11,
                      fontWeight: 500,
                      background: c.status === 'open' ? 'rgba(0,229,160,0.08)' : 'rgba(108,120,132,0.1)',
                      color: c.status === 'open' ? 'var(--dash-accent)' : 'var(--dash-text-muted)',
                    }}>
                      {c.status === 'open' ? 'Aberta' : 'Encerrada'}
                    </span>
                  </div>
                </Link>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
