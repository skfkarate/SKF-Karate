// Synthetic only: final C/D identity and category qualification after migrations 137-140.
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
export async function qualifyPhase5(pool) {
 const before = (await pool.query('SELECT enrollment_id,certificate_number,issued_snapshot,render_hash,template_version_id FROM certificates ORDER BY enrollment_id')).rows
 const prior = Number((await pool.query('SELECT last_value FROM certificate_registration_seq')).rows[0].last_value)
 // Consume an abandoned sequence value: migration must never rewind it.
 await pool.query("SELECT setval('certificate_registration_seq',$1,true)",[prior+5])
 await pool.query(await readFile('database/migrations/141_certificate_cd_registration.sql','utf8'))
 assert.deepEqual((await pool.query('SELECT enrollment_id,certificate_number,issued_snapshot,render_hash,template_version_id FROM certificates ORDER BY enrollment_id')).rows,before)
 assert.equal(Number((await pool.query('SELECT last_value FROM certificate_registration_seq')).rows[0].last_value),prior+5)
 await pool.query(`INSERT INTO events(id,name,type,hosting_branch,participants,certificate_category) VALUES
 ('FINAL-D','SYNTHETIC Dan Examination','grading','Herohalli','[{"skfId":"FINAL-D1"},{"skfId":"FINAL-D2"}]','D'),
 ('FINAL-C','SYNTHETIC Kyu Examination','grading','Herohalli','[{"skfId":"FINAL-C1"},{"skfId":"FINAL-C2"}]','C');
 INSERT INTO athletes(skf_id,first_name,last_name,branch_name) VALUES
 ('FINAL-D1','SYNTHETIC','Dan One','Herohalli'),('FINAL-D2','SYNTHETIC','Dan Two','Herohalli'),
 ('FINAL-C1','SYNTHETIC','Kyu One','Herohalli'),('FINAL-C2','SYNTHETIC','Kyu Two','Herohalli');`)
 const qualificationBefore = (await pool.query('SELECT * FROM grading_attempts ORDER BY attempt_key')).rows
 const reserve=(event,ids)=>pool.query('SELECT * FROM reserve_event_certificates($1,$2,$3,true)',[event,ids,'hero-instructor'])
 await pool.query(`UPDATE events SET participants=jsonb_set(participants,'{1,registrationWithdrawn}','true') WHERE id='FINAL-D'`)
 await assert.rejects(reserve('FINAL-D',['FINAL-D1','FINAL-D2']),/authorized examination roster/)
 assert.equal(Number((await pool.query('SELECT last_value FROM certificate_registration_seq')).rows[0].last_value),prior+5)
 await pool.query(`UPDATE events SET participants=jsonb_set(participants,'{1,registrationWithdrawn}','false') WHERE id='FINAL-D'`)
 const results=await Promise.all(Array.from({length:24},(_,i)=>i%2 ? reserve('FINAL-D',['FINAL-D1','FINAL-D2']) : reserve('FINAL-C',['FINAL-C1','FINAL-C2'])))
 const rows=(await pool.query("SELECT * FROM certificates WHERE skf_id LIKE 'FINAL-%' ORDER BY certificate_serial")).rows
 assert.equal(rows.length,4)
 assert.equal(new Set(results.flatMap(r=>r.rows.map(c=>c.certificate_number))).size,4)
 assert.equal(new Set(rows.map(r=>Number(r.certificate_serial))).size,4)
 assert.equal(Number(rows[0].certificate_serial),prior+6)
 assert.ok(rows.every(c=>c.status==='draft' && c.certificate_number.startsWith(c.skf_id.startsWith('FINAL-D')?'SKF-D-':'SKF-C-')))
 const d=rows.find(c=>c.skf_id==='FINAL-D1'),c=rows.find(c=>c.skf_id==='FINAL-C1')
 assert.equal((await reserve('FINAL-D',['FINAL-D1'])).rows[0].certificate_number,d.certificate_number)
 const enrollments=(await pool.query("SELECT * FROM enrollments WHERE skf_id LIKE 'FINAL-%'")).rows
 assert.ok(enrollments.every(e=>e.status==='enrolled' && !e.belt_level && !e.completion_date && !e.certificate_unlocked))
 assert.deepEqual((await pool.query('SELECT * FROM grading_attempts ORDER BY attempt_key')).rows,qualificationBefore)
 await assert.rejects(pool.query('SELECT * FROM reserve_certificate($1,$2)',[d.enrollment_id,'belt_exam']),/authoritative examination category/)
 await assert.rejects(pool.query('SELECT * FROM reserve_certificate($1,$2)',[c.enrollment_id,'black_belt_exam']),/authoritative examination category/)
 await assert.rejects(pool.query("UPDATE certificates SET certificate_number=replace(certificate_number,'SKF-D','SKF-C') WHERE enrollment_id=$1",[d.enrollment_id]),/immutable/)
 await assert.rejects(pool.query("UPDATE certificates SET certificate_type='belt_exam' WHERE enrollment_id=$1",[d.enrollment_id]),/immutable/)
 // Verify constraints independently of the allocation trigger: even an import
 // bypassing the trigger cannot create a second prefix for the same suffix.
 const client=await pool.connect()
 try {
  await client.query('BEGIN')
  await client.query('ALTER TABLE certificates DISABLE TRIGGER trg_assign_certificate_registration_number')
  await client.query('ALTER TABLE certificates DISABLE TRIGGER certificate_lifecycle_guard')
  await client.query('SAVEPOINT collision')
  await assert.rejects(client.query('UPDATE certificates SET certificate_number=$1,certificate_serial=$2 WHERE enrollment_id=$3',[d.certificate_number.replace('SKF-D','SKF-C'),d.certificate_serial,c.enrollment_id]),/unique|duplicate/)
  await client.query('ROLLBACK TO SAVEPOINT collision')
  await assert.rejects(client.query("UPDATE certificates SET certificate_number='SKF-C-0010017' WHERE enrollment_id=$1",[c.enrollment_id]),/certificate_numeric_identity/)
 } finally { await client.query('ROLLBACK');client.release() }
 assert.equal(Number((await pool.query("SELECT count(*) FROM certificate_audit_events WHERE action='identity_allocated'")).rows[0].count),4)
 // An official-template purpose must be present and valid; NULL never bypasses.
 const family=(await pool.query('SELECT id FROM certificate_templates LIMIT 1')).rows[0]
 for(const purpose of [undefined,null,'invalid','synthetic']) {
  const next=Number((await pool.query('SELECT coalesce(max(version),0)+1 AS v FROM certificate_template_versions WHERE family_id=$1',[family.id])).rows[0].v)
  const config={familyId:family.id,version:next,...(purpose===undefined?{}:{purpose})}
  const t=(await pool.query('SELECT * FROM create_certificate_template_version($1,$2,$3)',[family.id,config,'staff-test'])).rows[0]
  await pool.query('SELECT approve_certificate_template_version($1,$2,$3)',[t.id,'staff-test',{compositionHash:'f'.repeat(64),reviewNote:'Synthetic negative-purpose test'}])
  await assert.rejects(pool.query('SELECT * FROM issue_certificate($1,$2,$3,$4,$5)',[d.enrollment_id,t.id,{},'staff-test','no-real-attempt']),/official template/)
 }
 console.info('PASS Phase 5: 24 mixed C/D concurrent batch retries -> 4 global identities; sequence gaps retained; suffix collision/import rejected; prefix/type immutable; server category manipulation rejected; historical evidence unchanged; no grade/result/unlock writes; NULL/invalid/synthetic purposes rejected.')
}
