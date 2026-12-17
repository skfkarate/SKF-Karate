import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { create as createFont } from 'fontkit'
import { supabaseAdmin } from '@/lib/server/supabase'
import { ExternalServiceError, ValidationError } from '@/src/server/lib/errors'
import { withCertificateRenderSlot } from './render-safety'
import { assetSchema, type Asset } from './model'
import {
  MAX_FONT_BYTES,
  MAX_TEMPLATE_PIXELS,
  MAX_TEMPLATE_SIDE,
  MAX_UPLOAD_BYTES,
  maxCertificateAssetBytes,
} from './limits'

export const privateBucket = () => process.env.CERTIFICATE_PRIVATE_BUCKET || 'certificate-masters'
export const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

export async function assertPrivateCertificateBucket() {
  const { data, error } = await supabaseAdmin.storage.getBucket(privateBucket())
  if (error || !data || data.public !== false) throw new ExternalServiceError('Private certificate storage is unavailable.')
  // Supabase enforces the bucket limit before the server can validate bytes.
  // Fail closed rather than advertising an upload the bucket will truncate.
  const bucketLimit = typeof data.file_size_limit === 'number' ? data.file_size_limit : null
  if (bucketLimit !== null && maxCertificateAssetBytes() > bucketLimit) {
    throw new ExternalServiceError('Certificate asset limit exceeds the private bucket file size limit.')
  }
}

export async function readCertificateAsset(asset: Asset): Promise<Buffer> {
  assetSchema.parse(asset)
  await assertPrivateCertificateBucket()
  const { data, error } = await supabaseAdmin.storage.from(privateBucket()).download(asset.path)
  if (error || !data) throw new ExternalServiceError('Certificate asset is unavailable.')
  if (data.size > MAX_UPLOAD_BYTES) throw new ValidationError(undefined, 'Asset exceeds the certificate storage limit.')
  const bytes = Buffer.from(await data.arrayBuffer())
  if (sha256(bytes) !== asset.sha256) throw new ExternalServiceError('Certificate asset integrity check failed.')
  return bytes
}

// Only call from authenticated template administration. Preserve uploaded bytes;
// content addressing plus upsert:false prevents silent artwork replacement.
export async function storeCertificateMaster(bytes: Buffer): Promise<{ asset: Asset; pixelWidth: number; pixelHeight: number; contentType: string }> {
  if (bytes.length === 0) throw new ValidationError(undefined, 'Artwork is empty.')
  if (bytes.length > maxCertificateAssetBytes()) throw new ValidationError(undefined, `Artwork exceeds the ${(maxCertificateAssetBytes() / 1024 / 1024).toFixed(0)}MB certificate limit.`)
  let meta
  try {
    meta = await sharp(bytes, { limitInputPixels: MAX_TEMPLATE_PIXELS }).metadata()
  } catch {
    throw new ValidationError(undefined, 'Use a correctly oriented single-page PNG, JPEG or TIFF master within the render pixel limit.')
  }
  if (!['png', 'jpeg', 'tiff'].includes(meta.format || '') || !meta.width || !meta.height || (meta.pages || 1) > 1 || (meta.orientation && meta.orientation !== 1)) {
    throw new ValidationError(undefined, 'Use a correctly oriented single-page PNG, JPEG or TIFF master.')
  }
  if (meta.width > MAX_TEMPLATE_SIDE || meta.height > MAX_TEMPLATE_SIDE || meta.width * meta.height > MAX_TEMPLATE_PIXELS) {
    throw new ValidationError(undefined, `Artwork must be at most ${MAX_TEMPLATE_SIDE}px per side and ${MAX_TEMPLATE_PIXELS.toLocaleString('en-US')} pixels.`)
  }
  // Decode the entire input, not just its header, without changing original bytes.
  try {
    await withCertificateRenderSlot(meta.width, meta.height, () => sharp(bytes, { limitInputPixels: MAX_TEMPLATE_PIXELS, failOn: 'warning' }).stats())
  } catch (error) {
    if ((error as { code?: string }).code?.startsWith('RENDER_')) throw error
    throw new ValidationError(undefined, 'Artwork pixels could not be decoded completely.')
  }
  const hash = sha256(bytes), ext = meta.format === 'jpeg' ? 'jpg' : meta.format!
  const asset = { path: `sha256/${hash}.${ext}`, sha256: hash }
  await assertPrivateCertificateBucket()
  const { error } = await supabaseAdmin.storage.from(privateBucket()).upload(asset.path, bytes, { upsert: false, contentType: `image/${meta.format}` })
  if (error) {
    // Shared immutable assets may already exist. Verify before reusing.
    const existing = await readCertificateAsset(asset)
    if (!existing.equals(bytes)) throw new ExternalServiceError()
  }
  return { asset, pixelWidth: meta.width, pixelHeight: meta.height, contentType: `image/${meta.format}` }
}

