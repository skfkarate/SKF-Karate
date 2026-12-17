/**
 * Certificate workspace browser qualification.
 *
 * Synthetic local infrastructure only:
 *   - SKF-Karate Next dev server (default 127.0.0.1:3101)
 *   - FeeTrack Next dev server (default 127.0.0.1:3102)
 *   - in-process mock PostgREST/storage for the certificate registry
 *   - in-process mock SKF certificate management backend for FeeTrack
 *
 * The script starts the servers itself with environment overrides that cannot
 * reach the hosted Supabase project. It never writes to a hosted database or
 * storage bucket. Screenshots are captured at 320/375/390/430/768/1440 px.
 *
 * Run:
 *   SKF_RENDER_BENCHMARK=1 npx vitest run tests/unit/certificates/render-benchmark.test.ts
 *   node tests/acceptance/certificate-workspace-browser-qualification.mjs
 */
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import jwt from 'jsonwebtoken'
import QRCode from 'qrcode'
import { zipSync, strToU8 } from 'fflate'
import { chromium } from 'playwright'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const KARATE_ROOT = path.resolve(HERE, '../..')
// Administration app folder was renamed to Team-SKF; retain a fallback for
// older checkouts that still use the former SKF-FeeTrack name.
const FEETRACK_ROOT = [path.resolve(KARATE_ROOT, '../Team-SKF'), path.resolve(KARATE_ROOT, '../SKF-FeeTrack')]
  .find((candidate) => fs.existsSync(candidate))
if (!FEETRACK_ROOT) throw new Error('Team-SKF sibling checkout not found.')
const FIXTURE_FILE = process.env.SKF_FIXTURE_FILE || '/tmp/skf-certificate-benchmarks/browser-fixture.json'
const OUT = process.env.SKF_BROWSER_OUT || '/tmp/skf-certificate-browser-qualification'
const SKF_PORT = Number(process.env.SKF_PORT || 3101)
const FEETRACK_PORT = Number(process.env.FEETRACK_PORT || 3102)
// Use localhost, not 127.0.0.1: Next dev refuses the cross-origin HMR socket
// for the loopback IP and client hydration then stalls indefinitely.
const SKF = `http://localhost:${SKF_PORT}`
const FEETRACK = `http://localhost:${FEETRACK_PORT}`
// Optional filters are for local iteration only; the qualified run uses the
// full default matrix because no env is set.
const WIDTHS = (process.env.SKF_BROWSER_WIDTHS || '320,375,390,430,768,1440')
  .split(',').map(Number).filter((width) => Number.isFinite(width) && width > 0)
const SYNTHETIC_SKF_ID = 'SKF26BR001'
const CERTIFICATE_NUMBER = 'SKF-C-010001'
const ENROLLMENT_ID = '11111111-1111-4111-8111-111111111111'
const PROGRAM_ID = '00000000-0000-4000-8000-000000000003'
const FAMILY_ID = '00000000-0000-4000-8000-000000000004'

fs.mkdirSync(OUT, { recursive: true })
const results = []
const note = (id, status, detail) => {
  results.push({ id, status, detail })
  console.info(`${status === 'PASS' ? 'PASS' : status === 'SKIP' ? 'SKIP' : 'FAIL'} ${id} — ${detail}`)
}

function readEnvFile(file) {
  if (!fs.existsSync(file)) return {}
  const values = {}
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line)
    if (match) values[match[1]] = match[2].replace(/^"(.*)"$/, '$1')
  }
  return values
}

const karateEnv = readEnvFile(path.join(KARATE_ROOT, '.env'))
const feetrackEnv = readEnvFile(path.join(FEETRACK_ROOT, '.env.local'))
const JWT_SECRET = process.env.JWT_SECRET || karateEnv.JWT_SECRET
const FEETRACK_SESSION_SECRET = process.env.FEETRACK_SESSION_SECRET || feetrackEnv.FEETRACK_SESSION_SECRET
if (!JWT_SECRET || !FEETRACK_SESSION_SECRET) throw new Error('Local portal/FeeTrack signing secrets are unavailable.')

const fixture = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'))
const snapshot = fixture.snapshot
const assetBytes = new Map(Object.entries(fixture.assets).map(([key, value]) => [key, Buffer.from(value, 'base64')]))
const artworkDataUrl = `data:${snapshot.template.artwork.path.endsWith('.png') ? 'image/png' : 'image/jpeg'};base64,${fixture.assets[snapshot.template.artwork.path]}`

/* ── Mock PostgREST + storage ───────────────────────────────────────────── */
const athleteRow = {
  id: 'ath_synthetic_browser_001',
  skf_id: SYNTHETIC_SKF_ID,
  registration_number: SYNTHETIC_SKF_ID,
  first_name: 'Synthetic Arjun',
  last_name: 'Raghavendra',
  date_of_birth: '2008-04-11',
  gender: 'male',
  photo_url: null,
  photo_storage_path: null,
  branch_name: 'M P Sports Club',
  current_belt: 'black',
  join_date: '2020-01-15',
  status: 'discontinued',
  admission_pending: false,
  parent_name: 'Public Parent',
  phone: '9900012345',
  email: 'synthetic.browser@example.invalid',
  batch: 'Evening',
  monthly_fee: 2500,
  photo_consent: true,
  consent_given_at: '2025-01-01T00:00:00Z',
  is_public: true,
  is_featured: false,
  achievements: [],
  points_history: [],
  points_balance: 120,
  points_lifetime: 240,
  attendance_rate: 88,
  created_at: '2020-01-15T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
}

