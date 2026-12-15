import { describe, expect, it, vi } from 'vitest'
import { GET } from '@/app/api/integrations/feetrack/practice-photos/preview/route'

vi.mock('@/lib/server/auth/feetrack-token', () => ({
  resolveFeeTrackStaffToken: (token: string | null) => token === 'test-token' ? { id: 'test', role: 'admin', branchScope: 'all' } : null,
}))

vi.mock('@/lib/server/supabase', () => ({
  isSupabaseReady: () => true,
  supabaseAdmin: { storage: { from: () => ({ createSignedUrl: async () => ({ data: { signedUrl: 'https://storage.example.test/photo.png' } }) }) } },
}))

describe('FeeTrack practice photo privacy', () => {
  it('makes an authorized private image uncacheable', async () => {
    vi.stubEnv('FEETRACK_API_KEY', 'test-key')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('test image', { headers: { 'Content-Type': 'image/png' } })))
    try {
      const response = await GET(new Request('https://karate.example.test/api/integrations/feetrack/practice-photos/preview?path=test/photo.png', {
        headers: { 'x-feetrack-api-key': 'test-key', 'x-feetrack-staff-token': 'test-token' },
      }))
      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    } finally {
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
    }
  })
})
