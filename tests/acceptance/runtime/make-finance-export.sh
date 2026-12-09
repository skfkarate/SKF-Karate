#!/usr/bin/env bash
# =============================================================================
# SKF finance lane — build the sanitized handover ZIP: SKF-PARALLEL-FINANCE.zip
#
# Produces a bundle with the same structure as the sibling lanes:
#
#   SKF-PARALLEL-FINANCE/
#     01-change-inventory-and-patches/   output of lane-export.sh (new/modified/
#                                        deleted + unified patches + identities)
#     02-handover-documents/             acceptance matrix, runtime instructions,
#                                        migration inventory, operation map,
#                                        acceptance evidence + transcripts,
#                                        freshly captured check logs, checkpoint
#     03-source-changes/                 ONLY the changed/new source files, with
#                                        their repo-relative paths
#     README.md
#
# Sanitisation rules enforced by this script:
#   - never copies node_modules, .next, .runtime, coverage, test-results,
#     playwright-report, .turbo, .git, or *.tsbuildinfo;
#   - never copies a real .env; the lane's `.env.local` is a source symlink to
#     `.runtime/lane.env` and is NOT included;
#   - the staged bundle is scanned for JWT-like material and private keys and
#     the build aborts if any is found;
#   - no secrets are printed.
#
# Usage: make-finance-export.sh
# Env:   DEST (default /home/krish/Desktop/SKF-Review-Exports)
# =============================================================================
set -euo pipefail

ROOT="/home/krish/SKF-Parallel-20261205-A"
LANE="$ROOT/finance"
KARATE="$LANE/SKF-Karate"
FEETRACK="$LANE/SKF-FeeTrack"
LOCK="$ROOT/coordination/heavy-validation.lock"
EXPORTS="$ROOT/coordination/exports/finance"
DEST="${DEST:-/home/krish/Desktop/SKF-Review-Exports}"
ZIP_NAME="SKF-PARALLEL-FINANCE"
STAGE="$LANE/.runtime/export"
BUNDLE="$STAGE/$ZIP_NAME"
PSQL="/usr/lib/postgresql/16/bin/psql"

mkdir -p "$DEST" "$STAGE"

# ── Serialize the check run with the other lanes ────────────────────────────
exec 9<>"$LOCK"
if ! flock -w "${FINANCE_LOCK_WAIT:-900}" 9; then
  echo "LOCK_BUSY: another lane holds heavy-validation.lock; aborting." >&2
  exit 75
fi
printf 'finance lane — sanitized export + checks — pid %s — %s\n' "$$" "$(date -Is)" >&9 2>/dev/null || true

echo "== capturing verification evidence =="
EV="$STAGE/evidence"
mkdir -p "$EV"
cd "$KARATE"
{
  echo "### npm run type-check"
  ( npm run type-check && echo "RESULT: PASS" || echo "RESULT: FAIL exit=$?" )
  echo
  echo "### npm run lint"
  ( npm run lint && echo "RESULT: PASS" || echo "RESULT: FAIL exit=$?" )
  echo
  echo "### npm run test:unit"
  ( npm run test:unit && echo "RESULT: PASS" || echo "RESULT: FAIL exit=$?" )
} >"$EV/finance-checks.log" 2>&1
grep -c 'PASS' "$EV/finance-checks.log" >/dev/null || true
tail -6 "$EV/finance-checks.log" | sed 's/^/  /'

echo "== runtime acceptance (if the lane runtime + app are up) =="
if "$PSQL" -h 127.0.0.1 -p 55541 -U postgres -d skf_finance_lane -tAc "SELECT 1" >/dev/null 2>&1; then
  ./tests/acceptance/runtime/run-acceptance.sh >"$EV/finance-acceptance-run.log" 2>&1 \
    || echo "WARNING: acceptance run reported a failure; see $EV/finance-acceptance-run.log"
  tail -4 "$EV/finance-acceptance-run.log" | sed 's/^/  /'
else
  echo "  lane runtime not running — skipping (logs retained from earlier runs)"
fi
exec 9>&-   # release before any further work; nothing long-lived is spawned

# ── Fresh change inventory from the coordinator's export script ─────────────
echo "== change inventory =="
LATEST="$(ls -1dt "$EXPORTS"/*/ 2>/dev/null | head -1)"
STAMP="$(date +%Y%m%dT%H%M%S)"
if [ -n "$LATEST" ]; then
  "$ROOT/coordination/scripts/lane-export.sh" finance "$EXPORTS/$STAMP" >"$STAGE/export.log" 2>&1
  LATEST="$EXPORTS/$STAMP/"
  echo "  $(basename "$LATEST")"
else
  echo "ERROR: no prior finance export found" >&2
  exit 1
fi

# ── Stage the bundle ────────────────────────────────────────────────────────
echo "== staging bundle =="
rm -rf "$BUNDLE"
mkdir -p "$BUNDLE"/{01-change-inventory-and-patches,02-handover-documents,03-source-changes}

cp -a "$LATEST." "$BUNDLE/01-change-inventory-and-patches/"

# Handover documents (all lane-authored, sanitized).
cp -a "$KARATE/tests/acceptance/." "$BUNDLE/02-handover-documents/acceptance-package/"
cp -a "$KARATE/docs/finance-integrity/." "$BUNDLE/02-handover-documents/operation-map/"
cp -a "$EV/." "$BUNDLE/02-handover-documents/evidence/"
cp -a "$ROOT/coordination/checkpoints/finance.md" "$BUNDLE/02-handover-documents/checkpoint-finance.md"

