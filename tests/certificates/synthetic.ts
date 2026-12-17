import { readFile } from 'node:fs/promises'
import sharp from 'sharp'
import { create } from 'fontkit'
import { sha256 } from '@/lib/certificates/assets'
import type { Asset, TemplateVersion } from '@/lib/certificates/model'
export async function syntheticComposition() {
  const master = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="3508" height="2480"><rect width="100%" height="100%" fill="#fff8ed"/><rect x="60" y="60" width="3388" height="2360" fill="none" stroke="#9ca3af" stroke-width="3"/><text x="1754" y="300" text-anchor="middle" font-family="sans-serif" font-size="60">SYNTHETIC LAYOUT TEST — NOT OFFICIAL</text><path d="M200 600H3300M200 1600H3300" stroke="#ddd"/></svg>')).png().toBuffer()
  const fontBytes = await readFile('public/fonts/Montserrat-Regular.ttf'), font = create(fontBytes)
  const asset = (bytes: Buffer, ext: string): Asset => ({ path: `sha256/${sha256(bytes)}.${ext}`, sha256: sha256(bytes) })
  const artwork = asset(master, 'png'), fontAsset = asset(fontBytes, 'ttf')
  const assets = new Map([[artwork.path, master], [fontAsset.path, fontBytes]])
  const template: TemplateVersion = {
    familyId: '00000000-0000-4000-8000-000000000001', version: 1, purpose: 'synthetic', rendererVersion: 'skf-outline-1',
    widthMm: 297, heightMm: 210, pixelWidth: 3508, pixelHeight: 2480,
    artwork, fonts: [{ id: 'montserrat', version: font.version, postscriptName: font.postscriptName, licence: 'SIL Open Font License; existing project font', asset: fontAsset }],
    qualificationKeys: ['Shodan'],
    fields: [
      { id: 'student_name', x: 20, y: 65, width: 257, height: 20, fontId: 'montserrat', fontSizePt: 42, minFontSizePt: 14, align: 'center', color: '#111111', required: true },
      { id: 'belt_level', x: 20, y: 100, width: 257, height: 12, fontId: 'montserrat', fontSizePt: 26, minFontSizePt: 16, align: 'center', color: '#111111', required: true },
      { id: 'certificate_number', x: 20, y: 175, width: 180, height: 10, fontId: 'montserrat', fontSizePt: 18, minFontSizePt: 12, align: 'left', color: '#111111', required: true },
    ], qr: { x: 235, y: 155, size: 35 },
  }
  const values = { student_name: 'SYNTHETIC — José Élodie Müller', belt_level: 'Shodan', skf_id: 'SYNTHETIC-ONLY', certificate_number: 'SKF-C-999999', program_name: 'SYNTHETIC EXAM', examination_date: '2000-01-01', issue_date: '2000-01-02' }
  const read = async (ref: Asset) => { const bytes = assets.get(ref.path); if (!bytes) throw new Error('SYNTHETIC_ASSET_MISSING'); return bytes }
  return { template, values, assets, read, asset }
}
