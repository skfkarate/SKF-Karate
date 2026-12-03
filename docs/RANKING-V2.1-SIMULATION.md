# Ranking v2.1-candidate — executable simulation

**Status: NOT ACTIVATED. Recommendation only.**

This document describes `v2.1-candidate`, a candidate replacement for the live
tournament-only ranking formula. Nothing in the running site, API, comparator,
snapshot job or FeeTrack publication flow imports this policy. The module is a
pure, deterministic simulation used to test whether the stated weaknesses in the
unapproved master v2 have been corrected.

Files:

- `lib/ranking/lifetime-score.ts` — formula, types, coefficients, comparator.
- `tests/unit/athletes/ranking-v2-simulation.test.ts` — scenario and sensitivity evidence.
- `docs/RANKING-V2.1-SIMULATION.md` — this document.

Reproduce:

```bash
npx vitest run tests/unit/athletes/ranking-v2-simulation.test.ts --reporter=verbose
```

`--reporter=verbose` is needed in this repo's Vitest version because the default
reporter hides passing-test `console.log` output.

---

## 1. Design contract

- One lifetime score. No decay, no seasonal reset, no best-result replacement.
- Immutable achievement records. The same achievement identity (`id`) is counted once.
- Only verified facts score: placement, official level, approved difficulty band,
  verified bout wins, exam outcome/score, recognition type/criteria.
- No opponent ratings are invented or inferred.
- Fees, shop purchases, reward redemptions, fun events and holding a belt never score.
- No retroactive removal: the aggregator has no date cutoff and no decay term.

---

## 2. Formula

### 2.1 Tournament

```text
placement_points = placement_base × level_weight × difficulty_band

win_bonus =
  win_unit
  × Σ diminishing_weights[0 .. min(verified_wins, 5) - 1]
  × clamp(sqrt(level_weight / 5), 0.75, 1.50)
  × (1 + 0.10 × (difficulty_band - 1))

tournament_points = round2((placement_points + win_bonus) × team_factor)
```

- `verified_wins` are capped at 5 and cannot exceed the recorded bout count.
- `team_factor` is 0.5 for team events, 1 otherwise.
- Participation scores 5 only if at least one bout is verified; otherwise 0.
- Unknown level defaults to club (lowest), not district/state.
- Missing difficulty band defaults to standard (1.00), not elite.
- Multi-category entry at one event is capped at 1.5× the best single category.

### 2.2 Examination

```text
exam_points = round2(base(exam_level) × promotion_multiplier × quality_multiplier)
```

- Only an explicit pass scores. A missing outcome is treated as no award.
- Quality is applied **only when a score or examiner grade was actually recorded**.
  No record means ordinary (×1.00); the formula does not fabricate an assessment.
- One award per belt level. A re-take keeps the best recorded result; it never sums.
- Double/triple promotion awards the final target only.

### 2.3 Recognition

```text
gold_at_event = 100 × level_weight × difficulty_band

outstanding_performance = round2(min(250, 0.25 × gold_at_event))
technical_or_sportsmanship = round2(min(50, 0.10 × gold_at_event))
```

- Outstanding performance requires at least one approved criterion code:
  `unseeded-breakthrough`, `seeded-upset`, `return-from-absence`, `first-year-medal`.
- Technical/sportsmanship recognition is a **separate award family**, not an
  outstanding-performance label.
- Multiple recipients per event are allowed. One outstanding award per athlete
  per event counts.

### 2.4 Camps, seminars and non-scoring events

- Approved camp: 10. Approved seminar: 10.
- Annual cap: 30 new camp/seminar points per athlete per calendar year.
- Repeated attendance at the same approved event does not re-credit.
- Fun event: 0. Fee: 0. Shop: 0. Reward redemption: 0. Enrollment/attendance: 0.

### 2.5 Aggregation and deduplication

1. Sort by date then id, and dedupe identical `id` values globally.
2. Tournament: sum per event, capped at 1.5× the best category in that event.
3. Exam: one award per belt level, keeping the best result.
4. Recognition: one outstanding and one technical/sportsmanship per event.
5. Camps/seminars: cap per calendar year.
6. Total = tournament + exam + recognition + camp/seminar.

---

## 3. Coefficients

### 3.1 Tournament

| Placement | Base |
|---|---:|
| Gold | 100 |
| Silver | 70 |
| Bronze | 50 |
| 5th place | 30 |
| Quarterfinalist | 20 |
| Round of 16 | 12 |
| First round | 8 |
| Participation with ≥1 verified bout | 5 |
| Participation with no bout | 0 |

| Official level | Weight |
|---|---:|
| International | 10 |
| National | 7 |
| State | 4 |
| District | 2 |
| Club / inter-dojo / invitational / open | 1 |

