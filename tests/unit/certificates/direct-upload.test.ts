import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { readFile } from 'node:fs/promises'
const m=vi.hoisted(()=>({principal:vi.fn(),scope:vi.fn(),objects:new Map<string,Buffer>(),uploads:vi.fn()}))
vi.mock('@/lib/certificates/access',()=>({certificatePrincipal:m.principal}))
vi.mock('@/lib/server/feature-flags',()=>({isCertificatesEnabled:()=>true}))
vi.mock('@/src/server/lib/rate-limit',()=>({applyRateLimit:async()=>({allowed:true,headers:{}})}))
vi.mock('@/src/server/lib/logger',()=>({logger:{info:vi.fn(),warn:vi.fn(),error:vi.fn()}}))
vi.mock('@/src/server/lib/monitoring',()=>({captureError:vi.fn()}))
vi.mock('@/lib/server/supabase',()=>({supabaseAdmin:{
 rpc:m.scope,
 from:()=>({select:()=>({eq:()=>({maybeSingle:async()=>({data:{id:'00000000-0000-4000-8000-000000000001',program_id:'program'}})})})}),
 storage:{getBucket:async()=>({data:{public:false,file_size_limit:52428800}}),from:()=>({
 info:async(path:string)=>({data:{size:m.objects.get(path)?.length||0}}),
 download:async(path:string)=>({data:m.objects.has(path)?new Blob([new Uint8Array(m.objects.get(path)!)]):null}),
 upload:async(path:string,bytes:Buffer,options:unknown)=>{m.uploads(path,options);if(m.objects.has(path))return {error:{message:'exists'}};m.objects.set(path,bytes);return {error:null}},
 createSignedUrl:async()=>({data:{signedUrl:'https://private.test/authorized'}}),
 createSignedUploadUrl:async()=>({data:{signedUrl:'https://private.test/upload',token:'synthetic-token'}}),
 list:async()=>({data:[]}),remove:vi.fn(),
 })}
}}))
import {POST as finalize} from '@/app/api/certificates/manage/assets/finalize/route'
import {POST as sign} from '@/app/api/certificates/manage/assets/sign/route'
import {certificateStagingPath,issueCertificateUploadTicket} from '@/lib/certificates/upload-ticket'
const familyId='00000000-0000-4000-8000-000000000001'
const staff={kind:'staff',id:'staff-owner',role:'admin',branchScope:'all'}
const call=(route:typeof finalize,body:unknown)=>route(new Request('https://www.skfkarate.org/api/certificates/manage/assets/finalize',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),{params:Promise.resolve({})})
function stage(bytes:Buffer,declared=bytes.length,now=Date.now(),kind:'artwork'|'font'='artwork'){
 const path=certificateStagingPath();m.objects.set(path,bytes)
 return {path,...issueCertificateUploadTicket({path,familyId,kind,bytes:declared,contentType:'image/jpeg',staffId:staff.id},now)}
}
beforeEach(()=>{vi.clearAllMocks();m.objects.clear();m.principal.mockResolvedValue(staff);m.scope.mockResolvedValue({error:null});process.env.CERTIFICATE_UPLOAD_SECRET='synthetic-secret'})
afterEach(()=>{delete process.env.CERTIFICATE_UPLOAD_SECRET})
describe('direct private master upload endpoints',()=>{
 it('preserves actual PNG bytes despite a false declared MIME and retries finalization safely',async()=>{
  const bytes=await sharp({create:{width:64,height:32,channels:3,background:'#afbbcc'}}).png().toBuffer()
  const t=stage(bytes)
  const response=await call(finalize,{ticket:t.ticket});expect(response.status).toBe(200)
  const result=(await response.json()).data
  expect(result.contentType).toBe('image/png');expect(result.pixelWidth).toBe(64)
  expect(m.objects.get(result.asset.path)).toEqual(bytes)
  expect(m.objects.get(t.path)).toEqual(bytes) // retain beyond provider's 2h URL life
  expect((await call(finalize,{ticket:t.ticket})).status).toBe(200)
  expect(m.uploads).toHaveBeenCalledWith(result.asset.path,expect.objectContaining({upsert:false}))
 })
 it('rejects tampered, expired, cross-user and cross-branch tickets',async()=>{
  const t=stage(Buffer.from('not-image'))
  expect((await call(finalize,{ticket:t.ticket+'x'})).status).toBe(400)
  expect((await call(finalize,{ticket:stage(Buffer.from('x'),1,Date.now()-3600000).ticket})).status).toBe(410)
  m.principal.mockResolvedValue({...staff,id:'different-user'})
  expect((await call(finalize,{ticket:t.ticket})).status).toBe(403)
  m.principal.mockResolvedValue(staff);m.scope.mockResolvedValue({error:{message:'branch denied'}})
  expect((await call(finalize,{ticket:t.ticket})).status).toBe(403)
  expect(m.uploads).not.toHaveBeenCalled()
 })
 it('rejects invalid bytes and actual uploads larger than the authorized ceiling',async()=>{
  expect((await call(finalize,{ticket:stage(Buffer.from('not-image')).ticket})).status).toBe(400)
  expect((await call(finalize,{ticket:stage(Buffer.from('too large'),1).ticket})).status).toBe(413)
  expect(m.uploads).not.toHaveBeenCalled()
 })
 it('rejects rotated, corrupt and oversized decoded artwork without storing a master',async()=>{
  const png=await sharp({create:{width:64,height:32,channels:3,background:'#fff'}}).png().toBuffer()
  const rotated=await sharp(png).jpeg().withMetadata({orientation:6}).toBuffer()
  const oversized=Buffer.from(png);oversized.writeUInt32BE(10000,16);oversized.writeUInt32BE(6250,20)
  for(const bytes of [rotated,png.subarray(0,80),oversized]) expect((await call(finalize,{ticket:stage(bytes).ticket})).status).toBe(400)
  expect(m.uploads).not.toHaveBeenCalled()
 })
 it('validates actual font bytes and stores a valid font immutably',async()=>{
  expect((await call(finalize,{ticket:stage(Buffer.from('not-font'),8,Date.now(),'font').ticket})).status).toBe(400)
  const bytes=await readFile('public/fonts/Montserrat-Regular.ttf')
  const response=await call(finalize,{ticket:stage(bytes,bytes.length,Date.now(),'font').ticket})
  expect(response.status).toBe(200)
  const result=(await response.json()).data
  expect(result.postscriptName).toContain('Montserrat')
  expect(m.objects.get(result.asset.path)).toEqual(bytes)
 })
 it('signing rechecks staff branch scope and exposes both provider and application lifetimes',async()=>{
  const body={familyId,kind:'artwork',bytes:1024}
  const response=await call(sign,body);expect(response.status).toBe(200)
  const result=(await response.json()).data
  expect(Date.parse(result.providerExpiresAt)-Date.parse(result.expiresAt)).toBeGreaterThan(89*60000)
  m.scope.mockResolvedValue({error:{message:'wrong branch'}})
  expect((await call(sign,body)).status).toBe(403)
 })
})