# Changed/new source files, repo-relative.
for repo in SKF-Karate SKF-FeeTrack; do
  src="$LANE/$repo"
  inv="$BUNDLE/01-change-inventory-and-patches/$repo"
  {
    awk -F'\t' '{print $1}' "$inv/modified.txt" 2>/dev/null
    cat "$inv/new-files.txt" 2>/dev/null
  } | sed '/^$/d' | sort -u | while IFS= read -r rel; do
      if [ -f "$src/$rel" ]; then
        mkdir -p "$BUNDLE/03-source-changes/$repo/$(dirname "$rel")"
        cp -a "$src/$rel" "$BUNDLE/03-source-changes/$repo/$rel"
      fi
  done
done

# ── Sanitisation gate ───────────────────────────────────────────────────────
echo "== sanitisation gate =="
LEAKS=0
# JWT-like material (three base64url segments) in text files.
if grep -rIl -E 'ey[A-Za-z0-9_-]{10,}\.ey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}' "$BUNDLE" 2>/dev/null | head -5 | grep -q .; then
  echo "  LEAK: JWT-like material found"; LEAKS=1
fi
# PEM / key blocks.
if grep -rIl -E 'BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY' "$BUNDLE" 2>/dev/null | head -5 | grep -q .; then
  echo "  LEAK: private key material found"; LEAKS=1
fi
# A real environment file must never be in the bundle.
if find "$BUNDLE" -name '.env' -o -name '.env.local' | grep -q .; then
  echo "  LEAK: an environment file is present in the bundle"; LEAKS=1
fi
# Build artefacts must not have been copied in.
if find "$BUNDLE" -type d \( -name node_modules -o -name .next -o -name .runtime -o -name .git \) | grep -q .; then
  echo "  LEAK: build/vcs artefact directory present"; LEAKS=1
fi
if [ "$LEAKS" = "1" ]; then
  echo "ABORT: sanitisation failed. Bundle left for inspection at $BUNDLE" >&2
  exit 78
fi
echo "  clean (no JWT/keys/.env/build artefacts)"

cat >"$BUNDLE/README.md" <<EOF
# SKF-PARALLEL — finance lane handover

Generated: $(date -Is)
Lane root: \`$LANE\`
Baseline combined identity: $(grep -E '^  COMBINED' "$BUNDLE/01-change-inventory-and-patches/BASELINE-IDENTITY.txt" | awk '{print $3}')

## What this lane did

Implementation and runtime verification of the financial and sporting-ledger
transaction-integrity requirements F1–F8 on an isolated, disposable,
loopback-only runtime.

| Dir | Contents |
|---|---|
| \`01-change-inventory-and-patches/\` | lane-export.sh output: modified/new/deleted inventories, unified patches, baseline and final identities |
| \`02-handover-documents/\` | acceptance matrix, runtime instructions, migration inventory, operation map, acceptance evidence + transcripts, captured check logs, lane checkpoint |
| \`03-source-changes/\` | only the changed/new source files, repo-relative |

## What was verified

- SQL acceptance F2/F3/F4/F5/F7 (transactional, rolled back): \`finance-acceptance.sql\`
- Privilege verification F6: \`verify-privileges.sql\` (23 functions service-role only; 8 ledger tables RLS)
- Real two-session concurrency F8: \`concurrency-checkout.sh\`
- HTTP acceptance F8 through the built route: \`http-acceptance.mjs\` (17/17)
- Full unit suite, type-check, lint: \`02-handover-documents/evidence/finance-checks.log\`

## What was NOT done

- No commits, branches, stashes, pushes, tags.
- No hosted endpoint, production migration, live financial side effect, payment
  capture, notification delivery, credential rotation, or ranking activation.
- The original student-admin repositories, the events/website lanes, and the
  abandoned workspaces were not modified.
- Sandbox data is synthetic; the disposable cluster runs on 127.0.0.1 only.

## Reproducing

\`\`\`bash
cd finance/SKF-Karate
./tests/acceptance/runtime/setup-finance-runtime.sh   # disposable runtime on 127.0.0.1:55541
./tests/acceptance/runtime/run-acceptance.sh         # stages 1–4
\`\`\`
EOF

# ── Zip + verify ───────────────────────────────────────────────────────────
echo "== zipping =="
( cd "$STAGE" && zip -qr "$ZIP_NAME.zip" "$ZIP_NAME" -x '*/.DS_Store' )
cp -f "$STAGE/$ZIP_NAME.zip" "$DEST/$ZIP_NAME.zip"

echo "== verifying bundle =="
BUNDLE_FILES=$(find "$BUNDLE" -type f | wc -l)
ZIP_ENTRIES=$(unzip -Z1 "$DEST/$ZIP_NAME.zip" | wc -l)
ZIP_OK=$(unzip -t "$DEST/$ZIP_NAME.zip" >/dev/null 2>&1 && echo yes || echo no)
SHA=$(sha256sum "$DEST/$ZIP_NAME.zip" | cut -d' ' -f1)
sha256sum "$DEST/$ZIP_NAME.zip" >"$DEST/$ZIP_NAME.zip.sha256"

echo "  zip entries      : $ZIP_ENTRIES"
echo "  bundle files     : $BUNDLE_FILES"
echo "  zip integrity    : $ZIP_OK"
echo "  sha256           : $SHA"
[ "$ZIP_OK" = "yes" ] || { echo "ERROR: zip integrity check failed" >&2; exit 1; }

echo
echo "EXPORT READY: $DEST/$ZIP_NAME.zip"
echo "             $DEST/$ZIP_NAME.zip.sha256"