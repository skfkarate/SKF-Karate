# SKF certificate backup and recovery runbook

Status: updated for RC-FINAL. This runbook has been rehearsed only against a local synthetic PostgreSQL cluster and local files. It has **not** been executed against the hosted Supabase project. Hosted execution requires explicit owner authorization.

## 1. Non-negotiable invariants

1. **Certificate numbers are permanent.** `SKF-C-010001` … `SKF-C-010016` are distributed historical identities. Serials 1–10000 are reserved and must never be allocated. Both C and D share one global numeric sequence. Actual next allocation is determined from live sequence state; suffix 010017 is expected only if available. A confirmed Dan examination uses D; historical C/D identities never change.
2. **The database allocates identities.** Application code may not choose a certificate number. Never rewind `certificate_registration_seq`, never reuse a number, and never repair a number by editing an issued row.
3. **Issued evidence is immutable.** Number, recipient, programme, issued date, snapshot, render hash, template and certificate type are protected by triggers. Only the reviewed historical-recovery RPC (migration 140) may attach missing digital evidence to an already-issued record. It writes `reconstruction_snapshot`, `reconstruction_hash` and `reconstruction_at` beside `issued_snapshot`, `render_hash` and `template_version_id`; it never overwrites them and cannot change identity, grade, date or status. A complete v2 composition is not a recovery candidate.
4. **Never blindly restore an old production database after new issuance.** A restore rolls the sequence and the certificate rows backwards. Numbers issued after the backup would be reissued to different people, permanently corrupting the register. Follow §8 instead.
5. **Synthetic artwork is never official.** A template version whose purpose is `synthetic` cannot be used to issue. Restoring a synthetic master does not authorize issuance.
6. **Private masters stay private.** `certificate-masters` (or `CERTIFICATE_PRIVATE_BUCKET`) must be a private bucket. Blank signature/seal-bearing artwork must never be public. Large uploads use short-lived signed staging URLs and immutable content-addressed final objects; staging objects are disposable and must never be treated as certificate evidence.
7. **Backups contain personal data.** Encrypt at rest and in transit, restrict access to named staff, and never place a dump or storage archive in the public web root or a public bucket.

## 2. What must be backed up

| Asset | Location | Why |
| --- | --- | --- |
| PostgreSQL database | Supabase project / `pg_dump` | Registry, enrollments, templates, audit, assignments, sequence |
| `certificate-masters` bucket | Supabase Storage | Immutable artwork and font masters referenced by version configs |
| `athlete-profile-photos` bucket | Supabase Storage | Consent-gated athlete photographs (privacy-sensitive) |
| Other media buckets | Supabase Storage | Gallery, timetables, portal practice images, admission photos, fee proofs (see reconciliation script) |
| Migration ledger | `database/migrations/`, Supabase migration table | Exact schema state |
| Environment/secrets | Deployment platform secret store | `SUPABASE_SERVICE_ROLE_KEY`, `CERTIFICATE_PRIVATE_BUCKET`, `CERTIFICATES_ENABLED`, JWT/session secrets, FeeTrack API key |
| Build identity | Git commit in both repositories | Reproducible application version |
| QR manifest | Generated read-only export (§9) | Permanent verification destinations and composition hashes |
| Renderer identity | `RENDERER_VERSION` + dependency versions (§5) | Historical renders must remain (or be provably non-reproducible) |

The certificate registry is authoritative. Storage objects are content-addressed evidence; losing them makes documents temporarily unavailable, but must not cause a number to be reissued.

## 3. Recorded local rehearsal evidence (13 December 2026)

Synthetic local PG 16 cluster, fresh path:

- database size: **11 MB**
- `public.certificates` total relation size: **104 kB**
- first database allocation: **SKF-C-010017**
- explicit application-chosen number rejected
- migrations applied: Supabase stand-ins → `database/schema.sql` → `041_fee_removals.sql` → `134` … `141`

Upgrade path (baseline + `041`, seeded issued `SKF-C-010001` / `010002`, then `137`–`141`):

- numbers, status, issue dates and snapshots preserved
- drifted serial 4321 reconciled and audited as `serial_reconciled`
- sequence not rewound; `last_value = 10016`
- phase 4 recovery rehearsal: empty snapshot, non-empty version-1 snapshot without a
  render hash, and a legacy snapshot with a stale render hash all recover without changing
  `issued_snapshot`, `render_hash` or `template_version_id`; a complete v2 composition and
  a repeated reconstruction are rejected; anonymous execution is denied

