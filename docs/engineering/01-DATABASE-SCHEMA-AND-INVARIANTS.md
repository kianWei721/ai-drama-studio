# 01 · 数据库完整 DDL、ER 关系与不变量规范

| 项 | 内容 |
|---|---|
| 文档编号 | `ENG-01` |
| 文档版本 | v1.7 · 严格对齐 `packages/db`（M1+M2+M3+阶段②+阶段③+阶段④+阶段⑤-A+阶段⑤-B 媒体工程与资源鉴权 36 张表基线） |
| 事实源对照 | [schema.ts](../../packages/db/src/schema.ts)、[0000_m1_initial.sql](../../packages/db/migrations/0000_m1_initial.sql)、[0001_m2_assets_and_aspect.sql](../../packages/db/migrations/0001_m2_assets_and_aspect.sql)、[0002_m3_auth_and_cast.sql](../../packages/db/migrations/0002_m3_auth_and_cast.sql)、[0003_stage2_intake_analysis.sql](../../packages/db/migrations/0003_stage2_intake_analysis.sql)、[0004_stage3_canvas_editor.sql](../../packages/db/migrations/0004_stage3_canvas_editor.sql)、[0005_stage4_canvas_agent.sql](../../packages/db/migrations/0005_stage4_canvas_agent.sql)、[0006_stage5a_production_metrics.sql](../../packages/db/migrations/0006_stage5a_production_metrics.sql)、[0007_stage5b_media_and_scheduling.sql](../../packages/db/migrations/0007_stage5b_media_and_scheduling.sql)、[revert-stage2-intake-analysis.sql](../../packages/db/sql/revert-stage2-intake-analysis.sql)、[revert-stage3-canvas-editor.sql](../../packages/db/sql/revert-stage3-canvas-editor.sql)、[revert-stage4-canvas-agent.sql](../../packages/db/sql/revert-stage4-canvas-agent.sql)、[revert-stage5a-production-metrics.sql](../../packages/db/sql/revert-stage5a-production-metrics.sql)、[revert-stage5b-media-and-scheduling.sql](../../packages/db/sql/revert-stage5b-media-and-scheduling.sql)、[apply-invariants.sql](../../packages/db/sql/apply-invariants.sql)、[revert-invariants.sql](../../packages/db/sql/revert-invariants.sql)、[database.ts](../../packages/db/src/database.ts) |
| 数据库版本 | PostgreSQL 16 / 17 + Drizzle ORM `0.45.x` + `drizzle-kit 0.31.x` |
| 最后更新 | 2026-12-15 |

---

## 1. 核心数据建模原则

1. **多租户与区域复合强隔离（Shared-Nothing + 复合外键）**：除根表 `tenant` 与按区域隔离的 `app_user` 外，全部租户级业务表均携带 `(tenant_id, region)` 作用域列与时间戳（`created_at`、`updated_at`、`deleted_at`，均为 `timestamptz`），所有租户内关系均采用 `(tenant_id, region, ...)` 复合外键，从数据库引擎层彻底杜绝跨租户、跨区域脏引用。
2. **依赖唯一事实源**：画布连线只存输入绑定表 `node_binding`，**严禁建立任何 `edge` 持久化表**。
3. **版本与状态命名铁律**：节点版本号在 `node_state` 与 `artifact` 中列名一律为 `rev`（`bigint`）；过期标记一律为 `dirty`（`boolean`）；锁定标记一律为 `pinned`（`boolean`）。
4. **金额全整数防浮点**：`ledger.points` 与 `ledger.settled_points` 为 `bigint` 整数算力点；`ledger.cost_micros` 为 `bigint` 微元（本币 10⁻⁶）；范围全部受限于 JS 安全整数上限 `9007199254740991`。
5. **账本严格追加不可变**：由表级 `CHECK`（`deleted_at IS NULL AND updated_at = created_at`）与触发器 `ledger_append_only`（阻断一切 `UPDATE` / `DELETE` / `TRUNCATE`）双重强制。

