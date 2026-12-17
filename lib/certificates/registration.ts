export const CERTIFICATE_NUMBER_PREFIX = 'SKF-C' // Historical/default display only; allocation is database-owned.
export type CertificateCategory = 'C' | 'D'
export const CERTIFICATE_RESERVED_SERIAL_MAX = 10000
export const CERTIFICATE_FIRST_DIGITAL_SERIAL = CERTIFICATE_RESERVED_SERIAL_MAX + 1
export const CERTIFICATE_NUMBER_PATTERN = /^SKF-[CD]-[0-9]{6,}$/i
export const VERIFICATION_CODE_PATTERN = /^[a-f0-9]{32}$/i
export const PENDING_CERTIFICATE_NUMBER = 'SKF-C-PENDING'

export const PUBLIC_CERTIFICATE_STATUSES = ['issued', 'reissued'] as const
export type PublicCertificateStatus = (typeof PUBLIC_CERTIFICATE_STATUSES)[number]
export type CertificateStatus = 'draft' | PublicCertificateStatus | 'void' | 'revoked' | 'superseded'

export function formatCertificateNumber(serial: number | string, category: CertificateCategory = 'C') {
  const parsed = Number(serial)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || !['C', 'D'].includes(category)) return PENDING_CERTIFICATE_NUMBER
  return `SKF-${category}-${Math.trunc(parsed).toString().padStart(6, '0')}`
}

export function normalizeCertificateNumber(value: unknown) {
  const certificateNumber = String(value || '').trim().toUpperCase()
  return parseCertificateRegistration(certificateNumber)?.number || null
}

export function isCertificateNumber(value: unknown) {
  return Boolean(normalizeCertificateNumber(value))
}

export function normalizeVerificationCode(value: unknown) {
  const verificationCode = String(value || '').trim().toLowerCase()
  return VERIFICATION_CODE_PATTERN.test(verificationCode) ? verificationCode : null
}

export function isVerificationCode(value: unknown) {
  return Boolean(normalizeVerificationCode(value))
}

/** Display/lookup parser only. The database determines allocation category and serial. */
export function parseCertificateRegistration(value: unknown) {
  const number = String(value || '').trim().toUpperCase()
  if (!CERTIFICATE_NUMBER_PATTERN.test(number)) return null
  const serial = Number(number.slice(6))
  if (!Number.isSafeInteger(serial) || serial <= CERTIFICATE_RESERVED_SERIAL_MAX) return null
  if (number.slice(6) !== String(serial).padStart(6, '0')) return null
  return { number, category: number[4] as CertificateCategory, serial }
}

export function certificateSerialFromNumber(value: unknown) {
  return parseCertificateRegistration(value)?.serial ?? null
}

export function isPublicCertificateStatus(status: unknown): status is PublicCertificateStatus {
  return PUBLIC_CERTIFICATE_STATUSES.includes(status as PublicCertificateStatus)
}

export function publicCertificateStatusLabel(status: unknown) {
  if (status === 'superseded') return 'SUPERSEDED'
  if (status === 'reissued') return 'REISSUED'
  if (status === 'revoked') return 'REVOKED'
  if (status === 'void') return 'VOID'
  if (status === 'issued') return 'VALID'
  return 'PENDING'
}

export function certificateVerifyPath(lookup: string) {
  return `/verify/c/${encodeURIComponent(lookup)}`
}
