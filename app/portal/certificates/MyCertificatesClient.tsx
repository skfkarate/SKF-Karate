'use client'

import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Award, Download, ExternalLink, Loader2, Printer, Share2, ShieldCheck } from 'lucide-react'

type Certificate = {
  enrollmentId: string
  certificateNumber: string
  status: string
  qualification: string | null
  programName: string
  examinationDate: string | null
  issueDate: string | null
  verifyUrl: string
  digitalDocument: 'available' | 'unavailable' | 'temporarily_unavailable'
  canViewDocument: boolean
}

const statusLabel: Record<string, string> = { issued: 'Valid', reissued: 'Reissued', revoked: 'Revoked', void: 'Void', superseded: 'Superseded', draft: 'Not issued' }

export default function MyCertificatesClient({ skfId, initialCertificate }: { skfId: string; initialCertificate?: string }) {
  const [items, setItems] = useState<Certificate[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<Certificate | null>(null)

  useEffect(() => {
    let active = true
    ;(async () => {
      try {
        const res = await fetch('/api/certificates/mine', { cache: 'no-store', credentials: 'include' })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(json?.error?.message || json?.error || 'Unable to load certificates.')
        if (!active) return
        const list = (json?.data?.certificates || json?.certificates || []) as Certificate[]
        setItems(list)
        const wanted = (initialCertificate || '').trim().toUpperCase()
        if (wanted) setSelected(list.find((c) => c.certificateNumber === wanted) || null)
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : 'Unable to load certificates.')
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => { active = false }
  }, [initialCertificate])

  const availableCount = useMemo(() => items.filter((i) => i.canViewDocument).length, [items])

  useEffect(() => {
    if (!selected) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSelected(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [selected])

  async function share(cert: Certificate) {
    const text = `SKF certificate verification: ${cert.certificateNumber}`
    try {
      if (navigator.share) await navigator.share({ title: 'SKF Certificate Verification', text, url: cert.verifyUrl })
      else { await navigator.clipboard.writeText(cert.verifyUrl); alert('Verification link copied.') }
    } catch { /* user cancelled */ }
  }

  return (
    <div style={{ padding: '24px 16px 96px', maxWidth: 1100, margin: '0 auto', color: '#f5f0e8' }}>
      <div style={{ marginBottom: 20 }}>
        <p style={{ color: '#c8b88a', fontSize: 12, letterSpacing: '.08em', textTransform: 'uppercase' }}>Student portal</p>
        <h1 style={{ fontSize: 32, margin: '6px 0' }}>My Certificates</h1>
        <p style={{ color: 'rgba(245,240,232,.72)', maxWidth: 720 }}>
          Your official SKF certification records. Verification links are public; certificate artwork is available only to you after sign-in.
        </p>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: 12, marginBottom: 20 }}>
        <div style={card}><div style={muted}>SKF ID</div><div style={stat}>{skfId}</div></div>
        <div style={card}><div style={muted}>Certificates</div><div style={stat}>{items.length}</div></div>
        <div style={card}><div style={muted}>Digital documents available</div><div style={stat}>{availableCount}</div></div>
      </div>

      {loading && <div style={card}><Loader2 className="spin" size={18} /> Loading certificates…</div>}
      {error && <div style={{ ...card, borderColor: '#7a2e2e' }}>{error}</div>}
      {!loading && !error && items.length === 0 && (
        <div style={card}>
          <Award size={22} />
          <h2 style={{ margin: '10px 0 6px', fontSize: 20 }}>No certificates yet</h2>
          <p style={muted}>Issued certificates linked to your SKF ID will appear here. If you recently passed an examination, your certificate may still be under review.</p>
        </div>
      )}

      <div style={{ display: 'grid', gap: 12 }}>
        {items.map((cert) => (
          <article key={cert.enrollmentId} style={card}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
              <div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <h2 style={{ margin: 0, fontSize: 20 }}>{cert.qualification || cert.programName}</h2>
                  <span style={pill(cert.status)}>{statusLabel[cert.status] || cert.status}</span>
                </div>
                <p style={{ margin: '6px 0', color: 'rgba(245,240,232,.72)' }}>{cert.programName}</p>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: 8, fontSize: 14 }}>
                  <div><span style={muted}>Registration no.</span><div>{cert.certificateNumber}</div></div>
                  <div><span style={muted}>Examination/conferral</span><div>{cert.examinationDate || '—'}</div></div>
                  <div><span style={muted}>Issue date</span><div>{cert.issueDate || '—'}</div></div>
                  <div><span style={muted}>Digital document</span><div>{cert.digitalDocument === 'available' ? 'Available' : cert.digitalDocument === 'temporarily_unavailable' ? 'Temporarily unavailable' : 'Not yet available'}</div></div>
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                {cert.canViewDocument ? (
                  <button style={primaryBtn} onClick={() => setSelected(cert)}><ShieldCheck size={16} /> View</button>
                ) : (
                  <span style={{ ...muted, alignSelf: 'center' }}>{cert.status === 'revoked' || cert.status === 'void' ? 'Document unavailable' : 'Awaiting approved document'}</span>
                )}
                <button style={secondaryBtn} onClick={() => share(cert)}><Share2 size={16} /> Share verification</button>
                <a style={secondaryBtn} href={cert.verifyUrl} target="_blank" rel="noreferrer"><ExternalLink size={16} /> Verify</a>
              </div>
            </div>
          </article>
        ))}
      </div>

      {selected && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Certificate ${selected.certificateNumber}`}
          style={{ position: 'fixed', inset: 0, background: '#05070a', zIndex: 100000, padding: 12, display: 'flex', flexDirection: 'column' }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 10 }}>
            <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              <div style={{ fontWeight: 700 }}>{selected.qualification || selected.programName}</div>
              <div style={muted}>{selected.certificateNumber}</div>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <a style={secondaryBtn} href={`/api/certificates/${selected.enrollmentId}/pdf`}><Download size={16} /> Download PDF</a>
              <button style={secondaryBtn} onClick={() => window.open(`/api/certificates/${selected.enrollmentId}/png`, '_blank')}><Printer size={16} /> Print / Full image</button>
              <button style={primaryBtn} onClick={() => setSelected(null)}>Close</button>
            </div>
          </div>
          <div style={{ flex: 1, minHeight: 0, background: '#111', borderRadius: 12, overflow: 'auto', display: 'flex', justifyContent: 'center', padding: 12 }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`/api/certificates/${selected.enrollmentId}/png`} alt={`Certificate ${selected.certificateNumber}`} style={{ maxWidth: '100%', height: 'auto', borderRadius: 4, background: '#fff' }} />
          </div>
        </div>,
        document.body
      )}
    </div>
  )
}

const card: React.CSSProperties = { background: 'rgba(255,255,255,.04)', border: '1px solid rgba(200,184,138,.18)', borderRadius: 16, padding: 16 }
const muted: React.CSSProperties = { color: 'rgba(245,240,232,.62)', fontSize: 13 }
const stat: React.CSSProperties = { fontSize: 22, fontWeight: 700, marginTop: 4 }
const primaryBtn: React.CSSProperties = { background: '#c8b88a', color: '#111', border: 'none', borderRadius: 10, padding: '10px 14px', minHeight: 44, fontWeight: 700, display: 'inline-flex', gap: 8, alignItems: 'center', justifyContent: 'center', cursor: 'pointer', textDecoration: 'none' }
const secondaryBtn: React.CSSProperties = { background: 'transparent', color: '#f5f0e8', border: '1px solid rgba(200,184,138,.28)', borderRadius: 10, padding: '10px 14px', minHeight: 44, fontWeight: 600, display: 'inline-flex', gap: 8, alignItems: 'center', justifyContent: 'center', cursor: 'pointer', textDecoration: 'none' }
function pill(status: string): React.CSSProperties {
  const bad = status === 'revoked' || status === 'void'
  const warn = status === 'draft' || status === 'superseded'
  return { fontSize: 12, padding: '4px 8px', borderRadius: 999, border: '1px solid rgba(255,255,255,.12)', background: bad ? 'rgba(160,50,50,.2)' : warn ? 'rgba(200,184,138,.12)' : 'rgba(60,140,90,.18)', color: '#f5f0e8' }
}
