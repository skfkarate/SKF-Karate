import {readFile} from 'node:fs/promises'
import assert from 'node:assert/strict'
export async function qualifyPhase3(pool){
 await pool.query(`
   ALTER TABLE programs ADD COLUMN has_belt_subtypes boolean DEFAULT false,ADD COLUMN is_active boolean DEFAULT true;
   CREATE UNIQUE INDEX idx_programs_source_event_id ON programs(source_event_id) WHERE source_event_id IS NOT NULL;
   CREATE TABLE events(id text PRIMARY KEY,name text,type text,hosting_branch text,participants jsonb);
   INSERT INTO athletes VALUES('SYNTHETIC-19','SYNTHETIC','Nineteen','Herohalli'),('SYNTHETIC-20','SYNTHETIC','Twenty','Herohalli'),('SYNTHETIC-21','SYNTHETIC','TwentyOne','MP Sports Club');
   INSERT INTO events VALUES('SYNTHETIC-FUTURE-EXAM','SYNTHETIC Dan Examination','grading','Herohalli','[{"skfId":"SYNTHETIC-19"},{"skfId":"SYNTHETIC-20"},{"skfId":"SYNTHETIC-21"}]');
   INSERT INTO staff_accounts VALUES('hero-instructor',true,'instructor','hero');
 `)
 await pool.query(await readFile('database/migrations/139_certificate_roster_reservations.sql','utf8'))
 const reserve=(ids=['SYNTHETIC-19','SYNTHETIC-20'],actor='hero-instructor',approved=true)=>pool.query('SELECT * FROM reserve_event_certificates($1,$2,$3,$4)',['SYNTHETIC-FUTURE-EXAM',ids,actor,approved])
 const before=Number((await pool.query('SELECT count(*) FROM certificates')).rows[0].count)
 await assert.rejects(reserve(undefined,undefined,false),/allocation approval/)
 await assert.rejects(reserve(['SYNTHETIC-22']),/not on authorized/)
 await assert.rejects(reserve(['SYNTHETIC-19','SYNTHETIC-21']),/branch/)
 await assert.rejects(reserve(['SYNTHETIC-19','SYNTHETIC-19']),/distinct/)
 assert.equal(Number((await pool.query('SELECT count(*) FROM certificates')).rows[0].count),before)
 const results=await Promise.all(Array.from({length:12},()=>reserve()))
 assert.equal(new Set(results.flatMap(r=>r.rows.map(c=>c.certificate_number))).size,2)
 assert.ok(results.every(r=>r.rows.every(c=>c.status==='draft'&&Object.keys(c.issued_snapshot).length===0)))
 const enrolments=(await pool.query("SELECT e.* FROM enrollments e JOIN programs p ON p.id=e.program_id WHERE p.source_event_id='SYNTHETIC-FUTURE-EXAM'")).rows
 assert.equal(enrolments.length,2)
 assert.ok(enrolments.every(e=>e.status==='enrolled'&&!e.certificate_unlocked&&!e.belt_level&&!e.completion_date))
 assert.equal(Number((await pool.query("SELECT count(*) FROM grading_attempts WHERE event_id='SYNTHETIC-FUTURE-EXAM'")).rows[0].count),0)
 assert.equal(Number((await pool.query("SELECT count(*) FROM certificate_audit_events WHERE action='reserved'")).rows[0].count),2)
 console.info('PASS Phase 3: selected-roster approval enforced; absent/cross-branch/duplicate candidates rejected atomically; 12 concurrent batch retries -> 2 permanent draft identities; no grades, dates, results or qualification unlocks created.')
}