These figures are **synthetic rehearsal measurements**, not hosted production sizes. Record hosted sizes before every release with §4.

## 4. Pre-backup snapshot (read-only)

Run against the database being protected. Save output with the backup.

```sql
select now() as captured_at, current_database(), version();
select pg_size_pretty(pg_database_size(current_database())) as database_size;
select pg_size_pretty(pg_total_relation_size('public.certificates')) as certificates_size;
select last_value, is_called from certificate_registration_seq;
select status, count(*) from certificates group by status order by status;
select count(*) as issued_snapshots from certificates where issued_snapshot is not null and issued_snapshot <> '{}'::jsonb;
select count(*) as reconstructed from certificates where reconstruction_snapshot is not null;
select max(certificate_serial) as max_serial, max(certificate_number) as max_number from certificates;
select count(*) from certificate_template_versions where state = 'approved' and config->>'purpose' = 'official';
select count(*) from certificate_audit_events;
```

Expected before migration 137: no numbers below `SKF-C-010001`, no duplicate serials, no noncanonical numbers. Stop and investigate if `last_value` is below `max(certificate_serial)`.

Storage inventory:

- Supabase Dashboard → Storage → each bucket: object count and total bytes.
- Or export an object listing with checksums (§9) and keep the manifest.

## 5. Renderer and asset identity to preserve

Historical verification prefers reviewed `reconstruction_snapshot` evidence when present,
otherwise it uses the original `issued_snapshot`. It re-renders only when the selected
frozen snapshot passes:

- `RENDERER_VERSION = skf-outline-1`
- frozen snapshot `version = 2`
- `@react-pdf/renderer` 4.5.1
- `sharp` 0.35.5, libvips 8.18.7, librsvg 2.63.2
- `fontkit` 2.0.4
- `qrcode` 1.5.4
- exact master artwork SHA-256 and font SHA-256 recorded in the version config
- exact verify URL `https://www.skfkarate.org/verify/c/<number>`

A renderer or dependency upgrade is a **new** rendering capability. Do not rewrite existing snapshots. Keep the old renderer available while retesting; if it cannot be reproduced, report the document as unavailable rather than silently generating a different certificate.

## 6. Backup procedure

### 6.1 Database

Preferred: enable/verify Supabase point-in-time recovery and take a pre-change on-demand backup. Record the restore point.

Logical backup (safe for verification/offsite copy):

```bash
mkdir -p /secure/skf-backups/$(date +%F)
pg_dump "$SUPABASE_DB_URL" \
  --format=custom --no-owner --no-privileges --compress=9 \
  --file "/secure/skf-backups/$(date +%F)/skf.dump"
pg_restore --list "/secure/skf-backups/$(date +%F)/skf.dump" > "/secure/skf-backups/$(date +%F)/skf.toc"
sha256sum "/secure/skf-backups/$(date +%F)/skf.dump" | tee "/secure/skf-backups/$(date +%F)/skf.dump.sha256"
```

Notes:

- Use the direct database connection string, not the public anon key.
- Do not use `--clean` against production.
- Verify the dump restores into an isolated database before relying on it (§7).
- Database dumps include personal data; encrypt before moving off the host.

### 6.2 Storage

Use the Supabase dashboard download or an S3-compatible sync against the project endpoint. Mirror, never move:

```bash
rclone sync "supabase:certificate-masters" "/secure/skf-backups/$(date +%F)/certificate-masters" \
  --checksum --immutable --create-empty-src-dirs
rclone size "supabase:certificate-masters"
```

Do the same for `athlete-profile-photos` if photo retention is required. Keep the old objects: there is no automatic deletion in the current pipeline. The application writes new content-addressed paths and retains previous objects; orphan cleanup is a separate read-only report (see §10).

Record:

- bucket public/private status
- object count and total bytes
- manifest with `path`, `sha256`, `size`
- whether any object is referenced by `certificate_template_versions.config` or `certificates.issued_snapshot`

### 6.3 Configuration and identity

- Save both Git commit SHAs (`SKF-Karate`, `Team-SKF`).
- Save a redacted export of environment variable **names** (never values) and the deployment region.
- Record migration files applied and their checksums.
- Record the current certificate register head (§4).

## 7. Restore rehearsal (mandatory before a production restore)

1. Create an isolated PostgreSQL instance. Never point the production application at the rehearsal instance.
2. Restore the dump:

   ```bash
   createdb skf_restore_rehearsal
   pg_restore --no-owner --no-privileges --dbname skf_restore_rehearsal /secure/skf-backups/<date>/skf.dump
   ```

