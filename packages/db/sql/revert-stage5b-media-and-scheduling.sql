-- 回滚 0007_stage5b_media_and_scheduling.sql（不触碰 ledger / agent_audit_log 不可变表及触发器）
-- 回滚前请先备份 upload_session、media_derivative 与 production_blob 数据。
BEGIN;
LOCK TABLE drizzle.__drizzle_migrations IN EXCLUSIVE MODE;
SELECT id, hash, created_at FROM drizzle.__drizzle_migrations WHERE created_at >= 1797403534976;
DO $$
BEGIN
  IF (SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at >= 1797403534976) <> 1
    OR NOT EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations WHERE created_at = 1797403534976
      AND hash IN ('ae453ebaad421fb6a9e37e4072bb9f84aae27c282ecc32d12e7ea5d08b76a95a', '665df2be0d6bdf710cc72a228d69be8d5367f8d38095ba37922736af5231e088')) THEN
    RAISE EXCEPTION '迁移记录不匹配或已有后续迁移，停止回滚';
  END IF;
END $$;
DROP TABLE IF EXISTS "media_derivative";
DROP TABLE IF EXISTS "upload_session";
DROP TABLE IF EXISTS "production_blob";
DROP INDEX IF EXISTS "artifact_prod_idx";
ALTER TABLE "artifact" DROP CONSTRAINT IF EXISTS "artifact_production_fk";
ALTER TABLE "artifact" DROP COLUMN IF EXISTS "production_id";
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1797403534976;
COMMIT;
