import QRCode from 'qrcode'
import { zipSync, strToU8 } from 'fflate'
import { qrPng, qrSvg, permanentCertificateUrl, QR_OPTIONS } from './qr'
import { MAX_HOSTED_BUFFERED_BYTES } from './limits'
import { AppError, ValidationError } from '@/src/server/lib/errors'
export type QrPrintItem = { certificateNumber:string; printReference:string; status:string }
export function qrPrintGeometry(number:string, sizeMm=30) {
  const modules=QRCode.create(permanentCertificateUrl(number),QR_OPTIONS).modules.size
  const moduleMm=sizeMm/(modules+QR_OPTIONS.margin*2)
  if(moduleMm<0.4) throw new ValidationError(undefined,'QR is too small for this payload. Increase physical size and qualify a printed sample.')
  return {modules,quietZoneModules:QR_OPTIONS.margin,errorCorrection:QR_OPTIONS.errorCorrectionLevel,sizeMm,moduleMm}
}
const xml=(value:string)=>value.replace(/[<>&"']/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&#39;'}[c]!))
export async function createQrPrintPackage(items:QrPrintItem[],sizeMm=30) {
  if(!items.length||items.length>200||new Set(items.map(i=>i.certificateNumber)).size!==items.length) throw new ValidationError(undefined,'Select 1 to 200 distinct certificates.')
  const files:Record<string,Uint8Array>={}, manifest=[]
  const proofs:string[]=[]
  for(const item of items) {
    if(!/^[a-zA-Z0-9 _.-]{1,80}$/.test(item.printReference)) throw new ValidationError(undefined,'Use a short internal print reference without personal contact details.')
    const url=permanentCertificateUrl(item.certificateNumber),geometry=qrPrintGeometry(item.certificateNumber,sizeMm)
    const svg=await qrSvg(item.certificateNumber),png=await qrPng(item.certificateNumber)
    const reference=item.printReference.replace(/[^a-zA-Z0-9_-]/g,"_")
    const svgName=`${item.certificateNumber}_${reference}.svg`,pngName=`${item.certificateNumber}_${reference}.png`
    files[svgName]=strToU8(svg);files[pngName]=png
    manifest.push({certificateNumber:item.certificateNumber,printReference:item.printReference,status:item.status,verifyUrl:url,svg:svgName,png:pngName,...geometry})
    // The proof references the PNG beside it. Embedding every PNG as base64
    // duplicated the whole package inside the HTML and pushed a 200-item
    // export toward the hosting response limit.
    proofs.push(`<article><h2>${xml(item.printReference)}</h2><img alt="${xml(item.certificateNumber)}" width="${sizeMm}" src="${xml(pngName)}"/><p>${xml(item.certificateNumber)}</p><p>${xml(item.status)} — ${sizeMm} mm / ${geometry.moduleMm.toFixed(3)} mm per module</p></article>`)
  }
  const proof=`<!doctype html><html lang="en"><meta charset="utf-8"><title>SKF internal QR print proof</title><style>@page{size:A4;margin:12mm}body{font:12px sans-serif;color:#000;background:#fff}main{display:grid;grid-template-columns:1fr 1fr;gap:10mm}article{break-inside:avoid;text-align:center;border:1px solid #bbb;padding:6mm}img{width:${sizeMm}mm;height:${sizeMm}mm}h2{font-size:14px}</style><h1>SKF internal QR print proof</h1><p>Printing at 100% scale required. Keep the packaged PNG files beside this HTML when opening it. Reservation does not award a qualification. Keep the four-module quiet zone clear of foil, trim and decoration. Confirm physical size and decode the final printed artwork before production.</p><main>${proofs.join('')}</main></html>`
  const csvCell=(value:unknown)=>`"${String(value).replace(/"/g,'""')}"`
  files['manifest.csv']=strToU8(['certificateNumber,skfId,status,verifyUrl,svg,png',...manifest.map(item=>[item.certificateNumber,item.printReference,item.status,item.verifyUrl,item.svg,item.png].map(csvCell).join(','))].join('\r\n'))
  files['manifest.json']=strToU8(JSON.stringify({system:'SKF Certificate Registry',purpose:'internal-print',certificates:manifest},null,2))
  files['print-proof.html']=strToU8(proof)
  const zip=zipSync(files,{level:6})
  if(zip.byteLength>MAX_HOSTED_BUFFERED_BYTES) throw new AppError('QR_PACKAGE_TOO_LARGE',`QR package is ${(zip.byteLength/1024/1024).toFixed(1)}MB; split the selection into smaller batches.`,413)
  return {zip,manifest,proof}
}