---

## 2. 实体关系图（ER Diagram · 核心创作与执行 18 表；另含 M3 账号/选角 5 表共 23 表）

```mermaid
erDiagram
  tenant ||--o{ production : owns
  tenant ||--o{ blob : stores
  production ||--o{ episode : contains
  production ||--o{ character : defines
  production ||--o{ look : defines
  production ||--o{ place : defines
  production ||--o{ prop : defines
  production ||--o{ canvas : has
  character ||--o{ character_variant : has
  episode ||--o{ shot : sequences
  canvas ||--o{ node : contains
  shot ||--o{ node : "projects(source_shot_id)"
  node ||--o{ node_binding : "source_node_id"
  node ||--o{ node_binding : "target_node_id"
  node ||--|| node_state : tracks
  canvas ||--o{ run : executes
  run ||--o{ node_task : schedules
  node ||--o{ node_task : runs
  node_task ||--o| artifact : produces
  blob ||--o{ artifact : backs
  artifact ||--o{ node_state : "primary_artifact_id"
  artifact ||--o{ shot : "primary_artifact_id(invariants)"
  node_task ||--o{ ledger : bills
```

---

## 3. PostgreSQL 枚举定义（12 个）

与 `packages/contracts/src/index.ts` 与 `migrations/0000_m1_initial.sql` 逐字对齐：

| 枚举名 | 全部取值（`lower_snake_case`） |
|---|---|
| `region_code` | `cn`, `global` |
| `node_kind` | `visual`, `prose`, `sound`, `frame`, `script`, `stage`, `cut`, `note` |
| `node_intent` | `produce`, `import`, `derive`, `compose`, `analyze`, `draft` |
| `media_kind` | `image`, `video`, `audio`, `text` |
| `shot_size` | `extreme_wide`, `wide`, `full`, `medium_full`, `medium`, `medium_close`, `close`, `extreme_close`, `insert` |
| `shot_angle` | `eye_level`, `high`, `low`, `birds_eye`, `dutch`, `over_shoulder`, `pov`, `profile` |
| `shot_status` | `draft`, `queued`, `rendering`, `ready`, `failed` |
| `shot_slot_role` | `script`, `keyframe`, `motion`, `voice` |
| `run_status` | `pending`, `planning`, `running`, `paused`, `succeeded`, `partially_failed`, `failed`, `cancelled` |
| `task_status` | `queued`, `submitted`, `running`, `retrying`, `succeeded`, `failed`, `canceled`, `skipped` |
| `ledger_kind` | `reserve`, `settle`, `refund`, `grant`, `expire` |
| `membership_role` | `owner`, `editor`, `reviewer`（M3 增量） |

---

## 4. 23 张业务表结构与约束明细

> 通用列说明：除 `tenant` 与 `app_user` 外，每张租户级业务表均包含 `tenant_id text NOT NULL`、`region region_code NOT NULL`、`created_at timestamptz NOT NULL DEFAULT now()`、`updated_at timestamptz NOT NULL DEFAULT now()`、`deleted_at timestamptz`。下文聚焦各表专属列与不变量。

### 4.1 租户、账号与计划层（Plan & Auth · 14 张表）