const certificateRow = {
  enrollment_id: ENROLLMENT_ID,
  skf_id: SYNTHETIC_SKF_ID,
  certificate_number: CERTIFICATE_NUMBER,
  certificate_type: 'belt_exam',
  status: 'issued',
  issued_at: '2026-07-03T00:00:00Z',
  issued_snapshot: snapshot,
  render_hash: snapshot.compositionHash,
  template_version_id: snapshot.templateVersionId,
  verification_code: 'synthetic-verification-code',
  programs: { name: 'Synthetic Shotokan Dan Examination', type: 'belt_exam' },
}

const templateVersionRow = {
  id: snapshot.templateVersionId,
  family_id: snapshot.template.familyId,
  version: 1,
  state: 'approved',
  config: snapshot.template,
  approved_at: '2026-01-01T00:00:00Z',
  approved_by: 'synthetic-browser-staff',
  created_at: '2026-01-01T00:00:00Z',
}

const templateRow = {
  id: snapshot.template.familyId,
  program_id: PROGRAM_ID,
  belt_level: 'Shodan',
  created_at: '2026-01-01T00:00:00Z',
}

function encodeJson(response, status, payload, headers = {}) {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  })
  response.end(body)
}

function streamBytes(response, status, bytes, contentType = 'application/octet-stream', headers = {}) {
  response.writeHead(status, { 'Content-Type': contentType, 'Content-Length': bytes.length, ...headers })
  response.end(bytes)
}

function applyFilters(rows, params) {
  let filtered = [...rows]
  for (const [key, raw] of params) {
    if (['select', 'order', 'limit', 'offset', 'apikey'].includes(key)) continue
    // Raw query values can contain a bare % (for example in a search term).
    // A qualification harness must never crash its own stub server.
    let value
    try {
      value = decodeURIComponent(raw)
    } catch {
      value = raw
    }
    if (value.startsWith('eq.')) {
      const wanted = value.slice(3)
      filtered = filtered.filter((row) => String(row[key] ?? '') === wanted)
    } else if (value.startsWith('in.(')) {
      const wanted = value.slice(4, -1).split(',').map((entry) => entry.replace(/^"|"$/g, ''))
      filtered = filtered.filter((row) => wanted.includes(String(row[key] ?? '')))
    } else if (value.startsWith('ilike.')) {
      const pattern = value.slice(6).replace(/\*/g, '%').toLowerCase()
      const bare = pattern.replace(/%/g, '')
      filtered = filtered.filter((row) => bare === '' || String(row[key] ?? '').toLowerCase().includes(bare))
    } else if (value.startsWith('gte.')) {
      filtered = filtered.filter((row) => String(row[key] ?? '') >= value.slice(4))
    } else if (value.startsWith('lte.')) {
      filtered = filtered.filter((row) => String(row[key] ?? '') <= value.slice(4))
    }
  }
  return filtered
}

let mockSupabasePort = 0
const mockSupabase = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1')
  if (url.pathname.startsWith('/rest/v1/')) {
    const table = url.pathname.slice('/rest/v1/'.length)
    let rows
    if (table === 'athletes') rows = [athleteRow]
    else if (table === 'certificates') rows = [certificateRow, { ...certificateRow, enrollment_id: '99999999-9999-4999-8999-999999999999', certificate_number: 'SKF-D-010017', certificate_type: 'black_belt_exam', status: 'draft', issued_at: null, issued_snapshot: {}, render_hash: null, template_version_id: null }]
    else if (table === 'certificate_template_versions') rows = [templateVersionRow]
    else if (table === 'certificate_templates') rows = [templateRow]
    else rows = []
    rows = applyFilters(rows, url.searchParams)
    const objectResponse = String(request.headers.accept || '').includes('object+json')
    if (objectResponse) {
      if (rows.length === 0) {
        encodeJson(response, 406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' })
      } else {
        encodeJson(response, 200, rows[0])
      }
      return
    }
    encodeJson(response, 200, rows, { 'Content-Range': `0-${Math.max(0, rows.length - 1)}/${rows.length}` })
    return
  }

  if (url.pathname === '/storage/v1/bucket/certificate-masters') {
    encodeJson(response, 200, { id: 'certificate-masters', name: 'certificate-masters', public: false })
    return
  }
  if (url.pathname.startsWith('/storage/v1/object/certificate-masters/')) {
    const assetPath = decodeURIComponent(url.pathname.slice('/storage/v1/object/certificate-masters/'.length))
    const bytes = assetBytes.get(assetPath)
    if (!bytes) {
      encodeJson(response, 404, { error: 'not found' })
      return
    }
    if (request.method === 'HEAD') {
      response.writeHead(200, { 'Content-Length': bytes.length })
      response.end()
      return
    }
    const contentType = assetPath.endsWith('.png') ? 'image/png'
      : assetPath.endsWith('.jpg') ? 'image/jpeg'
        : assetPath.endsWith('.ttc') ? 'font/collection'
          : assetPath.endsWith('.otf') ? 'font/otf' : 'font/ttf'
    streamBytes(response, 200, bytes, contentType)
    return
  }
  // Any profile-photo/storage lookup is deliberately unavailable in this lane.
  if (url.pathname.startsWith('/storage/v1/')) {
    encodeJson(response, 404, { error: 'not found' })
    return
  }
  encodeJson(response, 404, { error: 'not found' })
})

