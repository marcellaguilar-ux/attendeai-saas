'use client'
import { useEffect, useRef, useState, useCallback } from 'react'
import Link from 'next/link'
import { Phone, PhoneOff, Mic, MicOff, MessageCircle, Volume2 } from 'lucide-react'
import { createClient } from '@/lib/supabase'

type WhatsappCall = {
  id: string
  barbershop_id: string
  conversation_id: string | null
  call_id: string
  from_whatsapp: string
  caller_name: string | null
  status: 'ringing' | 'accepted' | 'rejected' | 'ended' | 'missed'
  sdp_offer: string | null
  started_at: string
}

let ringAudioCtx: AudioContext | null = null

function getRingAudioCtx(): AudioContext | null {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return null
    if (!ringAudioCtx) ringAudioCtx = new AudioCtx()
    if (ringAudioCtx.state === 'suspended') ringAudioCtx.resume().catch(() => {})
    return ringAudioCtx
  } catch {
    return null
  }
}

function playRingBurst() {
  try {
    const ctx = getRingAudioCtx()
    if (!ctx) return
    const run = () => {
      const now = ctx.currentTime
      // Toque telefonico duplo suave (425Hz + 480Hz)
      for (const offset of [0, 0.35]) {
        const osc1 = ctx.createOscillator()
        const osc2 = ctx.createOscillator()
        const gain = ctx.createGain()
        osc1.type = 'sine'
        osc2.type = 'sine'
        osc1.frequency.setValueAtTime(425, now + offset)
        osc2.frequency.setValueAtTime(480, now + offset)
        gain.gain.setValueAtTime(0.001, now + offset)
        gain.gain.linearRampToValueAtTime(0.14, now + offset + 0.02)
        gain.gain.setValueAtTime(0.14, now + offset + 0.24)
        gain.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.28)
        osc1.connect(gain)
        osc2.connect(gain)
        gain.connect(ctx.destination)
        osc1.start(now + offset)
        osc2.start(now + offset)
        osc1.stop(now + offset + 0.3)
        osc2.stop(now + offset + 0.3)
      }
    }
    if (ctx.state === 'suspended') ctx.resume().then(run).catch(() => {})
    else run()
  } catch {}
}

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 2200): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pc.removeEventListener('icegatheringstatechange', onState)
      resolve()
    }, timeoutMs)
    const onState = () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(timer)
        pc.removeEventListener('icegatheringstatechange', onState)
        resolve()
      }
    }
    pc.addEventListener('icegatheringstatechange', onState)
  })
}

function formatTimer(sec: number) {
  const m = Math.floor(sec / 60).toString().padStart(2, '0')
  const s = (sec % 60).toString().padStart(2, '0')
  return `${m}:${s}`
}

function isRecentRingingCall(call: WhatsappCall): boolean {
  if (call.status !== 'ringing') return false
  const ageMs = Date.now() - new Date(call.started_at).getTime()
  return ageMs < 65_000
}

