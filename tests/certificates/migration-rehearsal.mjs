// Disposable local PostgreSQL rehearsal for the prepared certificate
// migrations. It never reads .env and never connects to a hosted database.
//
//   node tests/certificates/migration-rehearsal.mjs
//
// Fresh path:  schema.sql -> 041 -> 134 -> 135 -> 136 -> 137 -> 138 -> 139 -> 140
// Upgrade path: schema.sql -> 041 -> seed issued history -> 137 -> 138 -> 139 -> 140
//
// 134 (team treasury) depends on public.fee_removals, which only migration 041
// creates. The authoritative schema.sql does not contain that legacy table, so
// a bare schema.sql + 134 rehearsal is expected to fail.
import pg from 'pg'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const config = {
  host: '/tmp',
  port: 55473,
  user: process.env.SKF_PG_USER || 'krish',
  database: 'postgres',
}
const MIGRATIONS = [
  'database/migrations/134_team_treasury.sql',
  'database/migrations/135_team_push.sql',
  'database/migrations/136_admission_claims.sql',
  'database/migrations/063_grading_attempts.sql',
  'database/migrations/066_staff_account_instructor_role.sql',
  'database/migrations/081_grading_promotion_approvals.sql',
  'database/migrations/110_grading_approval_integrity.sql',
  'database/migrations/114_c1_c2_publication_integrity.sql',
  'database/migrations/116_belt_authority_guard.sql',
  'database/migrations/117_apply_grading_promotion_idempotent_outcome.sql',
  'database/migrations/126_grading_approval_idempotency.sql',
  'database/migrations/137_certificate_registry_integrity.sql',
  'database/migrations/138_certificate_template_versions.sql',
  'database/migrations/139_certificate_roster_reservations.sql',
  'database/migrations/140_certificate_historical_recovery.sql',
  'database/migrations/141_certificate_cd_registration.sql',
  'database/migrations/144_historical_installment_amount_guard.sql',
  'database/migrations/143_generic_dan_authority.sql',
  // Simulate the final contract after compatible applications have drained.
  'database/migrations/142_retire_legacy_blackbelt.sql',
]

const pass = (label, detail = '') => console.info(`PASS ${label}${detail ? ` — ${detail}` : ''}`)
const admin = new pg.Client(config)
await admin.connect()
const created = []

async function createDatabase(label) {
  const name = `skf_migration_${label}_${Date.now()}_${created.length}`
  await admin.query(`CREATE DATABASE ${name}`)
  created.push(name)
  const client = new pg.Client({ ...config, database: name })
  await client.connect()
  return { name, client }
}

async function apply(client, file) {
  await client.query(await readFile(file, 'utf8'))
}

