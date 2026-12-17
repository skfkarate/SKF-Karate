#!/usr/bin/env node
// Read-only storage reconciliation report. Never deletes objects or changes
// bucket visibility. Default is dry-run; there is intentionally no delete flag.
import { readFileSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'
import { createHash } from 'node:crypto'
import { reconcileStorage } from '../../lib/storage/reconciliation.ts'

const CERTIFICATE_BUCKET = process.env.CERTIFICATE_PRIVATE_BUCKET || 'certificate-masters'
const BUCKETS = [
  CERTIFICATE_BUCKET,
  'athlete-profile-photos',
  'gallery-photos',
  'portal-practice-images',
  'branch-timetables',
  'admission-profile-photos',
  'fee-payment-proofs',
]

function loadEnvLocal() {
  try {
    const text = readFileSync(new URL('../.env.local', import.meta.url), 'utf8')
    for (const line of text.split('\n')) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
      if (!match) continue
      const value = match[2].replace(/^['"]|['"]$/g, '')
      if (!process.env[match[1]]) process.env[match[1]] = value
    }
  } catch {
    // Environment may be supplied directly.
  }
}

function extractStoragePath(value, bucket) {
  const text = String(value || '').trim()
  if (!text) return ''
  const marker = `/object/public/${bucket}/`
  const signedMarker = `/object/sign/${bucket}/`
  if (text.includes(marker)) return decodeURIComponent(text.split(marker)[1].split('?')[0])
  if (text.includes(signedMarker)) return decodeURIComponent(text.split(signedMarker)[1].split('?')[0])
  if (/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(text) && !text.startsWith('/')) return text
  return ''
}

function certAssetReferences(config, source) {
  if (!config || typeof config !== 'object') return []
  const refs = []
  if (config.artwork?.path) refs.push({ bucket: CERTIFICATE_BUCKET, path: config.artwork.path, source })
  for (const font of config.fonts || []) {
    if (font?.asset?.path) refs.push({ bucket: CERTIFICATE_BUCKET, path: font.asset.path, source })
  }
  return refs
}

function fixtureReport() {
  const objects = [
    { bucket: CERTIFICATE_BUCKET, path: 'sha256/aa.png', size: 1000 },
    { bucket: CERTIFICATE_BUCKET, path: 'sha256/bb.ttf', size: 200 },
    { bucket: CERTIFICATE_BUCKET, path: 'sha256/orphan.png', size: 500 },
    { bucket: 'athlete-profile-photos', path: 'SKF00AA001/SKF00AA001.webp', size: 300 },
  ]
  const references = [
    { bucket: CERTIFICATE_BUCKET, path: 'sha256/aa.png', source: 'template:1' },
    { bucket: CERTIFICATE_BUCKET, path: 'sha256/aa.png', source: 'certificate:1' },
    { bucket: CERTIFICATE_BUCKET, path: 'sha256/bb.ttf', source: 'template:1' },
    { bucket: 'athlete-profile-photos', path: 'SKF00AA001/SKF00AA001.webp', source: 'athlete:1' },
    { bucket: 'athlete-profile-photos', path: 'SKF00AA002/missing.webp', source: 'athlete:2' },
  ]
  return reconcileStorage(objects, references, '2026-01-01T00:00:00.000Z')
}

async function listObjects(supabase, bucket) {
  const objects = []
  const stack = ['']
  while (stack.length) {
    const prefix = stack.pop()
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await supabase.storage.from(bucket).list(prefix, { limit: 1000, offset })
      if (error) {
        if (String(error.message || '').toLowerCase().includes('not found')) return objects
        throw new Error(`${bucket}: ${error.message}`)
      }
      const entries = data || []
      for (const entry of entries) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name
        if (entry.id === null || entry.id === undefined) {
          stack.push(path)
        } else {
          objects.push({
            bucket,
            path,
            size: Number(entry.metadata?.size || 0),
            updatedAt: entry.updated_at || null,
          })
        }
      }
      if (entries.length < 1000) break
    }
  }
  return objects
}

async function allRows(supabase, table, columns = '*') {
  const rows = []
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabase.from(table).select(columns).range(offset, offset + 999)
    if (error) throw new Error(`${table}: ${error.message}`)
    rows.push(...(data || []))
    if (!data || data.length < 1000) break
  }
  return rows
}

async function liveReport(supabase) {
  const objects = []
  for (const bucket of BUCKETS) {
    try {
      objects.push(...await listObjects(supabase, bucket))
    } catch (error) {
      console.error(`skip ${bucket}: ${error.message}`)
    }
  }

  const references = []
  for (const row of await allRows(supabase, 'certificate_template_versions', 'id,config')) {
    references.push(...certAssetReferences(row.config, `template_version:${row.id}`))
  }
  for (const row of await allRows(supabase, 'certificates', 'enrollment_id,issued_snapshot')) {
    const snapshot = row.issued_snapshot
    if (snapshot?.template) references.push(...certAssetReferences(snapshot.template, `certificate:${row.enrollment_id}`))
  }
  for (const row of await allRows(supabase, 'athletes', 'skf_id,photo_url')) {
    const path = extractStoragePath(row.photo_url, 'athlete-profile-photos')
    if (path) references.push({ bucket: 'athlete-profile-photos', path, source: `athlete:${row.skf_id || 'unknown'}` })
  }
  for (const row of await allRows(supabase, 'gallery_photos', 'id,storage_path,image_url')) {
    const path = extractStoragePath(row.storage_path || row.image_url, 'gallery-photos')
    if (path) references.push({ bucket: 'gallery-photos', path, source: `gallery:${row.id}` })
  }
  for (const row of await allRows(supabase, 'portal_practice_photos', 'id,storage_path')) {
    const path = extractStoragePath(row.storage_path, 'portal-practice-images')
    if (path) references.push({ bucket: 'portal-practice-images', path, source: `practice:${row.id}` })
  }
  for (const row of await allRows(supabase, 'branch_timetables', 'id,image_url,drive_url')) {
    const path = extractStoragePath(row.image_url || row.drive_url, 'branch-timetables')
    if (path) references.push({ bucket: 'branch-timetables', path, source: `timetable:${row.id}` })
  }

  return reconcileStorage(objects, references)
}

function printReport(report) {
  console.log(JSON.stringify(report, null, 2))
  const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(2)} MB`
  console.error('\nRead-only reconciliation (dry-run): no object was deleted.')
  for (const bucket of report.buckets) {
    console.error(`${bucket.bucket}: ${bucket.objects} objects, ${mb(bucket.totalBytes)}, ${bucket.orphanCandidates} orphan candidate(s), ${bucket.missingReferences} missing reference(s)`)
  }
  console.error(`Totals: ${report.totals.objects} objects, ${mb(report.totals.totalBytes)}, ${report.totals.orphanCandidates} orphan candidate(s), ${report.totals.missingReferences} missing reference(s)`)
}

loadEnvLocal()
const url = process.env.NEXT_PUBLIC_SUPABASE_URL
const key = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!url || !key) {
  if (process.argv.includes('--fixture')) {
    printReport(fixtureReport())
    process.exit(0)
  }
  console.error('Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or run with --fixture for a local sample.')
  process.exit(2)
}

const report = await liveReport(createClient(url, key, { auth: { persistSession: false } }))
printReport(report)
const reportHash = createHash('sha256').update(JSON.stringify(report)).digest('hex')
console.error(`Report hash: ${reportHash}`)
