// Disposable database only; never reads application environment files.
import pg from 'pg'
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
const config = { host: '/tmp', port: 55473, user: 'krish', database: 'postgres' }
const admin = new pg.Client(config)
await admin.connect()
const database = `skf_cert_test_${Date.now()}`
await admin.query(`CREATE DATABASE ${database}`)
const pool = new pg.Pool({ ...config, database, max: 20 })
try {
 await pool.query(`
  CREATE EXTENSION pgcrypto;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$SELECT 'service_role'::text$$;
  DO $$BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END$$;
  DO $$BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END$$;
  DO $$BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END$$;
  CREATE TABLE programs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, type text, branch text, source_event_id text);
  CREATE TABLE certificate_templates(id uuid PRIMARY KEY DEFAULT gen_random_uuid());
  CREATE TABLE enrollments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), skf_id text, program_id uuid REFERENCES programs(id), status text DEFAULT 'enrolled', belt_level text, completion_date date, issuer_name text, certificate_unlocked boolean DEFAULT false, updated_at timestamptz, UNIQUE(program_id, skf_id));
  CREATE SEQUENCE certificate_registration_seq START 10016;
  CREATE TABLE certificates(enrollment_id uuid PRIMARY KEY REFERENCES enrollments(id), skf_id text, program_id uuid REFERENCES programs(id), certificate_serial bigint, certificate_number text UNIQUE, verification_code text UNIQUE DEFAULT encode(gen_random_bytes(16),'hex'), certificate_type text DEFAULT 'belt_exam', status text DEFAULT 'draft', issued_at timestamptz DEFAULT now(), prepared_at timestamptz DEFAULT now(), published_at timestamptz, published_by text, template_id uuid REFERENCES certificate_templates(id), issued_snapshot jsonb DEFAULT '{}', render_hash text, revoked_at timestamptz, revoked_reason text, pdf_storage_path text, preview_storage_path text);
  CREATE UNIQUE INDEX idx_certificates_serial ON certificates(certificate_serial);
  CREATE FUNCTION assign_certificate_registration_number() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RETURN NEW; END$$;
  CREATE TRIGGER trg_assign_certificate_registration_number BEFORE INSERT OR UPDATE ON certificates FOR EACH ROW EXECUTE FUNCTION assign_certificate_registration_number();
  INSERT INTO programs(name, type, branch) VALUES('SYNTHETIC EXAM', 'belt_exam', 'Herohalli');
  INSERT INTO enrollments(skf_id, program_id) SELECT 'SYNTHETIC-' || n, id FROM programs, generate_series(1,100) n;
  INSERT INTO certificates(enrollment_id, skf_id, program_id, certificate_serial, certificate_number, status, issued_snapshot)
    SELECT id, skf_id, program_id, substring(skf_id FROM 11)::bigint, 'SKF-C-' || lpad((10000 + substring(skf_id FROM 11)::int)::text,6,'0'), 'issued', '{"version":1,"fieldValues":{"student_name":"Synthetic Historic"}}'
    FROM enrollments WHERE substring(skf_id FROM 11)::int <= 16;
 `)
 // Actual deployed trigger name is recreated here around the tested function.
 await pool.query(await readFile('database/migrations/137_certificate_registry_integrity.sql','utf8'))
 const historical = (await pool.query('SELECT certificate_number, certificate_serial, issued_snapshot FROM certificates ORDER BY certificate_serial')).rows
 assert.equal(historical.length,16)
 assert.equal(historical[15].certificate_number,'SKF-C-010016')
 assert.equal(Number(historical[0].certificate_serial),10001)
 assert.equal(historical[0].issued_snapshot.version,1)
 const ids = (await pool.query("SELECT id FROM enrollments WHERE skf_id IN ('SYNTHETIC-17','SYNTHETIC-18') ORDER BY skf_id")).rows.map(r=>r.id)
 const results = await Promise.all(Array.from({length:30},(_,i)=>pool.query('SELECT * FROM reserve_certificate($1,$2)',[ids[i%2],'black_belt_exam'])))
 const numbers = results.map(r=>r.rows[0].certificate_number)
 assert.equal(new Set(numbers).size,2)
 assert.equal(new Set(results.map(r=>r.rows[0].status)).size,1)
 assert.equal(results[0].rows[0].status,'draft')
 assert.ok(numbers.every(n=>Number(n.slice(6))>10016))
 await assert.rejects(pool.query("UPDATE certificates SET certificate_number='SKF-C-099999' WHERE enrollment_id=$1",[ids[0]]),/immutable/)
 await assert.rejects(pool.query("UPDATE certificates SET issued_snapshot='{}' WHERE certificate_number='SKF-C-010001'"),/immutable/)
 assert.equal(Number((await pool.query('SELECT count(*) FROM certificates')).rows[0].count),18)
 console.info('PASS Phase 1: 16 historical identities/snapshots preserved; 30 concurrent retries -> 2 draft identities; renumbering and evidence edits rejected.')
 if (process.argv.includes('--phase2') || process.argv.includes('--phase3') || process.argv.includes('--phase4')) {
   const { qualifyPhase2 } = await import('./database-phase2.mjs')
   await qualifyPhase2(pool)
   if (process.argv.includes('--phase3') || process.argv.includes('--phase4')) {
     const { qualifyPhase3 } = await import('./database-phase3.mjs')
     await qualifyPhase3(pool)
   }
   if (process.argv.includes('--phase4')) {
     const { qualifyPhase4 } = await import('./database-phase4.mjs')
     await qualifyPhase4(pool)
     const { qualifyPhase5 } = await import('./database-phase5.mjs')
     await qualifyPhase5(pool)
   }
 }
} finally {
 await pool.end()
 await admin.query(`DROP DATABASE ${database}`)
 await admin.end()
}
