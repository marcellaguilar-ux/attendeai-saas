'use client'
import { useState, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { Bot, User, Send, Paperclip, X, FileText, Image as ImageIcon } from 'lucide-react'
import { createClient } from '@/lib/supabase'

interface Props {
  conversationId: string
  initialMode: string
  clientName: string
}

export default function TakeoverPanel({ conversationId, initialMode, clientName }: Props) {
  const [mode, setMode] = useState(initialMode || 'bot')
  const [toggling, setToggling] = useState(false)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [caption, setCaption] = useState('')
  const [sendError, setSendError] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)
  const router = useRouter()

  const isHuman = mode === 'human'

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
    setToggling(false)
  }

  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    if (file.size > 16 * 1024 * 1024) {
      setSendError('Arquivo muito grande (máx. 16MB)')
      return
    }
    setSendError('')
    setSelectedFile(file)
    setCaption('')
  }

  function clearFile() {
    setSelectedFile(null)
    setCaption('')
    setSendError('')
    if (fileInputRef.current) fileInputRef.current.value = ''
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
      clearFile()
      setSending(false)
      router.refresh()
      return
    }

    if (!text.trim()) return
    setSending(true)
    const accessToken = await getAccessToken()
    const res = await fetch('/api/send-message', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${accessToken}` },
      body: JSON.stringify({ conversation_id: conversationId, text: text.trim() }),
    })
    const data = await res.json()
    if (!res.ok) {
      setSendError(data.error || 'Erro ao enviar mensagem')
      setSending(false)
      return
    }
    setText('')
    setSending(false)
    router.refresh()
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
          {/* File preview */}
          {selectedFile && (
            <div style={{
              padding: '10px 16px',
              borderBottom: '1px solid #1d2429',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
            }}>
              <div style={{
                width: 32, height: 32, borderRadius: 8,
                background: 'rgba(251,191,36,0.08)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                flexShrink: 0,
              }}>
                {selectedFile.type.startsWith('image/')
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
              accept=".pdf,.jpg,.jpeg,.png"
              onChange={handleFileSelect}
              style={{ display: 'none' }}
            />
            {selectedFile ? (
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
            ) : (
              <textarea
                value={text}
                onChange={e => setText(e.target.value)}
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
                disabled={sending}
                style={{
                  width: 36, height: 36, borderRadius: 10,
                  background: '#1d2429', border: 'none',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  cursor: sending ? 'default' : 'pointer',
                  flexShrink: 0,
                }}
              >
                <Paperclip style={{ width: 15, height: 15, color: '#6c7884' }} />
              </button>
              <button
                type="submit"
                disabled={sending || (!text.trim() && !selectedFile)}
                style={{
                  width: 36, height: 36, borderRadius: 10,
                  background: (text.trim() || selectedFile) && !sending ? '#fbbf24' : '#1d2429',
                  border: 'none',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  cursor: (text.trim() || selectedFile) && !sending ? 'pointer' : 'default',
                  transition: 'background .15s',
                  flexShrink: 0,
                }}
              >
                <Send style={{ width: 15, height: 15, color: (text.trim() || selectedFile) && !sending ? '#000' : '#3a444c' }} />
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  )
}
