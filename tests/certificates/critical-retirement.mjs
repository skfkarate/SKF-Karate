// Disposable local synthetic data only; no .env / hosted connections.
import pg from 'pg'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
const productionShape=process.argv.includes('--production-shape')
const config={host:'/tmp',port:55473,user:'krish'}
const admin=new pg.Client({...config,database:'postgres'});await admin.connect()
const db=`skf_critical_retirement_${Date.now()}`;await admin.query(`CREATE DATABASE ${db}`)
const c=new pg.Client({...config,database:db});await c.connect()
const migration=await readFile('database/migrations/142_retire_legacy_blackbelt.sql','utf8')
const legacy=await readFile('database/migrations/018_blackbelt_program.sql','utf8')
async function reject(pattern){await assert.rejects(c.query(migration),pattern);await c.query('ROLLBACK');assert.ok((await c.query("SELECT to_regclass('public.bb_candidates') t")).rows[0].t);assert.equal((await c.query("SELECT to_regclass('skf_legacy_archive.blackbelt_retirement_142') t")).rows[0].t,null)}
try {
 await c.query(`DO $$BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END$$; DO $$BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END$$; DO $$BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END$$; CREATE EXTENSION pgcrypto;CREATE SCHEMA auth;CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$SELECT 'service_role'::text$$;
 CREATE TABLE athletes(id text PRIMARY KEY,skf_id text);
 CREATE TABLE fee_records(id text PRIMARY KEY,amount numeric,status text,metadata jsonb);
 CREATE TABLE fee_receipts(receipt_id text PRIMARY KEY,amount numeric);
 CREATE TABLE fee_payment_proofs(id text PRIMARY KEY,amount numeric,status text);
 CREATE TABLE fee_credits(id text PRIMARY KEY,amount numeric);
 INSERT INTO fee_records VALUES ('paid',13000,'paid','{}'),('due',2000,'due','{"temporaryOverride":"black_belt_exam_installment_2026"}'),('waived',2000,'waived','{}');
 INSERT INTO fee_receipts VALUES ('historic-receipt',13000);
 INSERT INTO fee_payment_proofs VALUES ('historic-proof',13000,'approved');`)
 await c.query(migration);await c.query(migration)
 assert.equal((await c.query('SELECT count(*) n FROM skf_legacy_archive.blackbelt_retirement_142')).rows[0].n,'3')
 console.info('PASS retirement: fresh schema without bb tables; exact repeated execution')
 // Reset ONLY our disposable archive to exercise the independent legacy path.
 await c.query('DROP TABLE skf_legacy_archive.blackbelt_retirement_142;DROP SCHEMA skf_legacy_archive;')
 await c.query(legacy)
 if(productionShape) await c.query('ALTER TABLE bb_candidates ADD COLUMN teaching_hours integer DEFAULT 0')
 await c.query(`INSERT INTO bb_programs(id,title,slug,config) VALUES ('00000000-0000-0000-0000-000000000142','SYNTHETIC programme','synthetic','{"oldMapping":{"SYNTHETIC":"mentor"}}');
 INSERT INTO bb_candidates(program_id,skf_id,display_name,weapon_group,bunkai_group,self_defense_day) VALUES ('00000000-0000-0000-0000-000000000142','SYNTHETIC','Synthetic','bo_staff','group_a','saturday');
 INSERT INTO bb_progress_entries(candidate_id,entry_type,title,is_private) SELECT id,'instructor_note','Private synthetic history',true FROM bb_candidates;`)
 if(productionShape) await c.query('UPDATE bb_candidates SET teaching_hours=42')
 await c.query('CREATE VIEW external_legacy_dependency AS SELECT id FROM bb_candidates;')
 await reject(/depend/);await c.query('DROP VIEW external_legacy_dependency')
 console.info('PASS retirement: unexpected view dependency rolls back archive and all removals')
 await c.query(`CREATE FUNCTION hidden_legacy_reference() RETURNS bigint LANGUAGE plpgsql AS $$BEGIN RETURN (SELECT count(*) FROM bb_candidates);END$$;`)
 await reject(/function\/procedure/);await c.query('DROP FUNCTION hidden_legacy_reference()')
 await c.query('ALTER TABLE bb_programs ADD COLUMN unexpected text');await reject(/column signature/);await c.query('ALTER TABLE bb_programs DROP COLUMN unexpected')
 if(productionShape) {
  await c.query('ALTER TABLE bb_candidates RENAME COLUMN teaching_hours TO unknown_hours')
  await reject(/column signature/)
  await c.query('ALTER TABLE bb_candidates RENAME COLUMN unknown_hours TO teaching_hours')
 } else {
  await c.query('ALTER TABLE bb_candidates ADD COLUMN teaching_hours text')
  await reject(/column signature/)
  await c.query('ALTER TABLE bb_candidates DROP COLUMN teaching_hours')
 }
 await c.query('ALTER TABLE bb_candidates OWNER TO service_role');await reject(/ownership/);await c.query('ALTER TABLE bb_candidates OWNER TO krish')
 console.info('PASS retirement: textual function references, unexpected columns and ownership rejected')
 const before={};for(const t of ['bb_programs','bb_candidates','bb_progress_entries','fee_records','fee_receipts','fee_payment_proofs','fee_credits'])before[t]=(await c.query(`SELECT to_jsonb(t) j FROM ${t} t ORDER BY to_jsonb(t)::text`)).rows.map(r=>r.j)
 await c.query(migration);await c.query(migration)
 for(const t of ['bb_programs','bb_candidates','bb_progress_entries']) {
  assert.equal((await c.query('SELECT to_regclass($1) t',[`public.${t}`])).rows[0].t,null)
  const archive=(await c.query('SELECT * FROM skf_legacy_archive.blackbelt_retirement_142 WHERE source_table=$1',[t])).rows[0]
  if(t==='bb_candidates' && productionShape) assert.equal(archive.rows[0].teaching_hours,42)
  assert.deepEqual(archive.rows.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))),before[t].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))))
 }
 for(const t of ['fee_records','fee_receipts','fee_payment_proofs','fee_credits'])assert.deepEqual((await c.query(`SELECT to_jsonb(t) j FROM ${t} t ORDER BY to_jsonb(t)::text`)).rows.map(r=>r.j),before[t])
 assert.equal((await c.query("SELECT has_schema_privilege('service_role','skf_legacy_archive','USAGE') ok")).rows[0].ok,false)
 console.info(`PASS retirement (${productionShape?'production teaching_hours':'original 018'}): full private history/config/progress retained; all financial rows byte-equivalent; service role denied; repeat safe`)
 await c.query("UPDATE skf_legacy_archive.blackbelt_retirement_142 SET row_hash='corrupt' WHERE source_table='bb_programs'")
 await assert.rejects(c.query(migration),/incomplete\/corrupt/);await c.query('ROLLBACK')
 console.info('PASS retirement: corrupt repeat manifest fails safely')
} finally {await c.query('ROLLBACK');await c.end();await admin.query(`DROP DATABASE ${db} WITH (FORCE)`);await admin.end()}
