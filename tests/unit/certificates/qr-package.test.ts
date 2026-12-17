import { describe,it,expect } from 'vitest'
import { unzipSync,strFromU8 } from 'fflate'
import sharp from 'sharp'
import jsQR from 'jsqr'
import { createQrPrintPackage,qrPrintGeometry } from '@/lib/certificates/qr-package'
import { qrPng,qrSvg } from '@/lib/certificates/qr'
describe('internal QR printing package',()=>{
 it('matches SVG/PNG/manifest/proof and actually decodes each QR',async()=>{
   const items=[{certificateNumber:'SKF-C-999991',printReference:'SYNTHETIC-ONE',status:'draft'},{certificateNumber:'SKF-D-999992',printReference:'SYNTHETIC-TWO',status:'draft'}]
   const result=await createQrPrintPackage(items,35),files=unzipSync(result.zip)
   const manifest=JSON.parse(strFromU8(files['manifest.json']))
   expect(manifest.certificates).toHaveLength(2)
   expect(strFromU8(files['print-proof.html'])).toContain('width:35mm')
   expect(strFromU8(files['manifest.json'])).not.toMatch(/qualification|verification_code|phone|parent|enrollment/)
   for(const item of manifest.certificates){
     const {data,info}=await sharp(files[item.png]).ensureAlpha().raw().toBuffer({resolveWithObject:true})
     expect(jsQR(new Uint8ClampedArray(data),info.width,info.height)?.data).toBe(item.verifyUrl)
     expect(Buffer.from(files[item.png]).equals(await qrPng(item.certificateNumber))).toBe(true)
     expect(strFromU8(files[item.svg])).toBe(await qrSvg(item.certificateNumber))
     const svgRaster=await sharp(Buffer.from(files[item.svg])).ensureAlpha().raw().toBuffer({resolveWithObject:true})
     expect(jsQR(new Uint8ClampedArray(svgRaster.data),svgRaster.info.width,svgRaster.info.height)?.data).toBe(item.verifyUrl)
     expect(info.width % (item.modules + 8)).toBe(0)
     expect(files['manifest.csv']).toBeDefined()
     expect(item.quietZoneModules).toBe(4)
     expect(item.moduleMm).toBeGreaterThanOrEqual(0.4)
   }
 },15000)
 it('rejects duplicates and physically undersized QRs',async()=>{
   const item={certificateNumber:'SKF-C-999991',printReference:'SYNTHETIC',status:'draft'}
   await expect(createQrPrintPackage([item,item])).rejects.toThrow(/distinct/)
   expect(()=>qrPrintGeometry(item.certificateNumber,10)).toThrow(/too small/)
 })
 it('keeps the 200-certificate worst case below the buffered hosting response limit without base64 duplication',async()=>{
   const items=Array.from({length:200},(_,i)=>({certificateNumber:`SKF-C-${String(200001+i)}`,printReference:`SYNTHETIC-${String(i+1).padStart(3,'0')}`,status:'draft'}))
   const result=await createQrPrintPackage(items)
   expect(result.zip.byteLength).toBeLessThan(4_500_000)
   const files=unzipSync(result.zip)
   const proof=strFromU8(files['print-proof.html'])
   expect(proof).not.toContain('base64')
   expect(proof).toContain('src="SKF-C-200001_SYNTHETIC-001.png"')
   expect(files['SKF-C-200001_SYNTHETIC-001.png']).toBeDefined()
 },120000)
})
