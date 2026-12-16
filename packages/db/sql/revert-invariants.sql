BEGIN;

DROP TRIGGER IF EXISTS agent_audit_log_append_only ON agent_audit_log;
DROP FUNCTION IF EXISTS reject_agent_audit_mutation();
DROP TRIGGER ledger_append_only ON ledger;
DROP FUNCTION reject_ledger_mutation();
ALTER TABLE artifact DROP CONSTRAINT IF EXISTS artifact_parent_fk;
ALTER TABLE script_candidate DROP CONSTRAINT IF EXISTS script_candidate_active_analysis_fk;
ALTER TABLE shot DROP CONSTRAINT shot_primary_artifact_fk;

COMMIT;
