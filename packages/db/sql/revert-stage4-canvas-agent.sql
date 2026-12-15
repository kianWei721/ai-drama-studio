-- 回滚 0005_stage4_canvas_agent.sql（不触碰 ledger 不可变账本表及触发器）
-- 回滚前请先备份 agent_audit_log 审计数据（若需满足合规留存要求）。
BEGIN;
LOCK TABLE drizzle.__drizzle_migrations IN EXCLUSIVE MODE;
SELECT id, hash, created_at FROM drizzle.__drizzle_migrations WHERE created_at >= 1797315468183;
DO $$
BEGIN
  IF (SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at >= 1797315468183) <> 1
    OR NOT EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations WHERE created_at = 1797315468183
      AND hash IN ('68a1334942c3773da511235d2d59a427a8ac3e0a1935ec30a2fb620b32816d96', '0bf8d4bfc58be5692fcc884920e23090c0c4e8b5e3a9bdd7d386b68a640ce353')) THEN
    RAISE EXCEPTION '迁移记录不匹配或已有后续迁移，停止回滚';
  END IF;
END $$;
DROP TRIGGER IF EXISTS agent_audit_log_append_only ON "agent_audit_log";
DROP FUNCTION IF EXISTS reject_agent_audit_mutation();
DROP TABLE IF EXISTS "agent_batch_item";
DROP TABLE IF EXISTS "agent_proposal";
DROP TABLE IF EXISTS "agent_audit_log";
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1797315468183;
COMMIT;