/* ── Mock FeeTrack certificate management backend ───────────────────────── */
const registerItems = [
  {
    enrollmentId: ENROLLMENT_ID,
    skfId: SYNTHETIC_SKF_ID,
    certificateNumber: CERTIFICATE_NUMBER,
    certificateType: 'belt_exam',
    status: 'issued',
    issuedAt: '2026-07-03T00:00:00Z',
    programName: 'Synthetic Shotokan Dan Examination',
    qualification: 'Shodan',
    studentName: 'Synthetic Arjun Raghavendra',
    hasApprovedDigital: true,
  },
  {
    enrollmentId: '22222222-2222-4222-8222-222222222222',
    skfId: 'SKF26BR002',
    certificateNumber: 'SKF-C-010002',
    certificateType: 'belt_exam',
    status: 'reissued',
    issuedAt: '2026-08-11T00:00:00Z',
    programName: 'Synthetic Shotokan Dan Examination',
    qualification: 'Nidan',
    studentName: 'Synthetic Meera Rao',
    hasApprovedDigital: true,
  },
  {
    enrollmentId: '33333333-3333-4333-8333-333333333333',
    skfId: 'SKF26BR003',
    certificateNumber: 'SKF-D-010017',
    certificateType: 'black_belt_exam',
    status: 'draft',
    issuedAt: null,
    programName: 'Synthetic Shotokan Dan Examination',
    qualification: null,
    studentName: 'Synthetic Kabir Sen',
    hasApprovedDigital: false,
  },
  {
    enrollmentId: '44444444-4444-4444-8444-444444444444',
    skfId: 'SKF26BR004',
    certificateNumber: 'SKF-C-010004',
    certificateType: 'belt_exam',
    status: 'revoked',
    issuedAt: '2025-01-01T00:00:00Z',
    programName: 'Synthetic Shotokan Dan Examination',
    qualification: 'Shodan',
    studentName: 'Synthetic Revoked Record',
    hasApprovedDigital: false,
  },
]

const exam = {
  registrationCategory: 'D',
  id: '55555555-5555-4555-8555-555555555555',
  name: 'Synthetic Dan Examination — December 2026',
  type: 'belt_exam',
  date: '2026-12-06',
  hostingBranch: 'M P Sports Club',
  participants: [
    { skfId: SYNTHETIC_SKF_ID, athleteName: 'Synthetic Arjun Raghavendra', branchName: 'M P Sports Club' },
    { skfId: 'SKF26BR002', athleteName: 'Synthetic Meera Rao', branchName: 'M P Sports Club' },
  ],
}

const queueItem = {
  enrollmentId: '33333333-3333-4333-8333-333333333333',
  skfId: 'SKF26BR003',
  certificateNumber: 'SKF-C-010003',
  certificateType: 'belt_exam',
  programName: 'Synthetic Shotokan Dan Examination',
  eventId: exam.id,
  preparedAt: '2026-12-01T00:00:00Z',
}

const historicalItem = {
  enrollmentId: '66666666-6666-4666-8666-666666666666',
  skfId: 'SKF24BR009',
  certificateNumber: 'SKF-C-009001',
  status: 'issued',
  issuedAt: '2024-06-15T00:00:00Z',
  qualification: 'Shodan',
  studentName: 'Synthetic Historical Athlete',
  programName: 'Historical Dan Examination',
  missingSnapshot: true,
  missingTemplate: false,
  missingRender: false,
}

const auditItems = [
  {
    id: 'a1', enrollment_id: ENROLLMENT_ID, action: 'reserve', actor: 'synthetic-admin',
    reason: 'Examination roster approved', evidence: { selectedSkfIds: [SYNTHETIC_SKF_ID] }, created_at: '2026-12-01T10:00:00Z',
  },
  {
    id: 'a2', enrollment_id: ENROLLMENT_ID, action: 'issue', actor: 'synthetic-admin',
    reason: 'Applied grading evidence verified', evidence: { compositionHash: snapshot.compositionHash.slice(0, 16) }, created_at: '2026-12-02T11:00:00Z',
  },
  {
    id: 'a3', enrollment_id: ENROLLMENT_ID, action: 'reconstruct', actor: 'synthetic-admin',
    reason: 'Original register evidence reviewed', evidence: { certificateNumber: CERTIFICATE_NUMBER }, created_at: '2026-12-03T12:00:00Z',
  },
]

async function readBody(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return Buffer.concat(chunks)
}