| # | 表名 | 主键 / 复合唯一键 | 核心业务列 | 关键外键、检查约束与部分唯一索引 |
|---|---|---|---|---|
| 1 | `tenant` | PK: `tenant_id`<br/>UQ: `(tenant_id, region)` | `region`, `name varchar(200)` | 所有租户级子表的外键锚点 |
| 2 | `production` | PK: `id`<br/>UQ: `(tenant_id, region, id)` | `title varchar(200)` | FK → `tenant(tenant_id, region)` |
| 3 | `episode` | PK: `id`<br/>UQ: `(tenant_id, region, id)` | `production_id`, `position int`, `title`, `target_duration_ms int DEFAULT 30000`, `aspect_ratio varchar(16) DEFAULT '16:9'` | FK → `production`；部分唯一索引 `episode_position_key(production_id, position) WHERE deleted_at IS NULL`；`CHECK(position >= 0)`、`CHECK(target_duration_ms > 0)`、`CHECK(aspect_ratio IN ('1:1','4:3','3:4','16:9','9:16'))` |
| 4 | `shot` | PK: `id`<br/>UQ: `(tenant_id, region, id)` | `episode_id`, `position int`, `title`, `script`, `storyboard`, `dialogue`, `shot_size`, `shot_angle`, `duration_ms int`, `status shot_status DEFAULT 'draft'`, `primary_artifact_id` | FK → `episode`；附加 FK `shot_primary_artifact_fk → artifact`（由 `apply-invariants.sql` 施加）；部分唯一索引 `shot_position_key(episode_id, position) WHERE deleted_at IS NULL`；`CHECK(position >= 0)`、`CHECK(duration_ms > 0)` |
| 5 | `character` | PK: `id`<br/>UQ: `(tenant_id, region, id)` | `production_id`, `name varchar(200)`, `description text` | FK → `production` |
| 6 | `character_variant` | PK: `id`<br/>UQ: `(tenant_id, region, id)` | `character_id`, `name varchar(200)`, `description`, `reference_artifact_ids text[] DEFAULT '{}'` | FK → `character` |
| 7 | `look` | PK: `id`<br/>UQ: `(tenant_id, region, id)` | `production_id`, `name varchar(200)`, `description text`, `palette text`, `lighting text` | FK → `production`（M2 增量 `0001_m2_assets_and_aspect.sql`） |
| 8 | `place` | PK: `id`<br/>UQ: `(tenant_id, region, id)` | `production_id`, `name varchar(200)`, `description text`, `reference_artifact_ids text[] DEFAULT '{}'` | FK → `production`（M2 增量） |
| 9 | `prop` | PK: `id`<br/>UQ: `(tenant_id, region, id)` | `production_id`, `name varchar(200)`, `description text`, `reference_artifact_ids text[] DEFAULT '{}'` | FK → `production`（M2 增量） |
| 10 | `shot_cast` | PK: `(tenant_id, region, shot_id)` | `look_id`, `place_id`, `preset_id`, `prompt_digest` | FK → `shot`, `look`, `place`（M3 增量） |
| 11 | `shot_cast_item` | PK: `(tenant_id, region, shot_id, asset_kind, asset_id)` | `asset_kind` (`character_variant` \| `prop`), `position int` | FK → `shot_cast`；`CHECK(asset_kind IN ('character_variant','prop'))`（M3 增量） |
| 12 | `app_user` | PK: `id`<br/>UQ: `(id, region)` | `region`, `email_normalized`, `display_name`, `password_hash`, `status` | Cell 级账号表（不绑定单租户）；部分唯一索引 `(region, email_normalized) WHERE deleted_at IS NULL`（M3 增量） |
| 13 | `membership` | PK: `(tenant_id, region, user_id)` | `role membership_role` (`owner` \| `editor` \| `reviewer`) | FK → `tenant(tenant_id, region)`、`app_user(id, region)`（M3 增量） |
| 14 | `user_session` | PK: `id`<br/>UQ: `token_hash` | `region`, `user_id`, `tenant_id`, `token_hash`, `expires_at`, `revoked_at` | FK → `membership(tenant_id, region, user_id)`（M3 增量） |

### 4.2 画布现场层（Stage · 4 张表）

