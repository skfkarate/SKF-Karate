import QRCode from 'qrcode'
import { normalizeCertificateNumber } from './registration'
export const QR_OPTIONS = { margin: 4, errorCorrectionLevel: 'H' as const, color: { dark: '#000000ff', light: '#ffffffff' } }
export function permanentCertificateUrl(number: string) {
  const normalized = normalizeCertificateNumber(number)
  if (!normalized) throw new Error('INVALID_CERTIFICATE_NUMBER')
  return `https://www.skfkarate.org/verify/c/${normalized}`
}
export function qrPng(number: string, width = 1600) {
  const url = permanentCertificateUrl(number)
  const modules = QRCode.create(url, QR_OPTIONS).modules.size + QR_OPTIONS.margin * 2
  // Integer pixels per module: avoid raster interpolation at arbitrary widths.
  const scale = Math.max(1, Math.floor(width / modules))
  return QRCode.toBuffer(url, { ...QR_OPTIONS, scale, type: 'png' })
}
export function qrSvg(number: string, width = 1600) {
  return QRCode.toString(permanentCertificateUrl(number), { ...QR_OPTIONS, width, type: 'svg' })
}