let mockFeePort = 0
const mockFee = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1')
  if (url.pathname === '/api/certificates/qr-package') {
    const body = JSON.parse((await readBody(request)).toString())
    if (!body.certificateNumbers.includes('SKF-D-010017')) { encodeJson(response,400,{error:'Pending Dan registration missing from export'}); return }
    const files={}
    for (const number of body.certificateNumbers) files[`${number}.svg`]=strToU8(await QRCode.toString(`https://www.skfkarate.org/verify/c/${number}`,{type:'svg',margin:4,errorCorrectionLevel:'H'}))
    streamBytes(response,200,zipSync(files),'application/zip')
    return
  }
  if (url.pathname === '/api/certificates/manage/assets/sign') {
    encodeJson(response, 200, { data: { ticket: 'synthetic-local-only', signedUrl: 'https://sxdnnxquskjouzihlsgo.supabase.co/storage/v1/synthetic-upload', maxBytes: 52428800 } })
    return
  }
  if (url.pathname === '/api/certificates/manage/assets/finalize') {
    encodeJson(response, 200, { data: { asset: snapshot.template.artwork, pixelWidth: snapshot.template.pixelWidth, pixelHeight: snapshot.template.pixelHeight, signedUrl: artworkDataUrl } })
    return
  }
  if (request.method !== 'POST' || url.pathname !== '/api/certificates/manage') {
    encodeJson(response, 404, { error: 'not found' })
    return
  }
  let body = {}
  try {
    body = JSON.parse((await readBody(request)).toString('utf8') || '{}')
  } catch { /* domain error below */ }
  const action = String(body.action || '')
  if (action === 'list_register') {
    encodeJson(response, 200, { data: { items: registerItems } })
  } else if (action === 'list_templates') {
    encodeJson(response, 200, {
      data: {
        families: [{ id: FAMILY_ID, program_id: PROGRAM_ID, name: 'Synthetic Official Master (local)' }],
        versions: [{
          id: snapshot.templateVersionId,
          family_id: FAMILY_ID,
          version: 1,
          state: 'approved',
          created_at: '2026-01-01T00:00:00Z',
          approved_at: '2026-01-01T00:00:00Z',
          config: snapshot.template,
        }],
        assignments: [{ id: '77777777-7777-4777-8777-777777777777', program_id: PROGRAM_ID, belt_level: 'Shodan', template_id: FAMILY_ID, template_version_id: snapshot.templateVersionId }],
      },
    })
  } else if (action === 'list_programs') {
    encodeJson(response, 200, { data: { programs: [{ id: PROGRAM_ID, name: 'Synthetic Dan Examination Program', branch: 'M P Sports Club', type: 'belt_exam' }] } })
  } else if (action === 'list_exams') {
    encodeJson(response, 200, { data: { exams: [exam] } })
  } else if (action === 'reserve_event') {
    encodeJson(response, 200, { data: { certificates: [{ certificateNumber: 'SKF-D-010017' }, { certificateNumber: 'SKF-D-010018' }] } })
  } else if (action === 'list_issuance_queue') {
    encodeJson(response, 200, { data: { items: [queueItem] } })
  } else if (action === 'issuance_context') {
    encodeJson(response, 200, {
      data: {
        certificate: {
          enrollmentId: queueItem.enrollmentId, skfId: queueItem.skfId, certificateNumber: queueItem.certificateNumber,
          certificateType: 'belt_exam', programId: PROGRAM_ID, programName: queueItem.programName, eventId: exam.id,
        },
        attempts: [{ attempt_key: 'dan-2026', awarded_belt: 'Shodan', exam_date: '2026-12-06', result_status: 'approved' }],
        assignments: [{ belt_level: 'Shodan', template_id: FAMILY_ID, template_version_id: snapshot.templateVersionId }],
      },
    })
  } else if (action === 'review_issuance') {
    encodeJson(response, 200, { reviewedHash: snapshot.compositionHash, previewPng: artworkDataUrl })
  } else if (action === 'finalize_issuance') {
    encodeJson(response, 200, { certificateNumber: queueItem.certificateNumber, status: 'issued' })
  } else if (action === 'list_historical') {
    encodeJson(response, 200, { data: { items: [historicalItem] } })
  } else if (action === 'reconstruct_historical') {
    encodeJson(response, 200, { data: { certificateNumber: historicalItem.certificateNumber, status: 'issued', issueDate: '2024-06-15' } })
  } else if (action === 'list_audit') {
    encodeJson(response, 200, { data: { items: auditItems } })
  } else if (action === 'change_status') {
    encodeJson(response, 200, { data: { enrollmentId: ENROLLMENT_ID, status: body.status || 'revoked' } })
  } else if (action === 'template_asset') {
    encodeJson(response, 200, { data: { signedUrl: artworkDataUrl } })
  } else if (action === 'create_template_family') {
    encodeJson(response, 200, { data: { family: { id: FAMILY_ID, program_id: PROGRAM_ID, name: 'Synthetic new family' } } })
  } else {
    encodeJson(response, 200, { data: {} })
  }
})

async function listen(server, label) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  console.info(`Mock ${label} listening on 127.0.0.1:${port}`)
  return port
}

/* ── Server processes ───────────────────────────────────────────────────── */
const children = []
function startApp(label, cwd, port, env) {
  const logPath = path.join(OUT, `${label}.log`)
  const log = fs.createWriteStream(logPath)
  const child = spawn('npm', ['run', 'dev', '--', '-p', String(port)], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    // Own process group so the Next.js server grandchildren are stopped too;
    // killing only the npm wrapper leaves the port bound after a failed run.
    detached: true,
  })
  child.stdout.pipe(log)
  child.stderr.pipe(log)
  children.push({ label, child, logPath })
  return child
}

async function waitForHttp(url, timeoutMs = 180_000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })
      if (response.status < 500) return response.status
    } catch { /* not ready */ }
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  throw new Error(`Timed out waiting for ${url}`)
}

function stopChildren() {
  for (const { child } of children) {
    if (child.killed) continue
    try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
  }
  // Next dev can take a moment to release the port; escalate so a rerun never
  // inherits a stale server from a previous qualification.
  for (const { child } of children) {
    setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ }
    }, 5_000).unref()
  }
}

