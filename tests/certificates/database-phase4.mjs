import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'

export async function qualifyPhase4(pool) {
  // Applies the prepared historical-recovery migration on top of the already
  // rehearsed 137 → 138 → 139 chain. No hosted database is involved.
  await pool.query(await readFile('database/migrations/140_certificate_historical_recovery.sql', 'utf8'))

  const { rows: [program] } = await pool.query("SELECT id FROM programs WHERE source_event_id='SYNTHETIC-EVENT'")
  // Phase 2 retires its official version after proving retirement. Create a
  // fresh approved official version so this rehearsal exercises the exact
  // state required by migration 140 instead of reusing retired evidence.
  const { rows: [retired] } = await pool.query(
    "SELECT * FROM certificate_template_versions WHERE config->>'purpose'='official' ORDER BY version DESC LIMIT 1"
  )
  assert.ok(program && retired, 'Phase 2 official template prerequisite missing')
  const { rows: [official] } = await pool.query(
    'SELECT * FROM create_certificate_template_version($1,$2,$3)',
    [retired.family_id, { ...retired.config, version: retired.version + 1, purpose: 'official' }, 'staff-test']
  )
  await pool.query('SELECT approve_certificate_template_version($1,$2,$3)', [
    official.id,
    'staff-test',
    { compositionHash: 'c'.repeat(64), reviewNote: 'SYNTHETIC HISTORICAL RECOVERY REHEARSAL ONLY' },
  ])
  await pool.query(
    `INSERT INTO certificate_template_assignments(program_id,belt_level,template_id,template_version_id)
     VALUES($1,'Shodan',$2,$3)
     ON CONFLICT(program_id,belt_level) DO UPDATE SET template_id=EXCLUDED.template_id, template_version_id=EXCLUDED.template_version_id`,
    [program.id, retired.family_id, official.id]
  )

  let sequence = 0
  async function seedHistorical(skfId, legacySnapshot, legacyRenderHash = null) {
    sequence += 1
    await pool.query(
      `INSERT INTO athletes(skf_id,first_name,last_name,branch_name)
       VALUES($1,'SYNTHETIC','Historical',$2)`,
      [skfId, 'Herohalli']
    )
    const { rows: [enrollment] } = await pool.query(
      `INSERT INTO enrollments(skf_id,program_id,status,belt_level,completion_date)
       VALUES($1,$2,'completed','Shodan','2019-03-04') RETURNING *`,
      [skfId, program.id]
    )
    // Seed a legacy issued row exactly as an old archive can contain it:
    // a version-1 (or empty) snapshot, possibly a stale render hash, no
    // template link. The recovery path must preserve all of it.
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(
        `INSERT INTO certificates(enrollment_id,skf_id,program_id,status,issued_at,issued_snapshot)
         VALUES($1,$2,$3,'draft','2019-04-05T10:30:00Z','{}')`,
        [enrollment.id, skfId, program.id]
      )
      await client.query(
        'UPDATE certificates SET issued_snapshot=$1, render_hash=$2 WHERE enrollment_id=$3',
        [legacySnapshot, legacyRenderHash, enrollment.id]
      )
      await client.query("SELECT set_config('skf.certificate_workflow','authorized',true)")
      await client.query("UPDATE certificates SET status='issued' WHERE enrollment_id=$1", [enrollment.id])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    const { rows: [certificate] } = await pool.query('SELECT * FROM certificates WHERE enrollment_id=$1', [enrollment.id])
    assert.match(certificate.certificate_number, /^SKF-C-\d{6,}$/)
    return { enrollment, certificate, ordinal: sequence }
  }

  function snapshotFor(certificate, studentName, extra = {}) {
    return {
      templateVersionId: official.id,
      template: official.config,
      version: 2,
      rendererVersion: 'skf-outline-1',
      dependencies: { synthetic: 'phase-4' },
      fieldValues: {
        student_name: studentName,
        skf_id: certificate.skf_id,
        certificate_number: certificate.certificate_number,
        belt_level: 'Shodan',
        program_name: 'SYNTHETIC EXAM',
        examination_date: '2019-03-04',
        completion_date: '2019-03-04',
        issue_date: certificate.issued_at.toISOString().slice(0, 10),
        issuer_name: 'Sports Karate-Do Fitness & Self Defence Association',
      },
      issuer: 'Sports Karate-Do Fitness & Self Defence Association',
      qualification: 'Shodan',
      danGrade: null,
      examinationDate: '2019-03-04',
      issueDate: certificate.issued_at.toISOString().slice(0, 10),
      verifyUrl: `https://www.skfkarate.org/verify/c/${certificate.certificate_number}`,
      layout: { fields: [] },
      compositionHash: 'b'.repeat(64),
      ...extra,
    }
  }

  const reconstruct = (record, snapshot, actor = 'staff-test') => pool.query(
    'SELECT reconstruct_historical_certificate($1,$2,$3,$4,$5)',
    [record.enrollment.id, official.id, snapshot, actor, 'Original register evidence reviewed; digital archive missing.']
  )

  // 1. Empty legacy snapshot (RC01 case).
  const empty = await seedHistorical('SYNTHETIC-HIST-1', {})
  const emptySnapshot = snapshotFor(empty.certificate, 'SYNTHETIC Historical')

  await assert.rejects(reconstruct(empty, emptySnapshot, 'wrong-branch'), /branch/)
  await assert.rejects(pool.query(
    'SELECT reconstruct_historical_certificate($1,$2,$3,$4,$5)',
    [empty.enrollment.id, official.id, emptySnapshot, 'staff-test', 'short']
  ), /reason/)
  const { rows: [synthetic] } = await pool.query(
    "SELECT * FROM certificate_template_versions WHERE state='approved' AND config->>'purpose'='synthetic' LIMIT 1"
  )
  await assert.rejects(pool.query(
    'SELECT reconstruct_historical_certificate($1,$2,$3,$4,$5)',
    [empty.enrollment.id, synthetic.id, { ...emptySnapshot, templateVersionId: synthetic.id, template: synthetic.config }, 'staff-test', 'Original register evidence reviewed; digital archive missing.']
  ), /official template/)
  await assert.rejects(reconstruct(empty, { ...emptySnapshot, qualification: 'Nidan', fieldValues: { ...emptySnapshot.fieldValues, belt_level: 'Nidan' } }), /grade/)
  await assert.rejects(reconstruct(empty, { ...emptySnapshot, issueDate: '2020-01-01', fieldValues: { ...emptySnapshot.fieldValues, issue_date: '2020-01-01' } }), /issue date/)
  await assert.rejects(reconstruct(empty, { ...emptySnapshot, fieldValues: { ...emptySnapshot.fieldValues, certificate_number: 'SKF-C-099999' } }), /registration number/)
  await assert.rejects(reconstruct(empty, { ...emptySnapshot, template: { ...official.config, widthMm: 1 } }), /template evidence/)
  await assert.rejects(reconstruct(empty, { ...emptySnapshot, fieldValues: { ...emptySnapshot.fieldValues, student_name: 'SOMEONE ELSE' } }), /recipient/)

  const emptyBefore = empty.certificate
  await reconstruct(empty, emptySnapshot)
  const { rows: [emptyAfter] } = await pool.query('SELECT * FROM certificates WHERE enrollment_id=$1', [empty.enrollment.id])
  assert.equal(emptyAfter.certificate_number, emptyBefore.certificate_number)
  assert.equal(emptyAfter.issued_at.toISOString(), emptyBefore.issued_at.toISOString())
  assert.equal(emptyAfter.status, 'issued')
  assert.equal(emptyAfter.skf_id, emptyBefore.skf_id)
  assert.deepEqual(emptyAfter.issued_snapshot, {})
  assert.equal(emptyAfter.render_hash, null)
  assert.equal(emptyAfter.template_version_id, null)
  assert.deepEqual(emptyAfter.reconstruction_snapshot, emptySnapshot)
  assert.equal(emptyAfter.reconstruction_hash, emptySnapshot.compositionHash)
  assert.ok(emptyAfter.reconstruction_at)
  assert.equal(emptyAfter.published_by, 'staff-test')
  const emptyAudit = (await pool.query("SELECT * FROM certificate_audit_events WHERE enrollment_id=$1 AND action='historical_reconstructed'", [empty.enrollment.id])).rows
  assert.equal(emptyAudit.length, 1)
  assert.equal(emptyAudit[0].evidence.preservedCertificateNumber, emptyBefore.certificate_number)
  assert.equal(emptyAudit[0].evidence.preservedQualification, 'Shodan')
  assert.equal(new Date(emptyAudit[0].evidence.preservedIssuedAt).toISOString(), emptyBefore.issued_at.toISOString())
  assert.equal(emptyAudit[0].evidence.preservedRenderHash, null)

  // Digital evidence is now present: recovery must never be repeated or used
  // as an ordinary correction path.
  await assert.rejects(reconstruct(empty, emptySnapshot), /already exists/)

  // 2. Non-empty version-1 legacy snapshot without a render hash.
  const legacySnapshot = {
    version: 1,
    fieldValues: {
      student_name: 'LEGACY SNAPSHOT NAME',
      skf_id: 'SYNTHETIC-HIST-2',
      belt_level: 'Shodan',
      examination_date: '2019-03-04',
      issue_date: '2019-04-05',
    },
    templateImageUrl: 'legacy://archive/private-master.png',
  }
  const legacy = await seedHistorical('SYNTHETIC-HIST-2', legacySnapshot, null)
  const legacySnapshotForRecovery = snapshotFor(legacy.certificate, legacySnapshot.fieldValues.student_name)
  await assert.rejects(
    reconstruct(legacy, snapshotFor(legacy.certificate, 'CURRENT ATHLETE NAME')),
    /recipient/
  )
  await reconstruct(legacy, legacySnapshotForRecovery)
  const { rows: [legacyAfter] } = await pool.query('SELECT * FROM certificates WHERE enrollment_id=$1', [legacy.enrollment.id])
  assert.deepEqual(legacyAfter.issued_snapshot, legacySnapshot)
  assert.equal(legacyAfter.render_hash, null)
  assert.equal(legacyAfter.template_version_id, null)
  assert.deepEqual(legacyAfter.reconstruction_snapshot, legacySnapshotForRecovery)
  assert.equal(legacyAfter.reconstruction_hash, legacySnapshotForRecovery.compositionHash)
  const legacyAudit = (await pool.query("SELECT * FROM certificate_audit_events WHERE enrollment_id=$1 AND action='historical_reconstructed'", [legacy.enrollment.id])).rows
  assert.equal(legacyAudit.length, 1)
  assert.equal(legacyAudit[0].evidence.preservedIssuedSnapshotVersion, '1')
  assert.equal(legacyAudit[0].evidence.preservedRenderHash, null)

  // 3. Legacy snapshot plus a stale render hash. The old hash is evidence and
  // must survive; the reviewed reconstruction hash is stored separately.
  const staleHash = 'd'.repeat(64)
  const stale = await seedHistorical('SYNTHETIC-HIST-3', {
    ...legacySnapshot,
    fieldValues: { ...legacySnapshot.fieldValues, student_name: 'LEGACY HASH NAME', skf_id: 'SYNTHETIC-HIST-3' },
  }, staleHash)
  await reconstruct(stale, snapshotFor(stale.certificate, 'LEGACY HASH NAME'))
  const { rows: [staleAfter] } = await pool.query('SELECT * FROM certificates WHERE enrollment_id=$1', [stale.enrollment.id])
  assert.equal(staleAfter.render_hash, staleHash)
  assert.equal(staleAfter.template_version_id, null)
  assert.deepEqual(staleAfter.issued_snapshot.fieldValues.student_name, 'LEGACY HASH NAME')
  assert.equal(staleAfter.reconstruction_hash, snapshotFor(stale.certificate, 'LEGACY HASH NAME').compositionHash)
  const staleAudit = (await pool.query("SELECT * FROM certificate_audit_events WHERE enrollment_id=$1 AND action='historical_reconstructed'", [stale.enrollment.id])).rows
  assert.equal(staleAudit[0].evidence.preservedRenderHash, staleHash)
  assert.equal(staleAudit[0].evidence.preservedIssuedSnapshotSha256.length, 64)

  // 4. A complete v2 composition is not a recovery candidate. Recovery must
  // reject it so an ordinary correction cannot be smuggled through 140.
  await pool.query(
    `INSERT INTO athletes(skf_id,first_name,last_name,branch_name)
     VALUES('SYNTHETIC-HIST-4','SYNTHETIC','Complete','Herohalli')`
  )
  const { rows: [completeEnrollment] } = await pool.query(
    `INSERT INTO enrollments(skf_id,program_id,status,belt_level,completion_date)
     VALUES('SYNTHETIC-HIST-4',$1,'completed','Shodan','2019-03-04') RETURNING *`,
    [program.id]
  )
  const completeClient = await pool.connect()
  let completeCertificate
  try {
    await completeClient.query('BEGIN')
    const { rows: [draft] } = await completeClient.query(
      `INSERT INTO certificates(enrollment_id,skf_id,program_id,status,issued_at,issued_snapshot)
       VALUES($1,'SYNTHETIC-HIST-4',$2,'draft','2019-04-05T10:30:00Z','{}') RETURNING *`,
      [completeEnrollment.id, program.id]
    )
    const completeSnapshot = snapshotFor(draft, 'SYNTHETIC COMPLETE')
    await completeClient.query("SELECT set_config('skf.certificate_workflow','authorized',true)")
    await completeClient.query(
      'UPDATE certificates SET issued_snapshot=$1, render_hash=$2, template_version_id=$3 WHERE enrollment_id=$4',
      [completeSnapshot, completeSnapshot.compositionHash, official.id, completeEnrollment.id]
    )
    await completeClient.query("UPDATE certificates SET status='issued' WHERE enrollment_id=$1", [completeEnrollment.id])
    await completeClient.query('COMMIT')
    completeCertificate = { enrollment: completeEnrollment, certificate: draft }
  } catch (error) {
    await completeClient.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    completeClient.release()
  }
  await assert.rejects(
    reconstruct(completeCertificate, snapshotFor(completeCertificate.certificate, 'SYNTHETIC COMPLETE')),
    /Digital evidence already exists/
  )
  const { rows: [completeAfter] } = await pool.query('SELECT * FROM certificates WHERE enrollment_id=$1', [completeEnrollment.id])
  assert.equal(completeAfter.reconstruction_snapshot, null)
  assert.equal(completeAfter.reconstruction_hash, null)

  const client = await pool.connect()
  try {
    await client.query('SET ROLE anon')
    await assert.rejects(
      client.query('SELECT reconstruct_historical_certificate($1,$2,$3,$4,$5)', [legacy.enrollment.id, official.id, legacySnapshotForRecovery, 'staff-test', 'Original register evidence reviewed.']),
      /permission denied/
    )
  } finally {
    await client.query('RESET ROLE').catch(() => {})
    client.release()
  }

  console.info('PASS Phase 4: migration 140 attaches reviewed reconstruction evidence beside empty and non-empty version-1 historical snapshots, preserves original snapshot/render hash/template/number/grade/date, rejects mismatches, repeats and anonymous execution.')
}
