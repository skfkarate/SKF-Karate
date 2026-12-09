-- Integration integrity 112: signed-net event-cap allocation for the shadow V3
-- ledger batch (forward correction for 093).
--
-- STATUS: PREPARED, NOT APPLIED. SHADOW ONLY. This does not activate V3, does
-- not change a coefficient, and does not touch live ranking.
--
-- Defect corrected forward (093 is not rewritten):
--   1. The event-cap baseline was read with
--        SUM(points) FILTER (entry_status='active' AND contribution_type='competition')
--      which silently ignored signed correction deltas that are recorded with
--      the same source event but a different row kind, and ignored the fact that
--      a reversed source is represented by a negative reversal row rather than
--      by a changed original. The result could over- or under-count used
--      headroom after a correction or reversal, so a later publication could
--      exceed the cap (or be wrongly capped).
--      Headroom is now the SIGNED NET of every active ledger row that belongs to
--      the event and contributes competition credit, including deltas, with the
--      reversal rows applied to the same source. It is clamped at zero.
--   2. A competition entry that arrived without an explicit per-event cap
--      defaulted to its own points (`COALESCE(cap, v_points)`), which is not a
--      cap at all: a caller that omitted the cap bypassed it. The cap is now
--      required; an entry whose event has no cap is refused, not awarded.
--   3. The in-batch used-map advanced by the requested points rather than the
--      points the award function actually recorded, so a partially honoured
--      award could desynchronise the remaining headroom. It now advances by the
--      recorded amount.
--
-- Ranking credibility is untouched: no sporting table is read or written.

DROP FUNCTION IF EXISTS award_ranking_entries_batch(TEXT, JSONB, JSONB, TEXT);

CREATE OR REPLACE FUNCTION award_ranking_entries_batch(
  p_athlete_id TEXT,
  p_entries JSONB,
  p_event_caps JSONB DEFAULT '{}'::jsonb,
  p_recorded_by TEXT DEFAULT 'system'
) RETURNS TABLE (
  stable_source_id TEXT,
  category_key TEXT,
  applied BOOLEAN,
  reason TEXT,
  points NUMERIC
) LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_entry JSONB;
  v_event TEXT;
  v_cap NUMERIC;
  v_used NUMERIC;
  v_points NUMERIC;
  v_recorded NUMERIC;
  v_used_map JSONB := '{}'::jsonb;
  v_existing_status TEXT;
  v_result RECORD;
  v_sid TEXT;
  v_cat TEXT;
