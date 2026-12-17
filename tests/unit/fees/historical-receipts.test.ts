import { beforeEach, describe, expect, it, vi } from 'vitest'
const state=vi.hoisted(()=>({from:vi.fn()}))
vi.mock('@/lib/server/supabase',()=>({isSupabaseReady:()=>true,supabaseAdmin:{from:state.from}}))
import { FeeReceiptsService } from '@/src/server/services/fee-receipts.service'
const row={id:'historical-fee',skf_id:'SYNTHETIC',fee_type:'monthly',month:'June',year:2026,amount:2000,status:'paid',paid_date:'2026-06-15T00:00:00Z',receipt_id:'ORIGINAL-RECEIPT',payment_method:'UPI',verified_by:'Original reviewer',verified_at:'2026-06-15T00:00:00Z',metadata:{temporaryOverride:'black_belt_exam_installment_2026'}}
const request={feeRecord:row,receiptId:'ORIGINAL-RECEIPT',studentName:'Synthetic',branch:'Herohalli',dojoAddress:'Synthetic'}
beforeEach(()=>{vi.restoreAllMocks();state.from.mockReset()})
describe('historical installment receipt preservation',()=>{
 it('returns the exact original receipt without recreating or redating it',async()=>{
  const original={receiptId:'ORIGINAL-RECEIPT',amount:500,issuedAt:'2026-06-15T00:00:00Z'}
  vi.spyOn(FeeReceiptsService,'getReceiptById').mockResolvedValue(original as never)
  expect(await FeeReceiptsService.ensureReceipt(request)).toBe(original)
  expect(state.from).not.toHaveBeenCalled()
 })
 it('does not backfill an installment receipt merely because a paid row exists',async()=>{
  vi.spyOn(FeeReceiptsService,'getReceiptById').mockResolvedValue(null)
  expect(await FeeReceiptsService.ensureReceipt(request)).toBeNull()
  expect(state.from).not.toHaveBeenCalled()
 })
 it('does not invent a full-installment receipt for a restored partial payment',async()=>{
  vi.spyOn(FeeReceiptsService,'getReceiptById').mockResolvedValue(null)
  expect(await FeeReceiptsService.ensureReceipt({...request,feeRecord:{...row,amount:500,metadata:{blackBeltInstallmentPartialPayment:true} as never}})).toBeNull()
  expect(state.from).not.toHaveBeenCalled()
 })
})
