-- 回滚 0006_stage5a_production_metrics.sql（不触碰 ledger / agent_audit_log 不可变表及触发器）
-- 回滚前请先备份 artifact_review 评审结论与 cost_reconciliation 内部对账记录。
BEGIN;
LOCK TABLE drizzle.__drizzle_migrations IN EXCLUSIVE MODE;
SELECT id, hash, created_at FROM drizzle.__drizzle_migrations WHERE created_at >= 1797335302497;
DO $$
BEGIN
  IF (SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at >= 1797335302497) <> 1
    OR NOT EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations WHERE created_at = 1797335302497
      AND hash IN ('460b8af6f4caeb0e176f286f28f5f5726b146f906c077016cf19fc45514a6358', 'abef59fa39596582f61b21371262afa3671302d93fdec203b8c3a855d45bff75')) THEN
    RAISE EXCEPTION '迁移记录不匹配或已有后续迁移，停止回滚';
  END IF;
END $$;
ALTER TABLE "artifact" DROP CONSTRAINT IF EXISTS "artifact_parent_fk";
DROP TABLE IF EXISTS "cost_reconciliation";
DROP TABLE IF EXISTS "artifact_review";
DROP INDEX IF EXISTS "node_task_metrics_idx";
ALTER TABLE "artifact" DROP CONSTRAINT IF EXISTS "artifact_parent_not_self_check";
ALTER TABLE "artifact" DROP CONSTRAINT IF EXISTS "artifact_node_id_key";
ALTER TABLE "artifact" DROP COLUMN IF EXISTS "parent_artifact_id";
ALTER TABLE "node_task" DROP CONSTRAINT IF EXISTS "node_task_difficulty_check";
ALTER TABLE "node_task" DROP CONSTRAINT IF EXISTS "node_task_kind_check";
ALTER TABLE "node_task" DROP CONSTRAINT IF EXISTS "node_task_priority_check";
ALTER TABLE "node_task" DROP COLUMN IF EXISTS "ended_at";
ALTER TABLE "node_task" DROP COLUMN IF EXISTS "started_at";
ALTER TABLE "node_task" DROP COLUMN IF EXISTS "error_code";
ALTER TABLE "node_task" DROP COLUMN IF EXISTS "attempt_count";
ALTER TABLE "node_task" DROP COLUMN IF EXISTS "priority";
ALTER TABLE "node_task" DROP COLUMN IF EXISTS "difficulty_tier";
ALTER TABLE "node_task" DROP COLUMN IF EXISTS "task_kind";
ALTER TABLE "node_task" DROP COLUMN IF EXISTS "media_kind";
ALTER TABLE "node_task" DROP COLUMN IF EXISTS "engine_id";
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1797335302497;
COMMIT;
