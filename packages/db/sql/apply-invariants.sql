-- 在初始表迁移之后、应用访问数据库之前执行。
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'shot'::regclass AND conname = 'shot_primary_artifact_fk'
  ) THEN
    ALTER TABLE shot ADD CONSTRAINT shot_primary_artifact_fk
      FOREIGN KEY (tenant_id, region, primary_artifact_id)
      REFERENCES artifact (tenant_id, region, id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'script_candidate'::regclass AND conname = 'script_candidate_active_analysis_fk'
  ) THEN
    ALTER TABLE script_candidate ADD CONSTRAINT script_candidate_active_analysis_fk
      FOREIGN KEY (tenant_id, region, active_analysis_id)
      REFERENCES script_analysis (tenant_id, region, id);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION reject_ledger_mutation() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '流水只允许追加' USING ERRCODE = '55000';
END;
$$;

CREATE OR REPLACE TRIGGER ledger_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON ledger
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();

COMMIT;
