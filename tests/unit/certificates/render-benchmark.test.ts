/**
 * Synthetic high-resolution rendering benchmark.
 *
 * Run explicitly:
 *   SKF_RENDER_BENCHMARK=1 npx vitest run tests/unit/certificates/render-benchmark.test.ts --reporter=verbose
 *
 * Synthetic artwork is never issued. These numbers are local evidence only and
 * do not constitute physical print, colour or QR scanner acceptance.
 */
import { describe, expect, it } from 'vitest'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import sharp from 'sharp'
import jsQR from 'jsqr'
import { create as createFont } from 'fontkit'
import { renderToBuffer } from '@react-pdf/renderer'

import { composeCertificate, freezeComposition } from '@/lib/certificates/composition'
import { CertificatePDF } from '@/lib/certificates/CertificatePDF'
import { markedCertificatePreview } from '@/lib/certificates/preview'
import type { Asset, TemplateVersion } from '@/lib/certificates/model'
import type { CertificateData } from '@/lib/certificates/CertificateRenderer'

const describeBenchmark = process.env.SKF_RENDER_BENCHMARK === '1' ? describe : describe.skip
const OUT = '/tmp/skf-certificate-benchmarks'

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const asset = (bytes: Buffer, ext: string): Asset => ({ path: `sha256/${sha256(bytes)}.${ext}`, sha256: sha256(bytes) })