/* ── Browser helpers ────────────────────────────────────────────────────── */
function portalCookie() {
  const token = jwt.sign({
    skfId: SYNTHETIC_SKF_ID,
    role: 'student',
    branch: 'M P Sports Club',
    batch: null,
    belt: 'black',
    name: 'Synthetic Arjun',
    parentPhone: null,
  }, JWT_SECRET, { expiresIn: '1h', issuer: 'skf-portal', audience: 'skf-athlete' })
  return { name: 'skf_portal_token', value: token, url: SKF, httpOnly: true, sameSite: 'Lax' }
}

function feetrackBackendToken() {
  // Mirror the post-hardening backend staff-token shape: a signed two-part
  // payload with an expiry. The local mock backend does not verify the
  // signature, but Team SKF's session reader now requires this expiry claim.
  const body = Buffer.from(JSON.stringify({
    v: 1,
    sub: 'synthetic-browser-admin',
    iat: Date.now(),
    exp: Date.now() + 60 * 60 * 1000,
  })).toString('base64url')
  const signature = crypto.createHmac('sha256', FEETRACK_SESSION_SECRET).update(body).digest('base64url')
  return `${body}.${signature}`
}

function feetrackCookie() {
  const payload = Buffer.from(JSON.stringify({
    staff: { id: 'synthetic-browser-admin', name: 'Synthetic Admin', role: 'admin', branchScope: 'all', sessionToken: feetrackBackendToken() },
    exp: Date.now() + 60 * 60 * 1000,
  })).toString('base64url')
  const signature = crypto.createHmac('sha256', FEETRACK_SESSION_SECRET).update(payload).digest('base64url')
  return { name: 'skf_feetrack_session', value: `${payload}.${signature}`, url: FEETRACK, httpOnly: true, sameSite: 'Lax' }
}

