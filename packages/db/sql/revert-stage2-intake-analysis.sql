-- 回滚 0003_stage2_intake_analysis.sql（不触碰 ledger 不可变账本表及触发器）
-- 仅在已备份阶段二候选剧本、分析留痕与复核数据且停止服务后执行。兼容两种换行格式的迁移摘要。
BEGIN;
LOCK TABLE drizzle.__drizzle_migrations IN EXCLUSIVE MODE;
SELECT id, hash, created_at FROM drizzle.__drizzle_migrations WHERE created_at >= 1797273304736;
DO $$
BEGIN
  IF (SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at >= 1797273304736) <> 1
    OR NOT EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations WHERE created_at = 1797273304736
      AND hash IN ('572c61bdf262c20c6ab30f2a820af6c00c855ed392ec0944dfac67faafcc7001', '67c6b279996246432b7a81569f169762e5697db34e7997e7ea75f008f02c397a')) THEN
    RAISE EXCEPTION '迁移记录不匹配或已有后续迁移，停止回滚';
  END IF;
END $$;
ALTER TABLE "script_candidate" DROP CONSTRAINT IF EXISTS "script_candidate_active_analysis_fk";
DROP TABLE IF EXISTS "script_review_decision";
DROP TABLE IF EXISTS "script_analysis";
DROP TABLE IF EXISTS "script_revision";
DROP TABLE IF EXISTS "script_candidate";
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1797273304736;
COMMIT;