| # | 表名 | 主键 / 复合唯一键 | 核心业务列 | 关键外键、检查约束与部分唯一索引 |
|---|---|---|---|---|
| 7 | `canvas` | PK: `id`<br/>UQ: `(tenant_id, region, id)` | `production_id`, `title varchar(200)` | FK → `production` |
| 8 | `node` | **复合 PK**: `(tenant_id, region, canvas_id, id)` | `source_shot_id`, `slot_role shot_slot_role`, `kind node_kind`, `intent node_intent`, `title`, `text`, `engine_ref jsonb`, `params jsonb DEFAULT '{}'` | FK → `canvas`、`shot`；部分唯一索引 `node_managed_slot_key(canvas_id, source_shot_id, slot_role) WHERE deleted_at IS NULL`；`node_managed_slot_check`（`source_shot_id` 与 `slot_role` 同为空或同非空）；`node_kind_intent_check`（强制 8×6 合法矩阵）；`node_engine_intent_check`（`produce` 必有 JSON object `engine_ref`，`import` 必为 `NULL`） |
| 9 | `node_binding` | PK: `id` | `canvas_id`, `source_node_id`, `target_node_id`, `input_slot varchar(100)`, `position int` | 复合 FK → 同画布 `node`（源与目标）；部分唯一索引 `node_binding_input_key(canvas_id, target_node_id, input_slot, position) WHERE deleted_at IS NULL`；`CHECK(position >= 0)`；`CHECK(source_node_id <> target_node_id)`（数据库层禁止自环） |
| 10 | `node_state` | **复合 PK**: `(tenant_id, region, canvas_id, node_id)` | `rev bigint DEFAULT 0`, `dirty boolean DEFAULT true`, `pinned boolean DEFAULT false`, `consumed jsonb`, `status shot_status DEFAULT 'draft'`, `primary_artifact_id` | FK → `node`、`artifact`；`CHECK(rev BETWEEN 0 AND 9007199254740991)` |

### 4.3 执行、产物与账本层（Execution / Asset / Billing · 5 张表）

| # | 表名 | 主键 / 复合唯一键 | 核心业务列 | 关键外键、检查约束与部分唯一索引 |
|---|---|---|---|---|
| 11 | `run` | PK: `id`<br/>UQ: `(tenant_id, region, canvas_id, id)` | `canvas_id`, `status run_status DEFAULT 'pending'`, `scope_json jsonb`, `plan_json jsonb` | FK → `canvas`；`plan_json` 冻结每次运行的拓扑与参数快照 |
| 12 | `node_task` | PK: `id`<br/>UQ: `(tenant_id, region, id)`<br/>**L2 幂等 UQ**: `(tenant_id, region, idem_key)`<br/>UQ: `(tenant_id, region, canvas_id, node_id, id)` | `canvas_id`, `run_id`, `node_id`, `idem_key text`, `status task_status DEFAULT 'queued'`, `progress int DEFAULT 0`, `vendor_job_id text` | 复合 FK → `node`、`run`；`CHECK(progress BETWEEN 0 AND 100)` |
| 13 | `blob` | **复合 PK**: `(tenant_id, region, digest)` | `digest varchar(64)`, `storage_key text`, `ref_count int DEFAULT 0` | FK → `tenant`；`CHECK(digest ~ '^[0-9a-f]{64}$')`（严格 SHA-256 hex）；`CHECK(ref_count >= 0)` |
| 14 | `artifact` | PK: `id`<br/>UQ: `(tenant_id, region, id)`<br/>UQ: `(task_id)`<br/>UQ: `(tenant_id, region, canvas_id, node_id, rev)` | `task_id`, `canvas_id`, `node_id`, `rev bigint`, `blob_digest varchar(64)`, `media_kind`, `media_type varchar(200)` | 复合 FK → `node_task`、`blob`；`artifact_node_rev_check`（外部导入产物 4 字段同为 `NULL`，任务产物 4 字段同非空且 `rev BETWEEN 1 AND 9007199254740991`） |
| 15 | `ledger` | PK: `id`<br/>**L3 幂等 UQ**: `(tenant_id, region, idem_key)` | `task_id`, `kind ledger_kind`, `idem_key text`, `currency varchar(3)`, `cost_micros bigint`, `points bigint`, `settled_points bigint` | FK → `node_task`；部分唯一索引 `ledger_task_phase_key(tenant_id, region, task_id, kind) WHERE kind IN ('reserve','settle','refund')`；`ledger_task_phase_check`；`ledger_amount_check`（符号与安全整数约束，详见 §5）；`ledger_audit_check`（`deleted_at IS NULL AND updated_at = created_at`） |

