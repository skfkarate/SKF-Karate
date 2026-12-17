import sharp from 'sharp'
export async function markedCertificatePreview(png: Buffer) {
  const { width, height } = await sharp(png).metadata()
  const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect x="0" y="${height! * 0.43}" width="100%" height="${height! * 0.14}" fill="#ffffff" opacity="0.8"/><text x="50%" y="51%" text-anchor="middle" font-family="sans-serif" font-size="${width! * 0.04}" fill="#991b1b">DRAFT PREVIEW — NOT ISSUED</text></svg>`)
  return sharp(png).composite([{ input: overlay }]).png().toBuffer()
}
