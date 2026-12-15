-- 回滚 0004_stage3_canvas_editor.sql（不触碰 ledger 不可变账本表及触发器）
-- 仅在确认无镜头级自主节点（source_shot_id 非空且 slot_role 为空，含软删行）或已备份清理后执行。
BEGIN;
LOCK TABLE drizzle.__drizzle_migrations IN EXCLUSIVE MODE;
SELECT id, hash, created_at FROM drizzle.__drizzle_migrations WHERE created_at >= 1797306983155;
DO $$
BEGIN
  IF (SELECT count(*) FROM drizzle.__drizzle_migrations WHERE created_at >= 1797306983155) <> 1
    OR NOT EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations WHERE created_at = 1797306983155
      AND hash IN ('1adc65adc530a14a724c1df82f04505cbac2d9f2f253e58715a5e47a67a0cf3e', 'bbc06c0c44fd5271b542897323089580f55e58f1d714188d52da1122bdd529ad')) THEN
    RAISE EXCEPTION '迁移记录不匹配或已有后续迁移，停止回滚';
  END IF;
  IF EXISTS (SELECT 1 FROM "node" WHERE "source_shot_id" IS NOT NULL AND "slot_role" IS NULL) THEN
    RAISE EXCEPTION '存在镜头级自主节点（source_shot_id 非空且 slot_role 为空），请先清理或迁移后再回滚 0004';
  END IF;
END $$;
ALTER TABLE "node" DROP CONSTRAINT IF EXISTS "node_managed_slot_check";
ALTER TABLE "node" DROP CONSTRAINT IF EXISTS "node_pos_pair_check";
ALTER TABLE "canvas" DROP CONSTRAINT IF EXISTS "canvas_rev_check";
DROP INDEX IF EXISTS "node_managed_slot_key";
DROP INDEX IF EXISTS "node_binding_unique_pair_key";
ALTER TABLE "node" DROP CONSTRAINT IF EXISTS "node_group_fk";
ALTER TABLE "node" DROP COLUMN IF EXISTS "group_id";
ALTER TABLE "node" DROP COLUMN IF EXISTS "pos_y";
ALTER TABLE "node" DROP COLUMN IF EXISTS "pos_x";
ALTER TABLE "canvas" DROP COLUMN IF EXISTS "rev";
DROP TABLE IF EXISTS "canvas_group";
CREATE UNIQUE INDEX "node_managed_slot_key" ON "node" USING btree ("canvas_id","source_shot_id","slot_role") WHERE "node"."deleted_at" is null;
ALTER TABLE "node" ADD CONSTRAINT "node_managed_slot_check" CHECK (("node"."source_shot_id" is null) = ("node"."slot_role" is null));
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1797306983155;
COMMIT;