// Fonts are master assets too. They are content-addressed, stored privately,
// and never served from a public URL. A collection (.ttc) needs an explicit
// PostScript face name so the rendered identity is unambiguous.
export async function storeCertificateFont(bytes: Buffer, requestedPostscriptName?: string) {
  if (bytes.length === 0) throw new ValidationError(undefined, 'Font is empty.')
  if (bytes.length > MAX_FONT_BYTES) throw new ValidationError(undefined, 'Font exceeds 20MB.')
  const header = bytes.subarray(0, 4).toString('ascii')
  const isCollection = header === 'ttcf'
  const postscriptName = String(requestedPostscriptName || '').trim()
  let font
  try {
    font = createFont(bytes, isCollection ? postscriptName || undefined : undefined)
  } catch {
    throw new ValidationError(undefined, 'Use a valid TrueType/OpenType font or a named TrueType collection face.')
  }
  if (!font || !font.postscriptName || !font.version) throw new ValidationError(undefined, 'Font identity could not be read.')
  if (postscriptName && font.postscriptName !== postscriptName) throw new ValidationError(undefined, 'Requested font face does not match the uploaded collection.')
  const extension = isCollection ? 'ttc' : header === 'OTTO' ? 'otf' : 'ttf'
  const hash = sha256(bytes)
  const asset: Asset = { path: `sha256/${hash}.${extension}`, sha256: hash }
  await assertPrivateCertificateBucket()
  const { error } = await supabaseAdmin.storage.from(privateBucket()).upload(asset.path, bytes, {
    upsert: false,
    contentType: extension === 'ttc' ? 'font/collection' : extension === 'otf' ? 'font/otf' : 'font/ttf',
  })
  if (error) {
    const existing = await readCertificateAsset(asset)
    if (!existing.equals(bytes)) throw new ExternalServiceError()
  }
  return {
    asset,
    postscriptName: font.postscriptName,
    version: font.version,
    familyName: font.familyName || font.postscriptName,
  }
}

export async function deleteCertificateStaging(path: string) {
  if (!/^staging\/[a-f0-9]{48}$/.test(path)) return false
  const { error } = await supabaseAdmin.storage.from(privateBucket()).remove([path])
  return !error
}

let lastStagingCleanup = 0
export async function cleanupCertificateStaging(maxAgeMs = 24 * 60 * 60 * 1000) {
  if (Date.now() - lastStagingCleanup < 60 * 60 * 1000) return 0
  lastStagingCleanup = Date.now()
  const { data, error } = await supabaseAdmin.storage.from(privateBucket()).list('staging', {
    limit: 100,
    sortBy: { column: 'created_at', order: 'asc' },
  })
  if (error || !data) return 0
  const cutoff = Date.now() - maxAgeMs
  const stale = data
    .filter((object) => /^[a-f0-9]{48}$/.test(object.name) && object.created_at && Date.parse(object.created_at) < cutoff)
    .map((object) => `staging/${object.name}`)
  if (stale.length === 0) return 0
  const { error: removeError } = await supabaseAdmin.storage.from(privateBucket()).remove(stale)
  return removeError ? 0 : stale.length
}