async function artworkFor(width: number, height: number, highDetail = false) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="#fffaf1"/>
    <rect x="${width * 0.03}" y="${height * 0.04}" width="${width * 0.94}" height="${height * 0.92}" fill="none" stroke="#b08d57" stroke-width="${Math.max(2, width / 900)}"/>
    <rect x="${width * 0.05}" y="${height * 0.06}" width="${width * 0.9}" height="${height * 0.02}" fill="#1f2937"/>
    <text x="${width / 2}" y="${height * 0.15}" text-anchor="middle" font-family="sans-serif" font-size="${width / 28}" fill="#9a3412">SYNTHETIC RENDERING BENCHMARK — NOT ISSUED</text>
    <path d="M${width * 0.08} ${height * 0.62}H${width * 0.92}M${width * 0.08} ${height * 0.82}H${width * 0.92}" stroke="#d6c3a1" stroke-width="${Math.max(1, width / 1500)}"/>
  </svg>`
  if (highDetail) {
    // Dense scanned-paper texture plus borders: exercises poorly compressible masters.
    const pixels = Buffer.alloc(width * height * 3)
    let state = 137
    for (let i = 0; i < pixels.length; i++) { state = (Math.imul(state, 1664525) + 1013904223) | 0; pixels[i] = 208 + ((state >>> 24) % 48) }
    const overlay = await sharp(Buffer.from(svg)).removeAlpha().png().toBuffer()
    return sharp(pixels, { raw: { width, height, channels: 3 } }).composite([{ input: overlay, blend: 'multiply' }]).png().toBuffer()
  }
  return sharp(Buffer.from(svg)).png().toBuffer()
}

function snapshotFor(input: {
  template: TemplateVersion
  values: Record<string, string>
  issueDate: string
  artworkAsset: Asset
}) {
  return freezeComposition({
    templateVersionId: '00000000-0000-4000-8000-000000000002',
    template: input.template,
    fieldValues: input.values,
    issuer: 'Sports Karate-Do Fitness & Self Defence Association',
    qualification: input.values.belt_level,
    danGrade: null,
    examinationDate: '2026-01-01',
    issueDate: input.issueDate,
  }, async (ref) => ref.path === input.artworkAsset.path ? artwork : fontBytesFor(ref))
}

let artwork: Buffer
const fontCache = new Map<string, Buffer>()

function fontBytesFor(ref: Asset) {
  const bytes = fontCache.get(ref.path)
  if (!bytes) throw new Error(`Unknown font asset ${ref.path}`)
  return bytes
}

async function registerFont(path: string, face?: string) {
  const bytes = await readFile(path)
  const font = createFont(bytes, face)
  const assetRef = asset(bytes, path.endsWith('.ttc') ? 'ttc' : 'ttf')
  fontCache.set(assetRef.path, bytes)
  return { assetRef, font }
}

async function benchmarkScenario(name: string, opts: {
  highDetail?: boolean
  pixelWidth: number
  pixelHeight: number
  widthMm?: number
  heightMm?: number
  studentName: string
  beltLevel: string
  fontPath: string
  fontFace?: string
  certificateNumber?: string
  skfId?: string
  purpose?: 'official' | 'synthetic'
  writeBrowserFixture?: boolean
}) {
  const widthMm = opts.widthMm ?? 297
  const heightMm = opts.heightMm ?? 210
  const { assetRef, font } = await registerFont(opts.fontPath, opts.fontFace)
  artwork = await artworkFor(opts.pixelWidth, opts.pixelHeight, opts.highDetail)
  const artworkAsset = asset(artwork, 'png')

  const template: TemplateVersion = {
    familyId: '00000000-0000-4000-8000-000000000001',
    version: 1,
    purpose: opts.purpose ?? 'synthetic',
    rendererVersion: 'skf-outline-1',
    widthMm,
    heightMm,
    pixelWidth: opts.pixelWidth,
    pixelHeight: opts.pixelHeight,
    artwork: artworkAsset,
    fonts: [{
      id: 'benchmark-font',
      version: font.version,
      postscriptName: font.postscriptName,
      licence: 'SIL Open Font License / system benchmark font; synthetic use only',
      asset: assetRef,
    }],
    qualificationKeys: [opts.beltLevel],
    fields: [
      { id: 'student_name', x: 20, y: 70, width: 257, height: 24, fontId: 'benchmark-font', fontSizePt: 40, minFontSizePt: 12, align: 'center', color: '#111111', required: true },
      { id: 'belt_level', x: 20, y: 105, width: 257, height: 14, fontId: 'benchmark-font', fontSizePt: 26, minFontSizePt: 12, align: 'center', color: '#111111', required: true },
      { id: 'certificate_number', x: 20, y: 176, width: 180, height: 10, fontId: 'benchmark-font', fontSizePt: 16, minFontSizePt: 9, align: 'left', color: '#111111', required: true },
    ],
    qr: { x: 238, y: 158, size: 35 },
  }
  const values = {
    student_name: opts.studentName,
    belt_level: opts.beltLevel,
    certificate_number: opts.certificateNumber ?? 'SKF-C-999999',
    skf_id: opts.skfId ?? 'SKF00AA000',
    program_name: 'SYNTHETIC BENCHMARK EXAMINATION',
    examination_date: '2026-01-01',
    issue_date: '2026-01-02',
  }

  const baseMemory = process.memoryUsage()
  const coldStart = performance.now()
  const snapshot = await snapshotFor({ template, values, issueDate: '2026-01-02', artworkAsset })
  const png = await composeCertificate(snapshot, async (ref) => ref.path === artworkAsset.path ? artwork : fontBytesFor(ref))
  const renderMsCold = performance.now() - coldStart
  const afterCold = process.memoryUsage()

  // Three further renders expose whether libvips retains decoded masters or
  // intermediate buffers across repeated work. The limiter serialises these.
  const repeatMemory: Array<{ ms: number; rssMb: number; heapUsedMb: number }> = []
  let pngRepeat: Buffer = Buffer.alloc(0)
  for (let iteration = 0; iteration < 3; iteration += 1) {
    const repeatStart = performance.now()
    pngRepeat = await composeCertificate(snapshot, async (ref) => ref.path === artworkAsset.path ? artwork : fontBytesFor(ref))
    const memory = process.memoryUsage()
    repeatMemory.push({
      ms: Number((performance.now() - repeatStart).toFixed(1)),
      rssMb: Number((memory.rss / 1024 / 1024).toFixed(1)),
      heapUsedMb: Number((memory.heapUsed / 1024 / 1024).toFixed(1)),
    })
  }
  const afterRepeat = process.memoryUsage()
  const renderMsRepeat = repeatMemory[repeatMemory.length - 1].ms

  const preview = await markedCertificatePreview(png)
  const previewMeta = await sharp(preview).metadata()
  const pdfStart = performance.now()
  const certificateData: CertificateData = {
    enrollmentId: '00000000-0000-4000-8000-000000000003',
    skfId: values.skf_id,
    certificateNumber: values.certificate_number,
    certificateType: 'belt_exam',
    status: 'issued',
    issuedAt: '2026-01-02T00:00:00.000Z',
    studentName: values.student_name,
    programName: values.program_name,
    beltLevel: values.belt_level,
    completionDate: '2026-01-01',
    issuerName: snapshot.issuer,
    verifyUrl: snapshot.verifyUrl,
    composedImageUrl: '/api/certificates/example/png',
    widthMm,
    heightMm,
    pixelWidth: opts.pixelWidth,
    pixelHeight: opts.pixelHeight,
  }
  // Call the component directly so the return type stays the Document element
  // expected by renderToBuffer (createElement widens it to a generic element).
  const pdf = await renderToBuffer(CertificatePDF({ data: certificateData, png }))
  const pdfMs = performance.now() - pdfStart

  const ratio = opts.pixelWidth / widthMm
  const qrCrop = await sharp(png)
    .extract({
      left: Math.round(template.qr.x * ratio),
      top: Math.round(template.qr.y * ratio),
      width: Math.round(template.qr.size * ratio),
      height: Math.round(template.qr.size * ratio),
    })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  const decoded = jsQR(new Uint8ClampedArray(qrCrop.data), qrCrop.info.width, qrCrop.info.height)
  const mediaBox = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)/.exec(pdf.toString('latin1'))
  expect(mediaBox).not.toBeNull()
  expect(Number(mediaBox![1])).toBeCloseTo(widthMm * 72 / 25.4, 2)
  expect(Number(mediaBox![2])).toBeCloseTo(heightMm * 72 / 25.4, 2)
  const pdfWidthMatch = /\/Width\s+(\d+)/.exec(pdf.toString('latin1'))
  const pdfHeightMatch = /\/Height\s+(\d+)/.exec(pdf.toString('latin1'))

  const pngBytes = png.length
  const result = {
    scenario: name,
    pixelWidth: opts.pixelWidth,
    pixelHeight: opts.pixelHeight,
    widthMm,
    heightMm,
    effectiveDpi: Math.round((opts.pixelWidth / widthMm) * 25.4),
    renderMsCold: Number(renderMsCold.toFixed(1)),
    renderMsRepeat: Number(renderMsRepeat.toFixed(1)),
    pdfMs: Number(pdfMs.toFixed(1)),
    pngBytes,
    pngRepeatBytes: pngRepeat.length,
    previewPngBytes: preview.length,
    pdfBytes: pdf.length,
    rssBeforeMb: Number((baseMemory.rss / 1024 / 1024).toFixed(1)),
    rssAfterMb: Number((afterCold.rss / 1024 / 1024).toFixed(1)),
    heapUsedAfterMb: Number((afterCold.heapUsed / 1024 / 1024).toFixed(1)),
    rssAfterRepeatMb: Number((afterRepeat.rss / 1024 / 1024).toFixed(1)),
    heapUsedAfterRepeatMb: Number((afterRepeat.heapUsed / 1024 / 1024).toFixed(1)),
    repeatRetentionRssMb: Number(((afterRepeat.rss - afterCold.rss) / 1024 / 1024).toFixed(1)),
    repeatMemory,
    processPeakRssMb: Number((process.resourceUsage().maxRSS / 1024).toFixed(1)),
    repeatDeterministic: sha256(png) === sha256(pngRepeat),
    previewDimensions: `${previewMeta.width}x${previewMeta.height}`,
    qrDecoded: decoded?.data || null,
    qrMatches: decoded?.data === snapshot.verifyUrl,
    pdfImageWidth: pdfWidthMatch ? Number(pdfWidthMatch[1]) : null,
    pdfImageHeight: pdfHeightMatch ? Number(pdfHeightMatch[1]) : null,
  }

  await writeFile(`${OUT}/${name}.png`, png)
  await writeFile(`${OUT}/${name}.pdf`, pdf)

  if (opts.writeBrowserFixture) {
    // A local-only fixture for browser layout qualification. The artwork is
    // synthetic; nothing in this fixture is issued or published.
    const assets: Record<string, string> = {
      [artworkAsset.path]: artwork.toString('base64'),
      [assetRef.path]: (await readFile(opts.fontPath)).toString('base64'),
    }
    await writeFile(`${OUT}/browser-fixture.json`, JSON.stringify({
      syntheticOnly: true,
      snapshot,
      assets,
      display: {
        studentName: opts.studentName,
        beltLevel: opts.beltLevel,
        certificateNumber: values.certificate_number,
        skfId: values.skf_id,
        widthMm,
        heightMm,
        pixelWidth: opts.pixelWidth,
        pixelHeight: opts.pixelHeight,
      },
    }, null, 2))
  }

  return result
}

describeBenchmark('synthetic certificate rendering benchmark', () => {
  it('measures 300/510/600 DPI cold and repeat rendering, QR decode, long names and Japanese glyphs', async () => {
    await mkdir(OUT, { recursive: true })
    const results = []
    results.push(await benchmarkScenario('300dpi-latin', {
      pixelWidth: 3508, pixelHeight: 2480,
      studentName: 'SYNTHETIC ARJUN KUMAR',
      beltLevel: 'Shodan',
      fontPath: 'public/fonts/Montserrat-Regular.ttf',
    }))
    results.push(await benchmarkScenario('510dpi-long-name', {
      pixelWidth: 5964, pixelHeight: 4220,
      studentName: 'SYNTHETIC MAXIMILIANA ALEXANDRIA WATANABE-SMITH',
      beltLevel: 'Nidan',
      fontPath: 'public/fonts/Montserrat-Regular.ttf',
    }))
    results.push(await benchmarkScenario('600dpi-japanese', {
      pixelWidth: 7016, pixelHeight: 4960,
      studentName: '合成 テスト 山田太郎',
      beltLevel: '初段',
      fontPath: '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
      fontFace: 'NotoSansCJKjp-Regular',
    }))
    // Local browser qualification fixture only. Synthetic artwork is marked
    // official solely so the approved-version integrity path can be exercised;
    // it is never issued, published or written to a hosted database.
    results.push(await benchmarkScenario('browser-fixture-300dpi', {
      pixelWidth: 3508, pixelHeight: 2480,
      studentName: 'SYNTHETIC ARJUN RAGHAVENDRA',
      beltLevel: 'Shodan',
      fontPath: 'public/fonts/Montserrat-Regular.ttf',
      certificateNumber: 'SKF-C-010001',
      skfId: 'SKF26BR001',
      purpose: 'official',
      writeBrowserFixture: true,
    }))

    results.push(await benchmarkScenario('300dpi-high-detail', {
      pixelWidth: 3508, pixelHeight: 2480, highDetail: true,
      studentName: 'SYNTHETIC TEXTURED MASTER', beltLevel: 'Shodan',
      certificateNumber: 'SKF-D-999999', fontPath: 'public/fonts/Montserrat-Regular.ttf',
    }))
    expect(results.at(-1)!.pngBytes).toBeGreaterThan(4_500_000)
    expect(results.at(-1)!.pdfBytes).toBeGreaterThan(4_500_000)

    for (const result of results) {
      expect(result.qrMatches, `${result.scenario} QR`).toBe(true)
      expect(result.repeatDeterministic, `${result.scenario} deterministic repeat`).toBe(true)
      expect(result.previewDimensions).toBe(`${result.pixelWidth}x${result.pixelHeight}`)
      expect(result.pngBytes).toBeLessThan(60 * 1024 * 1024)
      expect(result.pdfBytes).toBeLessThan(60 * 1024 * 1024)
      if (result.pdfImageWidth) expect(result.pdfImageWidth).toBe(result.pixelWidth)
      if (result.pdfImageHeight) expect(result.pdfImageHeight).toBe(result.pixelHeight)
    }

    const report = {
      generatedAt: new Date().toISOString(),
      node: process.version,
      sharp: sharp.versions.sharp,
      vips: sharp.versions.vips,
      syntheticOnly: true,
      physicalPrintAcceptance: false,
      serverlessNote: 'Sizes/peak RSS are local observations. Confirm against the chosen hosting memory/tmp limits before release.',
      results,
    }
    await writeFile(`${OUT}/results.json`, JSON.stringify(report, null, 2))
    console.info(JSON.stringify(report, null, 2))
  }, 600_000)
})
