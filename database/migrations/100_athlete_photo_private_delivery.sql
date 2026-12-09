-- =============================================================================
-- SKF-PARALLEL-WEBSITE-01 — migration 100 (website lane, range 100–109)
--
-- Athlete profile photographs: private delivery and stored-reference
-- reconciliation plan.
--
-- BACKGROUND
-- ----------
-- `022_admissions_and_promos.sql` created the `athlete-profile-photos` bucket as
-- PUBLIC, and the admission / staff upload paths wrote the `getPublicUrl()`
-- result straight into `athletes.photo_url`. A public bucket URL bypasses every
-- application access-control check (public profile, active status, explicit
-- photo consent) and cannot be revoked when consent is withdrawn.
--
-- The application no longer emits those URLs. `lib/profile-photos.ts` detects a
-- direct storage object URL and resolves the photograph through
-- `/api/profile-photos/[skfId]`, which re-checks
-- `isPublic && status = 'active' && photo_consent` on every request and reads the
-- object with the service-role client. Photos uploaded from now on store the
-- object PATH (`<SKF-ID>/<SKF-ID>.webp`) rather than a public URL.
--
-- WHAT THIS MIGRATION DOES
-- ------------------------
-- 1. Adds a nullable, auditable `photo_consent_withdrawn_at` column so a
--    withdrawal is recorded as an event rather than inferred from a flag.
-- 2. Adds `photo_storage_path`, the private object path, and leaves the existing
--    `photo_url` column untouched so no stored reference is destroyed and no
--    image object is deleted.
-- 3. Backfills `photo_storage_path` from existing `photo_url` values that are
--    public bucket URLs or bare object paths. Rows that already hold a path are
--    left alone; rows with an unrelated asset URL are left alone.
-- 4. Records the required owner/operator steps that CANNOT be performed from
--    here (hosted storage policy, CDN cache purge) as a durable comment.
--
-- This migration is additive. It does not: change the hosted bucket, revoke
-- existing objects, rewrite public URLs out of `photo_url`, or delete images.
--
-- The reconciliation of stored references (optional step E, commented out below)
-- normalises `photo_url` to the object path. It is deliberately NOT enabled:
-- it must only run after the private bucket policy is verified on the hosted
-- project, and the operator must confirm the backfill count first.
-- =============================================================================

-- ── A. Record consent withdrawal as a dated event ────────────────────────────
ALTER TABLE athletes
  ADD COLUMN IF NOT EXISTS photo_consent_withdrawn_at TIMESTAMPTZ;

COMMENT ON COLUMN athletes.photo_consent_withdrawn_at IS
  'Set when a student withdraws photo consent. New public photo delivery stops immediately; previously downloaded or third-party cached copies cannot be recalled (see PUBLIC-PRIVACY-REVIEW.md).';

-- ── B. Private object path for the profile photograph ─────────────────────────
ALTER TABLE athletes
  ADD COLUMN IF NOT EXISTS photo_storage_path TEXT;

COMMENT ON COLUMN athletes.photo_storage_path IS
  'Object path inside the athlete-profile-photos bucket, e.g. SKF13MP001/SKF13MP001.webp. Served only through /api/profile-photos/[skfId] after the consent check.';

-- ── C. Backfill the object path from existing stored references ──────────────
--    Only values that are recognisable profile-photo objects are converted.
--    Anything else (public asset URLs, no-profile placeholders) is untouched.
UPDATE athletes
SET photo_storage_path = regexp_replace(
      photo_url,
      '^.*/storage/v1/object/(public|sign|authenticated)/athlete-profile-photos/',
      ''
    )
WHERE photo_url IS NOT NULL
  AND photo_url <> ''
  AND photo_storage_path IS NULL
  AND photo_url ~ '/storage/v1/object/(public|sign|authenticated)/athlete-profile-photos/';

-- Bare object paths (`SKF13MP001/SKF13MP001.webp`) are copied verbatim.
UPDATE athletes
SET photo_storage_path = photo_url
WHERE photo_url IS NOT NULL
  AND photo_url <> ''
  AND photo_storage_path IS NULL
  AND photo_url !~ '^[a-z][a-z0-9+.-]*://'
  AND photo_url !~ '^/'
  AND photo_url ~ '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)+$';

-- ── D. Keep consent and the dated withdrawal in step ─────────────────────────
--    Withdrawal is recorded when consent is false but was previously given.
UPDATE athletes
SET photo_consent_withdrawn_at = NOW()
WHERE photo_consent = false
  AND photo_consent_withdrawn_at IS NULL
  AND photo_storage_path IS NOT NULL;

-- ── E. OPTIONAL — normalise photo_url to the object path (NOT ENABLED) ───────
--    Enable only after the hosted bucket policy is verified private and the
--    backfill count in step C has been confirmed. Until then the application
--    reads whichever reference is present, so leaving public URLs in place is
--    safe (they are no longer rendered).
--
-- UPDATE athletes
-- SET photo_url = photo_storage_path
-- WHERE photo_url IS NOT NULL
--   AND photo_storage_path IS NOT NULL
--   AND photo_url <> photo_storage_path
--   AND photo_url ~ '/storage/v1/object/(public|sign|authenticated)/athlete-profile-photos/';

-- ── F. Operator actions that cannot be performed from an application lane ────
--    1. On the hosted Supabase project, set the `athlete-profile-photos` bucket
--       to PRIVATE and remove any public read policy for it.
--    2. Purge the CDN/edge cache for `/storage/v1/object/public/athlete-profile-photos/*`
--       and for `/api/profile-photos/*`, so copies cached before this change are
--       not replayed after a consent withdrawal.
--    3. Confirm with the owner that the 9 instructor records flagged
--       `hidePhoto: true` are intentional placeholders (they use the generic
--       no-profile image) rather than withheld approved photographs.
--    4. Record in OWNER-INPUT-REQUIRED.md whether examiner names may be
--       published on public grading history; the current public payload omits
--       them.