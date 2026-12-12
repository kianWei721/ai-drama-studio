-- M2 增量迁移回滚脚本（对应 0001_m2_assets_and_aspect.sql）
DROP TABLE IF EXISTS prop;
DROP TABLE IF EXISTS place;
DROP TABLE IF EXISTS look;
ALTER TABLE character_variant DROP CONSTRAINT IF EXISTS character_variant_scope_key;
ALTER TABLE episode DROP CONSTRAINT IF EXISTS episode_aspect_ratio_check;
ALTER TABLE episode DROP COLUMN IF EXISTS aspect_ratio;
