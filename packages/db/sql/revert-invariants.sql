BEGIN;

DROP TRIGGER ledger_append_only ON ledger;
DROP FUNCTION reject_ledger_mutation();
ALTER TABLE script_candidate DROP CONSTRAINT IF EXISTS script_candidate_active_analysis_fk;
ALTER TABLE shot DROP CONSTRAINT shot_primary_artifact_fk;

COMMIT;
