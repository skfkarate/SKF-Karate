import sharp from 'sharp'

/**
 * Category-specific image normalization for uploads.
 *
 * The original uploaded bytes are processed in memory and only the normalized
 * derivative is stored. Certificate masters are deliberately excluded: those
 * must be preserved byte-for-byte by the private certificate asset pipeline.
 */
export type ImageCategory =
  | 'profile-photo'
  | 'gallery'
  | 'practice'
  | 'timetable'
  | 'payment-proof'

type Preset = {
  maxDimension: number
  quality: number
  format: 'webp' | 'jpeg'
  fit: 'inside' | 'cover'
}

const PRESETS: Record<ImageCategory, Preset> = {
  // Portrait-friendly, but not a print master. 1600px covers retina profile
  // cards without retaining multi-megabyte phone originals.
  'profile-photo': { maxDimension: 1600, quality: 84, format: 'webp', fit: 'inside' },
  gallery: { maxDimension: 2400, quality: 82, format: 'webp', fit: 'inside' },
  practice: { maxDimension: 2000, quality: 82, format: 'webp', fit: 'inside' },
  // Timetables contain small text; use a higher quality ceiling.
  timetable: { maxDimension: 2600, quality: 90, format: 'webp', fit: 'inside' },
  // Payment proofs are evidential. Preserve more detail and use JPEG so the
  // existing proof reader and MIME expectations stay compatible.
  'payment-proof': { maxDimension: 2400, quality: 90, format: 'jpeg', fit: 'inside' },
}

export type OptimizedImage = {
  buffer: Buffer
  extension: 'webp' | 'jpg'
  contentType: 'image/webp' | 'image/jpeg'
  width: number
  height: number
  originalBytes: number
}

export async function optimizeImage(
  input: Buffer,
  category: ImageCategory
): Promise<OptimizedImage> {
  const preset = PRESETS[category]
  const pipeline = sharp(input, { failOn: 'none' })
    .rotate()
    .resize({
      width: preset.maxDimension,
      height: preset.maxDimension,
      fit: preset.fit,
      withoutEnlargement: true,
    })

  const output = preset.format === 'webp'
    ? pipeline.webp({ quality: preset.quality, effort: 4 })
    : pipeline.jpeg({ quality: preset.quality, mozjpeg: true })

  const { data, info } = await output.toBuffer({ resolveWithObject: true })
  return {
    buffer: data,
    extension: preset.format === 'webp' ? 'webp' : 'jpg',
    contentType: preset.format === 'webp' ? 'image/webp' : 'image/jpeg',
    width: info.width,
    height: info.height,
    originalBytes: input.length,
  }
}