| Difficulty band | Factor |
|---|---:|
| Developmental | 0.85 |
| Standard | 1.00 |
| Strong | 1.15 |
| Elite | 1.30 |

| Win-bonus parameter | Value |
|---|---:|
| Base unit | 18 |
| Diminishing weights | 1.00, 0.80, 0.65, 0.55, 0.45 |
| Hard cap | 5 verified wins |
| Level factor | `clamp(sqrt(level_weight / 5), 0.75, 1.50)` |
| Difficulty sensitivity | 0.10 × (band − 1) |
| Team factor | 0.50 |
| Multi-category event cap | 1.50× best category |

The level range is 10:1 and the band range is 0.85–1.30 (1.53:1). Combined, the
largest placement ratio is `10 × 1.30 / (1 × 0.85) = 15.3×`, but a single
achievement cannot exceed that; the gap is structural and bounded, not open-ended.

### 3.2 Examination

| Parameter | Value |
|---|---:|
| Kyu pass | 60 |
| Black Belt / Dan 1 pass | 400 |
| Double promotion | ×1.5 |
| Triple promotion | ×2.0 |
| Ordinary pass | ×1.00 |
| Merit (score 80–89 or merit grade) | ×1.10 |
| Distinction (score 90–100 or distinction/excellent grade) | ×1.20 |
| Dan 2–5 | **Reserved: 0, value not invented** |

### 3.3 Recognition

| Parameter | Value |
|---|---:|
| Outstanding performance factor | 0.25 × event gold |
| Outstanding performance cap | 250 |
| Technical/sportsmanship factor | 0.10 × event gold |
| Technical/sportsmanship cap | 50 |

### 3.4 Camps and seminars

| Parameter | Value |
|---|---:|
| Camp | 10 |
| Seminar | 10 |
| Annual cap | 30 per athlete per calendar year |
| Fun event | 0 |

---

## 4. Worked scenarios (exact test output)

| Scenario | Points |
|---|---:|
| Introductory district gold (developmental, no wins) | 170.00 |
| Elite national bronze (+2 verified wins) | 494.49 |
| State silver, uncontested (0 wins) | 280.00 |
| State silver, 3 verified wins | 319.44 |
| Routine expected champion: state gold, 0 wins | 400.00 |
| Extraordinary breakthrough: state elite bronze, 5 wins, outstanding | 447.21 |
| Ordinary Kyu pass | 60.00 |
| Excellent Kyu pass (score 95) | 72.00 |
| Black Belt / Dan 1 milestone | 400.00 |
| Five Kyu passes | 300.00 |
| Three national strong golds | 2,415.00 |
| Ten district developmental golds | 1,700.00 |
| Three national strong golds, 2 wins each | 2,531.73 |
| Outstanding performance, state strong (each recipient) | 115.00 |
| Same athlete, two outstanding awards, same event | 115.00 |
| Technical recognition, state strong | 46.00 |
| Outstanding without an approved criterion | 0.00 |
| Ten camps in one calendar year | 30.00 |
| Fun event | 0.00 |
| District participation, no bout | 0.00 |
| District participation, one bout | 10.00 |
| Fees + shop + reward redemption | 0.00 |
| Duplicate achievement identity (same id twice) | 805.00 |
| State silver, bouts recorded but wins unverified | 280.00 |

Key ordering checks asserted by the test:

- Elite national bronze (494.49) > introductory district gold (170.00).
- State silver with 3 verified wins (319.44) > same placement with 0 wins (280.00).
- Extraordinary breakthrough (447.21) > routine uncontested state gold (400.00).
- Excellent Kyu (72.00) > ordinary Kyu (60.00).
- Black Belt / Dan 1 (400.00) > one Kyu (60.00) and > all five Kyus (300.00).
- Black Belt / Dan 1 (400.00) < three national strong golds (2,415.00).
- Three genuine national runs (2,531.73) > ten easy district golds (1,700.00).
- Duplicate id counts once (805.00, not 1,610.00).
- Unverified wins do not score (280.00, not 319.44).
- Ten camps cap at 30.00.

---

## 5. Sensitivity analysis

Designed pool: 7 synthetic athletes with different portfolios. Perturb one
parameter family at a time by ±20%. The designed rank order remains identical.

| Variant | Order | Top score |
|---|---|---:|
| Base | Aarav > Bela > Chetan > Divya > Farhan > Esha > Gita | 2,043.75 |
| Verified win unit +20% | Aarav > Bela > Chetan > Divya > Farhan > Esha > Gita | 2,054.49 |
| Verified win unit −20% | Aarav > Bela > Chetan > Divya > Farhan > Esha > Gita | 2,033.00 |
| Difficulty band width +20% | Aarav > Bela > Chetan > Divya > Farhan > Esha > Gita | 2,086.06 |
| Difficulty band width −20% | Aarav > Bela > Chetan > Divya > Farhan > Esha > Gita | 2,001.43 |