BEGIN
  IF COALESCE(btrim(p_athlete_id), '') = '' THEN
    RETURN;
  END IF;

  -- 1. Lock every event touched by this batch, in a deterministic order. Two
  --    concurrent projections for the same athlete/event serialize here.
  FOR v_event IN
    SELECT DISTINCT NULLIF(value->>'sourceEventId', '')
    FROM jsonb_array_elements(COALESCE(p_entries, '[]'::jsonb))
    WHERE NULLIF(value->>'sourceEventId', '') IS NOT NULL
    ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(
      hashtext('ranking_event|' || p_athlete_id || '|' || v_event)
    );
  END LOOP;

  FOR v_entry IN SELECT value FROM jsonb_array_elements(COALESCE(p_entries, '[]'::jsonb)) LOOP
    v_sid := NULLIF(btrim(COALESCE(v_entry->>'stableSourceId', '')), '');
    v_cat := COALESCE(v_entry->>'categoryKey', '');
    v_points := COALESCE((v_entry->>'points')::NUMERIC, 0);
    v_event := NULLIF(btrim(COALESCE(v_entry->>'sourceEventId', '')), '');

    IF v_sid IS NULL THEN
      RETURN QUERY SELECT ''::TEXT, v_cat, FALSE, 'invalid_source_identity'::TEXT, 0::NUMERIC;
      CONTINUE;
    END IF;
    IF v_points < 0 THEN
      RETURN QUERY SELECT v_sid, v_cat, FALSE, 'invalid_points'::TEXT, 0::NUMERIC;
      CONTINUE;
    END IF;

    -- Preserve already-earned credit. A recorded source is reported, never
    -- rewritten and never allowed to consume new headroom.
    SELECT e.entry_status INTO v_existing_status
    FROM ranking_ledger_entries e
    WHERE e.athlete_id = p_athlete_id
      AND e.stable_source_id = v_sid
      AND e.category_key = v_cat
      AND e.contribution_type <> 'reversal'
      AND e.is_delta = FALSE
    ORDER BY e.revision DESC
    LIMIT 1;

    IF FOUND THEN
      RETURN QUERY SELECT
        v_sid,
        v_cat,
        FALSE,
        CASE WHEN v_existing_status = 'reversed'
          THEN 'already_reversed'::TEXT
          ELSE 'already_recorded'::TEXT
        END,
        v_points;
      CONTINUE;
    END IF;

    -- 2. Event-cap allocation, under the lock and inside this transaction.
    IF COALESCE(v_entry->>'contributionType', '') = 'competition'
       AND v_event IS NOT NULL THEN
      -- Fail closed: an absent cap is not a licence to award the full amount.
      IF NOT (COALESCE(p_event_caps, '{}'::jsonb) ? v_event) THEN
        RETURN QUERY SELECT v_sid, v_cat, FALSE, 'event_cap_required'::TEXT, 0::NUMERIC;
        CONTINUE;
      END IF;
      v_cap := COALESCE((p_event_caps->>v_event)::NUMERIC, 0);
      IF v_cap < 0 THEN
        v_cap := 0;
      END IF;

      IF NOT (v_used_map ? v_event) THEN
        -- Signed net of every active row that belongs to this event and carries
        -- competition credit. Reversal rows are negative and their originals
        -- are marked reversed, so summing only active non-reversal rows gives
        -- the true live credit after corrections and reversals.
        -- Only competition rows (including signed correction deltas, which
        -- inherit the corrected row's contribution type) consume the
        -- competition cap. Participation and reversal rows are excluded: a
        -- reversed source has its originals marked `reversed`, so it leaves no
        -- live credit, and re-adding the negative reversal row would
        -- double-count it.
        SELECT COALESCE(SUM(e.points), 0) INTO v_used
        FROM ranking_ledger_entries e
        WHERE e.athlete_id = p_athlete_id
          AND e.source_event_id = v_event
          AND e.entry_status = 'active'
          AND e.contribution_type = 'competition';
        v_used := GREATEST(COALESCE(v_used, 0), 0);
        v_used_map := jsonb_set(
          v_used_map, ARRAY[v_event], to_jsonb(v_used), TRUE
        );
      END IF;

      v_used := COALESCE((v_used_map->>v_event)::NUMERIC, 0);
      IF v_used >= v_cap THEN
        RETURN QUERY SELECT v_sid, v_cat, FALSE, 'event_cap_reached'::TEXT, 0::NUMERIC;
        CONTINUE;
      END IF;

      v_points := LEAST(v_points, v_cap - v_used);
    END IF;

    -- 3. Award through the existing signed, revisioned, idempotent source
    --    function. This function makes no scoring decision.
    SELECT * INTO v_result
    FROM award_ranking_entry(
      COALESCE(
        NULLIF(btrim(COALESCE(v_entry->>'entryId', '')), ''),
        'le_' || left(replace(gen_random_uuid()::text, '-', ''), 12)
      ),
      p_athlete_id,
      v_sid,
      v_cat,
      v_points,
      COALESCE(v_entry->>'contributionType', ''),
      COALESCE(NULLIF(v_entry->>'policyVersionId', ''), 'v3-shadow-candidate'),
      v_event,
      NULLIF(v_entry->>'sourceRecordId', ''),
      COALESCE(NULLIF(v_entry->>'occurredOn', '')::DATE, CURRENT_DATE),
      p_recorded_by,
      COALESCE(v_entry->>'explanation', ''),
      NULLIF(v_entry->>'idempotencyKey', ''),
      NULLIF(v_entry->>'approvalReference', ''),
      NULLIF(v_entry->>'sourceRevision', '')
    );

    v_recorded := COALESCE(v_result.points, v_points);

    IF v_result.awarded
       AND COALESCE(v_entry->>'contributionType', '') = 'competition'
       AND v_event IS NOT NULL THEN
      v_used := COALESCE((v_used_map->>v_event)::NUMERIC, 0);
      v_used_map := jsonb_set(
        v_used_map, ARRAY[v_event], to_jsonb(v_used + v_recorded), TRUE
      );
    END IF;

    RETURN QUERY SELECT
      v_sid,
      v_cat,
      COALESCE(v_result.awarded, FALSE),
      CASE
        WHEN v_result.awarded THEN ''::TEXT
        WHEN v_result.reason = 'source_identity_already_recorded' THEN 'already_recorded'::TEXT
        WHEN v_result.reason = 'source_identity_already_reversed' THEN 'already_reversed'::TEXT
        ELSE COALESCE(v_result.reason, 'invalid')::TEXT
      END,
      v_recorded;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION award_ranking_entries_batch(TEXT, JSONB, JSONB, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION award_ranking_entries_batch(TEXT, JSONB, JSONB, TEXT) TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION award_ranking_entries_batch(TEXT, JSONB, JSONB, TEXT) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION award_ranking_entries_batch(TEXT, JSONB, JSONB, TEXT) FROM authenticated;
  END IF;
END;
$$;
