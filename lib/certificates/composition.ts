import { qrPrintGeometry } from './qr-package'
import { stableJson } from './stable'
import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { create as createFont, type Font } from 'fontkit'
import { templateVersionSchema, RENDERER_VERSION, type Asset, type TemplateVersion, type MeasuredField, type FrozenSnapshot } from './model'
import { MAX_TEMPLATE_PIXELS } from './limits'
import { qrPng, permanentCertificateUrl } from './qr'
import { readCertificateAsset } from './assets'
import { withCertificateRenderSlot } from './render-safety'
import { AppError } from '@/src/server/lib/errors'

// Update renderer identity when changing any composition behavior or dependency.
export const RENDER_DEPENDENCIES = { fontkit: '2.0.4', sharp: '0.35.5', qrcode: '1.5.4', reactPdf: '4.5.1', vips: sharp.versions.vips, rsvg: sharp.versions.rsvg || 'none' }
export type AssetReader = (asset: Asset) => Promise<Buffer>
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const fail = (message: string): never => { throw new AppError('LAYOUT_INVALID', message, 422) }
const mmPerPt = 25.4 / 72

function measureField(field: TemplateVersion['fields'][number], text: string, font: Font): MeasuredField {
  if (/\p{Cc}/u.test(text)) fail(`Control characters are not allowed: ${field.id}`)
  for (const char of text) if (!font.hasGlyphForCodePoint(char.codePointAt(0)!)) fail(`Missing glyph U+${char.codePointAt(0)!.toString(16)} in ${field.fontId}`)
  const run = font.layout(text)
  if (run.glyphs.some(g => g.id === 0)) fail(`Missing shaped glyph: ${field.id}`)
  let penX = 0, penY = 0, minX = 0, maxX = 0, minY = 0, maxY = 0
  run.glyphs.forEach((g, i) => {
    const p = run.positions[i], b = g.bbox
    if (Number.isFinite(b.minX)) {
      minX = Math.min(minX, penX + p.xOffset + b.minX)
      maxX = Math.max(maxX, penX + p.xOffset + b.maxX)
      minY = Math.min(minY, penY + p.yOffset + b.minY)
      maxY = Math.max(maxY, penY + p.yOffset + b.maxY)
    }
    penX += p.xAdvance; penY += p.yAdvance
  })
  maxX = Math.max(maxX, penX)
  const unitsWidth = maxX - minX, unitsHeight = maxY - minY
  const fontSizePt = Math.min(field.fontSizePt,
    unitsWidth ? field.width * font.unitsPerEm / unitsWidth / mmPerPt : field.fontSizePt,
    unitsHeight ? field.height * font.unitsPerEm / unitsHeight / mmPerPt : field.fontSizePt)
  if (fontSizePt + 0.001 < field.minFontSizePt) fail(`Text exceeds minimum readable size: ${field.id}`)
  const scale = fontSizePt * mmPerPt / font.unitsPerEm
  const width = unitsWidth * scale, height = unitsHeight * scale
  const x = field.x + (field.align === 'right' ? field.width - width : field.align === 'center' ? (field.width - width) / 2 : 0)
  const y = field.y + (field.height - height) / 2
  penX = 0; penY = 0
  const paths = run.glyphs.map((g, i) => {
    const p = run.positions[i]
    const tx = x + (penX + p.xOffset - minX) * scale
    const ty = y + (maxY - penY - p.yOffset) * scale
    const path = `<path fill="${field.color}" transform="translate(${tx} ${ty}) scale(${scale} ${-scale})" d="${g.path.toSVG()}"/>`
    penX += p.xAdvance; penY += p.yAdvance
    return path
  }).join('')
  return { id: field.id, fontSizePt, x, y, width, height, paths }
}

