# Repository state at the working-tree snapshot

## SKF-Karate

- HEAD: `5dc221f3341f814ef10290048468b97fee33c0e0`
- Working tree: modified tracked files plus new untracked files (nothing was committed).

Modified this checkpoint:

```
app/api/admin/ranking-ledger/route.ts
app/api/admin/ranking-v3-preview/route.ts
app/api/integrations/feetrack/recognition/route.ts
app/api/integrations/feetrack/route.ts
lib/ranking/lifetime-ledger-db.ts
lib/ranking/v3-adapters.ts
lib/ranking/v3-policy.ts
lib/server/event-athlete-sync.ts
lib/server/repositories/recognition-reviews.ts
tests/unit/athletes/ranking-v3-policy.test.ts
tests/unit/athletes/ranking-v3-preview-route.test.ts
tests/unit/athletes/ranking-v3-simulation.test.ts
tests/unit/athletes/shadow-projection-authority.test.ts
tests/unit/events/event-athlete-sync.test.ts
tests/unit/events/recognition-reviews.test.ts
```

New this checkpoint:

```
database/migrations/068_ranking_ledger_net_reversal.sql
database/migrations/069_recognition_nomination_metadata.sql
tests/sql/070_sequential_ledger_accounting.sql
tests/unit/athletes/ranking-ledger-route.test.ts
app/api/integrations/feetrack/route.ts (find_student, update_student_profile)
tests/acceptance/ (this directory)
```

## SKF-FeeTrack

- HEAD: `922f9c82786a76a14dde32cffe6fc5d6f0ff9214`
- Working tree: `src/lib/api.ts`, `src/components/student/StudentWorkspace.tsx`,
  `src/app/student-workspace/[skfId]/page.tsx` modified;
  `src/app/student-workspace/page.tsx` and `tests/lib/student-profile-edit.test.ts`
  new.

No commit, push, deploy, hosted access, production migration or credential
rotation occurred during this work.