async function bootstrap(client) {
  // Minimum Supabase stand-ins required by the authoritative schema. These
  // objects exist natively in a hosted Supabase project.
  await client.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$SELECT 'service_role'::text$$;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT NULL::uuid$$;
    DO $$BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END$$;
    DO $$BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END$$;
    DO $$BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END$$;
    CREATE SCHEMA IF NOT EXISTS storage;
    CREATE TABLE IF NOT EXISTS storage.buckets (
      id text PRIMARY KEY,
      name text,
      public boolean DEFAULT false,
      allowed_mime_types text[],
      file_size_limit bigint,
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS storage.objects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      bucket_id text REFERENCES storage.buckets(id),
      name text,
      owner uuid,
      metadata jsonb,
      path_tokens text[],
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now()
    );
  `)
}

async function seedHistory(client) {
  const { rows: [program] } = await client.query(
    `INSERT INTO programs(name,type,branch,source_event_id)
     VALUES('SYNTHETIC MIGRATION EXAM','belt_exam','M P Sports Club','SYNTHETIC-MIGRATION-1') RETURNING *`
  )
  const { rows: [template] } = await client.query(
    `INSERT INTO certificate_templates(program_id,belt_level,template_image_url)
     VALUES($1,'Shodan','synthetic://migration/template.png') RETURNING *`,
    [program.id]
  )
  for (const [index, student] of ['SYNTHETIC-MIG-1', 'SYNTHETIC-MIG-2'].entries()) {
    await client.query(
      `INSERT INTO athletes(id,skf_id,first_name,last_name,date_of_birth,branch_name,current_belt,join_date)
       VALUES($1,$2,'SYNTHETIC','Migration',$3,'M P Sports Club','black','2018-01-01')`,
      [`ath_migration_${index}`, student, `2000-01-0${index + 1}`]
    )
  }
  const { rows: [enrollment1] } = await client.query(
    `INSERT INTO enrollments(skf_id,program_id,status,belt_level,completion_date)
     VALUES('SYNTHETIC-MIG-1',$1,'completed','Shodan','2019-03-04') RETURNING *`,
    [program.id]
  )
  const { rows: [enrollment2] } = await client.query(
    `INSERT INTO enrollments(skf_id,program_id,status,belt_level,completion_date)
     VALUES('SYNTHETIC-MIG-2',$1,'completed','Shodan','2019-03-04') RETURNING *`,
    [program.id]
  )
  const snapshot = {
    version: 2,
    qualification: 'Shodan',
    examinationDate: '2019-03-04',
    issueDate: '2019-04-05',
    fieldValues: { certificate_number: 'SKF-C-010001', skf_id: 'SYNTHETIC-MIG-1' },
  }
  const { rows: [first] } = await client.query(
    `INSERT INTO certificates(enrollment_id,skf_id,program_id,certificate_type,status,issued_at,issued_snapshot,certificate_number)
     VALUES($1,'SYNTHETIC-MIG-1',$2,'belt_exam','issued','2019-04-05T10:30:00Z',$3,'SKF-C-010001') RETURNING *`,
    [enrollment1.id, program.id, snapshot]
  )
  // Simulate a pre-137 registry whose visible serial drifted from its number.
  // The historical number itself must remain untouched by the migration.
  await client.query('ALTER TABLE certificates DISABLE TRIGGER trg_assign_certificate_registration_number')
  const driftSnapshot = {
    ...snapshot,
    fieldValues: { certificate_number: 'SKF-C-010002', skf_id: 'SYNTHETIC-MIG-2' },
  }
  const { rows: [drifted] } = await client.query(
    `INSERT INTO certificates(enrollment_id,skf_id,program_id,certificate_type,status,issued_at,issued_snapshot,certificate_serial,certificate_number)
     VALUES($1,'SYNTHETIC-MIG-2',$2,'belt_exam','issued','2019-04-06T10:30:00Z',$3,4321,'SKF-C-010002') RETURNING *`,
    [enrollment2.id, program.id, driftSnapshot]
  )
  await client.query('ALTER TABLE certificates ENABLE TRIGGER trg_assign_certificate_registration_number')
  assert.equal(Number(first.certificate_serial), 10001)
  assert.equal(Number(drifted.certificate_serial), 4321)
  return { program, template, enrollment1, enrollment2, first, drifted, snapshot, driftSnapshot }
}

async function assertCertifiedObjects(client, label) {
  const { rows: tables } = await client.query(`
    SELECT tablename FROM pg_tables
    WHERE schemaname='public' AND tablename IN (
      'certificate_audit_events','certificate_template_versions','certificate_template_assignments'
    ) ORDER BY tablename
  `)
  assert.deepEqual(tables.map((row) => row.tablename), [
    'certificate_audit_events',
    'certificate_template_assignments',
    'certificate_template_versions',
  ])
  const { rows: columns } = await client.query(`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema='public' AND table_name='certificates'
      AND column_name IN ('template_version_id','qualification_attempt_key','superseded_by','reconstruction_snapshot','reconstruction_hash','reconstruction_at')
    ORDER BY column_name
  `)
  assert.deepEqual(columns.map((row) => row.column_name), [
    'qualification_attempt_key',
    'reconstruction_at',
    'reconstruction_hash',
    'reconstruction_snapshot',
    'superseded_by',
    'template_version_id',
  ])
  const { rows: functions } = await client.query(`
    SELECT proname FROM pg_proc
    WHERE pronamespace='public'::regnamespace AND proname IN (
      'reserve_certificate','issue_certificate','change_certificate_status',
      'reserve_event_certificates','reconstruct_historical_certificate',
      'assign_certificate_registration_number'
    ) ORDER BY proname
  `)
  assert.deepEqual(functions.map((row) => row.proname), [
    'assign_certificate_registration_number',
    'change_certificate_status',
    'issue_certificate',
    'reconstruct_historical_certificate',
    'reserve_certificate',
    'reserve_event_certificates',
  ])
  const { rows: triggers } = await client.query(`
    SELECT tgname FROM pg_trigger
    WHERE tgrelid='public.certificates'::regclass AND NOT tgisinternal
      AND tgname IN ('trg_assign_certificate_registration_number','certificate_lifecycle_guard')
    ORDER BY tgname
  `)
  assert.deepEqual(triggers.map((row) => row.tgname), [
    'certificate_lifecycle_guard',
    'trg_assign_certificate_registration_number',
  ])
  const { rows: [statusCheck] } = await client.query(`
    SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
    WHERE conrelid='public.certificates'::regclass AND conname='certificates_status_check'
  `)
  assert.match(statusCheck.definition, /superseded/)
  pass(`${label}: certified objects`, 'tables, columns, functions, triggers, status check')
}

async function freshPath() {
  const { client } = await createDatabase('fresh')
  try {
    await bootstrap(client)
    pass('fresh: Supabase stand-ins', 'auth.role/auth.uid, roles, storage tables')
    await apply(client, 'database/schema.sql')
    pass('fresh: database/schema.sql')
    await apply(client, 'database/migrations/041_fee_removals.sql')
    pass('fresh: 041_fee_removals.sql', '134 dependency')
    for (const file of MIGRATIONS) {
      await apply(client, file)
      pass(`fresh: ${file.split('/').pop()}`)
    }
    await assertCertifiedObjects(client, 'fresh')
    const { rows: [freshSize] } = await client.query(
      `SELECT pg_size_pretty(pg_database_size(current_database())) AS database_size,
              pg_size_pretty(pg_total_relation_size('public.certificates')) AS certificates_size`
    )
    pass('fresh: database bytes', `database ${freshSize.database_size}; certificates ${freshSize.certificates_size}`)

    const { rows: [program] } = await client.query(
      `INSERT INTO programs(name,type) VALUES('SYNTHETIC POST-MIGRATION EXAM','belt_exam') RETURNING *`
    )
    await client.query(
      `INSERT INTO athletes(id,skf_id,first_name,last_name,date_of_birth,branch_name,current_belt,join_date)
       VALUES('ath_post_migration','SYNTHETIC-POST-1','SYNTHETIC','Post','2001-02-03','M P Sports Club','black','2019-01-01')`
    )
    const { rows: [enrollment] } = await client.query(
      `INSERT INTO enrollments(skf_id,program_id,status) VALUES('SYNTHETIC-POST-1',$1,'enrolled') RETURNING *`,
      [program.id]
    )
    const { rows: [allocated] } = await client.query(
      `INSERT INTO certificates(enrollment_id,skf_id,program_id,certificate_type,status)
       VALUES($1,'SYNTHETIC-POST-1',$2,'belt_exam','draft') RETURNING *`,
      [enrollment.id, program.id]
    )
    // Migration 137 marks the last reserved slot (010016) as already consumed
    // so a restored production registry can never reissue it. A blank schema
    // therefore continues at 010017, not 010016.
    assert.equal(allocated.certificate_number, 'SKF-C-010017')
    assert.equal(Number(allocated.certificate_serial), 10017)
    pass('fresh: first allocation', 'SKF-C-010017 (010001–010016 reserved)')

    await client.query('BEGIN')
    let rejected = false
    try {
      await client.query('SAVEPOINT explicit_number')
      await client.query(
        `INSERT INTO certificates(enrollment_id,skf_id,certificate_number,status)
         VALUES($1,'SYNTHETIC-POST-1','SKF-C-010099','draft')`,
        [enrollment.id]
      )
    } catch (error) {
      rejected = /Database allocates certificate identities|duplicate key/.test(String(error.message))
      await client.query('ROLLBACK TO SAVEPOINT explicit_number')
    }
    await client.query('ROLLBACK')
    assert.equal(rejected, true)
    pass('fresh: application cannot choose a number')
  } finally {
    await client.end()
  }
}

async function upgradePath() {
  const { client } = await createDatabase('upgrade')
  try {
    await bootstrap(client)
    await apply(client, 'database/schema.sql')
    await apply(client, 'database/migrations/041_fee_removals.sql')
    const seeded = await seedHistory(client)
    pass('upgrade: seeded pre-137 history', 'SKF-C-010001 and SKF-C-010002 issued')

    for (const file of MIGRATIONS.slice(3)) {
      await apply(client, file)
      pass(`upgrade: ${file.split('/').pop()}`)
    }
    await assertCertifiedObjects(client, 'upgrade')

    const { rows: [first] } = await client.query(
      'SELECT * FROM certificates WHERE enrollment_id=$1',
      [seeded.enrollment1.id]
    )
    const { rows: [drifted] } = await client.query(
      'SELECT * FROM certificates WHERE enrollment_id=$1',
      [seeded.enrollment2.id]
    )
    assert.equal(first.certificate_number, 'SKF-C-010001')
    assert.equal(Number(first.certificate_serial), 10001)
    assert.equal(first.status, 'issued')
    assert.deepEqual(first.issued_snapshot, seeded.snapshot)
    assert.equal(first.issued_at.toISOString(), '2019-04-05T10:30:00.000Z')
    assert.equal(drifted.certificate_number, 'SKF-C-010002')
    assert.equal(Number(drifted.certificate_serial), 10002)
    assert.equal(drifted.status, 'issued')
    assert.deepEqual(drifted.issued_snapshot, seeded.driftSnapshot)
    pass('upgrade: historical identity preserved', 'numbers, status, issue dates, snapshots')

    const { rows: events } = await client.query(
      `SELECT * FROM certificate_audit_events WHERE action='serial_reconciled'`
    )
    assert.equal(events.length, 1)
    assert.equal(events[0].enrollment_id, seeded.enrollment2.id)
    assert.equal(events[0].evidence.old_serial, 4321)
    assert.equal(events[0].evidence.number, 'SKF-C-010002')
    pass('upgrade: serial reconciliation audited', 'old serial 4321 -> 10002')

    const { rows: [sequence] } = await client.query(
      `SELECT last_value FROM certificate_registration_seq`
    )
    assert.ok(Number(sequence.last_value) >= 10016)
    pass('upgrade: sequence not rewound', `last_value ${sequence.last_value}`)
  } finally {
    await client.end()
  }
}

let failed = false
try {
  await freshPath()
  await upgradePath()
} catch (error) {
  failed = true
  console.error(`FAIL migration rehearsal — ${error instanceof Error ? error.message : error}`)
  if (error instanceof Error && error.stack) console.error(error.stack)
} finally {
  for (const name of created) {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {})
  }
  await admin.end()
}
if (failed) process.exitCode = 1
