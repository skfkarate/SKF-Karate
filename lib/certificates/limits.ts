// Shared certificate limits. Keep this module free of server-only imports so
// template validation can also run close to the browser-facing schema.
export const MAX_TEMPLATE_PIXELS = 40_000_000
export const MAX_TEMPLATE_SIDE = 16_000

// The largest measured master (7016 × 4960) is 34.8 MP. A 40 MP ceiling keeps
// that artwork possible while rejecting inputs whose decoded RGBA buffer alone
// would be ~160 MB before libvips working memory.
export const MAX_RENDER_PIXELS_IN_FLIGHT = MAX_TEMPLATE_PIXELS
// The 600 DPI benchmark peaked at ~1.16 GB RSS. One render at a time fits a
// 2 GB Fluid instance; two are unsafe. Queueing is bounded and timed out.
export const MAX_RENDER_JOBS = 1
export const MAX_RENDER_QUEUE = 8
export const RENDER_WAIT_MS = 30_000

// Supabase Free caps a single object at 50 MB. Owners on a plan with a higher
// bucket limit can raise this with CERTIFICATE_MAX_ASSET_BYTES; the application
// value must never exceed the plan/bucket limit. The bucket is checked at
// upload time and a mismatch fails closed.
export const DEFAULT_MAX_ASSET_BYTES = 50 * 1024 * 1024
export const MAX_FONT_BYTES = 20 * 1024 * 1024
export const MAX_UPLOAD_BYTES = 500 * 1024 * 1024

// Vercel limits buffered function responses to 4.5 MB. Responses that are
// streamed are exempt. Keep generated QR/document payloads below this value
// unless the route deliberately streams the result.
export const MAX_HOSTED_BUFFERED_BYTES = 4_500_000

export function maxCertificateAssetBytes() {
  const configured = Number(process.env.CERTIFICATE_MAX_ASSET_BYTES)
  return Number.isFinite(configured) && configured > 0
    ? Math.min(Math.floor(configured), MAX_UPLOAD_BYTES)
    : DEFAULT_MAX_ASSET_BYTES
}

// Rendering is a separately qualified capability; QR reservation never uses it.
export function isCertificateRenderingEnabled() {
  return process.env.NODE_ENV !== 'production' || process.env.CERTIFICATE_RENDERING_ENABLED === 'true'
}
