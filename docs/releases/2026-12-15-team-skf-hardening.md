# Team SKF integration hardening — 15 December 2026

Shared academy management actions now require a global administrator on the server, including the related media upload/preview routes. Black belt candidates are branch-scoped and accept only validated editable fields. Signed staff tokens reject malformed components and expire at their exact boundary. Practice photo clients can pass the staff token in a header rather than a URL.

Notification configuration now checks actual database objects before offering registration. Missing setup returns a specific 503 response; transient provider failures release delivery claims for a later retry. Read-state updates record their actual timestamp. Admission approval distinguishes missing setup from an in-progress claim.

The website, portal, admission form, receipt assets, icons, manifest, service worker and social preview use the owner-selected SKF Karate profile picture. Browser assets use a full-resolution WebP; print receipts use PNG. Official stamp/signature assets are preserved.

## Validation

- 634 unit tests passed; one existing test skipped (82 test files).
- TypeScript, full lint and production build passed.
- All dependency audit: zero reported advisories. CI now checks development dependencies as well as production dependencies, with Node 24.
- Static asset, media manifest and bundle budgets passed.
- Browser acceptance: admission submission is mocked; portal login failure and floating actions are covered. The stale portal submit-button selector was corrected to match the existing sign-in label.
- Local desktop Lighthouse: performance 100, accessibility 96, best practices 100, SEO 100.
- Synthetic PostgreSQL rehearsals in `tests/notifications/`: repeated migration execution, RLS/grants, account-scoped reads, device ownership transfer, delivery deduplication, Treasury replay binding, and admission lease/recovery/private staging. No staff notifications or real financial writes were sent during qualification.

## Hosted prerequisites

Apply existing migrations 134, 135 and 136 to the intended Supabase project before expecting Treasury idempotency, device preferences/read state/delivery deduplication and admission claims to work. A reviewed transactional combined script is provided in the private release workspace; zero-row hosted reads must verify it after application. Local rehearsals do not establish hosted schema state.

`FEETRACK_TEAM_PUSH_ROLLOUT=enabled` controls automatic device alerts. Registration and an administrator's own-device test are separate from automatic rollout; complete physical-device acceptance before enabling broad delivery. No rollout environment flag is changed by this release.

Separate certificate registry work in the owner's original working tree is excluded. This release does not apply certificate migrations or issue/reserve certificates.
