import { z } from 'zod'

import { MAX_TEMPLATE_PIXELS } from './limits'

export const RENDERER_VERSION = 'skf-outline-1' as const
export const A4 = { portrait: { widthMm: 210, heightMm: 297 }, landscape: { widthMm: 297, heightMm: 210 } }
export const assetSchema = z.object({
  path: z.string().regex(/^sha256\/[a-f0-9]{64}\.(png|jpg|tiff|ttf|otf|ttc)$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict().refine(v => v.path.split('/')[1].split('.')[0] === v.sha256, 'Content address must match hash')
export const fontSchema = z.object({
  id: z.string().min(1).max(80), version: z.string().min(1).max(160),
  postscriptName: z.string().min(1).max(160), licence: z.string().min(1).max(500), asset: assetSchema,
}).strict()
const box = { x: z.number().min(0), y: z.number().min(0), width: z.number().positive(), height: z.number().positive() }
export const templateVersionSchema = z.object({
  familyId: z.string().uuid(), version: z.number().int().positive(),
  purpose: z.enum(['official', 'synthetic']), rendererVersion: z.literal(RENDERER_VERSION),
  widthMm: z.number().min(50).max(1000), heightMm: z.number().min(50).max(1000),
  pixelWidth: z.number().int().min(200).max(16000), pixelHeight: z.number().int().min(200).max(16000),
  artwork: assetSchema, fonts: z.array(fontSchema).min(1).max(12),
  qualificationKeys: z.array(z.string().trim().min(1).max(120)).min(1).max(60),
  fields: z.array(z.object({
    id: z.string().regex(/^[a-z_][a-z0-9_]*$/), ...box,
    fontId: z.string(), fontSizePt: z.number().min(8).max(120),
    minFontSizePt: z.number().min(8).max(120), align: z.enum(['left', 'center', 'right']),
    color: z.string().regex(/^#[a-fA-F0-9]{6}$/), required: z.boolean().default(true),
  }).strict()).min(1).max(40),
  qr: z.object({ x: z.number().min(0), y: z.number().min(0), size: z.number().min(15).max(100) }).strict(),
}).strict().superRefine((v, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message })
  if (v.pixelWidth * v.pixelHeight > MAX_TEMPLATE_PIXELS) issue(`Artwork exceeds the ${MAX_TEMPLATE_PIXELS.toLocaleString('en-US')} pixel render limit`)
  if (new Set(v.fonts.map(f => f.id)).size !== v.fonts.length || new Set(v.fields.map(f => f.id)).size !== v.fields.length) issue('Duplicate font or field identity')
  if (Math.abs(v.pixelWidth / v.pixelHeight - v.widthMm / v.heightMm) > 0.01) issue('Artwork and physical aspect ratio differ')
  if (Math.min(v.pixelWidth / v.widthMm, v.pixelHeight / v.heightMm) * 25.4 < 150) issue('At least 150 DPI required; use 300 DPI or more for print qualification')
  const boxes = [...v.fields, { id: 'qr', x: v.qr.x, y: v.qr.y, width: v.qr.size, height: v.qr.size }]
  for (const b of boxes) {
    if (b.x + b.width > v.widthMm || b.y + b.height > v.heightMm) issue(`Clipped field: ${b.id}`)
  }
  for (const field of v.fields) {
    if (!v.fonts.some(f => f.id === field.fontId)) issue(`Missing font: ${field.fontId}`)
    if (field.minFontSizePt > field.fontSizePt) issue(`Minimum font exceeds requested size: ${field.id}`)
  }
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const a = boxes[i], b = boxes[j]
    if (a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y) issue(`Overlapping fields: ${a.id}, ${b.id}`)
  }
})
export type Asset = z.infer<typeof assetSchema>
export type TemplateVersion = z.infer<typeof templateVersionSchema>
export type FrozenSnapshot = {
  version: 2; templateVersionId: string; template: TemplateVersion
  rendererVersion: typeof RENDERER_VERSION; dependencies: Record<string, string>
  fieldValues: Record<string, string>; verifyUrl: string
  issuer: string; qualification: string; danGrade: string | null
  examinationDate: string; issueDate: string
  layout: { fields: MeasuredField[] }; compositionHash: string
}
export type MeasuredField = { id: string; fontSizePt: number; x: number; y: number; width: number; height: number; paths: string }
