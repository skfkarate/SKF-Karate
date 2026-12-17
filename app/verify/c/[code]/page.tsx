import Link from 'next/link'
import { verifyCertificate } from '@/lib/certificates/registry'
import { buildNoIndexMetadata } from '@/data/constants/seo'
import { buildPortalLoginUrl } from '@/lib/server/auth/portal-callback'
import { isPublicCertificateStatus, publicCertificateStatusLabel } from '@/lib/certificates/registration'
import './certificate-publishing.css'

export const metadata = buildNoIndexMetadata('/verify/c', 'SKF Certificate Registry verification')

type Props = { params: Promise<{ code: string }> }

function statusCopy(status: string, valid: boolean) {
  if (status === 'draft') return { title: 'Registered, not yet issued', tone: 'pending', body: 'This registration number exists in the SKF Certificate Registry, but the certificate has not been issued as an awarded qualification.' }
  if (status === 'revoked') return { title: 'Certificate revoked', tone: 'bad', body: 'This certificate was revoked by authorized SKF administration. Contact SKF administration for clarification.' }
  if (status === 'void') return { title: 'Certificate void', tone: 'bad', body: 'This certificate record was voided before valid issuance. It is not an awarded certificate.' }
  if (status === 'superseded') return { title: 'Certificate superseded / reissued', tone: 'warn', body: 'This certificate has been superseded by a replacement record. Use the latest official certificate reference provided by SKF administration.' }
  if (valid || isPublicCertificateStatus(status as never)) return { title: status === 'reissued' ? 'Valid reissued certificate' : 'Valid certificate', tone: 'good', body: 'This certificate is registered in the official SKF Certificate Registry.' }
  return { title: publicCertificateStatusLabel(status), tone: 'warn', body: 'This certificate record could not be confirmed as a valid issued certificate.' }
}

export default async function VerifyCertificatePage({ params }: Props) {
  const { code } = await params
  let certificate: Awaited<ReturnType<typeof verifyCertificate>> | null = null
  let unavailable = false
  try {
    certificate = await verifyCertificate(code)
  } catch {
    unavailable = true
  }

  if (unavailable) {
    return (
      <main className="cv-page">
        <div className="cv-card">
          <p className="cv-chip">SKF Certificate Registry</p>
          <h1>Verification temporarily unavailable</h1>
          <p>The certificate registry could not be checked right now. This does not mean the certificate is invalid. Please try again shortly.</p>
          <div className="cv-actions">
            <Link className="cv-btn cv-btn--secondary" href="/verify">Try another search</Link>
          </div>
        </div>
      </main>
    )
  }

  if (!certificate) {
    return (
      <main className="cv-page">
        <div className="cv-card">
          <p className="cv-chip">SKF Certificate Registry</p>
          <h1>Certificate not found</h1>
          <p>No certificate record matches this registration number or QR reference. Check the number carefully and try again.</p>
          <div className="cv-actions">
            <Link className="cv-btn cv-btn--secondary" href="/verify">Search certificate number</Link>
          </div>
        </div>
      </main>
    )
  }

  const copy = statusCopy(certificate.status, certificate.valid)
  const signInHref = buildPortalLoginUrl(`/portal/certificates?certificate=${encodeURIComponent(certificate.certificateNumber)}`)

  return (
    <main className="cv-page">
      <div className="cv-card">
        <p className="cv-chip">SKF Certificate Registry</p>
        <h1>{copy.title}</h1>
        <p>{copy.body}</p>

        <dl className="cv-details">
          <div><dt>Registration number</dt><dd>{certificate.certificateNumber}</dd></div>
          <div><dt>Status</dt><dd>{publicCertificateStatusLabel(certificate.status)}</dd></div>
          {certificate.recipientName && <div><dt>Recipient</dt><dd>{certificate.recipientName}</dd></div>}
          {certificate.qualification && <div><dt>Qualification</dt><dd>{certificate.qualification}</dd></div>}
          {certificate.issueDate && <div><dt>Issue date</dt><dd>{certificate.issueDate.slice(0, 10)}</dd></div>}
          <div><dt>Issuing association</dt><dd>{certificate.issuer}</dd></div>
        </dl>

        {certificate.valid && (
          <div className="cv-note">
            {certificate.digitalDocument === 'available' && <p>A digital certificate document is available for the authorized certificate owner after sign-in.</p>}
            {certificate.digitalDocument === 'temporarily_unavailable' && <p>The certificate is verified, but the digital document is temporarily unavailable. Please try again later or contact SKF administration.</p>}
            {certificate.digitalDocument === 'unavailable' && <p>The certificate is verified. A digital document is not yet available for this record.</p>}
          </div>
        )}

        <div className="cv-actions">
          {certificate.valid && certificate.digitalDocument === 'available' && (
            <Link className="cv-btn cv-btn--primary" href={signInHref}>Sign in to view certificate</Link>
          )}
          <Link className="cv-btn cv-btn--secondary" href="/verify">Verify another certificate</Link>
        </div>

        <p className="cv-footnote">This page confirms registry status only. Certificate artwork is shown only to the authorized owner or authorized SKF administration after sign-in.</p>
      </div>
    </main>
  )
}
