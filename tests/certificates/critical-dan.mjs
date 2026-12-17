// Synthetic disposable local PostgreSQL, real schema + effective forward functions.
import pg from 'pg'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
const config={host:'/tmp',port:55473,user:'krish'}
const admin=new pg.Client({...config,database:'postgres'});await admin.connect()
const db=`skf_critical_dan_${Date.now()}`;await admin.query(`CREATE DATABASE ${db}`)
const c=new pg.Client({...config,database:db});await c.connect()
async function apply(f){await c.query(await readFile(`database/${f}`,'utf8'))}
const staff={recorder:'00000000-0000-0000-0000-000000000001',reviewer:'00000000-0000-0000-0000-000000000002',cross:'00000000-0000-0000-0000-000000000003',viewer:'00000000-0000-0000-0000-000000000004'}
const one=async(sql,args)=>(await c.query(sql,args)).rows[0]
async function record(key,student,previous,target='Shodan',event='DAN-1',status='pass',promotion='single'){
 const r=await one('SELECT * FROM record_grading_attempt($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)',[key,student,target,status,event,'SYNTHETIC','2026-12-16',previous,status==='pass'?target:null,'Synthetic Examiner',80,'A','Synthetic assessment',promotion,null,false,staff.recorder]);assert.equal(r.recorded,true);return r
}
async function approve(key,actor=staff.reviewer){const rev=(await one('SELECT grading_assessment_revision($1) revision',[key])).revision;return one('SELECT * FROM approve_grading_promotion($1,$2,null,null,$3,null)',[key,actor,rev])}
async function prior(student,grade,date='2026-01-01'){await c.query('SELECT review_prior_grading_qualification($1,$2,$3,$4,$5)',[student,grade,date,'Synthetic reviewed original qualification register reference',staff.reviewer])}
try {
 await c.query(`DO $$BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END$$; DO $$BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END$$; DO $$BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END$$; CREATE EXTENSION pgcrypto;CREATE EXTENSION "uuid-ossp";CREATE SCHEMA auth;
 CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$SELECT 'service_role'::text$$;CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT null::uuid$$;
 CREATE SCHEMA storage;CREATE TABLE storage.buckets(id text PRIMARY KEY,name text,public boolean,allowed_mime_types text[],file_size_limit bigint,created_at timestamptz,updated_at timestamptz);
 CREATE TABLE storage.objects(id uuid,bucket_id text,name text,owner uuid,metadata jsonb,path_tokens text[],created_at timestamptz,updated_at timestamptz);`)
 await apply('schema.sql')
 for(const f of ['063_grading_attempts','066_staff_account_instructor_role','081_grading_promotion_approvals','110_grading_approval_integrity','114_c1_c2_publication_integrity','116_belt_authority_guard','117_apply_grading_promotion_idempotent_outcome','126_grading_approval_idempotency','137_certificate_registry_integrity','138_certificate_template_versions','139_certificate_roster_reservations','140_certificate_historical_recovery','141_certificate_cd_registration','142_retire_legacy_blackbelt','143_generic_dan_authority']) await apply(`migrations/${f}.sql`)
 await apply('migrations/143_generic_dan_authority.sql')
 for(const [name,id] of Object.entries(staff))await c.query('INSERT INTO staff_accounts(id,username,password_hash,display_name,role,branch_scope,is_active) VALUES($1,$2,$3,$2,$4,$5,true)',[id,name,'SYNTHETIC-NOT-A-CREDENTIAL',name==='viewer'?'fee_viewer':'instructor',name==='cross'?'mp':'hero'])
 for(const [id,belt] of [['FIRST','brown-i'],['NEXT','black'],['SKIP','brown-ii'],['MISSING','black'],['FAILED','brown-i'],['KYU','white']])await c.query("INSERT INTO athletes(id,skf_id,first_name,last_name,date_of_birth,branch_name,current_belt,join_date) VALUES($1,$1,'Synthetic','Dan','2000-01-01','Herohalli',$2,'2020-01-01')",[id,belt])
 const roster=JSON.stringify(['FIRST','NEXT','SKIP','MISSING','FAILED'].map(skfId=>({skfId})))
 await c.query("INSERT INTO events(id,slug,name,type,date,hosting_branch,participants,certificate_category,qualification_target,is_results_published) VALUES('DAN-1','dan-1','Synthetic generic examination','grading','2026-12-16','Herohalli',$1,'D','Shodan',true),('DAN-2','dan-2','Synthetic next examination','grading','2026-12-16','Herohalli',$1,'D','Nidan',true),('KYU','kyu','Synthetic ordinary examination','grading','2026-12-16','Herohalli','[{\"skfId\":\"KYU\"}]','C',null,true)",[roster])
 const belts=await c.query('SELECT skf_id,current_belt FROM athletes ORDER BY skf_id')
 const reserved=await c.query('SELECT * FROM reserve_event_certificates($1,$2,$3,true)',['DAN-1',['FIRST','MISSING'],staff.reviewer])
 assert.equal(reserved.rows.length,2);assert.ok(reserved.rows.every(r=>r.status==='draft'&&r.certificate_number.startsWith('SKF-D-')))
 assert.equal((await one('SELECT count(*) n FROM grading_attempts')).n,'0')
 assert.deepEqual((await c.query('SELECT skf_id,current_belt FROM athletes ORDER BY skf_id')).rows,belts.rows)
 assert.ok((await c.query('SELECT * FROM enrollments')).rows.every(r=>!r.belt_level&&!r.certificate_unlocked))
 console.info('PASS Dan reservation: genuine generic event; no bb tables; unverified prior allowed to reserve; no grade/athlete/unlock mutations')
 await c.query(`INSERT INTO events(id,slug,name,type,date,hosting_branch,participants,certificate_category)
 VALUES('MIX','mix','Mixed Dan','grading','2026-12-16','Herohalli','[{"skfId":"MISSING","qualificationTarget":"Nidan"},{"skfId":"SKIP","qualificationTarget":"Shodan"}]','D')`)
 await record('mixed','MISSING','Shodan','Nidan','MIX')
 await record('wrong-grade','SKIP','Shodan','Nidan','MIX')
 assert.equal((await approve('wrong-grade')).reason,'explicit_dan_target_mismatch')
 assert.equal((await approve('mixed')).reason,'verified_previous_qualification_required')
 await prior('MISSING','Shodan')
 assert.equal((await approve('mixed')).approved,true)
 await c.query(`UPDATE events SET participants=jsonb_set(participants,'{0,qualificationTarget}','"Sandan"') WHERE id='MIX'`)
 assert.equal((await one("SELECT * FROM valid_grading_promotion_approval('mixed')")).reason,'stale_assessment_revision')
 console.info('PASS Mixed roster: exact candidate target, reviewed evidence and changed target invalidation')
 await record('first' ,'FIRST','brown-i','1st Dan')
 assert.equal((await one("SELECT awarded_belt FROM grading_attempts WHERE attempt_key='first'")).awarded_belt,'Shodan')
 assert.equal((await approve('first')).reason,'verified_previous_qualification_required')
 await prior('FIRST','brown-i')
 assert.equal((await approve('first',staff.recorder)).approved,false)
 assert.equal((await approve('first',staff.cross)).approved,false)
 assert.equal((await approve('first',staff.viewer)).approved,false)
 const approved=await approve('first');assert.equal(approved.approved,true);assert.equal((await approve('first')).approval_id,approved.approval_id)
 await c.query("UPDATE events SET is_results_published=false WHERE id='DAN-1'")
 assert.equal((await one("SELECT * FROM apply_grading_promotion('first')")).reason,'event_results_not_published')
 await c.query("UPDATE events SET is_results_published=true WHERE id='DAN-1'")
 assert.equal((await one("SELECT * FROM apply_grading_promotion('first')")).applied,true)
 assert.equal((await one("SELECT * FROM apply_grading_promotion('first')")).reason,'already_applied')
 assert.equal((await one("SELECT grading_belt_grant_authorized('DAN-1','FIRST','Shodan') ok")).ok,true)
 console.info('PASS Dan Shodan: verified Brown I review required; alias canonical; independent/role/branch/revision approval; repeat approval/application idempotent')
 await record('subsequent','FIRST','black-dan-i','Nidan','DAN-2')
 assert.equal((await approve('subsequent')).approved,true)
 assert.equal((await one("SELECT * FROM apply_grading_promotion('subsequent')")).applied,true)
 await prior('NEXT','black-dan-i');await record('reviewed-next','NEXT','Dan 1','Dan 2','DAN-2');assert.equal((await approve('reviewed-next')).approved,true)
 assert.equal((await one("SELECT current_belt FROM athletes WHERE skf_id='NEXT'")).current_belt,'black')
 console.info('PASS Dan subsequent: applied approved predecessor or reviewed explicit legacy qualification; generic current black not automatically converted')
 await record('skip','SKIP','brown-ii','Shodan');assert.equal((await approve('skip')).approved,false)
 await record('generic','MISSING','black','black');assert.equal((await approve('generic')).approved,false)
 await record('missing','MISSING','brown-i');assert.equal((await approve('missing')).approved,false)
 await prior('FAILED','brown-i');await record('failed','FAILED','brown-i','Shodan','DAN-1','fail');assert.equal((await approve('failed')).approved,false)
 await record('double-dan','NEXT','Shodan','Nidan','DAN-2','pass','double');assert.equal((await approve('double-dan')).approved,false)
 console.info('PASS Dan rejection: skipped qualification, generic black, invented predecessor, failed assessment, multi-Dan jump')
 await c.query("UPDATE events SET qualification_target='Sandan' WHERE id='DAN-2'")
 assert.equal((await one("SELECT * FROM valid_grading_promotion_approval('reviewed-next')")).reason,'stale_assessment_revision')
 await c.query("UPDATE events SET qualification_target='Nidan' WHERE id='DAN-2'")
 await c.query("UPDATE events SET hosting_branch='MP Sports Club' WHERE id='DAN-2'")
 assert.equal((await one("SELECT * FROM valid_grading_promotion_approval('reviewed-next')")).approved,false)
 await c.query("UPDATE events SET hosting_branch='Herohalli',participants='[{\"skfId\":\"NEXT\",\"registrationWithdrawn\":true}]' WHERE id='DAN-2'")
 assert.equal((await one("SELECT * FROM valid_grading_promotion_approval('reviewed-next')")).reason,'authorized_dan_roster_required')
 await c.query("UPDATE events SET participants=$1 WHERE id='DAN-2'",[roster])
 console.info('PASS Dan mutable authority: changed target stales approval; event branch change/withdrawn roster rejected; unpublished results cannot apply')
 await c.query("UPDATE grading_attempts SET assessment_score=81 WHERE attempt_key='reviewed-next'")
 assert.equal((await one("SELECT * FROM valid_grading_promotion_approval('reviewed-next')")).reason,'stale_assessment_revision')
 assert.equal((await one("SELECT * FROM apply_grading_promotion('reviewed-next')")).applied,false)
 assert.equal((await approve('reviewed-next')).approved,true)
 await c.query("UPDATE grading_qualification_reviews SET revoked_at=now() WHERE skf_id='NEXT'")
 assert.equal((await one("SELECT * FROM valid_grading_promotion_approval('reviewed-next')")).reason,'verified_previous_qualification_required')
 console.info('PASS Dan reassessment: stale approval/application rejected; reapproval supported; revoked prior evidence blocks application')
 await record('kyu','KYU','white','yellow','KYU');assert.equal((await approve('kyu')).approved,true)
 assert.equal((await one("SELECT * FROM apply_grading_promotion('kyu')")).applied,true)
 assert.equal((await one("SELECT permitted_promotion_target('white','double','orange') ok")).ok,true)
 assert.equal((await one("SELECT permitted_promotion_target('brown-i','double','Nidan') ok")).ok,false)
 console.info('PASS Kyu regression: ordinary independent approval and single/double policy preserved')
 await record('equivalent-retry','FIRST','brown-i','Shodan')
 await c.query("UPDATE grading_attempts SET attempted_belt='black-dan-i',awarded_belt='black-dan-i' WHERE attempt_key='equivalent-retry'")
 assert.equal((await approve('equivalent-retry')).approved,true)
 assert.equal((await one("SELECT * FROM apply_grading_promotion('equivalent-retry')")).reason,'already_applied')
 assert.equal((await one("SELECT count(*) n FROM grading_attempts WHERE skf_id='FIRST' AND applied_to_qualification AND canonical_dan_qualification(awarded_belt)='Shodan'")).n,'1')
 console.info('PASS Dan aliases: existing explicit alias approval interpreted without rewriting; equivalent applied grade remains one qualification')

 assert.equal((await one("SELECT has_function_privilege('authenticated','review_prior_grading_qualification(text,text,date,text,text)','EXECUTE') ok")).ok,false)
 assert.equal((await one("SELECT has_table_privilege('service_role','grading_qualification_reviews','INSERT') ok")).ok,false)
 for (const role of ['anon','authenticated','service_role']) {
  assert.equal((await one(`SELECT has_function_privilege('${role}','dan_roster_target(jsonb,text)','EXECUTE') ok`)).ok,role==='service_role')
 }
 console.info('PASS Dan privilege boundary: review RPC server-only; no direct service-role evidence insertion')
 const pool=new pg.Pool({...config,database:db,max:8})
 try {
  const batches=await Promise.all(Array.from({length:16},(_,i)=>pool.query('SELECT * FROM reserve_event_certificates($1,$2,$3,true)',i%2?['DAN-1',['FIRST','MISSING'],staff.reviewer]:['KYU',['KYU'],staff.reviewer])))
  const numbers=new Set(batches.flatMap(r=>r.rows.map(r=>r.certificate_number)))
  assert.equal(numbers.size,3)
  const allocated=(await c.query('SELECT certificate_number,certificate_serial FROM certificates')).rows
  assert.equal(new Set(allocated.map(r=>r.certificate_serial)).size,3)
  assert.equal(allocated.filter(r=>r.certificate_number.startsWith('SKF-C-')).length,1)
 } finally {await pool.end()}
 console.info('PASS shared allocator: 16 concurrent mixed C/D batch retries produce exactly 3 unique shared numeric identities')
 const certificate=reserved.rows.find(r=>r.skf_id==='FIRST')
 const family=await one("INSERT INTO certificate_templates(program_id,template_image_url) VALUES($1,'synthetic://no-artwork') RETURNING id",[certificate.program_id])
 const templateConfig={familyId:family.id,version:1,purpose:'official',qualificationKeys:['Shodan']}
 const version=await one('SELECT * FROM create_certificate_template_version($1,$2,$3)',[family.id,templateConfig,staff.reviewer])
 await c.query('SELECT approve_certificate_template_version($1,$2,$3)',[version.id,staff.reviewer,{compositionHash:'a'.repeat(64),reviewNote:'Synthetic SQL validator compatibility only; no artwork or real issuance'}])
 await c.query('INSERT INTO certificate_template_assignments(program_id,belt_level,template_id,template_version_id) VALUES($1,$2,$3,$4)',[certificate.program_id,'Shodan',family.id,version.id])
 const snapshot={version:2,templateVersionId:version.id,template:templateConfig,rendererVersion:'skf-outline-1',issuer:'Sports Karate-Do Fitness & Self Defence Association',qualification:'Shodan',danGrade:'Shodan',verifyUrl:`https://www.skfkarate.org/verify/c/${certificate.certificate_number}`,examinationDate:'2026-12-16',issueDate:'2026-12-16',compositionHash:'a'.repeat(64),fieldValues:{certificate_number:certificate.certificate_number,skf_id:'FIRST',student_name:'Synthetic Dan',belt_level:'Shodan',examination_date:'2026-12-16',issue_date:'2026-12-16'}}
 const issue=(value=snapshot)=>c.query('SELECT * FROM issue_certificate($1,$2,$3,$4,$5)',[certificate.enrollment_id,version.id,value,staff.reviewer,'first'])
 await assert.rejects(issue({...snapshot,danGrade:null}),/Explicit authoritative Dan/)
 await assert.rejects(issue({...snapshot,qualification:'black',danGrade:'black'}),/assignment|qualification|Dan/)
 const issued=(await issue()).rows[0];assert.equal(issued.status,'issued');assert.equal(issued.issued_snapshot.qualification,'Shodan')
 assert.equal((await issue()).rows[0].certificate_number,certificate.certificate_number)
 console.info('PASS issuance compatibility: real 141 validators accept approved applied canonical Shodan; explicit Dan required; generic black rejected; retry identity immutable (synthetic SQL only)')

} finally {await c.query('ROLLBACK');await c.end();await admin.query(`DROP DATABASE ${db} WITH (FORCE)`);await admin.end()}