const screens = [
  { id: 'manual-cd-lookup', base: SKF, path: '/verify', async prepare(page) {
    for (const number of [CERTIFICATE_NUMBER, 'SKF-D-010017']) {
      await page.goto(`${SKF}/verify`)
      // Wait for controlled-input hydration before filling the SSR field.
      await page.waitForFunction(() => { const input=document.querySelector('.verify-input'); return input && Object.keys(input).some(key=>key.startsWith('__reactProps')) })
      await page.getByPlaceholder('SKF-C-010016 or SKF-D-010017').fill(number)
      await page.getByRole('button', { name: 'Authenticate' }).click()
      await page.waitForURL(`**/verify/c/${number}`)
      await page.getByText(number,{exact:true}).waitFor()
    }
    note('manual-lookup:cd','PASS','Both C and D resolve through the existing /verify/c/ route')
  } },
  { id: 'qr-batch-export', base: FEETRACK, path: '/academy/certificates', async prepare(page) {
    await page.getByText('SKF-D-010017',{exact:false}).first().waitFor()
    const download = page.waitForEvent('download')
    await page.getByRole('button',{name:'Export QR ZIP (current view)',exact:true}).click()
    const file = await download
    if (file.suggestedFilename() !== 'SKF-internal-certificate-qrs.zip') throw new Error('Unexpected QR ZIP name')
    note('qr-export:pending-dan','PASS','Proxy download completed; request includes pending Dan registration')
  } },
  { id: 'public-dan-pending', base: SKF, path: '/verify/c/SKF-D-010017', async prepare(page) {
    await page.getByRole('heading', { name: 'Registered, not yet issued' }).waitFor()
    await page.getByText('SKF-D-010017', { exact: true }).waitFor()
    const details = await page.locator('.cv-details').innerText()
    if (/Shodan|Recipient|Qualification|Issue date/.test(details)) throw new Error('Pending registration leaks qualification/recipient')
    if (await page.locator('.cv-card img').count()) throw new Error('Pending verification exposes artwork')
    note('dan-pending:privacy', 'PASS', 'D number resolves; pending; no recipient, grade, issue date or artwork')
  } },
  {
    id: 'public-verification',
    base: SKF,
    path: `/verify/c/${CERTIFICATE_NUMBER}`,
    async prepare(page) {
      await page.getByText(CERTIFICATE_NUMBER, { exact: false }).first().waitFor({ timeout: 90_000 })
      await page.getByText('Shodan', { exact: false }).first().waitFor({ timeout: 30_000 })
    },
  },
  {
    id: 'my-certificates',
    base: SKF,
    path: '/portal/certificates',
    async prepare(page) {
      await page.getByRole('heading', { name: 'My Certificates' }).waitFor({ timeout: 90_000 })
      await page.getByText(CERTIFICATE_NUMBER, { exact: false }).first().waitFor({ timeout: 30_000 })
    },
  },
  {
    id: 'authorized-viewer',
    base: SKF,
    path: '/portal/certificates',
    async prepare(page) {
      await page.getByRole('heading', { name: 'My Certificates' }).waitFor({ timeout: 90_000 })
      await page.getByRole('button', { name: 'View' }).first().click()
      const image = page.locator('img[alt*="Certificate"]').last()
      await image.waitFor({ timeout: 60_000 })
      await page.waitForFunction(() => {
        const images = Array.from(document.querySelectorAll('img'))
        const target = images.find((img) => (img.getAttribute('alt') || '').includes('Certificate'))
        return Boolean(target && target.complete && target.naturalWidth > 0)
      }, { timeout: 90_000 })
    },
  },
  {
    id: 'discontinued-athlete-profile',
    base: SKF,
    path: `/athlete/${SYNTHETIC_SKF_ID}`,
    async prepare(page) {
      await page.getByText('Synthetic Arjun', { exact: false }).first().waitFor({ timeout: 90_000 })
      await page.getByText('Public Certification Records', { exact: false }).first().waitFor({ timeout: 30_000 })
      await page.getByText(CERTIFICATE_NUMBER, { exact: false }).first().waitFor({ timeout: 30_000 })
    },
  },
  {
    id: 'team-register',
    base: FEETRACK,
    path: '/academy/certificates',
    async prepare(page) {
      await page.getByRole('heading', { name: 'Certificates', exact: true }).waitFor({ timeout: 120_000 })
      await page.getByText(CERTIFICATE_NUMBER, { exact: false }).first().waitFor({ timeout: 60_000 })
    },
  },
  {
    id: 'candidate-selection',
    base: FEETRACK,
    path: '/academy/certificates',
    async prepare(page) {
      await page.getByRole('button', { name: 'Examinations' }).click()
      await page.getByRole('heading', { name: 'Examination roster and registration reservation' }).waitFor({ timeout: 60_000 })
      await page.locator('select').first().selectOption({ index: 1 })
      await page.getByRole('button', { name: 'Select all roster candidates' }).click()
      await page.getByText('2 selected of 2').waitFor({ timeout: 30_000 })
      await page.getByText('Dan / Black Belt (SKF-D)', { exact: false }).waitFor()
      await page.getByLabel('I confirm permanent registration-number allocation', { exact: false }).check()
      await page.getByRole('button', { name: 'Reserve selected identities' }).click()
      await page.getByText('Prepared 2 draft registration identities', { exact: false }).waitFor()
      note('dan-reservation:selection', 'PASS', 'Synthetic selected-roster request; D category shown; no grade award')
    },
  },
  {
    id: 'template-editor',
    base: FEETRACK,
    path: '/academy/certificates',
    async prepare(page) {
      await page.getByRole('button', { name: 'Template editor' }).click()
      await page.getByRole('heading', { name: 'Template library and visual editor' }).waitFor({ timeout: 60_000 })
      // The version history (and its Load control) appears only after a family
      // is selected. Select the synthetic programme and family first.
      await page.getByLabel('Programme').locator('option').nth(1).waitFor({ state: 'attached', timeout: 60_000 })
      await page.getByLabel('Programme').selectOption({ index: 1 })
      await page.getByLabel('Template family').selectOption({ index: 1 })
      const load = page.getByRole('button', { name: 'Load' }).first()
      await load.waitFor({ timeout: 30_000 })
      await load.click()
      await page.getByText('Version ID:', { exact: false }).waitFor({ timeout: 60_000 })
      await page.getByText('Student name', { exact: false }).first().waitFor({ timeout: 30_000 })
      await page.locator('input[type=file][accept="image/png,image/jpeg,image/tiff"]').setInputFiles({name:'synthetic-detail.png',mimeType:'image/png',buffer:fs.readFileSync('/tmp/skf-certificate-benchmarks/300dpi-high-detail.png')})
      await page.getByText('Master artwork stored privately', {exact:false}).waitFor({timeout:60000})
      note('direct-upload:browser', 'PASS', 'High-detail master bypassed FeeTrack multipart; sign, direct PUT and finalize UI completed against mocks')
    },
  },
  {
    id: 'batch-issuance',
    base: FEETRACK,
    path: '/academy/certificates',
    async prepare(page) {
      await page.getByRole('button', { name: 'Issuance queue' }).click()
      await page.getByRole('heading', { name: 'Batch review and issuance queue' }).waitFor({ timeout: 60_000 })
      await page.getByRole('button', { name: 'Prepare' }).first().click()
      await page.getByRole('heading', { name: 'Review SKF-C-010003' }).waitFor({ timeout: 60_000 })
      await page.getByRole('button', { name: 'Review composition' }).click()
      await page.getByText('Reviewed composition hash:', { exact: false }).waitFor({ timeout: 60_000 })
    },
  },
  {
    id: 'historical-recovery',
    base: FEETRACK,
    path: '/academy/certificates',
    async prepare(page) {
      await page.getByRole('button', { name: 'Historical recovery' }).click()
      await page.getByRole('heading', { name: 'Historical digital reconstruction' }).waitFor({ timeout: 60_000 })
      await page.getByText('SKF-C-009001', { exact: false }).first().waitFor({ timeout: 60_000 })
      const templateSelect = page.locator('section:has-text("Historical digital reconstruction") select').first()
      await templateSelect.selectOption({ index: 1 })
      await page.locator('textarea').last().fill('Original 2024 register page and grade sheet reviewed by two staff; digital evidence missing from archive.')
    },
  },
  {
    id: 'audit-history',
    base: FEETRACK,
    path: '/academy/certificates',
    async prepare(page) {
      await page.getByRole('button', { name: 'Audit history' }).click()
      await page.getByRole('heading', { name: 'Certificate audit history' }).waitFor({ timeout: 60_000 })
      await page.getByRole('button', { name: 'Load audit history' }).click()
      await page.getByText('Synthetic register evidence reviewed', { exact: false }).or(page.getByText('reserve', { exact: true })).first().waitFor({ timeout: 60_000 })
    },
  },
  {
    id: 'correction-revocation',
    base: FEETRACK,
    path: '/academy/certificates',
    async prepare(page) {
      await page.getByRole('button', { name: 'Correction / revocation' }).click()
      await page.getByRole('heading', { name: 'Authorized correction and revocation' }).waitFor({ timeout: 60_000 })
    },
  },
]