---

## 5. 数据库不变量与附加脚本（`apply-invariants.sql`）

### 5.1 账本金额符号不变量（`ledger_amount_check`）

| `ledger.kind` | `task_id` | `points` 约束 | `settled_points` 约束 | `cost_micros` 约束 |
|---|---|---|---|---|
| `reserve`（冻结） | `NOT NULL` | `<= 0`（扣减可用余额） | `IS NULL` | `0..MAX_SAFE_INT` |
| `settle`（结算） | `NOT NULL` | `= 0`（不二次动账） | `NOT NULL` 且 `>= 0`（记录实际消耗） | `0..MAX_SAFE_INT` |
| `refund`（退款/退差额） | `NOT NULL` | `>= 0`（返还余额） | `IS NULL` | `0..MAX_SAFE_INT` |
| `grant`（赠送/充值） | `IS NULL` | `>= 0` | `IS NULL` | `0..MAX_SAFE_INT` |
| `expire`（到期核销） | `IS NULL` | `<= 0` | `IS NULL` | `0..MAX_SAFE_INT` |

### 5.2 循环外键与只追加触发器（`apply-invariants.sql` / `revert-invariants.sql`）

由于 `shot` ↔ `node` ↔ `artifact` 存在跨表引用闭环，初始迁移 `0000_m1_initial.sql` 建表后，必须立即执行 `packages/db/sql/apply-invariants.sql` 施加两项核心不变量：

1. **延迟施加 `shot_primary_artifact_fk` 与 `script_candidate_active_analysis_fk`**：幂等检查后分别为 `shot(tenant_id, region, primary_artifact_id)` → `artifact(tenant_id, region, id)` 及 `script_candidate(tenant_id, region, active_analysis_id)` → `script_analysis(tenant_id, region, id)` 绑定复合外键，保证指针绝不悬空或跨租户越权。
2. **只追加触发器 `ledger_append_only` 与 `agent_audit_log_append_only`**：
   - 触发函数 `reject_ledger_mutation()` 与 `reject_agent_audit_mutation()` 抛出 PostgreSQL 异常 `ERRCODE = '55000'`；
   - 分别挂载为 `BEFORE UPDATE OR DELETE OR TRUNCATE ON ledger` 与 `BEFORE UPDATE OR DELETE OR TRUNCATE ON agent_audit_log`（`FOR EACH STATEMENT`），确保财务流水与受控 Agent 审计日志均不可篡改或抹除。

### 5.3 启动期并发安全迁移（`bootstrapSchema`）

`packages/db/src/database.ts` 中的 `bootstrapSchema(pool)` 在应用启动前执行：
1. 获取会话级咨询锁 `SELECT pg_advisory_lock(351974, 1)`，保证多实例并发启动时严格串行迁移；
2. 执行 Drizzle `migrate()` 应用 `migrations/` 下增量 SQL；
3. 执行 `sql/apply-invariants.sql` 施加触发器与附加外键；
4. 失败时回滚并确保在 `finally` 中释放咨询锁 `pg_advisory_unlock(351974, 1)`。

### 5.4 回滚脚本与变更规范

- 回滚不变量使用配套脚本 [revert-invariants.sql](../../packages/db/sql/revert-invariants.sql)（先删触发器、再删函数、最后删外键约束）。
- 任何新增/修改表结构必须遵循：**修改 `schema.ts` → `drizzle-kit generate` 生成迁移 SQL → 附回滚方案 → 更新本文档与集成测试**。严禁手改生产库结构。

