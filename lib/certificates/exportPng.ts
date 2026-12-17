import type { CertificateData } from './CertificateRenderer'
export async function renderCertificateToCanvas(data: CertificateData): Promise<HTMLCanvasElement> {
  // Fetch the authorized composed output. Never fetch a reusable blank master.
  const response = await fetch(data.composedImageUrl, { credentials: 'same-origin', cache: 'no-store' })
  if (!response.ok) throw new Error('Certificate preview is unavailable or access was denied.')
  const url = URL.createObjectURL(await response.blob())
  try {
    const img = new Image()
    await new Promise<void>((resolve, reject) => { img.onload = () => resolve(); img.onerror = reject; img.src = url })
    const canvas = document.createElement('canvas')
    canvas.width = data.pixelWidth; canvas.height = data.pixelHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas unavailable')
    ctx.drawImage(img, 0, 0)
    return canvas
  } finally { URL.revokeObjectURL(url) }
}
export async function downloadCertificatePng(data: CertificateData, studentName: string) {
  const canvas = await renderCertificateToCanvas(data)
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('PNG unavailable')), 'image/png'))
  const url = URL.createObjectURL(blob), link = document.createElement('a')
  link.href = url; link.download = `${data.certificateNumber}_${studentName.replace(/[^\p{L}\p{N}_-]/gu, '_')}.png`
  link.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
