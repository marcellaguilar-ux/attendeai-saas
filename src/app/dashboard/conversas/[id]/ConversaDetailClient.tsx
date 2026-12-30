'use client'
import { useEffect, useState, useRef, useCallback } from 'react'
import Link from 'next/link'
import { ArrowLeft, MessageCircle, User } from 'lucide-react'
import { createClient } from '@/lib/supabase'
import TakeoverPanel, { type SentMessage } from '@/components/TakeoverPanel'
import ChatMessageContent from '@/components/ChatMessageContent'

export type ConversaRow = {
  id: string
  barbershop_id: string
  client_nome: string | null
  client_whatsapp: string
  status: string
  mode: string | null
  last_message_at: string
}

export type MessageRow = {
  id: string
  conversation_id: string
  role: string
  content: string
  created_at: string
}

function formatTime(date: string) {
  return new Date(date).toLocaleString('pt-BR', {
    day: '2-digit', month: '2-digit', year: '2-digit',
    hour: '2-digit', minute: '2-digit',
  })
}

export default function ConversaDetailClient({
  initialConversa,
  initialMessages,
}: {
  initialConversa: ConversaRow
  initialMessages: MessageRow[]
}) {
  const [conversa, setConversa] = useState<ConversaRow>(initialConversa)
  const [messages, setMessages] = useState<MessageRow[]>(initialMessages)
  const [realtimeLive, setRealtimeLive] = useState(false)
  const chatEndRef = useRef<HTMLDivElement>(null)
  const prevCountRef = useRef(initialMessages.length)

  const appendMessage = useCallback((incoming: MessageRow | SentMessage) => {
    setMessages(prev => {
      if (prev.some(m => m.id === incoming.id)) return prev
      return [...prev, incoming]
    })
  }, [])

  // Auto-scroll suave quando chegam novas mensagens
  useEffect(() => {
    if (messages.length > prevCountRef.current) {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth' })
    }
    prevCountRef.current = messages.length
  }, [messages.length])

  // Realtime + polling resiliente (funciona mesmo se WebSocket cair ou RLS/publication bloquear)
  useEffect(() => {
    const supabase = createClient()
    let isMounted = true
    let realtimeConnected = false

    async function syncMessages() {
      const [{ data: msgData, error: msgErr }, { data: convData }] = await Promise.all([
        supabase
          .from('messages')
          .select('*')
          .eq('conversation_id', conversa.id)
          .order('created_at', { ascending: true }),
        supabase
          .from('conversations')
          .select('id, barbershop_id, client_nome, client_whatsapp, status, mode, last_message_at')
          .eq('id', conversa.id)
          .single(),
      ])

      if (!isMounted) return
      if (!msgErr && msgData) {
        const next = msgData as MessageRow[]
        setMessages(prev => {
          if (
            prev.length === next.length &&
            prev[prev.length - 1]?.id === next[next.length - 1]?.id
          ) {
            return prev
          }
          return next
        })
      }
      if (convData) {
        setConversa(convData as ConversaRow)
      }
    }

    const channel = supabase
      .channel(`conversa-detail:${conversa.id}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'messages',
          filter: `conversation_id=eq.${conversa.id}`,
        },
        (payload) => {
          if (!isMounted) return
          appendMessage(payload.new as MessageRow)
        },
      )
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'conversations',
          filter: `id=eq.${conversa.id}`,
        },
        (payload) => {
          if (!isMounted) return
          setConversa(prev => ({ ...prev, ...(payload.new as Partial<ConversaRow>) }))
          syncMessages()
        },
      )
      .subscribe((status) => {
        if (!isMounted) return
        realtimeConnected = status === 'SUBSCRIBED'
        setRealtimeLive(realtimeConnected)
        if (realtimeConnected) syncMessages()
      })

    // Polling rapido: 3s se Realtime desconectado, 9s de seguranca mesmo conectado
    let tick = 0
    const pollId = window.setInterval(() => {
      if (!isMounted || document.visibilityState !== 'visible') return
      tick++
      if (!realtimeConnected || tick % 3 === 0) {
        syncMessages()
      }
    }, 3000)

    const handleResume = () => {
      if (document.visibilityState === 'visible') syncMessages()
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
  }, [conversa.id, appendMessage])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24, maxWidth: 720 }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 16 }}>
        <Link
          href="/dashboard/conversas"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 34,
            height: 34,
            background: 'var(--dash-bg-card)',
            border: '1px solid var(--dash-border)',
            borderRadius: 8,
            color: 'var(--dash-text-secondary)',
            textDecoration: 'none',
            flexShrink: 0,
            marginTop: 2,
          }}
        >
          <ArrowLeft style={{ width: 15, height: 15 }} />
        </Link>
        <div style={{ flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h1 style={{ fontSize: 24, fontWeight: 600, color: 'var(--dash-text)', letterSpacing: '-0.025em', lineHeight: 1.15 }}>
              {conversa.client_nome || conversa.client_whatsapp}
            </h1>
            <span style={{
              padding: '3px 10px',
              borderRadius: 100,
              fontSize: 11,
              fontWeight: 500,
              background: conversa.status === 'open' ? 'rgba(0,229,160,0.08)' : 'rgba(108,120,132,0.1)',
              color: conversa.status === 'open' ? 'var(--dash-accent)' : 'var(--dash-text-muted)',
            }}>
              {conversa.status === 'open' ? 'Aberta' : 'Encerrada'}
            </span>
            <span style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '3px 9px',
              borderRadius: 100,
              fontSize: 11,
              fontWeight: 500,
              background: realtimeLive ? 'rgba(0,229,160,0.08)' : 'rgba(251,191,36,0.08)',
              color: realtimeLive ? 'var(--dash-accent)' : '#fbbf24',
            }}>
              <span style={{
                width: 6, height: 6, borderRadius: '50%',
                background: realtimeLive ? 'var(--dash-accent)' : '#fbbf24',
              }} />
              {realtimeLive ? 'Ao vivo' : 'Sincronizando'}
            </span>
          </div>
          <p style={{ color: 'var(--dash-text-muted)', fontSize: 13, marginTop: 3, letterSpacing: '-0.01em' }}>
            {conversa.client_whatsapp} · {messages.length} mensagens
          </p>
        </div>
      </div>

      {/* Intervenção humana */}
      {conversa.status === 'open' && (
        <TakeoverPanel
          conversationId={conversa.id}
          initialMode={conversa.mode || 'bot'}
          clientName={conversa.client_nome || conversa.client_whatsapp}
          onMessageSent={appendMessage}
          onModeChange={(newMode) => setConversa(prev => ({ ...prev, mode: newMode }))}
        />
      )}

      {/* Chat */}
      <div style={{
        background: 'var(--dash-bg-card)',
        border: '1px solid var(--dash-border)',
        borderRadius: 14,
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
      }}>
        {/* Chat header */}
        <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--dash-border)', display: 'flex', alignItems: 'center', gap: 8 }}>
          <MessageCircle style={{ width: 14, height: 14, color: 'var(--dash-accent)' }} />
          <span style={{ color: 'var(--dash-text)', fontSize: 13.5, fontWeight: 600, letterSpacing: '-0.02em' }}>
            Histórico da conversa
          </span>
        </div>

        {/* Messages */}
        <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12, minHeight: 240, maxHeight: 620, overflowY: 'auto' }}>
          {!messages.length ? (
            <div style={{ textAlign: 'center', padding: '40px 0' }}>
              <MessageCircle style={{ width: 32, height: 32, color: 'var(--dash-border-input)', margin: '0 auto 10px' }} />
              <p style={{ color: 'var(--dash-text-muted)', fontSize: 13.5 }}>Nenhuma mensagem nesta conversa</p>
            </div>
          ) : (
            messages.map(msg => {
              const isAssistant = msg.role === 'assistant'
              const isHumanAgent = msg.role === 'human'
              const isLeft = isAssistant || isHumanAgent

              return (
                <div
                  key={msg.id}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: isLeft ? 'flex-start' : 'flex-end',
                    gap: 4,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 }}>
                    {isLeft && (
                      <div style={{
                        width: 20,
                        height: 20,
                        borderRadius: '50%',
                        background: isHumanAgent ? 'rgba(251,191,36,0.15)' : 'rgba(0,229,160,0.15)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: 10,
                        fontWeight: 700,
                        color: isHumanAgent ? '#fbbf24' : 'var(--dash-accent)',
                      }}>
                        {isHumanAgent ? <User style={{ width: 10, height: 10, color: '#fbbf24' }} /> : 'B'}
                      </div>
                    )}
                    <span style={{ color: 'var(--dash-text-dim)', fontSize: 11, letterSpacing: '-0.01em' }}>
                      {isAssistant ? 'Bia' : isHumanAgent ? 'Atendente' : (conversa.client_nome || 'Cliente')} · {formatTime(msg.created_at)}
                    </span>
                    {!isLeft && (
                      <div style={{
                        width: 20,
                        height: 20,
                        borderRadius: '50%',
                        background: 'rgba(91,156,255,0.15)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}>
                        <User style={{ width: 10, height: 10, color: '#5b9cff' }} />
                      </div>
                    )}
                  </div>
                  <div style={{
                    maxWidth: '80%',
                    padding: '10px 14px',
                    borderRadius: isLeft ? '4px 14px 14px 14px' : '14px 4px 14px 14px',
                    background: isHumanAgent
                      ? 'rgba(251,191,36,0.07)'
                      : isAssistant
                        ? 'var(--dash-bg-input)'
                        : 'rgba(0,229,160,0.08)',
                    border: `1px solid ${isHumanAgent
                      ? 'rgba(251,191,36,0.2)'
                      : isAssistant
                        ? 'var(--dash-border)'
                        : 'rgba(0,229,160,0.15)'}`,
                    color: 'var(--dash-text)',
                    fontSize: 13.5,
                    lineHeight: 1.55,
                    letterSpacing: '-0.01em',
                    whiteSpace: 'pre-wrap',
                  }}>
                    <ChatMessageContent content={msg.content} />
                  </div>
                </div>
              )
            })
          )}
          <div ref={chatEndRef} />
        </div>
      </div>
    </div>
  )
}