---

## 6. 阶段 ② 选题分析表（4 表，已合入 27 表基线）与 M4 规划扩展表

### 6.1 阶段 ② 选题分析与人工立项 4 表（`0003_stage2_intake_analysis.sql`）

| 表名 | 核心主键与复合约束 | 核心不变量 |
|---|---|---|
| `script_candidate` | PK `id`；UQ `(tenant_id, region, id)`；FK `tenant`；延迟循环 FK `script_candidate_active_analysis_fk` → `script_analysis` | `rev BETWEEN 1 AND 9007199254740991`；`status ∈ draft\|analyzed\|promoted\|archived`；仅校验成功分析可推进 `active_analysis_id` |
| `script_revision` | PK `id`；UQ `(tenant_id, region, candidate_id, rev)`；PARTIAL UQ `(tenant_id, region, promoted_production_id) WHERE promoted_production_id IS NOT NULL` | `content_digest` 64 位 SHA-256 hex；`target_duration_ms > 0`；同 `(candidate_id, rev)` 重复立项幂等防重 |
| `script_analysis` | PK `id`；FK `(tenant_id, region, candidate_id, source_rev)` → `script_revision`；IDX `(tenant_id, region, candidate_id, source_rev, created_at)` | 不可变运行留痕；`cost_micros` BIGINT 禁止出公开 DTO（G10）；`latency_ms >= 0`；`dirty` 由 `source_rev !== candidate.rev` 实时推导 |
| `script_review_decision` | PK `id`；FK `script_candidate` / `script_analysis`；PARTIAL UQ `(tenant_id, region, candidate_id, target_kind, target_key) WHERE deleted_at IS NULL` | 人工 `accept`/`edit`/`reject` 与实体修正叠加保存；重跑分析永不覆盖已有人工决策 |

回滚脚本见 [revert-stage2-intake-analysis.sql](../../packages/db/sql/revert-stage2-intake-analysis.sql)。

### 6.2 阶段 ③ 画布编辑与分组扩展（`0004_stage3_canvas_editor.sql`，合入 28 表基线）

| 表名 | 变更内容与复合约束 | 核心不变量 |
|---|---|---|
| `canvas` | 新增 `rev bigint NOT NULL DEFAULT 1`；`CHECK(rev BETWEEN 1 AND 9007199254740991)` | 画布级乐观锁版本，仅结构/布局/分组/内容编辑与重拆镜递增；Worker 异步执行回写 `node_state` 不递增 `canvas.rev` |
| `canvas_group` | 新增独立视觉分组表：复合 PK `(tenant_id, region, canvas_id, id)`；FK `canvas`；`CHECK(width > 0 AND width <= 1000000 AND height > 0 AND height <= 1000000)` | 与依赖图 `node_binding` 物理正交，跨租户/跨画布天然隔离，不参与生成计费；删组仅解组清 `node.group_id` |
| `node` | 放宽 `node_managed_slot_check` 为 `(slot_role IS NULL OR source_shot_id IS NOT NULL)`；收紧 `node_managed_slot_key` 仅覆盖 `slot_role IS NOT NULL`；新增绝对坐标 `pos_x`/`pos_y`（同空同非空、有限范围）与可空 `group_id` 复合 FK → `canvas_group` | 支持镜头级自主节点（不占系统槽位）与画布级自主节点；重拆镜绝不误删自主节点（G06） |
| `node_binding` | 新增部分唯一索引 `node_binding_unique_pair_key(canvas_id, source_node_id, target_node_id, input_slot) WHERE deleted_at IS NULL` | 防止同源同目标同端口重复连线（F19） |

回滚脚本见 [revert-stage3-canvas-editor.sql](../../packages/db/sql/revert-stage3-canvas-editor.sql)。

