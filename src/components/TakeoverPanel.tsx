'use client'
import { useState, useRef, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { Bot, User, Send, Paperclip, X, FileText, Image as ImageIcon, Mic, Square } from 'lucide-react'
import { createClient } from '@/lib/supabase'

function pickRecorderFormat(): { mimeType: string; ext: string } {
  const candidates = [
    { mimeType: 'audio/ogg;codecs=opus', ext: 'ogg' },
    { mimeType: 'audio/mp4;codecs=mp4a.40.2', ext: 'm4a' },
    { mimeType: 'audio/mp4', ext: 'm4a' },
    { mimeType: 'audio/webm;codecs=opus', ext: 'webm' },
  ]
  if (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function') {
    for (const c of candidates) {
      if (MediaRecorder.isTypeSupported(c.mimeType)) return c
    }
  }
  return { mimeType: '', ext: 'ogg' }
}

function formatRecTime(sec: number) {
  const m = Math.floor(sec / 60).toString().padStart(2, '0')
  const s = (sec % 60).toString().padStart(2, '0')
  return `${m}:${s}`
}

export interface SentMessage {
  id: string
  conversation_id: string
  role: string
  content: string
  created_at: string
}

interface Props {
  conversationId: string
  initialMode: string
  clientName: string
  onMessageSent?: (msg: SentMessage) => void
  onModeChange?: (mode: string) => void
}

export default function TakeoverPanel({ conversationId, initialMode, clientName, onMessageSent, onModeChange }: Props) {
  const [mode, setMode] = useState(initialMode || 'bot')
  const [toggling, setToggling] = useState(false)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [audioPreviewUrl, setAudioPreviewUrl] = useState<string | null>(null)
  const [recording, setRecording] = useState(false)
  const [recordSeconds, setRecordSeconds] = useState(0)
  const [caption, setCaption] = useState('')
  const [sendError, setSendError] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const mediaStreamRef = useRef<MediaStream | null>(null)
  const recordTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const recordChunksRef = useRef<Blob[]>([])
  const router = useRouter()

  const isHuman = mode === 'human'
  const isSelectedAudio = !!selectedFile && (
    selectedFile.type.startsWith('audio/') || /\.(ogg|opus|mp3|m4a|aac|amr|webm)$/i.test(selectedFile.name)
  )

  useEffect(() => {
    setMode(initialMode || 'bot')
  }, [initialMode])

  useEffect(() => {
    return () => {
      if (recordTimerRef.current) clearInterval(recordTimerRef.current)
      mediaStreamRef.current?.getTracks().forEach(t => t.stop())
      if (audioPreviewUrl) URL.revokeObjectURL(audioPreviewUrl)
    }
  }, [audioPreviewUrl])

  async function getAccessToken() {
    const supabase = createClient()
    const { data: { session } } = await supabase.auth.getSession()
    return session?.access_token || ''
  }

  async function toggleMode() {
    const newMode = isHuman ? 'bot' : 'human'
    setToggling(true)
    await fetch('/api/takeover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversation_id: conversationId, mode: newMode }),
    })
    setMode(newMode)
    onModeChange?.(newMode)
    setToggling(false)
  }

  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    if (file.size > 16 * 1024 * 1024) {
      setSendError('Arquivo muito grande (máx. 16MB)')
      return
    }
    if (audioPreviewUrl) URL.revokeObjectURL(audioPreviewUrl)
    setAudioPreviewUrl(file.type.startsWith('audio/') ? URL.createObjectURL(file) : null)
    setSendError('')
    setSelectedFile(file)
    setCaption('')
  }

  function clearFile() {
    if (audioPreviewUrl) URL.revokeObjectURL(audioPreviewUrl)
    setAudioPreviewUrl(null)
    setSelectedFile(null)
    setCaption('')
    setSendError('')
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  async function startRecording() {
    if (recording || sending) return
    setSendError('')
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setSendError('Seu navegador não suporta gravação de áudio. Anexe um arquivo MP3/OGG/M4A.')
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      mediaStreamRef.current = stream
      const { mimeType, ext } = pickRecorderFormat()
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
      recordChunksRef.current = []

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recordChunksRef.current.push(ev.data)
      }
      recorder.onstop = () => {
        stream.getTracks().forEach(t => t.stop())
        mediaStreamRef.current = null
        if (recordTimerRef.current) {
          clearInterval(recordTimerRef.current)
          recordTimerRef.current = null
        }
        const chunks = recordChunksRef.current
        recordChunksRef.current = []
        if (chunks.length === 0) return
        const finalMime = (recorder.mimeType || mimeType || 'audio/ogg').split(';')[0].trim()
        const blob = new Blob(chunks, { type: finalMime })
        const file = new File([blob], `audio-${Date.now()}.${ext}`, { type: finalMime })
        if (audioPreviewUrl) URL.revokeObjectURL(audioPreviewUrl)
        setAudioPreviewUrl(URL.createObjectURL(blob))
        setSelectedFile(file)
        setCaption('')
      }

      mediaRecorderRef.current = recorder
      recorder.start()
      setRecording(true)
      setRecordSeconds(0)
      recordTimerRef.current = setInterval(() => setRecordSeconds(s => s + 1), 1000)
    } catch {
      setSendError('Permissão do microfone negada ou microfone indisponível.')
    }
  }

  function stopRecording(cancel = false) {
    if (!recording) return
    if (cancel) recordChunksRef.current = []
    setRecording(false)
    if (recordTimerRef.current) {
      clearInterval(recordTimerRef.current)
      recordTimerRef.current = null
    }
    const rec = mediaRecorderRef.current
    if (rec && rec.state !== 'inactive') {
      if (cancel) rec.onstop = () => {
        mediaStreamRef.current?.getTracks().forEach(t => t.stop())
        mediaStreamRef.current = null
      }
      rec.stop()
    } else {
      mediaStreamRef.current?.getTracks().forEach(t => t.stop())
      mediaStreamRef.current = null
    }
  }

  async function sendMessage(e: React.FormEvent) {
    e.preventDefault()
    if (sending) return
    setSendError('')

    if (selectedFile) {
      setSending(true)
      const formData = new FormData()
      formData.append('file', selectedFile)
      formData.append('conversation_id', conversationId)
      formData.append('save_message', 'true')
      if (caption.trim()) formData.append('caption', caption.trim())
      const accessToken = await getAccessToken()
      const res = await fetch('/api/send-file', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${accessToken}` },
        body: formData,
      })
      const data = await res.json()
      if (!res.ok) {
        setSendError(data.error || 'Erro ao enviar arquivo')
        setSending(false)
        return
      }
      if (data.message) {
        onMessageSent?.(data.message as SentMessage)
      }
      clearFile()
      setSending(false)
      if (!onMessageSent) router.refresh()
      return
    }

    if (!text.trim()) return
    setSending(true)
    const accessToken = await getAccessToken()
    const res = await fetch('/api/send-message', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${accessToken}` },
      body: JSON.stringify({ conversation_id: conversationId, text: text.trim(), save_message: true }),
    })
    const data = await res.json()
    if (!res.ok) {
      setSendError(data.error || 'Erro ao enviar mensagem')
      setSending(false)
      return
    }
    if (data.message) {
      onMessageSent?.(data.message as SentMessage)
    }
    setText('')
    setSending(false)
    if (!onMessageSent) router.refresh()
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Barra de modo */}
      <div style={{
        background: '#13181c',
        border: `1px solid ${isHuman ? 'rgba(251,191,36,0.3)' : '#1d2429'}`,
        borderRadius: 14,
        padding: '14px 20px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 16,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{
            width: 32,
            height: 32,
            borderRadius: '50%',
            background: isHuman ? 'rgba(251,191,36,0.12)' : 'rgba(0,229,160,0.12)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          }}>
            {isHuman
              ? <User style={{ width: 15, height: 15, color: '#fbbf24' }} />
              : <Bot style={{ width: 15, height: 15, color: '#00e5a0' }} />
            }
          </div>
          <div>
            <p style={{ color: '#e9eef3', fontSize: 13.5, fontWeight: 500, letterSpacing: '-0.01em' }}>
              {isHuman ? 'Atendimento humano ativo' : 'Atendimento automático pela Bia'}
            </p>
            <p style={{ color: '#6c7884', fontSize: 12, marginTop: 2 }}>
              {isHuman
                ? 'A Bia está pausada. Você está respondendo manualmente.'
                : 'A Bia responde automaticamente pelo WhatsApp.'}
            </p>
          </div>
        </div>
        <button
          onClick={toggleMode}
          disabled={toggling}
          style={{
            padding: '8px 16px',
            borderRadius: 8,
            border: `1px solid ${isHuman ? 'rgba(251,191,36,0.35)' : 'rgba(0,229,160,0.3)'}`,
            background: isHuman ? 'rgba(251,191,36,0.08)' : 'rgba(0,229,160,0.08)',
            color: isHuman ? '#fbbf24' : '#00e5a0',
            fontSize: 12.5,
            fontWeight: 500,
            cursor: toggling ? 'wait' : 'pointer',
            letterSpacing: '-0.01em',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
        >
          {toggling ? '...' : isHuman ? '↩ Devolver para Bia' : '✋ Assumir atendimento'}
        </button>
      </div>

      {/* Caixa de resposta — apenas no modo humano */}
      {isHuman && (
        <form onSubmit={sendMessage} style={{
          background: '#13181c',
          border: '1px solid rgba(251,191,36,0.2)',
          borderRadius: 14,
          overflow: 'hidden',
        }}>
          <div style={{
            padding: '10px 16px',
            borderBottom: '1px solid #1d2429',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
          }}>
            <User style={{ width: 12, height: 12, color: '#fbbf24' }} />
            <span style={{ color: '#fbbf24', fontSize: 12, fontWeight: 500 }}>
              Respondendo como atendente → {clientName}
            </span>
          </div>
          {/* Recording banner */}
          {recording && (
            <div style={{
              padding: '12px 16px',
              borderBottom: '1px solid #1d2429',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              background: 'rgba(239, 68, 68, 0.08)',
            }}>
              <span style={{
                width: 10, height: 10, borderRadius: '50%', background: '#ef4444', flexShrink: 0,
              }} />
              <span style={{ color: '#e9eef3', fontSize: 13, fontWeight: 500, flex: 1 }}>
                Gravando áudio... {formatRecTime(recordSeconds)}
              </span>
              <button
                type="button"
                onClick={() => stopRecording(true)}
                style={{
                  background: 'transparent', border: '1px solid rgba(255,255,255,0.15)',
                  borderRadius: 6, padding: '4px 10px', cursor: 'pointer',
                  color: '#9ca3af', fontSize: 12, fontFamily: 'inherit',
                }}
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => stopRecording(false)}
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 5,
                  background: '#ef4444', border: 'none',
                  borderRadius: 6, padding: '5px 10px', cursor: 'pointer',
                  color: '#fff', fontSize: 12, fontWeight: 600, fontFamily: 'inherit',
                }}
              >
                <Square style={{ width: 11, height: 11 }} /> Parar
              </button>
            </div>
          )}

          {/* File preview */}
          {selectedFile && !recording && (
            <div style={{
              padding: '10px 16px',
              borderBottom: '1px solid #1d2429',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <div style={{
                  width: 32, height: 32, borderRadius: 8,
                  background: 'rgba(251,191,36,0.08)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  flexShrink: 0,
                }}>
                  {isSelectedAudio
                    ? <Mic style={{ width: 14, height: 14, color: '#fbbf24' }} />
                    : selectedFile.type.startsWith('image/')
                      ? <ImageIcon style={{ width: 14, height: 14, color: '#fbbf24' }} />
                      : <FileText style={{ width: 14, height: 14, color: '#fbbf24' }} />
                  }
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <p style={{ color: '#e9eef3', fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {selectedFile.name}
                  </p>
                  <p style={{ color: '#6c7884', fontSize: 11 }}>
                    {(selectedFile.size / 1024).toFixed(0)}KB
                  </p>
                </div>
                <button type="button" onClick={clearFile} style={{
                  background: 'none', border: 'none', cursor: 'pointer',
                  color: '#6c7884', padding: 4, flexShrink: 0,
                }}>
                  <X style={{ width: 14, height: 14 }} />
                </button>
              </div>
              {isSelectedAudio && audioPreviewUrl && (
                <audio controls src={audioPreviewUrl} style={{ width: '100%', height: 34 }} />
              )}
            </div>
          )}

          {/* Error message */}
          {sendError && (
            <div style={{ padding: '8px 16px', color: '#ef4444', fontSize: 12 }}>
              {sendError}
            </div>
          )}

          <div style={{ display: 'flex' }}>
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,.jpg,.jpeg,.png,.mp3,.ogg,.m4a,.aac"
              onChange={handleFileSelect}
              style={{ display: 'none' }}
            />
            {selectedFile ? (
              isSelectedAudio ? (
                <div style={{
                  flex: 1,
                  padding: '14px 16px',
                  color: '#6c7884',
                  fontSize: 13,
                  display: 'flex',
                  alignItems: 'center',
                }}>
                  Áudio pronto para envio — clique no botão enviar →
                </div>
              ) : (
                <input
                  value={caption}
                  onChange={e => setCaption(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      sendMessage(e as unknown as React.FormEvent)
                    }
                  }}
                  placeholder="Legenda do arquivo (opcional)..."
                  style={{
                    flex: 1,
                    background: 'transparent',
                    border: 'none',
                    outline: 'none',
                    padding: '14px 16px',
                    color: '#e9eef3',
                    fontSize: 13.5,
                    fontFamily: 'inherit',
                    letterSpacing: '-0.01em',
                  }}
                />
              )
            ) : (
              <textarea
                value={text}
                onChange={e => setText(e.target.value)}
                disabled={recording}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    sendMessage(e as unknown as React.FormEvent)
                  }
                }}
                placeholder="Digite sua mensagem... (Enter para enviar, Shift+Enter para nova linha)"
                rows={3}
                style={{
                  flex: 1,
                  background: 'transparent',
                  border: 'none',
                  outline: 'none',
                  padding: '14px 16px',
                  color: '#e9eef3',
                  fontSize: 13.5,
                  resize: 'none',
                  fontFamily: 'inherit',
                  letterSpacing: '-0.01em',
                  lineHeight: 1.5,
                }}
              />
            )}
            <div style={{ display: 'flex', alignItems: 'flex-end', padding: '0 12px 12px', gap: 8 }}>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={sending || recording}
                title="Anexar imagem, PDF ou áudio"
                style={{
                  width: 36, height: 36, borderRadius: 10,
                  background: '#1d2429', border: 'none',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  cursor: sending || recording ? 'default' : 'pointer',
                  flexShrink: 0,
                }}
              >
                <Paperclip style={{ width: 15, height: 15, color: '#6c7884' }} />
              </button>
              <button
                type="button"
                onClick={() => recording ? stopRecording(false) : startRecording()}
                disabled={sending}
                title={recording ? 'Parar gravação' : 'Gravar áudio'}
                style={{
                  width: 36, height: 36, borderRadius: 10,
                  background: recording ? '#ef4444' : '#1d2429', border: 'none',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  cursor: sending ? 'default' : 'pointer',
                  flexShrink: 0,
                }}
              >
                {recording
                  ? <Square style={{ width: 13, height: 13, color: '#fff' }} />
                  : <Mic style={{ width: 15, height: 15, color: '#6c7884' }} />
                }
              </button>
              <button
                type="submit"
                disabled={sending || recording || (!text.trim() && !selectedFile)}
                style={{
                  width: 36, height: 36, borderRadius: 10,
                  background: (text.trim() || selectedFile) && !sending && !recording ? '#fbbf24' : '#1d2429',
                  border: 'none',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  cursor: (text.trim() || selectedFile) && !sending && !recording ? 'pointer' : 'default',
                  transition: 'background .15s',
                  flexShrink: 0,
                }}
              >
                <Send style={{ width: 15, height: 15, color: (text.trim() || selectedFile) && !sending && !recording ? '#000' : '#3a444c' }} />
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  )
}
