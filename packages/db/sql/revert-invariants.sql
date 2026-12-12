BEGIN;

DROP TRIGGER ledger_append_only ON ledger;
DROP FUNCTION reject_ledger_mutation();
ALTER TABLE shot DROP CONSTRAINT shot_primary_artifact_fk;

COMMIT;
