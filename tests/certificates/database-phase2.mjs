import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
export async function qualifyPhase2(pool) {
 await pool.query(`
  ALTER TABLE certificate_templates ADD COLUMN program_id uuid REFERENCES programs(id);
  CREATE TABLE staff_accounts(id text PRIMARY KEY, is_active boolean, role text, branch_scope text);
  INSERT INTO staff_accounts VALUES('staff-test',true,'admin','all'),('wrong-branch',true,'instructor','mp'),('fee-viewer',true,'fee_viewer','all');
  CREATE TABLE athletes(skf_id text PRIMARY KEY, first_name text, last_name text, branch_name text);
  INSERT INTO athletes VALUES('SYNTHETIC-17','SYNTHETIC','Exam Candidate','Herohalli');
  CREATE TABLE grading_attempts(attempt_key text PRIMARY KEY, skf_id text, event_id text, previous_belt text, attempted_belt text, awarded_belt text, examiner_name text, assessment_score numeric, grade text, remarks text, result_status text, promotion_type text, exam_date date, applied_to_qualification boolean, needs_review boolean);
  CREATE TABLE grading_promotion_approvals(id uuid DEFAULT gen_random_uuid(), attempt_key text, status text, assessment_revision text, proposed_belt text, approved_by text, approved_by_name text, promotion_type text, approved_at timestamptz DEFAULT now());
  UPDATE programs SET source_event_id='SYNTHETIC-EVENT';
  INSERT INTO grading_attempts VALUES('SYNTHETIC-ATTEMPT','SYNTHETIC-17','SYNTHETIC-EVENT','brown-i','Shodan','Shodan','SYNTHETIC EXAMINER',90,'A','','pass','single','2000-01-01',true,false);
 `)
 const authority = await readFile('database/migrations/081_grading_promotion_approvals.sql','utf8')
 await pool.query(authority.slice(authority.indexOf('CREATE OR REPLACE FUNCTION grading_assessment_revision('), authority.indexOf('-- ── Approve one')))
 await pool.query(authority.slice(authority.indexOf('CREATE OR REPLACE FUNCTION valid_grading_promotion_approval('), authority.indexOf('-- ── Apply one')))
 await pool.query(await readFile('database/migrations/138_certificate_template_versions.sql','utf8'))
 const { rows:[c] } = await pool.query("SELECT * FROM certificates WHERE skf_id='SYNTHETIC-17'")
 const { rows:[family] } = await pool.query('INSERT INTO certificate_templates(program_id) VALUES($1) RETURNING id',[c.program_id])
 const base = JSON.parse(await readFile('/tmp/skf-certificate-evidence/synthetic-snapshot.json','utf8'))
 const config = {...base.template, familyId:family.id}
 const createVersion = async purpose => (await pool.query('SELECT * FROM create_certificate_template_version($1,$2,$3)',[family.id,{...config,purpose},'staff-test'])).rows[0]
 const synthetic = await createVersion('synthetic')
 await pool.query('SELECT approve_certificate_template_version($1,$2,$3)',[synthetic.id,'staff-test',{compositionHash:'a'.repeat(64),reviewNote:'SYNTHETIC LOCAL REVIEW ONLY'}])
 let snapshot = {...base,templateVersionId:synthetic.id,template:synthetic.config,fieldValues:{...base.fieldValues,student_name:'SYNTHETIC Exam Candidate',certificate_number:c.certificate_number,skf_id:c.skf_id},verifyUrl:`https://www.skfkarate.org/verify/c/${c.certificate_number}`,issuer:'Sports Karate-Do Fitness & Self Defence Association'}
 const issue = (actor='staff-test')=>pool.query('SELECT * FROM issue_certificate($1,$2,$3,$4,$5)',[c.enrollment_id,snapshot.templateVersionId,snapshot,actor,'SYNTHETIC-ATTEMPT'])
 await assert.rejects(issue(),/official template/)
 config.version=2
 // Template creation and approval are branch-scoped server-side, not only in UI.
 await assert.rejects(pool.query('SELECT * FROM create_certificate_template_version($1,$2,$3)',[family.id,{...config,version:2},'wrong-branch']),/branch/)
 await assert.rejects(pool.query('SELECT * FROM create_certificate_template_version($1,$2,$3)',[family.id,{...config,version:2},'fee-viewer']),/staff identity/)
 const official = await createVersion('official')
 await assert.rejects(pool.query('SELECT approve_certificate_template_version($1,$2,$3)',[official.id,'wrong-branch',{compositionHash:'a'.repeat(64),reviewNote:'SYNTHETIC LOCAL REVIEW ONLY'}]),/branch/)
 await pool.query('SELECT approve_certificate_template_version($1,$2,$3)',[official.id,'staff-test',{compositionHash:'a'.repeat(64),reviewNote:'SYNTHETIC LOCAL REVIEW ONLY'}])
 snapshot={...snapshot,templateVersionId:official.id,template:official.config}
 await assert.rejects(issue(),/assignment/)
 await pool.query('INSERT INTO certificate_template_assignments(program_id,belt_level,template_id,template_version_id) VALUES($1,$2,$3,$4)',[c.program_id,'Shodan',family.id,official.id])
 await assert.rejects(issue(),/qualification/)
 await pool.query("INSERT INTO grading_promotion_approvals(attempt_key,status,assessment_revision,proposed_belt,approved_by,approved_by_name,promotion_type) VALUES('SYNTHETIC-ATTEMPT','approved',grading_assessment_revision('SYNTHETIC-ATTEMPT'),'Shodan','independent-reviewer','Synthetic independent reviewer','single')")
 await assert.rejects(issue('wrong-branch'),/branch/)
 await assert.rejects(issue('fee-viewer'),/staff identity/)
 await pool.query("UPDATE grading_attempts SET result_status='fail'")
 await assert.rejects(issue(),/qualification/)
 await pool.query("UPDATE grading_attempts SET result_status='pass'")
 await assert.rejects(pool.query("UPDATE certificate_template_versions SET config='{}' WHERE id=$1",[official.id]),/immutable/)
 await assert.rejects(pool.query("UPDATE certificates SET status='issued' WHERE enrollment_id=$1",[c.enrollment_id]),/workflow/)
 const issued = (await issue()).rows[0]
 assert.equal(issued.status,'issued'); assert.equal(issued.certificate_number,c.certificate_number)
 assert.equal((await issue()).rows[0].render_hash,issued.render_hash)
 assert.equal(Number((await pool.query("SELECT count(*) FROM certificate_audit_events WHERE action='issued'")).rows[0].count),1)
 await assert.rejects(pool.query("UPDATE certificates SET issued_snapshot='{}' WHERE enrollment_id=$1",[c.enrollment_id]),/immutable/)
 await pool.query("UPDATE certificate_template_versions SET state='retired',retired_at=now() WHERE id=$1",[official.id])
 assert.deepEqual((await pool.query('SELECT issued_snapshot FROM certificates WHERE enrollment_id=$1',[c.enrollment_id])).rows[0].issued_snapshot,snapshot)
 await assert.rejects(pool.query('SELECT change_certificate_status($1,$2,$3,$4)',[c.enrollment_id,'revoked','wrong-branch','Synthetic revocation test']),/branch/)
 await assert.rejects(pool.query('SELECT change_certificate_status($1,$2,$3,$4)',[c.enrollment_id,'void','staff-test','Synthetic invalid transition']),/transition/)
 await pool.query('SELECT change_certificate_status($1,$2,$3,$4)',[c.enrollment_id,'revoked','staff-test','Synthetic revocation test'])
 assert.equal((await pool.query('SELECT status FROM certificates WHERE enrollment_id=$1',[c.enrollment_id])).rows[0].status,'revoked')
 await assert.rejects(pool.query("DELETE FROM certificates WHERE enrollment_id=$1",[c.enrollment_id]),/cannot be deleted/)
 console.info('PASS Phase 2: synthetic/wrong/unassigned templates, unapproved/failed qualifications, cross-branch and wrong-role issuance rejected; approved issuance is atomic/retry-safe; immutable snapshots/versions, retirement and audited revocation verified.')
}
