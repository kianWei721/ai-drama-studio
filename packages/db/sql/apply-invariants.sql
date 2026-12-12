-- 在初始表迁移之后、应用访问数据库之前执行。
BEGIN;

ALTER TABLE shot ADD CONSTRAINT shot_primary_artifact_fk
  FOREIGN KEY (tenant_id, region, primary_artifact_id)
  REFERENCES artifact (tenant_id, region, id);

CREATE FUNCTION reject_ledger_mutation() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '流水只允许追加' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER ledger_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON ledger
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();

COMMIT;