3. Run the certificate verification queries:

   ```sql
   select count(*) from certificates;
   select count(*) from certificates where certificate_number !~ '^SKF-[CD]-[0-9]{6,}$';
   select certificate_number, status, issued_at from certificates order by certificate_serial desc limit 10;
   select last_value from certificate_registration_seq;
   select count(*) from certificate_audit_events;
   ```

4. Compare counts and the newest numbers against the pre-backup snapshot. A restore is not qualified until they match or every difference is explained and signed off.
5. Restore storage into a **separate** rehearsal bucket. Verify every referenced object:

   ```bash
   node scripts/certificates/storage-reconciliation.mjs --fixture   # local sample only
   # hosted read-only report (requires credentials, performs no writes):
   node scripts/certificates/storage-reconciliation.mjs
   ```

6. Verify a known issued certificate renders and its QR destination matches the permanent URL. Do not use a real athlete for a synthetic test.
7. Destroy or retain the rehearsal instance according to the data-retention policy; never expose it publicly.

## 8. Disaster recovery decision tree

### Case A — application outage, database intact

- Redeploy the recorded commit.
- Do **not** restore the database.
- Verify `/verify/c/<known-number>` and the staff workspace after recovery.

### Case B — database lost, no issuance after the restore point

A restore is allowed only after all of the following:

- the restore point is known to precede every certificate issued after the backup (compare register head and audit timestamps)
- the owner approves the restore in writing
- the restored sequence is at least the maximum serial in the restored data
- migration 137–141 state is reapplied exactly, in order, and certified objects are verified
- a post-restore allocation test is performed in an isolated copy and starts after the highest known number

After restore, run `select last_value from certificate_registration_seq` and compare with external issuance records. If the sequence is **lower** than any externally issued number, do not issue: recover the missing rows first.

### Case C — database lost after new issuance (danger case)

**Do not restore over the live data.** Instead:

1. Freeze issuance (`CERTIFICATES_ENABLED=false`) and preserve the damaged/current database and logs.
2. Export every certificate evidence source still available: current rows, audit events, storage snapshots, QR manifests, staff issuance confirmations, recipient documents.
3. Restore the backup into an isolated instance.
4. Build a reconciliation table of numbers issued after the backup: number, recipient, qualification, issue date, status, composition hash, template version.
5. Have the owner sign each recovered identity against independent evidence. Never invent or renumber an identity.
6. Merge forward only through an audited, reviewed operation. If a certificate row cannot be proven, leave it unavailable and document it; do not issue a replacement with the same number.
7. Only after the reconciled register is complete may `CERTIFICATES_ENABLED` be re-enabled.

### Case D — storage loss or corruption

- Restore objects into `certificate-masters` from the immutable backup; verify path and SHA-256 for each.
- A missing artwork/font blocks new renders and historical recovery, but is not a reason to reissue numbers.
- Run the read-only reconciliation report. Missing references are reported, never auto-deleted.
- If an official master cannot be recovered, the affected documents are unavailable until the owner supplies the approved original; a synthetic substitute must never be issued as official.

### Case E — suspected key compromise

1. Rotate the Supabase service role key, JWT/session secrets and FeeTrack API key.
2. Revoke active portal/staff sessions.
3. Preserve `certificate_audit_events`, access logs and storage manifests.
4. Search for issuance, status changes, template approvals, uploads and historical reconstructions outside approved windows.
5. If an unauthorized certificate exists, revoke through the audited lifecycle RPC; never delete the row or reuse the number.
6. Follow the incident process before restoring anything.

## 9. Historical QR manifest

The QR destination is permanent: `https://www.skfkarate.org/verify/c/<certificate-number>`. The QR encodes only that URL; it never contains artwork, a session token or private data.

Produce a read-only manifest of every issued/reissued historical certificate before and after deployment:

```sql
select certificate_number, skf_id, status, issued_at,
       coalesce(issued_snapshot->>'compositionHash', '') as composition_hash,
       coalesce(render_hash, '') as render_hash,
       coalesce(template_version_id::text, '') as template_version_id,
       coalesce(reconstruction_snapshot->>'compositionHash', '') as reconstruction_hash,
       reconstruction_at
from certificates
where status in ('issued', 'reissued')
order by certificate_serial;
```