### 6.3 阶段 ④ 受控画布 Agent 与审计表（`0005_stage4_canvas_agent.sql`，合入 31 表基线）

| 表名 | 主键与复合约束 | 核心不变量 |
|---|---|---|
| `agent_proposal` | PK `id`；UQ `(tenant_id, region, id)`；复合 FK → `production`、`canvas`、`run(tenant_id, region, canvas_id, linked_run_id)`；IDX `(tenant_id, region, canvas_id, created_at)` | `base_canvas_rev >= 1`；`base_state_digest` 及报价摘要严格匹配 64 位 SHA-256 hex；点数范围 `0..9007199254740991`；不含 `cost_micros`；结构确认与付费确认令牌独立存储实现四重幂等 |
| `agent_batch_item` | PK `id`；UQ `(tenant_id, region, proposal_id, seq)`；UQ `(tenant_id, region, idem_key)`；复合 FK → `agent_proposal`、`canvas`、`node_task` | `seq >= 0`；`attempt_count >= 0`；`seq=0` 对应原子结构批，`seq=1..N` 对应单节点付费生成任务；追踪 `pending/in_flight/completed/failed/unknown/skipped` 支撑 F36 先查后动恢复 |
| `agent_audit_log` | PK `id`；复合 FK 仅指向 `tenant(tenant_id, region)`；IDX `(tenant_id, region, created_at)` 与 `(tenant_id, region, canvas_id, created_at)` | 不强绑 `canvas`/`proposal` 外键以确保跨项目越权或非法 ID 拒绝可落盘；表级 `CHECK(deleted_at IS NULL AND updated_at = created_at)` + 触发器 `agent_audit_log_append_only` 强制只追加不可变；全量脱敏且禁止落 `cost_micros` |

回滚脚本见 [revert-stage4-canvas-agent.sql](../../packages/db/sql/revert-stage4-canvas-agent.sql)（先删不变量触发器再撤表与迁移记录，不触碰 `ledger`）。

### 6.4 阶段 ⑤-A 生产复盘与成本统计扩展（`0006_stage5a_production_metrics.sql`，合入 33 表基线）

| 表名 | 变更内容与复合约束 | 核心不变量 |
|---|---|---|
| `artifact` | 新增 `parent_artifact_id text`、复合唯一 `artifact_node_id_key(tenant_id, region, canvas_id, node_id, id)` 与自引用复合外键 `artifact_parent_fk` | `CHECK(parent_artifact_id IS NULL OR parent_artifact_id <> id)`；重新生成自动记录同节点前驱版本，不篡改历史产物 |
| `node_task` | 新增 `engine_id`、`media_kind`、`task_kind`、`difficulty_tier`、`priority`（默认 5）、`attempt_count`（默认 0）、`error_code`、`started_at`、`ended_at` 与复合索引 `node_task_metrics_idx` | `CHECK(priority BETWEEN 1 AND 20)`、`CHECK(attempt_count >= 0)`；执行时固化引擎、任务类型、难度档位与错误分类供 F41/F45 归因 |
| `artifact_review` | 新增产物版本评审与返工记录表：PK `id`；复合 FK → `production`、`artifact`（含 `superseded_by_artifact_id`）；部分唯一索引 `artifact_review_current_key(tenant_id, region, artifact_id) WHERE is_current = true AND deleted_at IS NULL` | `CHECK((decision = 'rework') = (rework_reason IS NOT NULL))`；追加新评审行并置旧行 `is_current = false`，完整保留历史评审与返工链 |
| `cost_reconciliation` | 新增内部供应商成本对账表：PK `id`；互斥复合 FK → `node_task` / `script_analysis`；部分唯一索引分表防重 | `CHECK((task_id IS NOT NULL) <> (analysis_id IS NOT NULL))`；`CHECK((cost_source = 'actual_reconciled') = (actual_cost_micros IS NOT NULL AND reconciled_at IS NOT NULL))`；严禁走公开 API（G10），未对账费用不得标实付 |

