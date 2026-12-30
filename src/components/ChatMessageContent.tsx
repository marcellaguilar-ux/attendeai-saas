'use client'
import { useState } from 'react'
import { FileText, ExternalLink, Eye, EyeOff, X, Mic } from 'lucide-react'

type MediaItem = {
  mimeType: string
  fileName: string
  url: string
}

const MEDIA_REGEX = /\[MEDIA:([^|\]]+)\|([^|\]]+)\|(https?:\/\/[^\]]+)\]/g

export function parseMessageMedia(content: string): { media: MediaItem[]; text: string } {
  const media: MediaItem[] = []
  const text = (content || '')
    .replace(MEDIA_REGEX, (_match, mimeType: string, fileName: string, url: string) => {
      media.push({
        mimeType: mimeType.trim().toLowerCase(),
        fileName: fileName.trim(),
        url: url.trim(),
      })
      return ''
    })
    .replace(/^\n+|\n+$/g, '')
    .trim()

  return { media, text }
}

export default function ChatMessageContent({ content }: { content: string }) {
  const { media, text } = parseMessageMedia(content)
  const [lightboxUrl, setLightboxUrl] = useState<{ url: string; fileName: string } | null>(null)
  const [openPdfUrl, setOpenPdfUrl] = useState<string | null>(null)

  if (media.length === 0) {
    return <>{content}</>
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {media.map((item, idx) => {
        const isImage = item.mimeType.startsWith('image/')
        const isAudio = item.mimeType.startsWith('audio/') || /\.(ogg|opus|mp3|m4a|aac|wav|webm)$/i.test(item.fileName)
        const isPdf = item.mimeType === 'application/pdf' || item.fileName.toLowerCase().endsWith('.pdf')

        if (isAudio) {
          return (
            <div
              key={`${item.url}-${idx}`}
              style={{
                border: '1px solid var(--dash-border)',
                borderRadius: 10,
                background: 'var(--dash-bg-card)',
                padding: '10px 12px',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                minWidth: 240,
                maxWidth: 340,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <div style={{
                  width: 28,
                  height: 28,
                  borderRadius: '50%',
                  background: 'rgba(0, 229, 160, 0.12)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}>
                  <Mic style={{ width: 13, height: 13, color: 'var(--dash-accent)' }} />
                </div>
                <span style={{
                  flex: 1,
                  fontSize: 12.5,
                  fontWeight: 500,
                  color: 'var(--dash-text)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}>
                  {item.fileName}
                </span>
                <a
                  href={item.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Abrir ou baixar áudio"
                  style={{ color: 'var(--dash-text-muted)', display: 'flex', alignItems: 'center' }}
                >
                  <ExternalLink style={{ width: 12, height: 12 }} />
                </a>
              </div>
              <audio
                controls
                preload="metadata"
                src={item.url}
                style={{ width: '100%', height: 34 }}
              />
            </div>
          )
        }

        if (isImage) {
          return (
            <div key={`${item.url}-${idx}`} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <button
                type="button"
                onClick={() => setLightboxUrl({ url: item.url, fileName: item.fileName })}
                title="Clique para ampliar"
                style={{
                  padding: 0,
                  border: '1px solid var(--dash-border)',
                  borderRadius: 10,
                  overflow: 'hidden',
                  background: 'transparent',
                  cursor: 'zoom-in',
                  display: 'block',
                  maxWidth: 280,
                }}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={item.url}
                  alt={item.fileName}
                  loading="lazy"
                  style={{
                    display: 'block',
                    width: '100%',
                    maxHeight: 320,
                    objectFit: 'cover',
                  }}
                />
              </button>
              <a
                href={item.url}
                target="_blank"
                rel="noopener noreferrer"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  fontSize: 11.5,
                  color: 'var(--dash-text-muted)',
                  textDecoration: 'none',
                }}
              >
                <ExternalLink style={{ width: 11, height: 11 }} /> {item.fileName}
              </a>
            </div>
          )
        }

        if (isPdf) {
          const isOpen = openPdfUrl === item.url
          return (
            <div
              key={`${item.url}-${idx}`}
              style={{
                border: '1px solid var(--dash-border)',
                borderRadius: 10,
                background: 'var(--dash-bg-card)',
                overflow: 'hidden',
                minWidth: 240,
                maxWidth: 460,
              }}
            >
              <div style={{
                padding: '10px 12px',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
              }}>
                <div style={{
                  width: 34,
                  height: 34,
                  borderRadius: 8,
                  background: 'rgba(239, 68, 68, 0.12)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}>
                  <FileText style={{ width: 16, height: 16, color: '#ef4444' }} />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <p style={{
                    margin: 0,
                    fontSize: 13,
                    fontWeight: 500,
                    color: 'var(--dash-text)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}>
                    {item.fileName}
                  </p>
                  <p style={{ margin: '2px 0 0', fontSize: 11, color: 'var(--dash-text-muted)' }}>
                    Documento PDF
                  </p>
                </div>
              </div>
              <div style={{
                padding: '8px 12px',
                borderTop: '1px solid var(--dash-border)',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
              }}>
                <button
                  type="button"
                  onClick={() => setOpenPdfUrl(isOpen ? null : item.url)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '5px 10px',
                    borderRadius: 6,
                    border: '1px solid var(--dash-border)',
                    background: 'transparent',
                    color: 'var(--dash-text)',
                    fontSize: 12,
                    cursor: 'pointer',
                    fontFamily: 'inherit',
                  }}
                >
                  {isOpen ? <><EyeOff style={{ width: 12, height: 12 }} /> Ocultar PDF</> : <><Eye style={{ width: 12, height: 12 }} /> Visualizar PDF</>}
                </button>
                <a
                  href={item.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '5px 10px',
                    borderRadius: 6,
                    border: '1px solid var(--dash-border)',
                    color: 'var(--dash-accent)',
                    fontSize: 12,
                    textDecoration: 'none',
                  }}
                >
                  <ExternalLink style={{ width: 12, height: 12 }} /> Abrir
                </a>
              </div>
              {isOpen && (
                <div style={{ borderTop: '1px solid var(--dash-border)', background: '#fff' }}>
                  <iframe
                    src={item.url}
                    title={item.fileName}
                    style={{ width: '100%', height: 420, border: 'none', display: 'block' }}
                  />
                </div>
              )}
            </div>
          )
        }

        return (
          <a
            key={`${item.url}-${idx}`}
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              color: 'var(--dash-accent)',
              fontSize: 13,
              textDecoration: 'underline',
            }}
          >
            <FileText style={{ width: 14, height: 14 }} /> {item.fileName}
          </a>
        )
      })}

      {text && <div style={{ whiteSpace: 'pre-wrap' }}>{text}</div>}

      {lightboxUrl && (
        <div
          onClick={() => setLightboxUrl(null)}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            background: 'rgba(0, 0, 0, 0.82)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
            gap: 12,
          }}
        >
          <button
            type="button"
            onClick={() => setLightboxUrl(null)}
            aria-label="Fechar imagem"
            style={{
              position: 'fixed',
              top: 20,
              right: 20,
              width: 38,
              height: 38,
              borderRadius: '50%',
              border: '1px solid rgba(255,255,255,0.2)',
              background: 'rgba(0,0,0,0.6)',
              color: '#fff',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            <X style={{ width: 18, height: 18 }} />
          </button>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={lightboxUrl.url}
            alt={lightboxUrl.fileName}
            onClick={e => e.stopPropagation()}
            style={{
              maxWidth: '92vw',
              maxHeight: '84vh',
              borderRadius: 10,
              objectFit: 'contain',
              boxShadow: '0 20px 60px rgba(0,0,0,0.5)',
            }}
          />
          <a
            href={lightboxUrl.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={e => e.stopPropagation()}
            style={{
              color: '#e5e7eb',
              fontSize: 13,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              textDecoration: 'none',
            }}
          >
            <ExternalLink style={{ width: 14, height: 14 }} /> Abrir original ({lightboxUrl.fileName})
          </a>
        </div>
      )}
    </div>
  )
}
