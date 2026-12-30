'use client'
import { useEffect, useRef, useState, useCallback } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase'
import { Volume2, VolumeX, MessageCircle, X } from 'lucide-react'

let sharedAudioCtx: AudioContext | null = null

function getOrUnlockAudioContext(): AudioContext | null {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return null
    if (!sharedAudioCtx) sharedAudioCtx = new AudioCtx()
    if (sharedAudioCtx.state === 'suspended') {
      sharedAudioCtx.resume().catch(() => {})
    }
    return sharedAudioCtx
  } catch {
    return null
  }
}

function playChime(): boolean {
  try {
    const ctx = getOrUnlockAudioContext()
    if (!ctx) return false

    const triggerNotes = () => {
      const now = ctx.currentTime
      const notes = [
        { freq: 880, start: 0, dur: 0.14 },
        { freq: 1174.66, start: 0.12, dur: 0.22 },
      ]
      for (const n of notes) {
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.type = 'sine'
        osc.frequency.setValueAtTime(n.freq, now + n.start)
        gain.gain.setValueAtTime(0.001, now + n.start)
        gain.gain.linearRampToValueAtTime(0.28, now + n.start + 0.015)
        gain.gain.exponentialRampToValueAtTime(0.001, now + n.start + n.dur)
        osc.connect(gain)
        gain.connect(ctx.destination)
        osc.start(now + n.start)
        osc.stop(now + n.start + n.dur + 0.02)
      }
    }

    if (ctx.state === 'suspended') {
      ctx.resume().then(triggerNotes).catch(() => {})
    } else {
      triggerNotes()
    }
    return true
  } catch {
    return false
  }
}

