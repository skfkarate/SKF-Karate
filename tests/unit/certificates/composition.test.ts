import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { renderToBuffer } from '@react-pdf/renderer'
import { create } from 'fontkit'
import jsQR from 'jsqr'
import { syntheticComposition } from '../../certificates/synthetic'
import { composeCertificate, freezeComposition, measureComposition } from '@/lib/certificates/composition'
import { CertificatePDF, mmToPoints } from '@/lib/certificates/CertificatePDF'
import type { CertificateData } from '@/lib/certificates/CertificateRenderer'
import { templateVersionSchema } from '@/lib/certificates/model'
import { explicitDanGrade } from '@/lib/certificates/issuance'

async function fixture() {
  const f = await syntheticComposition()
  const snapshot = await freezeComposition({ templateVersionId: '00000000-0000-4000-8000-000000000002', template: f.template, fieldValues: f.values, issuer: 'SYNTHETIC', qualification: 'Shodan', danGrade: 'Shodan', examinationDate: '2000-01-01', issueDate: '2000-01-02' }, f.read)
  return { ...f, snapshot }
}
describe('canonical physical composition', () => {
  it('renders reproducibly, matches visual baseline, embeds decoded permanent QR and sizes PDF in points', async () => {
    const f = await fixture(), png = await composeCertificate(f.snapshot, f.read)
    expect((await composeCertificate(f.snapshot, f.read)).equals(png)).toBe(true)
    const reverseKeys = (value: unknown): unknown => Array.isArray(value) ? value.map(reverseKeys) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([k,v])=>[k,reverseKeys(v)])) : value
    expect((await composeCertificate(reverseKeys(f.snapshot) as typeof f.snapshot, f.read)).equals(png)).toBe(true)
    const baseline = 'tests/certificates/fixtures/synthetic-landscape.png'
    await mkdir('tests/certificates/fixtures', { recursive: true })
    if (process.env.UPDATE_CERTIFICATE_BASELINE === '1') await writeFile(baseline, png)
    const expected = await readFile(baseline)
    const actualPixels = await sharp(png).raw().toBuffer(), expectedPixels = await sharp(expected).raw().toBuffer()
    expect(actualPixels.equals(expectedPixels)).toBe(true)
    const { data: rgba, info } = await sharp(png).resize({ width: 1400 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    expect(jsQR(new Uint8ClampedArray(rgba), info.width, info.height)?.data).toBe('https://www.skfkarate.org/verify/c/SKF-C-999999')
    const pdf = await renderToBuffer(CertificatePDF({ data: { certificateNumber: f.values.certificate_number, widthMm:297, heightMm:210 } as CertificateData, png }))
    const mediaBox = pdf.toString('latin1').match(/\/MediaBox\s*\[0 0 ([\d.]+) ([\d.]+)\]/)
    expect(Number(mediaBox?.[1])).toBeCloseTo(mmToPoints(297), 3)
    expect(Number(mediaBox?.[2])).toBeCloseTo(mmToPoints(210), 3)
    await mkdir('/tmp/skf-certificate-evidence', { recursive: true })
    await writeFile('/tmp/skf-certificate-evidence/synthetic-snapshot.json', JSON.stringify(f.snapshot))
    await writeFile('/tmp/skf-certificate-evidence/synthetic-landscape.png', png)
    await writeFile('/tmp/skf-certificate-evidence/synthetic-landscape.pdf', pdf)
  }, 30000)
  it('fits long names uniformly and rejects unreadable overflow', async () => {
    const f = await fixture()
    const layout = await measureComposition(f.template, { ...f.values, student_name: 'SYNTHETIC Alexandros Maximilian Chandrashekaran Rajalakshmi' }, f.read)
    expect(layout.fields[0].fontSizePt).toBeLessThan(42)
    expect(layout.fields[0].fontSizePt).toBeGreaterThanOrEqual(14)
    expect(layout.fields[0].width).toBeLessThanOrEqual(257.001)
    await expect(measureComposition(f.template, { ...f.values, student_name: 'LongName'.repeat(60) }, f.read)).rejects.toThrow(/minimum readable/)
  })
  it('rejects missing glyphs, changed font versions, missing artwork and changed layout', async () => {
    const f = await fixture()
    await expect(measureComposition(f.template, { ...f.values, student_name: '山田太郎' }, f.read)).rejects.toThrow(/Missing glyph/)
    await expect(composeCertificate({ ...f.snapshot, layout: { fields: [] } }, f.read)).rejects.toThrow(/Frozen layout/)
    const changed = structuredClone(f.template); changed.fonts[0].version = 'incorrect'
    await expect(measureComposition(changed, f.values, f.read)).rejects.toThrow(/identity\/version/)
    f.assets.delete(f.template.artwork.path)
    await expect(composeCertificate(f.snapshot, f.read)).rejects.toThrow(/ASSET_MISSING/)
  })
  it('renders Japanese using an explicitly identified Japanese font', async () => {
    const f = await fixture()
    const file = process.env.SKF_TEST_JAPANESE_FONT || '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'
    const bytes = await readFile(file), font = create(bytes, 'NotoSansCJKjp-Regular'), asset = f.asset(bytes, 'ttc')
    f.assets.set(asset.path, bytes)
    f.template.fonts[0] = { id: 'montserrat', version: font.version, postscriptName: font.postscriptName, licence: 'SIL OFL 1.1; system Noto CJK for local qualification only', asset }
    const values = { ...f.values, student_name: 'SYNTHETIC 山田太郎 空手道' }
    const snapshot = await freezeComposition({ ...f.snapshot, template: f.template, fieldValues: values }, f.read)
    const png = await composeCertificate(snapshot, f.read)
    await writeFile('/tmp/skf-certificate-evidence/synthetic-japanese.png', png)
    expect(snapshot.layout.fields[0].paths.length).toBeGreaterThan(1000)
  }, 30000)
  it('validates portrait sizes, QR and field bounds and rejects overlaps', async () => {
    const f = await fixture(), bad = structuredClone(f.template)
    bad.qr = { x:20, y:65, size:35 }
    expect(templateVersionSchema.safeParse(bad).success).toBe(false)
    bad.qr.x = 290; expect(templateVersionSchema.safeParse(bad).success).toBe(false)
    const portrait = { ...f.template, widthMm:210, heightMm:297, pixelWidth:2480, pixelHeight:3508, fields: f.template.fields.map(field=>({...field,width:170})), qr:{x:150,y:230,size:35} }
    expect(templateVersionSchema.safeParse(portrait).success).toBe(true)
  })
  it('never infers Dan from a generic label', () => {
    expect(explicitDanGrade('black')).toBeNull(); expect(explicitDanGrade('Black Belt')).toBeNull()
    expect(explicitDanGrade('Shodan')).toBe('Shodan'); expect(explicitDanGrade('Nidan')).toBe('Nidan'); expect(explicitDanGrade('3rd Dan')).toBe('3rd Dan')
  })
})