export async function measureComposition(templateInput: TemplateVersion, values: Record<string, string>, read: AssetReader = readCertificateAsset) {
  const template = templateVersionSchema.parse(templateInput)
  const fonts = new Map<string, Font>()
  for (const def of template.fonts) {
    const bytes = await read(def.asset)
    if (hash(bytes) !== def.asset.sha256) fail(`Font hash mismatch: ${def.id}`)
    const font = createFont(bytes, bytes.subarray(0, 4).toString('ascii') === 'ttcf' ? def.postscriptName : undefined)
    if (font.postscriptName !== def.postscriptName || font.version !== def.version) fail(`Font identity/version mismatch: ${def.id}`)
    fonts.set(def.id, font)
  }
  return { fields: template.fields.map(field => {
    const text = values[field.id] || ''
    if (field.required && !text.trim()) fail(`Missing value: ${field.id}`)
    return measureField(field, text, fonts.get(field.fontId)!)
  }) }
}

export async function composeCertificate(snapshot: FrozenSnapshot, read: AssetReader = readCertificateAsset): Promise<Buffer> {
  const template = templateVersionSchema.parse(snapshot.template)
  if (snapshot.rendererVersion !== RENDERER_VERSION || template.rendererVersion !== RENDERER_VERSION || stableJson(snapshot.dependencies) !== stableJson(RENDER_DEPENDENCIES)) fail('Historical renderer dependencies unavailable')
  if (snapshot.verifyUrl !== permanentCertificateUrl(snapshot.fieldValues.certificate_number)) fail('Permanent QR destination mismatch')
  return withCertificateRenderSlot(template.pixelWidth, template.pixelHeight, async () => {
    const layout = await measureComposition(template, snapshot.fieldValues, read)
    if (stableJson(layout) !== stableJson(snapshot.layout)) fail('Frozen layout differs from measured font layout')
    if (hash(stableJson({ template, layout, values: snapshot.fieldValues, verifyUrl: snapshot.verifyUrl })) !== snapshot.compositionHash) fail('Composition integrity check failed')
    const master = await read(template.artwork)
    if (hash(master) !== template.artwork.sha256) fail('Artwork hash mismatch')
    const metadata = await sharp(master, { limitInputPixels: MAX_TEMPLATE_PIXELS }).metadata()
    if (metadata.width !== template.pixelWidth || metadata.height !== template.pixelHeight) fail('Artwork pixel dimensions differ')
    const textSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${template.pixelWidth}" height="${template.pixelHeight}" viewBox="0 0 ${template.widthMm} ${template.heightMm}">${layout.fields.map(f => f.paths).join('')}</svg>`)
    qrPrintGeometry(snapshot.fieldValues.certificate_number, template.qr.size)
    const ratio = template.pixelWidth / template.widthMm
    const qr = await qrPng(snapshot.fieldValues.certificate_number, Math.round(template.qr.size * ratio))
    // Both PDF and browser preview use these exact pixels; no client text layout.
    return sharp(master, { limitInputPixels: MAX_TEMPLATE_PIXELS }).composite([
      { input: textSvg, left: 0, top: 0 },
      { input: qr, left: Math.round(template.qr.x * ratio), top: Math.round(template.qr.y * ratio) },
    ]).png().toBuffer()
  })
}

export async function freezeComposition(input: Omit<FrozenSnapshot, 'version' | 'rendererVersion' | 'dependencies' | 'layout' | 'compositionHash' | 'verifyUrl'>, read: AssetReader = readCertificateAsset): Promise<FrozenSnapshot> {
  const template = templateVersionSchema.parse(input.template)
  return withCertificateRenderSlot(template.pixelWidth, template.pixelHeight, async () => {
    const layout = await measureComposition(template, input.fieldValues, read)
    const verifyUrl = permanentCertificateUrl(input.fieldValues.certificate_number)
    return { ...input, template, version: 2, rendererVersion: RENDERER_VERSION, dependencies: RENDER_DEPENDENCIES, layout, verifyUrl,
      compositionHash: hash(stableJson({ template, layout, values: input.fieldValues, verifyUrl })) }
  })
}