function screenshotName(width, screen) {
  return path.join(OUT, `${width}-${screen.id}.png`)
}

async function auditAccessibility(page) {
  return page.evaluate(() => {
    const visible = (element) => {
      const rect = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
    }
    const unnamedButtons = Array.from(document.querySelectorAll('button'))
      .filter((button) => visible(button) && !(button.textContent || '').trim() && !button.getAttribute('aria-label') && !button.getAttribute('title'))
      .length
    const imagesWithoutAlt = Array.from(document.querySelectorAll('img'))
      .filter((image) => !image.hasAttribute('alt'))
      .length
    const headings = Array.from(document.querySelectorAll('h1'))
      .filter(visible).length
    return { unnamedButtons, imagesWithoutAlt, h1Count: headings }
  })
}

async function auditTouchTargets(page) {
  return page.evaluate(() => {
    const small = []
    // Inline text links are allowed to be typographically small. Interactive
    // controls that must be tapped reliably are the focus of this check.
    for (const element of document.querySelectorAll('button, input, select, textarea, a[role="button"], a[class*="btn"]')) {
      const style = getComputedStyle(element)
      if (style.visibility === 'hidden' || style.display === 'none') continue
      if (element.tagName === 'A' && !element.closest('nav, header')) continue
      // Draggable canvas handles are spatially constrained by the certificate
      // layout; the numeric X/Y controls are the accessible alternative.
      if (element.closest('[data-touch-exempt]')) continue
      // A checkbox wrapped by a label inherits the label's tap target.
      const tapTarget = element.tagName === 'INPUT' && element.closest('label')
        ? element.closest('label')
        : element
      const rect = tapTarget.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      if (rect.width < 36 || rect.height < 36) {
        const name = (element.getAttribute('aria-label') || element.textContent || element.getAttribute('type') || '').trim().replace(/\s+/g, ' ').slice(0, 40)
        small.push(`${element.tagName.toLowerCase()}${name ? `[${name}]` : ''}:${Math.round(rect.width)}x${Math.round(rect.height)}`)
      }
    }
    return small.slice(0, 12)
  })
}