回滚脚本见 [revert-stage5a-production-metrics.sql](../../packages/db/sql/revert-stage5a-production-metrics.sql)（不触碰 `ledger` 与 `agent_audit_log` 及其触发器）。

### 6.5 阶段 ⑤-B 媒体工程与作品级资源鉴权扩展（`0007_stage5b_media_and_scheduling.sql`，合入 36 表基线）

| 表名 | 变更内容与复合约束 | 核心不变量 |
|---|---|---|
| `artifact` | 新增可空列 `production_id text`、复合 FK `artifact_production_fk` → `production(tenant_id, region, id)` 与索引 `artifact_prod_idx` | 显式锚定外部导入/分片上传与任务产物的作品归属；跨作品引用与访问统一拒绝 |
| `production_blob` | 新增作品级资源授权表：复合 PK `(tenant_id, region, production_id, blob_digest)`；复合 FK → `production` / `blob`；IDX `production_blob_digest_idx` | `source_kind ∈ upload\|chunked_upload\|task_output\|proxy\|export`；允许同租户跨作品内容寻址去重，同时严格隔离跨作品读取（缺失即返回 `404 not_found`） |
| `upload_session` | 新增可续传分片上传会话表：PK `id`；UQ `(tenant_id, region, id)`；复合 FK → `production` / `artifact`；IDX `upload_session_prod_idx` | `status ∈ uploading\|completed\|aborted\|expired`；`total_bytes BETWEEN 1 AND 536870912`；`chunk_size BETWEEN 1024 AND 10485760`；`expected_sha256` 严格 64 位小写 hex；仅 `completed` 时 `artifact_id` 与 `blob_digest` 同非空 |
| `media_derivative` | 新增缩略图/代理媒体派生表：PK `id`；PARTIAL UQ `(tenant_id, region, source_artifact_id, derivative_kind) WHERE deleted_at IS NULL`；复合 FK → `production` / `artifact` / `blob` | `derivative_kind ∈ thumbnail_image\|proxy_video`；`status ∈ pending\|ready\|failed`；仅 `ready` 时 `blob_digest` 与 `media_type` 同非空；导出管线永远只读原件 `artifact.blob_digest` |

回滚脚本见 [revert-stage5b-media-and-scheduling.sql](../../packages/db/sql/revert-stage5b-media-and-scheduling.sql)（不触碰 `ledger` 与 `agent_audit_log` 及其触发器）。

### 6.6 M4 规划扩展表与保留策略

随 Phase 1 后续里程碑推进，在保持现有 36 张表向前兼容的前提下增量新增以下表（契约锚点见 `docs/03` §3.4）：

| 规划表 | 引入里程碑 | 核心职责 | 保留与分区策略 |
|---|---|---|---|
| `place` / `prop` / `look` | M2 | 场景、道具、全剧统一风格资产 | 跟随 `production` 生命周期软删除 |
| `quote` | M3 | 持久化正式报价单（`points_ceiling`、`tier_breakdown_json`、`price_table_version`、`graph_digest`、`expires_at`） | 保留 180 天用于客诉与对账 |
| `points_package` | M3 | 租户算力点包与有效期管理（Global Cell `expires_at = NULL`） | 永久保留 |
| `canvas_user_state` | M3 | 每用户独立视口位置/缩放状态（不污染画布本体） | 随用户更新覆写 |
| `lineage` | M3 | 产物间不可变血缘有向边 | 只追加，长期保留 |
| `run_event` | M3~M4 | SSE 断线按 `seq` 续传事件日志 | 按月分区，热留存 90 天，合规归档 ≥ 6 个月 |
| `compliance_record` | M4 | 输入预检、异步输出复审与标识写入全链路审计留痕 | 至少留存至法定期限（≥ 6 个月），不随用户普通删除即时清除 |