Interpretation: the designed rankings are robust to reasonable win-bonus and
difficulty-band changes. This is a synthetic stability check, not proof that
real-world ranks will be unaffected. Real risk sits in data quality and in
whether difficulty bands are classified and locked honestly.

---

## 6. Recommendation rationale — how the six v2 weaknesses are corrected

1. **Verified wins contribute too little.** Wins now add a visible, capped bonus:
   three verified wins add 39.44 to a 280 state silver (+14.1%), and five wins
   add about 8% to a national gold and about 27% to a district gold. Wins are
   verified-only, capped at five, and scale modestly with level and band.
2. **Official titles outweigh difficulty excessively.** Placement still anchors
   the score, but level is 10:1 (was 12:1) and band is only 0.85–1.30 (was
   1.00–1.60). An elite national bronze (494.49) beats an introductory district
   gold (170.00), while a routine uncontested state gold (400.00) can be beaten
   by an extraordinary five-win bronze plus recognition (447.21).
3. **Belt qualification credibility insufficiently developed.** Kyu is 60,
   Black Belt / Dan 1 is 400, double/triple promotion are proportional, only a
   pass scores, and one award per belt level prevents retake farming. Five Kyu
   passes (300) are clearly below one Black Belt milestone (400).
4. **Black Belt milestone treatment incomplete.** Black Belt / Dan 1 is
   substantial but not dominant: equal to one state standard gold, below two
   national strong golds, and far below three national strong golds (2,415).
5. **Examination quality and ordinary promotion insufficiently distinguished.**
   Ordinary pass is ×1.00; merit is ×1.10; distinction/excellent is ×1.20. The
   uplift is applied only when a score or examiner grade is recorded. Missing
   evidence stays ordinary and is not fabricated.
6. **Examination outstanding-performance scoring incomplete.** Outstanding
   performance is criterion-based, capped at 25% of gold at the same event
   (max 250), and allows multiple recipients. Technical/sportsmanship is a
   separate award family at 10% of gold (max 50), so it cannot masquerade as
   outstanding performance.

Additional anti-farming controls:

- Fees, shop, rewards, fun events and enrollment never score.
- Camps/seminars cap at 30 per calendar year; repeated event credit is blocked.
- Multi-category tournament entries cap at 1.5× the best category.
- Duplicate achievement ids count once.
- Participation with no verified bout is zero.
- Team awards are shared at 50%.

---

## 7. Comparator

`compareLifetimeRanking` orders by:

1. Lifetime points (desc)
2. Gold count (desc)
3. Silver count (desc)
4. Bronze count (desc)
5. Best single tournament score (desc)
6. Highest approved exam level (desc)
7. Earliest scored achievement date (asc — longer record wins)
8. Belt order (desc) — **late tie-break only**
9. Name (asc)

Belt order is deliberately late. A brown belt with a genuine record outranks a
black belt with no performance. The black belt only wins after every performance,
credential-quality and longevity criterion ties.

---

## 8. Unresolved policy decisions

These are intentionally not invented in code:

1. **Dan 2–5.** The SKF athlete sequence is unconfirmed. The module returns 0 and
   records the level as `reserved`. Do not add a value until the belt registry and
   athlete/instructor sequence are approved.
2. **Exam score bands and grade vocabulary.** The 80/90 thresholds and the
   distinction/excellent/merit vocabulary need committee approval, including who
   records the score and how corrections are audited.
3. **Recognition criteria approval.** The four outstanding criteria and the
   technical/sportsmanship evidence workflow need sign-off. The module enforces a
   criterion for outstanding performance but cannot validate evidence quality.
4. **Difficulty-band classification.** Who approves a band, what evidence is
   required, and how bands are locked before results must be defined. The formula
   defaults missing bands to standard, but governance is the real control.
5. **Team and multi-category rules.** 50% team sharing and the 1.5× multi-category
   cap are candidate defaults; they need confirmation against SKF competition rules.
6. **Revocation and correction.** The aggregator is append-only and has no
   revocation field. A future ledger must define how a corrected or revoked
   achievement is displayed without deleting history, while still removing its
   active points.
7. **Comparator longevity semantics.** "Earliest achievement date" rewards a
   longer career record. Confirm this is the intended tie-break direction.
8. **Camp/seminar annual cap boundary.** Calendar-year grouping is used. Confirm
   the timezone and whether the cap is per athlete or per membership year.

---

## 9. Activation statement

This policy is **not active**. It is not wired into any live page, API route,
read model, comparator, snapshot, FeeTrack workflow or production policy. No
existing live ranking file was modified. Activation requires explicit approval of
the coefficients and the unresolved decisions above, plus a migration and
communication plan for visible rank movement.