/* ── Main ───────────────────────────────────────────────────────────────── */
let browser
try {
  mockSupabasePort = await listen(mockSupabase, 'supabase')
  mockFeePort = await listen(mockFee, 'feetrack-backend')

  startApp('skf-karate', KARATE_ROOT, SKF_PORT, {
    NODE_ENV: 'development',
    NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${mockSupabasePort}`,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'synthetic-anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-role-key',
    NEXT_PUBLIC_APP_URL: SKF,
    NEXT_PUBLIC_SITE_URL: SKF,
    CERTIFICATES_ENABLED: 'true',
    JWT_SECRET,
    SKF_DATA_DIR: path.join(OUT, 'skf-data'),
    DISABLE_TELEGRAM: 'true',
    // Never let local qualification traffic reach a hosted rate-limit service.
    UPSTASH_REDIS_REST_URL: '',
    UPSTASH_REDIS_REST_TOKEN: '',
    SENTRY_DSN: '',
  })
  startApp('feetrack', FEETRACK_ROOT, FEETRACK_PORT, {
    NODE_ENV: 'development',
    FEETRACK_BACKEND_URL: `http://127.0.0.1:${mockFeePort}`,
    FEETRACK_LOCAL_BACKEND_URL: `http://127.0.0.1:${mockFeePort}`,
    FEETRACK_API_KEY: 'synthetic-feetrack-api-key',
    FEETRACK_SESSION_SECRET,
  })

  try {
    await Promise.all([
      waitForHttp(`${SKF}/`),
      waitForHttp(`${FEETRACK}/academy/certificates`),
    ])
    note('servers:started', 'PASS', `SKF ${SKF}; FeeTrack ${FEETRACK}`)
  } catch (error) {
    for (const { label, logPath } of children) {
      console.error(`--- ${label} log tail (${logPath}) ---`)
      console.error(fs.readFileSync(logPath, 'utf8').split(/\r?\n/).slice(-40).join('\n'))
    }
    throw error
  }

  browser = await chromium.launch()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  // Qualified screens represent a returning visitor who already chose consent;
  // the site-wide first-visit banner is unrelated to certificate layout and
  // otherwise overlays the controls under test on small screens.
  await context.addInitScript(() => {
    try {
      localStorage.setItem('skf_cookie_consent', JSON.stringify({
        analytics: false,
        marketing: false,
        timestamp: new Date().toISOString(),
      }))
    } catch { /* storage is unavailable on non-app origins */ }
  })
  await context.addCookies([portalCookie(), feetrackCookie()])
  await context.route('https://sxdnnxquskjouzihlsgo.supabase.co/storage/v1/synthetic-upload', async route => {
    await route.fulfill({status:200,headers:{'Access-Control-Allow-Origin':FEETRACK,'Access-Control-Allow-Methods':'PUT, OPTIONS','Access-Control-Allow-Headers':'Content-Type,x-upsert'},body:'{}'})
  })
  const page = await context.newPage()

  const consoleErrors = []
  const failedRequests = []
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const text = message.text()
    if (/Failed to load resource: the server responded with a status of 404/.test(text)) return
    if (/Download the React DevTools/.test(text)) return
    consoleErrors.push(`${page.url()} :: ${text}`)
  })
  page.on('pageerror', (error) => consoleErrors.push(`${page.url()} :: PAGEERROR ${error.message}`))
  page.on('requestfailed', (request) => {
    const url = request.url()
    const failure = request.failure()?.errorText || ''
    if (failure.includes('ERR_ABORTED')) return
    if (url.startsWith(FEETRACK) && url.includes('_next')) return
    failedRequests.push(`${url} :: ${failure}`)
  })

  const selectedIds = (process.env.SKF_BROWSER_SCREENS || '').split(',').map((id) => id.trim()).filter(Boolean)
  const selectedScreens = selectedIds.length ? screens.filter((screen) => selectedIds.includes(screen.id)) : screens

  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: width <= 430 ? 844 : 900 })
    for (const screen of selectedScreens) {
      const label = `${width}:${screen.id}`
      try {
        const response = await page.goto(`${screen.base}${screen.path}`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
        if ((response?.status() ?? 0) >= 400) {
          note(`route:${label}`, 'FAIL', `status ${response?.status()}`)
          continue
        }
        await screen.prepare(page)
        // Interaction helpers scroll controls into view. Return to the top so
        // the full-page capture is not stitched from a scrolled viewport and
        // fixed chrome appears where a first-time visitor sees it.
        await page.evaluate(() => window.scrollTo(0, 0))
        await page.waitForTimeout(350)
        const layout = await page.evaluate(() => {
          const clientWidth = document.documentElement.clientWidth
          const offenders = Array.from(document.querySelectorAll('body *'))
            .map((element) => {
              const rect = element.getBoundingClientRect()
              return {
                tag: element.tagName.toLowerCase(),
                cls: typeof element.className === 'string' ? element.className.slice(0, 60) : '',
                text: (element.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40),
                right: Math.round(rect.right),
                width: Math.round(rect.width),
              }
            })
            .filter((entry) => entry.right > clientWidth + 1 && entry.width > 0)
            .slice(0, 4)
          return {
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth,
            scrollHeight: document.documentElement.scrollHeight,
            offenders,
          }
        })
        const overflow = layout.scrollWidth - layout.clientWidth
        const offenderText = overflow > 1 && layout.offenders.length
          ? ` :: ${layout.offenders.map((entry) => `${entry.tag}${entry.cls ? `.${entry.cls.split(' ')[0]}` : ''}(${entry.width}px, right ${entry.right})${entry.text ? ` "${entry.text}"` : ''}`).join(' | ')}`
          : ''
        note(`overflow:${label}`, overflow <= 1 ? 'PASS' : 'FAIL', `${layout.scrollWidth}/${layout.clientWidth} (${overflow}px overflow)${offenderText}`)
        const accessibility = await auditAccessibility(page)
        note(`a11y:${label}`, accessibility.unnamedButtons === 0 && accessibility.imagesWithoutAlt === 0 && accessibility.h1Count >= 1 ? 'PASS' : 'FAIL', JSON.stringify(accessibility))
        if (width <= 430) {
          const touch = await auditTouchTargets(page)
          note(`touch:${label}`, touch.length === 0 ? 'PASS' : 'FAIL', touch.length ? touch.join(', ') : 'primary controls >= 36px')
        }
        // The certificate viewer is a viewport-filling modal. A full-page
        // capture shows the underlying page below the fixed overlay and
        // misrepresents what the visitor actually sees.
        await page.screenshot({ path: screenshotName(width, screen), fullPage: screen.id !== 'authorized-viewer' })
        note(`screenshot:${label}`, 'PASS', screenshotName(width, screen))
      } catch (error) {
        note(`screen:${label}`, 'FAIL', error instanceof Error ? error.message : String(error))
        try {
          await page.screenshot({ path: screenshotName(width, screen), fullPage: screen.id !== 'authorized-viewer' })
        } catch { /* best effort */ }
      }
    }
  }

  note('console:errors', consoleErrors.length === 0 ? 'PASS' : 'FAIL', consoleErrors.length ? consoleErrors.slice(0, 8).join(' | ') : 'none')
  note('network:failed-requests', failedRequests.length === 0 ? 'PASS' : 'FAIL', failedRequests.length ? failedRequests.slice(0, 8).join(' | ') : 'none')

  const failures = results.filter((entry) => entry.status === 'FAIL')
  await fsp.writeFile(path.join(OUT, 'report.json'), JSON.stringify({
    generatedAt: new Date().toISOString(),
    syntheticOnly: true,
    skf: SKF,
    feetrack: FEETRACK,
    widths: WIDTHS,
    screens: selectedScreens.map((screen) => screen.id),
    failures: failures.length,
    results,
    consoleErrors,
    failedRequests,
  }, null, 2))
  console.info(`\n${failures.length === 0 ? 'PASS' : 'FAIL'} browser qualification: ${results.length - failures.length}/${results.length} checks passed; evidence in ${OUT}`)
  if (failures.length) process.exitCode = 1
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  if (browser) await browser.close().catch(() => {})
  stopChildren()
  await new Promise((resolve) => mockSupabase.close(resolve))
  await new Promise((resolve) => mockFee.close(resolve))
}