export default function IncomingCallManager({ barbershopId }: { barbershopId: string }) {
  const [ringingCall, setRingingCall] = useState<WhatsappCall | null>(null)
  const [activeCall, setActiveCall] = useState<WhatsappCall | null>(null)
  const [connState, setConnState] = useState<'connecting' | 'connected' | 'failed'>('connecting')
  const [muted, setMuted] = useState(false)
  const [elapsedSec, setElapsedSec] = useState(0)
  const [busy, setBusy] = useState(false)
  const [callError, setCallError] = useState<string | null>(null)

  const pcRef = useRef<RTCPeerConnection | null>(null)
  const localStreamRef = useRef<MediaStream | null>(null)
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null)
  const ringIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const activeCallRef = useRef<WhatsappCall | null>(null)
  activeCallRef.current = activeCall
  const ringingCallRef = useRef<WhatsappCall | null>(null)
  ringingCallRef.current = ringingCall

  const stopRingtone = useCallback(() => {
    if (ringIntervalRef.current) {
      clearInterval(ringIntervalRef.current)
      ringIntervalRef.current = null
    }
  }, [])

  const cleanupWebRTC = useCallback(() => {
    if (timerIntervalRef.current) {
      clearInterval(timerIntervalRef.current)
      timerIntervalRef.current = null
    }
    if (pcRef.current) {
      try { pcRef.current.close() } catch {}
      pcRef.current = null
    }
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach(t => t.stop())
      localStreamRef.current = null
    }
    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = null
    }
    setMuted(false)
    setElapsedSec(0)
    setConnState('connecting')
  }, [])

  // Desbloqueia audio de toque no primeiro clique/tecla
  useEffect(() => {
    const unlock = () => { getRingAudioCtx() }
    window.addEventListener('pointerdown', unlock, { passive: true })
    window.addEventListener('keydown', unlock, { passive: true })
    return () => {
      window.removeEventListener('pointerdown', unlock)
      window.removeEventListener('keydown', unlock)
      stopRingtone()
      cleanupWebRTC()
    }
  }, [stopRingtone, cleanupWebRTC])

  // Toca toque telefonico enquanto houver chamada tocando
  useEffect(() => {
    if (ringingCall && !activeCall) {
      playRingBurst()
      ringIntervalRef.current = setInterval(playRingBurst, 2600)
      return () => stopRingtone()
    }
    stopRingtone()
  }, [ringingCall, activeCall, stopRingtone])

  // Escuta chamadas recebidas via Realtime + polling rapido (2s)
  useEffect(() => {
    if (!barbershopId) return
    const supabase = createClient()
    let mounted = true

    const applyCallRow = (row: WhatsappCall) => {
      if (!mounted) return
      // Se for a chamada ativa e foi encerrada pelo cliente
      if (activeCallRef.current && activeCallRef.current.call_id === row.call_id) {
        if (['ended', 'missed', 'rejected'].includes(row.status)) {
          cleanupWebRTC()
          setActiveCall(null)
        }
        return
      }
      // Se for a chamada tocando e o cliente desligou ou outro atendente atendeu
      if (ringingCallRef.current && ringingCallRef.current.call_id === row.call_id) {
        if (row.status !== 'ringing') {
          setRingingCall(null)
        }
        return
      }
      // Nova chamada tocando
      if (!activeCallRef.current && isRecentRingingCall(row)) {
        setCallError(null)
        setRingingCall(row)
      }
    }

    async function syncCalls() {
      const { data } = await supabase
        .from('whatsapp_calls')
        .select('*')
        .eq('barbershop_id', barbershopId)
        .in('status', ['ringing', 'accepted'])
        .order('created_at', { ascending: false })
        .limit(5)

      if (!mounted || !data) return
      const rows = data as WhatsappCall[]

      // Verifica se chamada ativa ainda existe como accepted
      if (activeCallRef.current) {
        const stillActive = rows.find(r => r.call_id === activeCallRef.current?.call_id && r.status === 'accepted')
        if (!stillActive) {
          cleanupWebRTC()
          setActiveCall(null)
        }
        return
      }

      const incoming = rows.find(isRecentRingingCall) || null
      if (incoming) {
        if (ringingCallRef.current?.call_id !== incoming.call_id) {
          setCallError(null)
          setRingingCall(incoming)
        }
      } else if (ringingCallRef.current) {
        setRingingCall(null)
      }
    }

    syncCalls()

    const channel = supabase
      .channel(`whatsapp-calls:${barbershopId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'whatsapp_calls',
          filter: `barbershop_id=eq.${barbershopId}`,
        },
        (payload) => {
          if (payload.new) applyCallRow(payload.new as WhatsappCall)
        },
      )
      .subscribe()

    const pollId = window.setInterval(() => {
      if (mounted && document.visibilityState === 'visible') syncCalls()
    }, 2000)

    return () => {
      mounted = false
      window.clearInterval(pollId)
      supabase.removeChannel(channel)
    }
  }, [barbershopId, cleanupWebRTC])

  async function getAccessToken() {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return session?.access_token || ''
  }

  async function handleAccept() {
    if (!ringingCall || busy) return
    if (!ringingCall.sdp_offer) {
      setCallError('Sinal SDP da chamada ausente.')
      return
    }
    setBusy(true)
    setCallError(null)
    stopRingtone()

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      })
      localStreamRef.current = stream

      const pc = new RTCPeerConnection({
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
        ],
      })
      pcRef.current = pc

      stream.getTracks().forEach(track => pc.addTrack(track, stream))

      pc.ontrack = (ev) => {
        if (remoteAudioRef.current && ev.streams[0]) {
          remoteAudioRef.current.srcObject = ev.streams[0]
          remoteAudioRef.current.play().catch(() => {})
        }
      }

      pc.onconnectionstatechange = () => {
        const st = pc.connectionState
        if (st === 'connected') {
          setConnState('connected')
        } else if (st === 'failed' || st === 'disconnected' || st === 'closed') {
          setConnState('failed')
        }
      }

      await pc.setRemoteDescription({ type: 'offer', sdp: ringingCall.sdp_offer })
      const answer = await pc.createAnswer()
      await pc.setLocalDescription(answer)
      await waitForIceGathering(pc, 2200)

      const finalSdp = pc.localDescription?.sdp || answer.sdp || ''
      const token = await getAccessToken()
      const res = await fetch('/api/calls/respond', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          call_id: ringingCall.call_id,
          action: 'accept',
          sdp_answer: finalSdp,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(data.error || 'Não foi possível atender a chamada.')
      }

      const accepted = { ...ringingCall, status: 'accepted' as const }
      setRingingCall(null)
      setActiveCall(accepted)
      setElapsedSec(0)
      timerIntervalRef.current = setInterval(() => setElapsedSec(s => s + 1), 1000)
    } catch (e) {
      cleanupWebRTC()
      setCallError(e instanceof Error ? e.message : 'Erro ao atender chamada.')
    } finally {
      setBusy(false)
    }
  }

  async function handleReject() {
    if (!ringingCall || busy) return
    setBusy(true)
    stopRingtone()
    const target = ringingCall
    setRingingCall(null)
    try {
      const token = await getAccessToken()
      await fetch('/api/calls/respond', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ call_id: target.call_id, action: 'reject' }),
      })
    } finally {
      setBusy(false)
    }
  }

  async function handleHangup() {
    if (!activeCall || busy) return
    setBusy(true)
    const target = activeCall
    cleanupWebRTC()
    setActiveCall(null)
    try {
      const token = await getAccessToken()
      await fetch('/api/calls/respond', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ call_id: target.call_id, action: 'terminate' }),
      })
    } finally {
      setBusy(false)
    }
  }

  function toggleMute() {
    if (!localStreamRef.current) return
    const nextMuted = !muted
    localStreamRef.current.getAudioTracks().forEach(t => { t.enabled = !nextMuted })
    setMuted(nextMuted)
  }

  return (
    <>
      <audio ref={remoteAudioRef} autoPlay playsInline style={{ display: 'none' }} />

      {/* Popup de chamada recebida (tocando) */}
      {ringingCall && !activeCall && (
        <div style={{
          position: 'fixed',
          top: 20,
          right: 20,
          zIndex: 120,
          width: 340,
          maxWidth: 'calc(100vw - 40px)',
          background: 'var(--dash-bg-card)',
          border: '2px solid #00e5a0',
          borderRadius: 16,
          padding: 18,
          boxShadow: '0 20px 50px rgba(0,0,0,0.45)',
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{
              width: 44,
              height: 44,
              borderRadius: '50%',
              background: 'rgba(0, 229, 160, 0.16)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}>
              <Phone style={{ width: 20, height: 20, color: '#00e5a0' }} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <p style={{ margin: 0, fontSize: 11.5, fontWeight: 600, color: '#00e5a0', textTransform: 'uppercase', letterSpacing: '.04em' }}>
                Chamada de voz recebida
              </p>
              <p style={{
                margin: '2px 0 0', fontSize: 15, fontWeight: 600, color: 'var(--dash-text)',
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
              }}>
                {ringingCall.caller_name || ringingCall.from_whatsapp}
              </p>
              <p style={{ margin: '1px 0 0', fontSize: 12, color: 'var(--dash-text-muted)' }}>
                {ringingCall.from_whatsapp}
              </p>
            </div>
          </div>

          {callError && (
            <p style={{
              margin: 0, fontSize: 12, color: '#ef4444',
              background: 'rgba(239,68,68,0.1)', padding: '6px 10px', borderRadius: 8,
            }}>
              {callError}
            </p>
          )}

          <div style={{ display: 'flex', gap: 10 }}>
            <button
              type="button"
              onClick={handleReject}
              disabled={busy}
              style={{
                flex: 1,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                padding: '10px 14px',
                borderRadius: 10,
                border: 'none',
                background: '#ef4444',
                color: '#fff',
                fontSize: 13.5,
                fontWeight: 600,
                cursor: busy ? 'wait' : 'pointer',
                fontFamily: 'inherit',
              }}
            >
              <PhoneOff style={{ width: 15, height: 15 }} /> Recusar
            </button>
            <button
              type="button"
              onClick={handleAccept}
              disabled={busy}
              style={{
                flex: 1,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                padding: '10px 14px',
                borderRadius: 10,
                border: 'none',
                background: '#00e5a0',
                color: '#000',
                fontSize: 13.5,
                fontWeight: 700,
                cursor: busy ? 'wait' : 'pointer',
                fontFamily: 'inherit',
              }}
            >
              <Phone style={{ width: 15, height: 15 }} /> {busy ? 'Conectando...' : 'Atender'}
            </button>
          </div>
        </div>
      )}

      {/* Barra flutuante de chamada em andamento */}
      {activeCall && (
        <div style={{
          position: 'fixed',
          top: 20,
          right: 20,
          zIndex: 120,
          width: 340,
          maxWidth: 'calc(100vw - 40px)',
          background: 'var(--dash-bg-card)',
          border: '1px solid #00e5a0',
          borderRadius: 16,
          padding: 16,
          boxShadow: '0 20px 50px rgba(0,0,0,0.45)',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{
              width: 38,
              height: 38,
              borderRadius: '50%',
              background: 'rgba(0, 229, 160, 0.16)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}>
              <Volume2 style={{ width: 18, height: 18, color: '#00e5a0' }} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <p style={{
                margin: 0, fontSize: 14, fontWeight: 600, color: 'var(--dash-text)',
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
              }}>
                {activeCall.caller_name || activeCall.from_whatsapp}
              </p>
              <p style={{ margin: '2px 0 0', fontSize: 12, color: '#00e5a0', fontWeight: 500 }}>
                {connState === 'connected'
                  ? `Em chamada · ${formatTimer(elapsedSec)}`
                  : connState === 'failed'
                    ? `Conexão instável · ${formatTimer(elapsedSec)}`
                    : `Conectando áudio... ${formatTimer(elapsedSec)}`}
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              onClick={toggleMute}
              style={{
                flex: 1,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                padding: '9px 10px',
                borderRadius: 9,
                border: '1px solid var(--dash-border)',
                background: muted ? 'rgba(251,191,36,0.14)' : 'var(--dash-bg-input)',
                color: muted ? '#fbbf24' : 'var(--dash-text)',
                fontSize: 12.5,
                fontWeight: 500,
                cursor: 'pointer',
                fontFamily: 'inherit',
              }}
            >
              {muted ? <><MicOff style={{ width: 14, height: 14 }} /> Mudo</> : <><Mic style={{ width: 14, height: 14 }} /> Mic ativo</>}
            </button>

            {activeCall.conversation_id && (
              <Link
                href={`/dashboard/conversas/${activeCall.conversation_id}`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 5,
                  padding: '9px 12px',
                  borderRadius: 9,
                  border: '1px solid var(--dash-border)',
                  background: 'var(--dash-bg-input)',
                  color: 'var(--dash-text)',
                  fontSize: 12.5,
                  fontWeight: 500,
                  textDecoration: 'none',
                }}
              >
                <MessageCircle style={{ width: 14, height: 14 }} /> Chat
              </Link>
            )}

            <button
              type="button"
              onClick={handleHangup}
              disabled={busy}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                padding: '9px 14px',
                borderRadius: 9,
                border: 'none',
                background: '#ef4444',
                color: '#fff',
                fontSize: 12.5,
                fontWeight: 600,
                cursor: busy ? 'wait' : 'pointer',
                fontFamily: 'inherit',
              }}
            >
              <PhoneOff style={{ width: 14, height: 14 }} /> Desligar
            </button>
          </div>
        </div>
      )}
    </>
  )
}
