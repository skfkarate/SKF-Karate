import {describe,it,expect,vi,beforeEach} from 'vitest'
const mocks=vi.hoisted(()=>({session:vi.fn(),athlete:vi.fn(),query:vi.fn(),staff:vi.fn()}))
vi.mock('@react-pdf/renderer',()=>({Document:()=>null,Page:()=>null,Image:()=>null,renderToStream:vi.fn(async()=>new ReadableStream()),renderToBuffer:vi.fn(async()=>Buffer.from('%PDF-synthetic'))}))
vi.mock('@/lib/server/auth/portal',()=>({getPortalSession:mocks.session}))
vi.mock('@/lib/server/auth/feetrack-token',()=>({resolveFeeTrackStaffToken:mocks.staff}))
vi.mock('@/lib/server/repositories/athletes-live',()=>({getAthleteBySkfIdLive:mocks.athlete}))
vi.mock('@/lib/server/supabase',()=>({supabaseAdmin:{from:mocks.query}}))
vi.mock('@/lib/server/feature-flags',()=>({isCertificatesEnabled:()=>true}))
vi.mock('@/src/server/lib/rate-limit',()=>({applyRateLimit:async()=>({allowed:true,headers:{}})}))
vi.mock('@/src/server/lib/logger',()=>({logger:{info:vi.fn(),warn:vi.fn(),error:vi.fn()}}))
vi.mock('@/src/server/lib/monitoring',()=>({captureError:vi.fn()}))
import {GET as publicPdf} from '@/app/api/certificates/verify/[code]/pdf/route'
import {GET as ownerPdf} from '@/app/api/certificates/[enrollmentId]/pdf/route'
import {GET as ownerData} from '@/app/api/certificates/[enrollmentId]/data/route'
import {GET as ownerPng} from '@/app/api/certificates/[enrollmentId]/png/route'
import {GET as master} from '@/app/api/certificates/template-image/route'
import {GET as publicVerify} from '@/app/api/certificates/verify/[code]/route'
import {CertificateRenderer} from '@/lib/certificates/CertificateRenderer'

const url='https://example.test/api/certificates/test'
const row={enrollment_id:'enrollment',skf_id:'SKF-1',certificate_number:'SKF-C-010001',status:'issued',issued_snapshot:{version:1,fieldValues:{student_name:'Frozen name',belt_level:'Yellow'}},issued_at:'2026-07-03'}
beforeEach(()=>{
 vi.resetAllMocks()
 mocks.query.mockImplementation(()=>({select:vi.fn().mockReturnThis(),eq:vi.fn().mockReturnThis(),maybeSingle:vi.fn().mockResolvedValue({data:row,error:null})}))
 mocks.athlete.mockResolvedValue({skfId:'SKF-1',isPublic:true,branchName:'Herohalli'})
})
describe('real certificate route authorization and cache policy',()=>{
 it('rejects public PDF, PNG, data and blank-master requests',async()=>{
  for(const route of [publicPdf,ownerPdf,ownerData,ownerPng]){
   const response=await route(new Request(url),{params:Promise.resolve({code:'SKF-C-010001',enrollmentId:'enrollment'})})
   expect(response.status).toBe(401)
   expect(response.headers.get('Cache-Control')).toContain('no-store')
   expect(response.headers.get('Vary')).toContain('Cookie')
  }
  expect((await master()).status).toBe(403)
 })
 it('ignores query-string identity overrides for former owners and denies ordinary member APIs',async()=>{
  mocks.session.mockReturnValue({skfId:'SKF-1'})
  mocks.athlete.mockResolvedValue({skfId:'SKF-1',status:'discontinued',isPublic:true,branchName:'Herohalli'})
  const get=vi.spyOn(CertificateRenderer.prototype,'getDocument').mockResolvedValue({data:{certificateNumber:'SKF-D-010017',widthMm:210,heightMm:297} as never,png:Buffer.from('synthetic')})
  const response=await ownerPng(new Request(url+'?skfId=OTHER&studentId=OTHER'),{params:Promise.resolve({enrollmentId:'enrollment'})})
  expect(response.status).toBe(200)
  expect(get).toHaveBeenCalledWith('enrollment',{kind:'student',skfId:'SKF-1'})
  get.mockRestore()
  const {withRoute}=await import('@/src/server/lib/route')
  const memberApi=withRoute({auth:{type:'portal'}},async()=>Response.json({unrelated:true}))
  expect((await memberApi(new Request(url))).status).toBe(401)
 })
 it('returns safe registry details with no document artwork or credentials',async()=>{
  const response=await publicVerify(new Request(url),{params:Promise.resolve({code:'SKF-C-010001'})})
  expect(response.status).toBe(200)
  const text=await response.text()
  expect(text).toContain('SKF-C-010001')
  expect(text).not.toMatch(/template|snapshot|render_hash|verification_code|enrollment_id|storage/)
 })
 it('denies cross-student data and legacy PDF access after sign-in',async()=>{
  mocks.session.mockReturnValue({skfId:'SKF-2'})
  mocks.athlete.mockImplementation(async(id:string)=>({skfId:id,isPublic:true,branchName:'Herohalli'}))
  for(const route of [ownerData,publicPdf]){
   const response=await route(new Request(url),{params:Promise.resolve({code:'SKF-C-010001',enrollmentId:'enrollment'})})
   expect(response.status).toBe(403)
  }
 })
 it('delivers authorized owner and staff PDF responses without shared cache',async()=>{
  const get=vi.spyOn(CertificateRenderer.prototype,'getDocument').mockResolvedValue({data:{certificateNumber:'SKF-C-010001',widthMm:210,heightMm:297} as never,png:Buffer.from('unused')})
  mocks.session.mockReturnValue({skfId:'SKF-1'})
  let response=await ownerPdf(new Request(url),{params:Promise.resolve({enrollmentId:'enrollment'})})
  expect(response.status).toBe(200); expect(response.headers.get('Cache-Control')).toContain('no-store')
  mocks.staff.mockResolvedValue({id:'staff',role:'instructor',branchScope:'hero'})
  response=await publicPdf(new Request(url,{headers:{Authorization:'Bearer signed-staff-token'}}),{params:Promise.resolve({code:'SKF-C-010001'})})
  expect(response.status).toBe(200); expect(get).toHaveBeenLastCalledWith('enrollment',{kind:'staff',id:'staff',role:'instructor',branchScope:'hero'})
  get.mockRestore()
 })
})