function formatPreview(content: string): string {
  if (!content) return 'Nova mensagem'
  if (/\[MEDIA:audio\//i.test(content)) return '🎙️ Áudio recebido'
  if (/\[MEDIA:image\//i.test(content)) return '📷 Imagem recebida'
  if (/\[MEDIA:application\/pdf/i.test(content)) return '📄 PDF recebido'
  const cleaned = content.replace(/\[MEDIA:[^\]]+\]/g, '').trim()
  return cleaned.length > 90 ? cleaned.slice(0, 90) + '…' : (cleaned || 'Novo arquivo recebido')
}

type ToastAlert = {
  id: string
  conversationId: string
  senderName: string
  preview: string
}

export default function ChatNotificationListener({ barbershopId }: { barbershopId: string }) {
  const router = useRouter()
  const pathname = usePathname()
  const pathnameRef = useRef(pathname)
  pathnameRef.current = pathname

  const [soundEnabled, setSoundEnabled] = useState(true)
  const soundEnabledRef = useRef(true)
  soundEnabledRef.current = soundEnabled

  const [toast, setToast] = useState<ToastAlert | null>(null)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const seenMsgIdsRef = useRef<Set<string>>(new Set())
  const convMapRef = useRef<Map<string, { name: string; lastAt: string }>>(new Map())
  const initializedRef = useRef(false)

  // Carrega preferencia de som salva
  useEffect(() => {
    try {
      const saved = localStorage.getItem('attendeai_chat_sound')
      if (saved === 'off') {
        setSoundEnabled(false)
        soundEnabledRef.current = false
      }
    } catch {}
  }, [])

  // Desbloqueia AudioContext na primeira interacao do usuario (regra de autoplay dos navegadores)
  useEffect(() => {
    const unlock = () => {
      getOrUnlockAudioContext()
    }
    window.addEventListener('pointerdown', unlock, { passive: true })
    window.addEventListener('keydown', unlock, { passive: true })
    return () => {
      window.removeEventListener('pointerdown', unlock)
      window.removeEventListener('keydown', unlock)
    }
  }, [])

  const notifyIncoming = useCallback((msgId: string, conversationId: string, senderName: string, content: string) => {
    if (seenMsgIdsRef.current.has(msgId)) return
    seenMsgIdsRef.current.add(msgId)
    if (seenMsgIdsRef.current.size > 300) {
      const first = seenMsgIdsRef.current.values().next().value
      if (first) seenMsgIdsRef.current.delete(first)
    }

    if (soundEnabledRef.current) {
      playChime()
    }

    setToast({
      id: msgId,
      conversationId,
      senderName: senderName || 'Cliente',
      preview: formatPreview(content),
    })
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => setToast(null), 8000)

    // Se o atendente estiver na lista ou dentro da conversa, atualiza a tela automaticamente
    if (pathnameRef.current?.startsWith('/dashboard/conversas')) {
      router.refresh()
    }
  }, [router])

  useEffect(() => {
    if (!barbershopId) return
    const supabase = createClient()
    let active = true

    async function syncConversations(isInitial: boolean) {
      const { data: convs, error } = await supabase
        .from('conversations')
        .select('id, client_nome, client_whatsapp, last_message_at')
        .eq('barbershop_id', barbershopId)
        .order('last_message_at', { ascending: false })
        .limit(30)

      if (!active || error || !convs) return

      const changedIds: string[] = []
      for (const c of convs) {
        const name = c.client_nome || c.client_whatsapp || 'Cliente'
        const prev = convMapRef.current.get(c.id)
        if (!prev || prev.lastAt !== c.last_message_at) {
          if (!isInitial && initializedRef.current) {
            changedIds.push(c.id)
          }
          convMapRef.current.set(c.id, { name, lastAt: c.last_message_at })
        }
      }

      if (isInitial) {
        // Marca as ultimas mensagens ja existentes como vistas para nao apitar ao abrir a pagina
        const ids = convs.slice(0, 15).map(c => c.id)
        if (ids.length > 0) {
          const { data: recentMsgs } = await supabase
            .from('messages')
            .select('id')
            .in('conversation_id', ids)
            .order('created_at', { ascending: false })
            .limit(60)
          for (const m of recentMsgs ?? []) seenMsgIdsRef.current.add(m.id)
        }
        initializedRef.current = true
        return
      }

      if (changedIds.length > 0) {
        const { data: newMsgs } = await supabase
          .from('messages')
          .select('id, conversation_id, role, content, created_at')
          .in('conversation_id', changedIds)
          .order('created_at', { ascending: false })
          .limit(10)

        let hasAnyNew = false
        for (const m of (newMsgs ?? []).reverse()) {
          if (seenMsgIdsRef.current.has(m.id)) continue
          hasAnyNew = true
          if (m.role === 'user') {
            const info = convMapRef.current.get(m.conversation_id)
            notifyIncoming(m.id, m.conversation_id, info?.name || 'Cliente', m.content)
          } else {
            seenMsgIdsRef.current.add(m.id)
          }
        }
        if (hasAnyNew && pathnameRef.current?.startsWith('/dashboard/conversas')) {
          router.refresh()
        }
      }
    }

    syncConversations(true)

    // Realtime em conversations (dispara mesmo se messages nao estiver na publication)
    const convChannel = supabase
      .channel(`dash-convs-${barbershopId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'conversations',
          filter: `barbershop_id=eq.${barbershopId}`,
        },
        () => {
          if (active) syncConversations(false)
        },
      )
      .subscribe()

    // Realtime direto em messages (latencia minima quando habilitado)
    const msgChannel = supabase
      .channel(`dash-msgs-${barbershopId}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'messages',
        },
        (payload) => {
          if (!active || !initializedRef.current) return
          const msg = payload.new as { id: string; conversation_id: string; role: string; content: string }
          const convInfo = convMapRef.current.get(msg.conversation_id)
          if (!convInfo) {
            syncConversations(false)
            return
          }
          if (msg.role === 'user') {
            notifyIncoming(msg.id, msg.conversation_id, convInfo.name, msg.content)
          } else {
            seenMsgIdsRef.current.add(msg.id)
            if (pathnameRef.current?.startsWith('/dashboard/conversas')) {
              router.refresh()
            }
          }
        },
      )
      .subscribe()

    // Polling resiliente a cada 6s (garante notificacao mesmo se WebSocket cair)
    const pollId = window.setInterval(() => {
      if (active) syncConversations(false)
    }, 6000)

    return () => {
      active = false
      window.clearInterval(pollId)
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
      supabase.removeChannel(convChannel)
      supabase.removeChannel(msgChannel)
    }
  }, [barbershopId, notifyIncoming, router])

  function toggleSound() {
    const next = !soundEnabled
    setSoundEnabled(next)
    soundEnabledRef.current = next
    try {
      localStorage.setItem('attendeai_chat_sound', next ? 'on' : 'off')
    } catch {}
    if (next) playChime()
  }

  return (
    <>
      {/* Botao discreto de controle de som das notificacoes */}
      <button
        type="button"
        onClick={toggleSound}
        title={soundEnabled ? 'Som de notificações ativado (clique para silenciar)' : 'Som de notificações silenciado (clique para ativar)'}
        style={{
          position: 'fixed',
          bottom: 18,
          right: 18,
          zIndex: 90,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '8px 12px',
          borderRadius: 999,
          border: '1px solid var(--dash-border)',
          background: 'var(--dash-bg-card)',
          color: soundEnabled ? 'var(--dash-accent)' : 'var(--dash-text-muted)',
          fontSize: 12,
          fontWeight: 500,
          cursor: 'pointer',
          boxShadow: '0 6px 20px rgba(0,0,0,0.22)',
          fontFamily: 'inherit',
        }}
      >
        {soundEnabled
          ? <><Volume2 style={{ width: 14, height: 14 }} /> Som ativo</>
          : <><VolumeX style={{ width: 14, height: 14 }} /> Som mudo</>
        }
      </button>

      {/* Toast flutuante de nova mensagem */}
      {toast && (
        <div style={{
          position: 'fixed',
          bottom: 64,
          right: 18,
          zIndex: 95,
          width: 320,
          maxWidth: 'calc(100vw - 36px)',
          background: 'var(--dash-bg-card)',
          border: '1px solid var(--dash-accent)',
          borderRadius: 12,
          padding: '12px 14px',
          boxShadow: '0 12px 32px rgba(0,0,0,0.35)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{
              width: 26, height: 26, borderRadius: '50%',
              background: 'rgba(0,229,160,0.14)',
              display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
            }}>
              <MessageCircle style={{ width: 13, height: 13, color: 'var(--dash-accent)' }} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <p style={{
                margin: 0, fontSize: 12.5, fontWeight: 600, color: 'var(--dash-text)',
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
              }}>
                Nova mensagem · {toast.senderName}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setToast(null)}
              aria-label="Fechar notificação"
              style={{
                background: 'none', border: 'none', cursor: 'pointer', padding: 2,
                color: 'var(--dash-text-muted)', display: 'flex',
              }}
            >
              <X style={{ width: 14, height: 14 }} />
            </button>
          </div>
          <p style={{
            margin: 0, fontSize: 12.5, color: 'var(--dash-text-secondary)',
            lineHeight: 1.45, wordBreak: 'break-word',
          }}>
            {toast.preview}
          </p>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Link
              href={`/dashboard/conversas/${toast.conversationId}`}
              onClick={() => setToast(null)}
              style={{
                fontSize: 12,
                fontWeight: 600,
                color: '#000',
                background: 'var(--dash-accent)',
                padding: '5px 11px',
                borderRadius: 7,
                textDecoration: 'none',
              }}
            >
              Abrir conversa
            </Link>
          </div>
        </div>
      )}
    </>
  )
}
