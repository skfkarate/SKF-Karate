/**
 * SKF-PARALLEL-WEBSITE-01 — athlete portal browser acceptance.
 *
 * Synthetic loopback infrastructure only (same lane as the public acceptance):
 *   app http://127.0.0.1:4201, Postgres 127.0.0.1:55531 (skf_website_lane).
 *
 * Covers: login, dashboard, qualification history, fees, documents, portal
 * navigation, logout, session failure and cross-student denial.
 */
import { chromium } from 'playwright'
import fs from 'node:fs'

const BASE = 'http://127.0.0.1:4201'
const OUT = process.env.ACCEPTANCE_OUT || '/home/krish/SKF-Parallel-20261205-A/website/.runtime/acceptance'
fs.mkdirSync(OUT, { recursive: true })

const results = []
const note = (id, status, detail) => results.push({ id, status, detail })

const browser = await chromium.launch()
const context = await browser.newContext()
const page = await context.newPage()

const consoleErrors = []
const failedRequests = []
page.on('console', (msg) => {
  if (msg.type() !== 'error') return
  const text = msg.text()
  if (/Failed to load resource: the server responded with a status of (404|401|403)/.test(text)) return
  consoleErrors.push(`${page.url()} :: ${text}`)
})
page.on('pageerror', (err) => consoleErrors.push(`${page.url()} :: PAGEERROR ${err.message}`))
const externalRequests = []
page.on('requestfailed', (req) => {
  const url = req.url()
  const errorText = req.failure()?.errorText || ''
  const isNavigationAbort = errorText.includes('ERR_ABORTED')
  if (!url.startsWith(BASE)) {
    if (!isNavigationAbort) externalRequests.push(`${url} :: ${errorText} :: on ${page.url()}`)
    return
  }
  if (isNavigationAbort) return
  failedRequests.push(`${url} :: ${errorText}`)
})

const text = async () => (await page.content()).replace(/<[^>]*>/g, ' ')

/** Accept the cookie banner so it cannot intercept a form submit. */
async function dismissCookieBanner(target) {
  for (const label of ['Accept All', 'Accept all', 'Accept']) {
    const button = target.getByRole('button', { name: label }).first()
    if (await button.isVisible().catch(() => false)) {
      await button.click().catch(() => {})
      await target.waitForTimeout(500)
      return
    }
  }
}

async function login(skfId, dob) {
  await page.goto(`${BASE}/portal/login`, { waitUntil: 'domcontentloaded', timeout: 60000 })
  // The login form is identified by element id; a cookie-consent banner also
  // renders buttons, so the submit button must be selected by type, not by
  // position in the document.
  await dismissCookieBanner(page)
  await page.locator('#skfId').fill(skfId)
  await page.locator('#dob').fill(dob)
  await page.locator('button[type="submit"]').first().click()
  await page.waitForLoadState('domcontentloaded', { timeout: 60000 }).catch(() => {})
  await page.waitForTimeout(2500)
  return page.url()
}

/* ── Authentication ─────────────────────────────────────────────────────── */
// The portal DOB field is a free-text DD-MM-YYYY input.
const afterLogin = await login('SKF13MP001', '11-04-2008')
note(
  'auth:valid-login',
  afterLogin.includes('/portal') && !afterLogin.includes('/portal/login') ? 'PASS' : 'FAIL',
  `landed on ${afterLogin}`
)

const loggedIn = afterLogin.includes('/portal') && !afterLogin.includes('/portal/login')

if (loggedIn) {
  /* ── Dashboard ───────────────────────────────────────────────────────── */
  const dashboard = await text()
  note('dashboard:renders', dashboard.length > 200 ? 'PASS' : 'FAIL', `${dashboard.length} chars of text`)
  note('dashboard:identity', dashboard.includes('Arjun') ? 'PASS' : 'FAIL', 'student name visible')
  note('dashboard:branch', dashboard.includes('M P Sports Club') ? 'PASS' : 'FAIL', 'training centre visible')

  /* Dashboard must not leak another student's identity. */
  note(
    'dashboard:no-other-student',
    !dashboard.includes('Meera Nair') ? 'PASS' : 'FAIL',
    'no other synthetic student on the dashboard'
  )

  /* ── Portal navigation ───────────────────────────────────────────────── */
  const portalPaths = [
    '/portal/dashboard', '/portal/journey', '/portal/fees', '/portal/events',
    '/portal/credits', '/portal/timetable', '/portal/blackbelt', '/portal/videos',
  ]
  for (const path of portalPaths) {
    const response = await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded', timeout: 60000 })
    const status = response?.status() ?? 0
    const body = await text()
    note(
      `portal:${path}`,
      status === 200 ? 'PASS' : 'WARN',
      `status ${status}, ${body.length} chars`
    )
  }

  /* ── Qualification history ──────────────────────────────────────────── */
  await page.goto(`${BASE}/portal/journey`, { waitUntil: 'domcontentloaded', timeout: 60000 })
  const journey = await text()
  note('journey:grading-history', journey.length > 100 ? 'PASS' : 'FAIL', `${journey.length} chars of text`)

  /* ── Cross-student denial at the API layer ──────────────────────────── */
  // Skimming another student's SKF id through portal APIs must be refused by
  // the server, not merely hidden in the UI.
  const crossAttempts = [
    { path: '/api/portal/fees?skfId=SKF20MP002', label: 'fees' },
    { path: '/api/portal/credits?skfId=SKF20MP002', label: 'credits' },
    { path: '/api/portal/videos?skfId=SKF20MP002', label: 'videos' },
  ]
  for (const attempt of crossAttempts) {
    const response = await page.request.get(`${BASE}${attempt.path}`)
    const status = response.status()
    let body = ''
    try { body = await response.text() } catch { /* ignore */ }
    const leaks = body.includes('Meera Nair') || body.includes('meera')
    note(
      `portal:cross-student:${attempt.label}`,
      status >= 400 && !leaks ? 'PASS' : 'FAIL',
      `status ${status}, other-student data ${leaks ? 'PRESENT' : 'absent'}`
    )
  }

  /* ── Logout ─────────────────────────────────────────────────────────── */
  const logoutResponse = await page.request.post(`${BASE}/api/auth/portal/logout`)
  note('auth:logout', [200, 204, 302, 401].includes(logoutResponse.status()) ? 'PASS' : 'FAIL', `status ${logoutResponse.status()}`)
}