For each row, compute `sha256(certificate_number || '\n' || issuer || '\n' || issued_at::date || '\n' || composition_hash)` and record the manifest hash. Store the manifest with the backup. A QR reprint is allowed only when the number exists in the register and the manifest hash matches; an owner-approved draft reservation may have a permanent pending-verification QR; revoked/void/superseded records are not printable.

**Black-belt QR reservation:** before any print run, verify that every historical black-belt number (`010001`–`010016` family and later Dan certificates) is present in the register, is not reused, and has a recorded verification destination. Reserve those numbers in the manifest; never allocate over them. If a physical QR was printed before the digital registry, keep the printed destination stable and mark the record as historically reconstructed rather than creating a new number.

## 10. Storage reconciliation and cleanup safety

`node scripts/certificates/storage-reconciliation.mjs` is **read-only**. It:

- lists configured buckets and aggregates object count/bytes
- extracts referenced paths from templates, athletes, portal content and other records
- reports orphan candidates and missing references
- reports duplicate references
- never deletes an object and has no delete flag

Local fixture run (13 December 2026): 4 objects, 1 orphan candidate, 1 missing reference across `athlete-profile-photos` and `certificate-masters`. These are synthetic sample values, not production data.

If a future cleanup is approved, it must be a separate reviewed change with: a fresh manifest, owner approval, a grace period, a dry-run diff, and a restorable backup. The current release deliberately does not delete production images.

The application's own staging cleanup only removes `staging/<48-hex>` objects older than 24 hours. It never removes `sha256/` masters, fonts or historical artwork. A staging object is not a certificate asset until finalization validates it and writes the content-addressed final object.

## 11. Recovery verification checklist

- [ ] Database restore completed into the intended environment only.
- [ ] `certificate_registration_seq` ≥ highest known issued serial; no rewind.
- [ ] No number in 1–10000 exists in `certificates`.
- [ ] `010001`–`010016` unchanged (number, recipient, status, issued date).
- [ ] Migration state and certified objects match §3/§4, including `reconstruction_snapshot`,
  `reconstruction_hash` and `reconstruction_at`.
- [ ] Issued snapshots, render hashes and composition hashes match the manifest; where a
  reconstruction exists, the original `issued_snapshot`/`render_hash` still match too.
- [ ] Private bucket is `public = false`; no public master URL exists.
- [ ] Known certificate verifies; QR resolves to the permanent URL.
- [ ] Storage reconciliation reports missing references explicitly (no silent substitution).
- [ ] Audit events preserved; any recovery action has an actor and reason.
- [ ] `CERTIFICATES_ENABLED` remains false until the reconciliation is signed off.

## 12. Ownership and cadence

| Action | Owner | Cadence |
| --- | --- | --- |
| On-demand DB backup before migration/release | Owner / Supabase admin | Every release |
| PITR verification | Owner / Supabase admin | Monthly |
| Storage manifest + checksum | Owner / delegated staff | Monthly and before release |
| Restore rehearsal | Engineering + owner witness | Before first production migration and annually |
| QR manifest | Certificate administrator | Before and after every issuance batch |
| Access review of backup location | Owner | Quarterly |
| Secret rotation | Owner / engineering | On compromise and at planned intervals |

No hosted backup, restore, migration, bucket-policy change or deletion is performed by this repository or by the RC-FINAL qualification. The next owner action is to record the hosted backup/restore point, hosted byte counts, and approval before applying the pending migrations (inspect the ledger first; do not blindly reapply `041` or `134`–`136`).

## RC-FINAL additions (13 December 2026)

- Migration 141 adds canonical C/D numeric identity validation, one global suffix unique index,
  server category validation, immutable prefix/type and audited allocation. Never renumber historical
  Dan certificates that already use C. Reservation itself permanently consumes an identity.
- Actual live sequence last_value/is_called, hosted migration ledger and backup/PITR availability
  remain unverified without SQL/admin access. Run scripts/certificates/production-preflight.sql.
  Local rehearsal values elsewhere in this document are synthetic, not current live sequence evidence.
- Preserve reserved drafts as carefully as issued records. Never restore a pre-reservation backup
  over newer identities. Reconcile forward and never reuse abandoned/void/cancelled suffixes.
- Provider upload URL lifetime is two hours; application finalization ticket is 30 minutes. Keep
  immutable staging until the 24-hour cleanup policy for retry and provider-token safety. Delete only
  matching stale staging paths, never approved sha256 masters.
- QR release does not require artwork, completed results, historical reconstruction or physical proof.
  Production rendering remains CERTIFICATE_RENDERING_ENABLED=false until hosted capacity is qualified.
