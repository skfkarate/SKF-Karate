# Evidence — recovered "29/31" harness discrepancy

## What was carried forward

A recovered acceptance run reported **29 of 31** checks passing, with the one
material mismatch described as:

> recognition `categoryKey` expected **1250**, observed **153.75**.

This was flagged as something to investigate and evidence, **not** to "fix" by
changing product code to satisfy a stale fixture.

## What the numbers actually are

Both numbers are correct. They belong to **different contribution families** and
were compared as if they were the same thing.

| Family | Meaning | Value | Authoritative source |
|---|---|---|---|
| `qualification` | Verified **Black Belt** qualification baseline | **1250** | `lib/ranking/v3-policy.ts` — `qualification.black = 1250` |
| `recognition` (outstanding merit) | One state/difficult gold reference recognition **plus** one kyu examination recognition | **153.75** | `lib/ranking/v3-policy.ts` — competition ref 300 × difficulty 1.25 × 25% = **93.75**; `outstandingMerit.examination.kyu = 60`; 93.75 + 60 = **153.75** |

So `1250` is the **qualification** total, and `153.75` is the **outstanding
merit** total for that fixture. A `recognition` projection can never equal
`1250` under the current policy; expecting it to was a **category confusion in
the harness**, not a ranking defect.

## Authoritative assertions (both currently pass)

The two values are asserted **independently** and unambiguously:

- `tests/unit/athletes/ranking-v3-simulation.test.ts`
  - `expect(dan.qualificationPoints).toBe(1250)` (Black Belt qualification)
  - `expect(advanced.summary.qualificationPoints).toBe(1250)`
  - `expect(shadow.summary.outstandingMeritPoints).toBe(153.75)` with the
    in-test derivation comment `300 × 1.25 = 375; 25% = 93.75` + `kyu = 60`.
- `tests/unit/athletes/shadow-projection-authority.test.ts`
  - `expect(shadow.summary.outstandingMeritPoints).toBe(153.75)`
  - preview and persisted recognition rows must be equal (one fact, not two
    derivations).
- `tests/unit/athletes/ranking-v3-policy.test.ts`
  - `expect(result.points).toBe(1250)` for Black Belt qualification.

## Outcome

- **No product change was made** in response to the stale harness.
- The discrepancy is explained by comparing a `qualification` value against a
  `recognition` value.
- The full lane unit suite passes with both numbers asserted:
  `58 files / 437 tests passed`.

## How to re-check

```bash
cd finance/SKF-Karate
npx vitest run \
  tests/unit/athletes/ranking-v3-simulation.test.ts \
  tests/unit/athletes/shadow-projection-authority.test.ts \
  tests/unit/athletes/ranking-v3-policy.test.ts
```