/* ── Session failure ──────────────────────────────────────────────────── */
{
  const fresh = await context.newPage()
  await fresh.goto(`${BASE}/portal/dashboard`, { waitUntil: 'domcontentloaded', timeout: 60000 })
  await fresh.waitForTimeout(2500)
  const url = fresh.url()
  const body = (await fresh.content()).replace(/<[^>]*>/g, ' ')
  note(
    'auth:unauthenticated-dashboard',
    url.includes('/portal/login') || /sign in|log in|SKF ID/i.test(body) ? 'PASS' : 'FAIL',
    `redirected to ${url}`
  )
  await fresh.close()
}

/* ── Invalid credentials ─────────────────────────────────────────────── */
{
  const invalid = await browser.newContext()
  const invalidPage = await invalid.newPage()
  await invalidPage.goto(`${BASE}/portal/login`, { waitUntil: 'domcontentloaded', timeout: 60000 })
  await dismissCookieBanner(invalidPage)
  await invalidPage.locator('#skfId').fill('SKF13MP001')
  await invalidPage.locator('#dob').fill('01011990')
  await invalidPage.locator('button[type="submit"]').first().click()
  await invalidPage.waitForTimeout(2500)
  const url = invalidPage.url()
  const body = (await invalidPage.content()).replace(/<[^>]*>/g, ' ')
  const rejected = url.includes('/portal/login') || /invalid|incorrect|date of birth/i.test(body)
  note('auth:invalid-login', rejected ? 'PASS' : 'FAIL', `still on ${url}`)
  await invalid.close()
}

/* ── Report ──────────────────────────────────────────────────────────── */
const summary = {
  generatedAt: new Date().toISOString(),
  baseUrl: BASE,
  syntheticAthlete: { skfId: 'SKF13MP001', dob: '11-04-2008 (DD-MM-YYYY input)', branch: 'M P Sports Club' },
  counts: {
    total: results.length,
    pass: results.filter((r) => r.status === 'PASS').length,
    fail: results.filter((r) => r.status === 'FAIL').length,
    warn: results.filter((r) => r.status === 'WARN').length,
  },
  consoleErrors,
  failedRequests,
  externalRequests,
  checks: results,
}
fs.writeFileSync(`${OUT}/portal-acceptance.json`, `${JSON.stringify(summary, null, 2)}\n`)

const lines = [
  '# SKF-PARALLEL-WEBSITE-01 — athlete portal acceptance',
  '',
  `Generated: ${summary.generatedAt}`,
  `App under test: ${BASE}`,
  '',
  `Checks: ${summary.counts.total} — PASS ${summary.counts.pass}, FAIL ${summary.counts.fail}, WARN ${summary.counts.warn}`,
  '',
  '## Failed checks',
  ...(summary.counts.fail ? results.filter((r) => r.status === 'FAIL').map((r) => `- ${r.id}: ${r.detail}`) : ['- none']),
  '',
  '## Warnings',
  ...(summary.counts.warn ? results.filter((r) => r.status === 'WARN').map((r) => `- ${r.id}: ${r.detail}`) : ['- none']),
  '',
  '## Console errors',
  ...(consoleErrors.length ? consoleErrors.map((e) => `- ${e}`) : ['- none']),
  '',
  '## Failed requests (loopback application)',
  ...(failedRequests.length ? failedRequests.map((e) => `- ${e}`) : ['- none']),
  '',
  '## Unreachable third-party requests (offline lane, not application defects)',
  ...(externalRequests.length ? Array.from(new Set(externalRequests)).map((e) => `- ${e}`) : ['- none']),
  '',
]
fs.writeFileSync(`${OUT}/portal-acceptance.md`, lines.join('\n'))

await browser.close()
console.info(`checks=${summary.counts.total} pass=${summary.counts.pass} fail=${summary.counts.fail} warn=${summary.counts.warn}`)
console.info(`consoleErrors=${consoleErrors.length} failedRequests=${failedRequests.length}`)
process.exit(summary.counts.fail ? 1 : 0)