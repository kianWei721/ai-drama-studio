-- 回滚 0002_m3_auth_and_cast.sql（不触碰 ledger 不可变账本表及触发器）
-- 仅在已备份账号、会话与绑定数据且停止服务后执行。兼容两种换行格式的迁移摘要。
BEGIN;
LOCK TABLE drizzle.__drizzle_migrations IN EXCLUSIVE MODE;
SELECT id, hash, created_at FROM drizzle.__drizzle_migrations WHERE created_at >= 1797075706957;
DO $$
BEGIN
  IF (SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at >= 1797075706957) <> 1
    OR NOT EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations WHERE created_at = 1797075706957
      AND hash IN ('ff77f0479f6b475c14a7c7e3d5542a575c618f5bd3b46b0511dc752519c60e4d', '8240c1675935d4623714dd3b9d595928f2b17ce74741ffc1f1d8b1de4dc4530a')) THEN
    RAISE EXCEPTION '迁移记录不匹配或已有后续迁移，停止回滚';
  END IF;
END $$;
DROP INDEX IF EXISTS "ledger_scope_idx";
DROP TABLE IF EXISTS "shot_cast_item";
DROP TABLE IF EXISTS "shot_cast";
DROP TABLE IF EXISTS "user_session";
DROP TABLE IF EXISTS "membership";
DROP TABLE IF EXISTS "app_user";
DROP TYPE IF EXISTS "public"."membership_role";
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1797075706957;
COMMIT;
