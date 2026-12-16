# 03 · 领域模型与契约（Domain & Contracts · 命名权威）

| 项 | 内容 |
|---|---|
| 文档状态 | v0.6 · M1+M2+M3+阶段②+阶段③+阶段④+阶段⑤-A+阶段⑤-B 媒体工程与供应商调度契约基线 |
| 决策效力 | **本文是命名的唯一权威**。文档之间、代码与文档之间冲突时，以本文为准 |
| 适用范围 | API、数据库、事件、区域端口、UI 参数契约 |
| 最后更新 | 2026-12-15 |

---

## 3.0 四条不可翻案的修正（写死）

| # | 修正项 | 写死结论 | 详述位置 |
|---|---|---|---|
| 1 | 参数表单 | 受限 `CanonicalParams` Schema（8~10 个标准控件）+ 通用 `CanonicalParamForm`；不逐引擎写死表单，不引入重型通用表单库 | §3.6 |
| 2 | 节点 `kind` | DB 枚举 8 种；Phase 1 画布只实现 4 种渲染器（`visual`/`prose`/`sound`/`frame`）；`script` 落 Story Studio 分镜表，`cut` 落独立导出页 | §3.7 |
| 3 | 命名权威 | API 与 DB 统一 `rev`、`dirty`、`binding`（唯一事实源）、ULID、`points`（整数）+ `currency` + `cost_micros`（BIGINT） | §3.1 ~ §3.5、§3.8 |
| 4 | 审核与合规 | Phase 1 必做同步输入预检 + 异步输出自动复审（云内容安全 API）+ 合规标识写入（GB 45438-2025 显式与隐式标识）+ 上线前生成式 AI / 算法备案；裁掉自建人工复审后台；海外预留 C2PA / EU AI Act Art. 50 / GDPR 级联删除 / MoR | `04` §4.4 |

任何实现、评审或新文档若与上表冲突，一律以上表为准；变更需修订本文并同步 `02` / `04`。

---

## 3.1 命名与格式约定（强制）

### 3.1.1 分层命名

| 层 | 风格 | 示例 |
|---|---|---|
| JSON / HTTP API | `camelCase` | `nodeId`、`engineRef`、`upstreamIds`、`costMicros` |
| 数据库列 / 表 | `snake_case` | `node_id`、`engine_id`、`created_at` |
| 枚举值 | `lower_snake_case` | `extreme_wide`、`two_shot`、`reserve` |
| TypeScript 类型 | `PascalCase` | `NodeState`、`ShotBrief`、`Quote` |
| 文件 / URL 路径 | `kebab-case` | `/api/v1/shot-list`、`prompt-engine.ts` |

映射规则无例外：API 的 `nodeId` ⇄ DB 的 `node_id`；API 返回 snake_case 属违规，DB 列名用 camelCase 属违规。

### 3.1.2 ID 与哈希

| 对象 | 规则 |
|---|---|
| 业务实体（Production / Episode / Shot / Canvas / Node / Run / Task / Ledger…） | ULID，26 字符，如 `01HZX3K9P2M4N5Q7R8S9T0V1W2` |
| 内容（Blob） | SHA-256 hex，64 字符，作为 `blob.digest` 主键 |
| 幂等键 | SHA-256 hex（键材料见 §3.9） |
| 供应商任务号 | `vendorJobId` 原样透传，不解析、不重编码 |

日志可读前缀（不参与存储）：`nd_` 节点、`sh_` 镜头、`ep_` 集、`pd_` 项目、`ch_` 角色、`pl_` 场景、`pr_` 道具、`lk_` 风格、`cv_` 画布、`rn_` 执行、`tk_` 任务、`ar_` 产物。

### 3.1.3 布尔与时间

- 布尔字段使用语义化形容词：`dirty`、`pinned`、`deleted`、`enabled`、`retryable`；禁止 `status_flag`、`flag1`、`expired_or_not` 一类模糊名。
- 时间字段统一 `*_at`，存 UTC；API 输出 ISO-8601。

### 3.1.4 金额

- 用户侧算力点 `points`：**只允许整数**（BIGINT），禁止小数与浮点。
- 币种 `currency`：ISO-4217（CN Cell 为 `CNY`，Global Cell 按定价本币）。
- 供应商内部成本 `cost_micros`：BIGINT，币种最小单位的百万分之一（10⁻⁶），只存在于内部成本账本，不走公开 API。

---

## 3.2 禁用与替换（写死）

下表是**唯一允许出现禁用写法的位置**，且只作为“禁止使用”的规则说明；在任何规格、表定义、API、代码、配置、提交信息中，禁用写法都不得作为正用字段出现。

| 禁用写法 | 唯一合法名 | 规则说明 |
|---|---|---|
| `currentRev` / `contentRev` | `rev` | 禁止使用；API 字段与 DB 列一律 `rev` |
| `current_rev` | `rev` | 禁止使用；DB 列名就是 `rev`，不得加下划线变体 |
| `isStale` / `stale` | `dirty` | 禁止使用；过期状态唯一名 |
| `node_type` | `kind` | 禁止使用 |
| `action`（节点级） | `intent` | 禁止使用 |
| `model`（节点级） | `engineRef` | 使用 `engineId` + `engineRev` |
| `edge` 持久化 | `binding` | 禁止落库；`edge` 仅派生视图 |
| `itemList` / `mediaList` | 端口语义名 | 禁止万能容器 |
| 浮点金额 | 整数 `points` / `cost_micros` | 禁止 |

本仓库基线验收扫描（在仓库根执行）：

```powershell
Select-String -Path README.md, AGENTS.md, docs\*.md `
  -Pattern 'is[_]?Stale','current[_]?[Rr]ev','content[_]?[Rr]ev'
```

预期：除本节表格与规则句外 0 命中。

---

## 3.3 上下文与聚合边界

| 上下文 | 聚合根 | 核心不变量 |
|---|---|---|
| 身份与租户 | `Tenant`、`User` | 席位与配额同属租户聚合；配额不得被并发透支（冻结机制） |
| 计划（Plan） | `Shot`（核心聚合根）、`Production`、`Episode` | `ord` 在集内唯一；`durationMs > 0`；角色引用必须存在于 Production |
| 现场（Stage） | `Canvas`、`Node`、`Binding` | 无环；端口类型匹配；`binding` 唯一事实源 |
| 执行（Execution） | `Run`、`NodeTask` | Run 的 `plan_json` 冻结；Run 状态由节点任务聚合 |
| 产物（Asset） | `Artifact`、`Blob` | Blob 内容不可变（内容寻址）；Artifact 只新增 |
| 计费（Billing） | `Quote`、`LedgerEntry` | 账本只追加；`idemKey` 全局唯一；余额不得为负 |
| 合规（Compliance） | `ComplianceRecord` | 每次预检/复审/标识均留痕，可审计 |
| 区域内核（Region Ports） | 无实体 | 4 端口契约，业务层零区域分支 |

跨聚合只通过 ID 引用，不直接持有对象：`Shot → Character` 传 `characterId + variantVersion`；`Node → Engine` 传 `engineId + engineRev`；`Artifact → Blob` 传 `digest`；`Run → Node` 传快照后的 `nodeId` 列表。

---

## 3.4 实体与表（修正后）

以下为权威表边界与关键列（非完整 DDL）。所有表名 `snake_case`，主键默认 ULID 文本。

### 3.4.1 身份与租户（按 Cell 隔离，不跨区）

```text
tenant(tenant_id, region, name, created_at)
  -- UNIQUE(tenant_id, region)
app_user(id, region, email_normalized, display_name, password_hash, status, created_at, updated_at, deleted_at)
  -- UNIQUE(region, email_normalized) WHERE deleted_at IS NULL
  -- UNIQUE(id, region)（避开 PostgreSQL 保留字 user）
membership(tenant_id, region, user_id, role, created_at, updated_at, deleted_at)
  -- PK(tenant_id, region, user_id)；role ∈ owner|editor|reviewer
  -- FK → tenant(tenant_id, region), app_user(id, region)
user_session(id, region, user_id, tenant_id, token_hash UNIQUE, expires_at, revoked_at, created_at)
  -- FK → membership(tenant_id, region, user_id)
  -- 仅存 32 字节随机令牌的 SHA-256 哈希；浏览器走同源 HttpOnly + SameSite=Lax Cookie
```

### 3.4.2 计划（Plan）

```text
production(id, tenant_id, region, title, created_at, updated_at, deleted_at)
episode(id, tenant_id, region, production_id, position, title, target_duration_ms, aspect_ratio)
  -- aspect_ratio ∈ '1:1'|'4:3'|'3:4'|'16:9'|'9:16'（默认 '16:9'）
shot(id, tenant_id, region, episode_id, position, title, script, storyboard, dialogue,
     shot_size, shot_angle, duration_ms, status, primary_artifact_id)
  -- UNIQUE(episode_id, position) WHERE deleted_at IS NULL
  -- primary_artifact_id: 仅产物指针回写，禁止从画布覆盖剧本/分镜/对白
character(id, tenant_id, region, production_id, name, description)
character_variant(id, tenant_id, region, character_id, name, description, reference_artifact_ids)
look(id, tenant_id, region, production_id, name, description, palette, lighting)
place(id, tenant_id, region, production_id, name, description, reference_artifact_ids)
prop(id, tenant_id, region, production_id, name, description, reference_artifact_ids)
shot_cast(shot_id, tenant_id, region, look_id, place_id, preset_id, prompt_digest, created_at, updated_at)
  -- PK(tenant_id, region, shot_id)；FK → shot / look / place
shot_cast_item(tenant_id, region, shot_id, asset_kind, asset_id, position)
  -- PK(tenant_id, region, shot_id, asset_kind, asset_id)；asset_kind ∈ character_variant|prop
script_candidate(id, tenant_id, region, title, rev, active_analysis_id, status, created_at, updated_at, deleted_at)
  -- 候选剧本聚合根；rev 单调递增（最新原文版本）；active_analysis_id 延迟循环 FK → script_analysis
script_revision(id, tenant_id, region, candidate_id, rev, content, content_digest,
                target_duration_ms, aspect_ratio, promoted_production_id, promotion_meta_json, created_by)
  -- UNIQUE(tenant_id, region, candidate_id, rev)；不可变正文版本与 F15 特定版本立项幂等锚点
  -- PARTIAL UNIQUE(tenant_id, region, promoted_production_id) WHERE promoted_production_id IS NOT NULL
script_analysis(id, tenant_id, region, candidate_id, source_rev, status, engine_id, template_version,
                latency_ms, prompt_tokens, completion_tokens, total_tokens, currency, points, cost_micros,
                validation_summary_json, result_json, error_summary, created_at)
  -- FK → script_revision(tenant_id, region, candidate_id, source_rev)
  -- 不可变分析留痕：仅 status='succeeded' 更新 candidate.active_analysis_id；cost_micros 禁止走公开 API（G10）
  -- dirty 由 analysis.source_rev !== candidate.rev 实时推导
script_review_decision(id, tenant_id, region, candidate_id, target_kind, target_key, decision,
                       source_analysis_id, source_rev, original_snapshot_json, override_payload_json, reason, decided_by)
  -- PARTIAL UNIQUE(tenant_id, region, candidate_id, target_kind, target_key) WHERE deleted_at IS NULL
  -- 人工复核与实体修正/合并叠加层：重跑分析不覆盖已作决策
```

### 3.4.3 现场（Stage）

```text
canvas(id, tenant_id, region, production_id, title, rev, created_at, updated_at, deleted_at)
  -- rev 为画布结构/布局/分组乐观锁版本号（>= 1，仅前端/重拆镜编辑递增，Worker 异步回写 node_state 不递增）
canvas_group(id, tenant_id, region, canvas_id, title, color, pos_x, pos_y, width, height, created_at, updated_at, deleted_at)
  -- 画布视觉分组容器（F25/F28），与依赖图 node_binding 物理正交，不参与生成计费
node(id, tenant_id, region, canvas_id, source_shot_id, slot_role, kind, intent, title, text,
     engine_ref, params, pos_x, pos_y, group_id, created_at, updated_at, deleted_at)
  -- CHECK(slot_role IS NULL OR source_shot_id IS NOT NULL)：受管节点(两者非空)、镜头级自主节点(slot_role 为空)、画布级自主节点(两者为空)
  -- PARTIAL UNIQUE(canvas_id, source_shot_id, slot_role) WHERE deleted_at IS NULL AND slot_role IS NOT NULL
  -- pos_x / pos_y 始终存储画布绝对坐标（同空或同非空）；group_id FK → canvas_group
node_binding(id, tenant_id, region, canvas_id, source_node_id, target_node_id, input_slot, position, created_at, updated_at, deleted_at)
  -- UNIQUE(canvas_id, target_node_id, input_slot, position) WHERE deleted_at IS NULL
  -- UNIQUE(canvas_id, source_node_id, target_node_id, input_slot) WHERE deleted_at IS NULL
  -- binding 是依赖唯一事实源；不存在 edge 表
node_state(node_id, tenant_id, region, canvas_id, status, rev, consumed, dirty, pinned, primary_artifact_id)
  -- 列名就是 rev；rev 为节点产物版本，单调递增
canvas_user_state(canvas_id, user_id, viewport_json, last_seen_at)
  -- 规划扩展：视口每人独立，不存 canvas 本体
```

### 3.4.4 执行（Execution）

```text
run(id, canvas_id, scope_json, status, plan_json, graph_digest, created_at, ended_at)
node_task(id, run_id, node_id, idem_key UNIQUE, engine_id, media_kind, task_kind,
          difficulty_tier, priority, status, progress, attempt_count,
          vendor_job_id, error_code, started_at, ended_at, created_at)
run_event(id, run_id, seq, type, payload_json, at)        -- 按月分区，保留 90 天
```

### 3.4.5 产物（Asset）

```text
blob(digest PK, mime, bytes, storage_key, width, height, duration_ms,
     tier, ref_count, created_at)
artifact(id, node_id, rev, parent_artifact_id, blob_digest, engine_id, params_digest, run_id, created_at)
  -- UNIQUE(node_id, rev)；只新增，不改写；parent_artifact_id 指向同节点前驱版本（F39 返工溯源）
artifact_review(id, tenant_id, region, production_id, artifact_id, decision, rework_reason,
                rework_note, superseded_by_artifact_id, is_current, reviewed_by, reviewed_at,
                created_at, updated_at, deleted_at)
  -- PARTIAL UNIQUE(tenant_id, region, artifact_id) WHERE is_current = true AND deleted_at IS NULL
  -- 追加新评审行并将旧行置 is_current = false，不篡改历史产物与历史评审；未评审产物无记录，视图层单列 unreviewed
  -- CHECK((decision = 'rework') = (rework_reason IS NOT NULL))
asset_version(id, asset_kind, asset_id, version, artifact_id, label)
lineage(from_kind, from_id, to_kind, to_id, relation, at)  -- 不可修改
```

### 3.4.6 计费（Billing）

```text
quote(id, tenant_id, canvas_id, scope_json, tier_breakdown_json,
      points_ceiling, currency, price_table_version, graph_digest,
      created_at, expires_at)
ledger_entry(id, tenant_id, kind, points, currency, idem_key UNIQUE, ref_json, created_at)
  -- kind ∈ reserve|settle|refund|grant|expire；只追加
cost_entry(id, task_id, vendor, engine_id, cost_micros, currency, created_at)
  -- 内部成本账本，永不通过公开 API 暴露
cost_reconciliation(id, tenant_id, region, task_id, analysis_id, vendor_job_id, currency,
                    cost_source, estimated_cost_micros, actual_cost_micros,
                    vendor_bill_ref, reconciled_at, reconciled_by, created_at, updated_at, deleted_at)
  -- 内部供应商实付对账表（F40），严禁走公开 API（G10）
  -- task_id 与 analysis_id 互斥复合外键；CHECK((cost_source = 'actual_reconciled') = (actual_cost_micros IS NOT NULL AND reconciled_at IS NOT NULL))
  -- 数据库层硬约束：未对账费用不得标实付
points_package(id, tenant_id, source, granted_points, currency, expires_at, created_at)
  -- Global Cell 的算力包 expires_at = NULL（永不过期）
```

### 3.4.7 合规（Compliance）

```text
compliance_record(id, subject_kind, subject_id, stage, verdict,
                  provider, details_json, created_at)
  -- stage ∈ precheck|review|label；subject 可为 task/artifact/export
```

### 3.4.8 受控画布 Agent 与审计（阶段 ④ · F29–F36）

```text
agent_proposal(id, tenant_id, region, production_id, canvas_id, created_by, created_role,
               tool_id, tool_version, planner_mode, user_instruction, summary,
               base_canvas_rev, base_state_digest, applied_canvas_rev,
               commands_json, preview_json, execution_scope_node_ids,
               estimated_points, estimate_currency, preview_quote_digest,
               execution_quote_digest, execution_points, status,
               structure_confirm_token, execution_confirm_token, linked_run_id,
               expires_at, rejected_at, rejected_by, rejection_reason,
               created_at, updated_at, deleted_at)
  -- UQ(tenant_id, region, id)；复合 FK → production / canvas / run
  -- 表内不存 cost_micros；base_state_digest 64 位 SHA-256 hex，同时锚定 canvas.rev 与节点/绑定状态

agent_batch_item(id, tenant_id, region, proposal_id, canvas_id, seq, phase, item_kind,
                 target_node_id, idem_key, status, attempt_count,
                 linked_run_id, linked_task_id, last_error_code, last_error_summary,
                 reconciled_at, created_at, updated_at, deleted_at)
  -- UQ(tenant_id, region, proposal_id, seq)；UQ(tenant_id, region, idem_key)
  -- seq=0 为原子结构批，seq=1..N 为付费执行单节点项（对应 node_task），支撑 F36 先查后动恢复

agent_audit_log(id, tenant_id, region, proposal_id, canvas_id, actor_user_id, actor_role,
                event_kind, tool_id, tool_version, outcome, client_token_hash,
                error_code, error_summary, payload_summary_json,
                created_at, updated_at, deleted_at)
  -- 仅对 tenant(tenant_id, region) 建复合外键（保障跨项目/非法 ID 越权拒绝可落审计）
  -- 只追加不可变：CHECK(deleted_at IS NULL AND updated_at = created_at) + 触发器 agent_audit_log_append_only
  -- payload_summary_json 与 error_summary 严禁包含 costMicros/cost_micros、凭据或原始敏感正文

-- 阶段 ⑤-B：分片续传、项目级资源鉴权与派生媒体表（0007_stage5b_media_and_scheduling.sql）
production_blob(tenant_id, region, production_id, blob_digest, source_kind, created_at, updated_at, deleted_at)
  -- 复合 PK(tenant_id, region, production_id, blob_digest)；复合 FK → production / blob
  -- source_kind ∈ upload | chunked_upload | task_output | proxy | export
  -- 显式定义作品级资源归属，跨项目访问统一返回 404 not_found

upload_session(id, tenant_id, region, production_id, filename, media_kind, declared_media_type,
               total_bytes, chunk_size, total_chunks, expected_sha256, status,
               received_chunks_json, artifact_id, blob_digest, expires_at, created_by,
               created_at, updated_at, deleted_at)
  -- UQ(tenant_id, region, id)；复合 FK → production / artifact
  -- status ∈ uploading | completed | aborted | expired；仅 completed 时 artifact_id 与 blob_digest 同非空
  -- expected_sha256 严格 64 位小写 hex；支持断网续传、重复片幂等与过期会话清理

media_derivative(id, tenant_id, region, production_id, source_artifact_id, derivative_kind,
                 status, blob_digest, media_type, width, height, bytes, error_summary, attempt_count,
                 created_at, updated_at, deleted_at)
  -- UQ(tenant_id, region, id)；PARTIAL UQ(tenant_id, region, source_artifact_id, derivative_kind) WHERE deleted_at IS NULL
  -- derivative_kind ∈ thumbnail_image | proxy_video；status ∈ pending | ready | failed
  -- 仅 ready 时 blob_digest 与 media_type 同非空；导出永远只读原始 artifact.blob_digest，编辑预览按需用缩略图/代理
```

### 3.4.9 保留策略

| 表 | 策略 |
|---|---|
| `ledger_entry` / `cost_entry` | 永不删除（财务与审计数据） |
| `run_event` | 按月分区，保留 90 天（合规日志另行归档 ≥ 6 个月） |
| `artifact` | 按 `created_at` 季度分区 |
| `compliance_record` | 至少保留至法定期限，不随用户删除即时清除（合规义务例外需在隐私政策写明） |

---

## 3.5 `rev` / `consumed` / `dirty` / `pinned` 语义

### 3.5.1 rev

- `node_state.rev`：节点产物版本。每次节点成功产生新产物时 +1，单调递增，不回退。
- `artifact(node_id, rev)` 唯一；历史版本永久可访问（受用户删除策略约束）。
- API 中一律叫 `rev`；不存在任何别名。

### 3.5.2 consumed

- `node_state.consumed_json`：本节点记录“我消费的上游节点是第几版”，形如 `{ "<upstreamNodeId>": 3 }`。
- 每次成功执行后写入当次实际消费的上游 `rev`。

### 3.5.3 dirty

- 定义：对任一上游节点，若其当前 `rev` 大于本节点 `consumed` 记录的版本，则本节点为 `dirty`。
- `node_state.dirty` 是可物化缓存，但**语义永远由上述比较推导**；读取时校验，不以缓存为事实源。
- 只有 `dirty = true` 且未 `pinned` 的节点才会在“重算脏节点”执行中被调度。

### 3.5.4 pinned 与镜头锁定

- `node_state.pinned = true`：锁定当前产物版本；上游变化不自动重算，也不会清除锁定。
- `shot.locked = true`：预演通过后的镜头锁定；等价于对其输出节点（`shot_node_link.role ∈ keyframe|video|voice`）执行 `pinned`。
- 解锁后按 §3.5.3 重新推导 `dirty`，进入待处理列表，不自动删除任何历史产物。

### 3.5.5 回写白名单

`shot.outputs_json` 只允许以下键：

```ts
interface ShotOutputs {
  keyframeNodeId?: string;
  videoNodeId?: string;
  audioNodeId?: string;
}
```

任何其他字段的回写请求都视为契约违规并拒绝。

---

## 3.6 CanonicalParams 与 CanonicalParamForm

### 3.6.1 目标

跨供应商参数语义统一，UI 只维护一套受限表单；引擎差异由能力注册表的 ModelDialect 翻译，而不是给每个引擎写一套表单。

### 3.6.2 CanonicalParams（9 个标准控件）

| 参数 | 类型 | 控件 | 说明 |
|---|---|---|---|
| `prompt` | string | 多行文本 | 主提示词 |
| `negativePrompt` | string? | 多行文本 | 反向提示词（可选） |
| `aspectRatio` | enum | 下拉 | `16:9` / `9:16` / `1:1` / `4:3` / `3:4` |
| `qualityTier` | enum | 分段控件 | `draft`（预演）/ `final`（精渲） |
| `durationMs` | integer | 数字步进 | 视频时长，毫秒 |
| `seed` | integer? | 数字输入 + 锁定开关 | 空表示随机 |
| `motionStrength` | integer 0~100 | 滑杆 | 运镜/运动强度 |
| `referenceStrength` | integer 0~100 | 滑杆 | 参考图约束强度 |
| `batchCount` | integer 1~4 | 步进器 | 单次生成数量 |

约束：

- Schema 定义在 `packages/contracts`（Zod），服务端校验为权威，前端复用同一 Schema。
- 引擎能力声明其接受的参数子集与方言映射；不支持的参数在 UI 中禁用并注明原因，不静默丢弃。
- 新增/删除 Canonical 参数属于契约变更：必须同步能力注册表、表单映射、本文件与测试。
- Phase 1 不向普通用户暴露引擎私有参数；排障用的高级 JSON 编辑不属于主流程。

### 3.6.3 CanonicalParamForm

- 唯一的参数渲染组件；按 Schema 生成上述 9 类控件，禁止逐引擎复制表单。
- 不引入重型通用表单库（动态表单构建器）；组件保持薄封装，行为由 Schema 驱动。
- 表单提交前本地校验，服务端再次校验；错误信息按字段返回。

---

## 3.7 `kind × intent` 矩阵与 Phase 1 渲染器

### 3.7.1 三组概念

| 概念 | 回答 | 取值 |
|---|---|---|
| `kind` | 长什么样（渲染维度） | 8 种，见下 |
| `intent` | 做什么（执行维度） | `produce` / `import` / `derive` / `compose` / `analyze` / `draft` |
| `mediaKind` | 是什么媒体（端口/产物维度） | `image` / `video` / `audio` / `text` |

`kind` 是节点级；`mediaKind` 是端口与产物级。禁止把 `kind` 写成 `image`（那是 `mediaKind`）。

### 3.7.2 kind × intent 合法矩阵

| kind \ intent | produce | import | derive | compose | analyze | draft |
|---|---|---|---|---|---|---|
| `visual` | ✅ | ✅ | ✅ | — | — | — |
| `prose` | ✅ | ✅ | — | — | ✅ | — |
| `sound` | ✅ | ✅ | ✅ | — | — | — |
| `frame` | — | — | — | — | — | ✅ |
| `script` | ✅ | ✅ | — | — | — | ✅ |
| `stage` | ✅ | — | — | — | — | — |
| `cut` | — | — | — | ✅ | — | — |
| `note` | — | — | — | — | — | ✅ |

### 3.7.3 Phase 1 落地形态（写死）

| kind | Phase 1 形态 | 是否画布渲染器 |
|---|---|---|
| `visual` | 图像 / 视频生成卡片 | ✅ |
| `prose` | 文本块（提示词、旁白草稿） | ✅ |
| `sound` | 音频波形卡片（TTS/配音） | ✅ |
| `frame` | 分组容器 / 分镜宫格 | ✅ |
| `script` | 落在 Story Studio 分镜表（不建画布节点） | ❌ |
| `cut` | 落在独立导出页（compose 执行） | ❌ |
| `stage` | 预留（3D 构图台，Phase 2+） | ❌ |
| `note` | 预留（便签，Phase 2+） | ❌ |

补充约束：

- DB 枚举保留 8 种 `kind`，但 Phase 1 画布只实现 4 种渲染器；前后端都不得为未落地 kind 提供创建入口。
- `script` 的内容事实源是 `shot` 分镜表；`cut` 的 compose 只发生在导出页。
- `engineRef` 由 `engineId + engineRev` 构成，指向能力注册表；禁止用 `model` 字段表达引擎引用。

---

## 3.8 双账本与报价

### 3.8.1 用户账本（对外）

- 表：`ledger_entry`，追加写、不可变，`idem_key` 唯一。
- `kind ∈ reserve | settle | refund | grant | expire`。
- `points` 为整数，正负表示增减；余额 = 该租户所有条目之和，永不为负。
- `currency` 由 Cell 决定，同一租户所有条目币种一致。

### 3.8.2 成本账本（内部）

- 表：`cost_entry`，记录每次任务对应的供应商成本 `cost_micros`（BIGINT）。
- 只用于毛利核算与对账，**永不通过公开 API 暴露**。
- 与用户账本通过 `task_id` / `ref_json` 关联，但金额独立、币种独立。

### 3.8.3 报价（Quote）

- 任何生成提交必须先获取 `quote`：
  - `points_ceiling`：报价上限，作为冻结上限；
  - `tier_breakdown_json`：预演档 / 精渲档，以及含双人分档的复杂度明细（单人档 / 双人同框档 / 群像档）；
  - `price_table_version`、`graph_digest`：报价有效性绑定；
  - `expires_at`：过期需重新报价。
- 分档口径：单人档 / 双人同框档 / 群像档，Phase 1 至少实现单人档与双人同框档。

### 3.8.4 资金流（写死）

```text
报价 quote
  → 提交时 reserve（冻结 points_ceiling）
  → 失败/取消：refund 全额
  → 成功：settle 实际消耗 + refund 差额
```

- 每笔 `settle` / `refund` 的 `idem_key = sha256(taskId | kind)`，保证最多一次。
- `reserve` 的 `idem_key = sha256(quoteId | 'reserve')`。
- 冻结与任务创建必须同事务；余额不足则拒绝创建 Run。

### 3.8.5 有效期

- CN Cell 的点包有效期按商务配置（可过期，使用 `expire` 条目核销）。
- Global Cell 的算力包 `expires_at = NULL`，**永不过期**，不产生 `expire` 条目。
- 订阅赠送点是否过期属于商务配置，但必须通过 `grant` + `expire` 建模，不得直接改余额。

---

## 3.9 三层幂等

| 层 | 机制 | 存储 | 作用 |
|---|---|---|---|
| L1 请求层 | `Idempotency-Key` 头（客户端令牌 `clientToken`），值为请求体规范化后的 SHA-256 | Redis，SETNX + TTL（默认 10 分钟），不入库 | 防双击、防前端重试重复提交 |
| L2 执行层 | `node_task.idem_key` 唯一索引 | PostgreSQL | 防 Worker 重投、网关重试导致重复任务与重复扣费 |
| L3 账务层 | `ledger_entry.idem_key` 唯一索引 | PostgreSQL | 保证 settle / refund / reserve 最多一次；与供应商对账兜底 |

### 3.9.1 键材料（规范化 JSON 后 SHA-256）

```text
L2 idem_key = sha256({
  tenantId, canvasId, nodeId, targetRev,
  engineId, engineRev, paramsDigest, runScopeDigest
})
L3 settle/refund idem_key = sha256({ taskId, kind })
L3 reserve idem_key       = sha256({ quoteId, kind: 'reserve' })
```

### 3.9.2 故障场景矩阵

| 场景 | 拦截层 | 结果 |
|---|---|---|
| 用户双击提交 | L1 | 第二次请求返回第一次的结果指针 |
| 客户端网络重试 | L1 + L2 | 不产生新任务 |
| 队列重投 / Worker 崩溃重放 | L2 | 任务最多一次执行计费 |
| 供应商 Webhook 重复 | L3 | settle 最多一次；重复回调幂等返回 |
| 供应商成功但本地未结算 | L3 + 对账 | 定时对账用 `vendorJobId` 补结算，键唯一防重 |
| 退款重放 | L3 | 只退一次 |

---

## 3.10 四区域端口契约

契约定义在 `packages/contracts`，实现位于 `packages/adapters-region`。业务层只依赖接口；Cell 启动时注入实现。以下接口锁定方法签名与错误语义，请求/响应字段的最终定义以 `packages/contracts` 的 Zod Schema 为准。

```ts
type CellRegion = 'cn' | 'global';

interface EngineRef {
  engineId: string;
  engineRev: number;
}

interface VendorAdapterRegistry {
  // 仅返回当前 Cell 可用且合规的引擎能力
  listCapabilities(): EngineCapability[];
  // 解析失败必须抛 RegionRoutingError；禁止跨区兜底
  resolve(ref: EngineRef): VendorAdapter;
}

interface CompliancePipeline {
  preCheck(input: ComplianceInput): Promise<PreCheckVerdict>;   // 同步，提交前
  submitReview(output: ComplianceOutput): Promise<ReviewTicket>; // 异步，产物后
  getVerdict(ticketId: string): Promise<ReviewVerdict>;
}

interface ContentLabeler {
  explicitLabel(ctx: LabelContext): Promise<LabelResult>;      // 可见标识
  implicitMetadata(ctx: LabelContext): Promise<MetadataPatch>; // 隐式元数据
  // Global Cell 预留：C2PA 内容凭证
  contentCredentials?(ctx: LabelContext): Promise<CredentialsReceipt>;
}

interface PaymentProvider {
  createCheckout(order: OrderInput): Promise<CheckoutSession>;
  createSubscription(plan: PlanInput): Promise<Subscription>;
  verifyWebhook(raw: Buffer, signature: string): WebhookEvent;
  refund(refund: RefundInput): Promise<RefundResult>;
}
```

### 3.10.1 端口规则（写死）

1. 业务层禁止读取 `CellRegion`，禁止 `if (region)` 分支；区域差异只能通过端口行为体现。
2. `VendorAdapterRegistry.resolve()` 对非本 Cell 引擎抛出 `RegionRoutingError`，CN 请求绝不降级到海外引擎。
3. `CompliancePipeline.preCheck` 是提交前的**同步门禁**；拒绝即不创建任务。
4. `CompliancePipeline.submitReview` 是产物后的**异步门禁**；未通过复审的产物不可导出。
5. `ContentLabeler` 必须在导出件上同时满足显式与隐式标识（CN）；Global Cell 预留 C2PA。
6. `PaymentProvider` 的 Webhook 必须验签；重复事件按 §3.9 幂等处理。
7. 端口实现是唯一允许 import 区域 SDK 的位置；CI 架构测试保证业务层无跨区依赖。

---

## 3.11 API / SSE / 错误 / 事件契约

### 3.11.1 通用约定

- REST 前缀 `/api/v1`；JSON 字段 `camelCase`；ID 为 ULID。
- 所有产生副作用的 POST 接受 `Idempotency-Key` 头。
- 分页使用游标：`?cursor=<opaque>&limit=50`，返回 `{ items, nextCursor }`。
- 统一错误体：

```ts
interface CanonicalError {
  code:
    | 'quota_exceeded' | 'rate_limited' | 'invalid_params'
    | 'content_blocked' | 'job_failed' | 'timeout'
    | 'upstream_down' | 'auth_failed';
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}
```

### 3.11.2 核心资源

| 资源 | 端点（示意） |
|---|---|
| 身份与会话 | `POST /api/auth/register`、`POST /api/auth/login`、`POST /api/auth/logout`、`GET /api/auth/me` |
| 选题分析与立项（阶段 ②） | `GET/POST /api/candidates`、`GET /api/candidates/{candidateId}?rev=`（返回叠加人工复核后的视图与实时 `dirty` 标记）、`POST /api/candidates/{candidateId}/revisions`（升新 `rev`，相同摘要幂等）、`POST /api/candidates/{candidateId}/analyze`（同步预检 + 服务端 G11 原文引文精确校验/降级，失败不覆盖旧成功分析）、`GET /api/candidates/{candidateId}/analyses`（模型留痕历史，缺失 token 返 `null`，严禁泄露 `costMicros`）、`GET /api/candidates/compare?ids=a,b`（4 维量表并排对比，不输出爆款概率）、`POST /api/candidates/{candidateId}/decisions`（人工 `accept`/`edit`/`reject` 与实体修正/合并，显式允许 `reviewer` 审片提交）、`POST /api/candidates/{candidateId}/promote`（按选定 `sourceRev` 幂等立项建 `production`、60s 拆镜归一并默认自动导入复核生效人物与场景至资产库） |
| 项目 / 集 / 镜 | `GET/POST /api/productions`、`GET /api/productions/{id}`、`POST /api/productions/{id}/split`、`PATCH /api/shots/{shotId}`、`POST /api/shots/{shotId}/primary` |
| 资产库与参考图上传 | `GET /api/director-presets`、`POST /api/blobs/upload`、`GET /api/productions/{id}/assets`、`POST /api/productions/{id}/{characters,looks,places,props}`、`PATCH /api/characters/{id}`、`DELETE /api/characters/{id}`（仅 `owner`；默认绑定中返回 `409 asset_in_use`，`?force=true` 强制解除绑定，对未锁定节点同步移除已删角色参考图并重拼受管提示词，已锁定节点仅置脏不改参）、`POST /api/characters/{id}/variants` |
| 镜头绑定角色与预设 | `POST /api/shots/{shotId}/cast`（持久化 `shot_cast` 与 `shot_cast_item`，注入 `referenceArtifactIds` 与四段提示词） |
| 画布 / 节点 / 历史版本 | `PATCH /api/nodes/{nodeId}/params`、`POST /api/canvases/{canvasId}/commands`（阶段 ③ 统一批量图编辑命令：必带 `expectedCanvasRev` 乐观锁，可选 `clientToken` 仅作追踪预留不做回执重放、超时重试由 `expectedCanvasRev` 防重，支持 `dryRun` 影响预览、`create_node`/`update_node`/`delete_nodes`/`restore_nodes`/`create_binding`/`delete_binding`/`move_nodes`/`create_group`/`update_group`/`delete_group`，强制端口与引擎媒体类型兼容、环检测、受管节点与 3 条受管连线保护、活跃 Run 拓扑互斥，仅 `owner`/`editor` 可写）、`GET /api/nodes/{nodeId}/artifacts?canvasId=...`、`GET /api/blobs/{digest}` |
| 受控画布 Agent（阶段 ④） | `GET /api/agent/tools`（已注册轻量工具目录与版本/权限/风险描述）、`GET /api/agent/canvases/{canvasId}/context`（F29 权限裁剪上下文读取，跨项目/跨租户/跨区拒绝）、`POST /api/agent/canvases/{canvasId}/preview`（`@ReviewerAllowed`，纯只读无落库预览：Diff、跳过锁定项、受影响下游、模拟点数，审计熔断期仍可用）、`POST /api/agent/proposals`（仅 `owner`/`editor`，写提案并记审计，受 G13 熔断约束）、`GET /api/agent/proposals?canvasId=`、`GET /api/agent/proposals/{id}`、`POST /api/agent/proposals/{id}/reject`（取消无写入）、`POST /api/agent/proposals/{id}/confirm-structure`（必带 `confirmToken`，核验未过期/创建者或 `owner` 实时写权限/审计可用/`canvas.rev` + `baseStateDigest` 后复用 `StageRepository.applyCanvasCommands` 落盘，含付费范围时基于新状态重算正式 `executionQuoteDigest`）、`POST /api/agent/proposals/{id}/confirm-execution`（必带 `confirmToken`/`expectedQuoteDigest`/`maxAcceptedPoints`，复用 `RunSubmissionService` 冻结建任务并投队列，绝不自动运行全图）、`POST /api/agent/proposals/{id}/recover`（F36 `reconcile` 先查后动 / `retry_failed` 仅重跑已核实可重试失败项，禁盲目重放已计费与 `unknown` 项）、`GET /api/agent/audit`（脱敏审计日志：`owner` 查全租户、`editor` 查本画布/本人、`reviewer` 返 403）、`GET /api/agent/audit/health`、`POST /api/agent/audit/fault`（仅 `local` 且 `owner` 可用的受控故障演练开关） |
| 生产复盘与描述统计（阶段 ⑤-A） | `GET /api/productions/{id}/artifacts/reviews`（F38/F39 按产物版本列出当前评审态、未评审 `unreviewed` 单列、原版本 `parentArtifactId` 与后继版本 `supersededByArtifactId` 返工链及历史评审轨迹）、`POST /api/productions/{id}/artifacts/{artifactId}/review`（`@ReviewerAllowed`，打标 `candidate`/`adopted`/`discarded`/`rework` 与返工原因，追加新评审不篡改历史）、`GET /api/productions/{id}/metrics/shots`（F40 单镜按币种分列估算/已结算/已退款/未知点数与单秒点数成本，无有效时长返 `null`，严禁返回 `costMicros`）、`GET /api/productions/{id}/metrics/episodes`（F40 单集核算与采用/导出版本核对，严格裁剪 `costMicros`）、`GET /api/productions/{id}/metrics/models`（F41 按 `engineId × taskKind × difficultyTier × currency` 分组展示样本量、技术失败数、审核覆盖率、采用率与点数统计，分母为 0 返 `null`，仅做描述统计不作优劣排名） |
| 媒体工程、资源鉴权与资产追溯（阶段 ⑤-B） | `POST /api/productions/{id}/uploads`（F42 创建分片续传会话）、`GET /api/productions/{id}/uploads/{uploadId}`（查询已收/缺失分片）、`PUT /api/productions/{id}/uploads/{uploadId}/chunks/{chunkIndex}`（分片校验与重复片幂等写入）、`POST /api/productions/{id}/uploads/{uploadId}/complete`（整文件 SHA-256 与魔数校验后落盘并尽力派生缩略图或代理）、`DELETE /api/productions/{id}/uploads/{uploadId}`（取消并清临时分片）、`POST /api/productions/{id}/uploads/cleanup-expired`（`@OwnerOnly` 清理过期会话与分片）、`POST /api/blobs/upload`（兼容 ≤5MB 小图，必带 `productionId`）、`GET /api/productions/{id}/blobs/{digest}?variant=original\|thumbnail\|proxy` 与兼容路由 `GET /api/blobs/{digest}?productionId={id}`（强制作品级鉴权，跨项目统一返回 `404 not_found`）、`GET /api/productions/{id}/artifacts/{artifactId}/derivatives`、`POST /api/productions/{id}/artifacts/{artifactId}/derivatives/retry`（F43 代理失败可恢复）、`GET /api/productions/{id}/assets/references`（F44 跨镜/画布引用追踪）、`GET /api/productions/{id}/assets/{assetKind}/{assetId}/impact`（删除前受影响镜头与节点预览）、`GET /api/productions/{id}/nodes/{nodeId}/versions`、`POST /api/productions/{id}/nodes/{nodeId}/versions/{artifactId}/restore`（历史产物版本无损找回）、`GET /api/productions/{id}/assets/deleted`、`POST /api/productions/{id}/assets/characters/{characterId}/restore`（软删角色与变体恢复） |
| 报价与执行 | `POST /api/runs/estimate`（返回 `quoteDigest`、点数与币种，严格裁剪 `costMicros` / `totalCostMicros`）、`POST /api/runs`（必校验 `quoteDigest`，可选 `priority` 1–20 队列优先级）、`POST /api/runs/{runId}/cancel`（仅取消排队任务并幂等退款）、`GET /api/runs/{runId}/events`（SSE）、`GET /api/productions/{id}/runs?status=&limit=`（按作品与状态查询任务视图、脱敏失败原因、受影响镜头与重试模式区分）、`GET /api/runs/{runId}/diagnostics`（单次运行脱敏诊断：任务/耗时/重试/产物/公开结算，严禁返回 `costMicros`、凭据或原始正文） |
| 余额与账本 | `GET /api/billing/balance`、`GET /api/billing/ledger`（仅返回 `points` / `settledPoints`，严格裁剪 `cost_micros`）、`POST /api/billing/dev-topup`（仅 `local` 且仅 `owner`） |
| 导出 | `POST /api/productions/{id}/export`（按 `episode.aspect_ratio` 动态画幅导出；强制读取原始 `artifact.blob_digest`，不使用代理媒体；SRT 仅输出镜头对白 `dialogue`，不以镜头标题覆盖）、`GET /api/exports/{exportId}` |
| 引擎与健康 | `GET /api/health`、`GET /api/engines`（公开能力视图仅返回点数与币种，严格裁剪 `costMicros`）、`GET /api/engines/status`（F45 供应商适配实态矩阵：真实/Mock/未配置状态、限流与超时策略、`fail_closed_no_cross_region` 说明，不含密钥或内部成本） |

### 3.11.3 领域事件

```ts
type DomainEvent =
  | { type: 'shot.updated';       episodeId: string; shotId: string }
  | { type: 'shot.locked';        shotId: string }
  | { type: 'node.produced';      nodeId: string; rev: number; artifactId: string }
  | { type: 'node.dirty';         nodeId: string; causedBy: string }
  | { type: 'task.status_changed'; taskId: string; status: TaskStatus }
  | { type: 'run.completed';      runId: string; status: RunStatus }
  | { type: 'ledger.settled';     idemKey: string; points: number }
  | { type: 'compliance.decided'; recordId: string; verdict: PreCheckVerdict | ReviewVerdict };
```

事件是事后通知，不承担一致性职责；聚合内用事务，跨聚合最终一致。

### 3.11.4 状态与裁决枚举（禁止自创）

```ts
type ShotStatus =
  | 'draft' | 'storyboarded' | 'animatic_ready'
  | 'locked' | 'producing' | 'done';

type TaskStatus =
  | 'queued' | 'submitted' | 'running' | 'retrying'
  | 'succeeded' | 'failed' | 'canceled' | 'skipped';

type RunStatus =
  | 'pending' | 'planning' | 'running' | 'paused'
  | 'succeeded' | 'partially_failed' | 'failed' | 'cancelled';

type MembershipRole = 'owner' | 'editor' | 'reviewer';

type PreCheckVerdict = 'pass' | 'block';
type ReviewVerdict = 'pass' | 'block';

type DirectorPresetId =
  | 'cinematic_close'
  | 'lonely_wide'
  | 'vintage_soft'
  | 'cold_hard';

type CandidateStatus = 'draft' | 'analyzed' | 'promoted' | 'archived';
type AnalysisStatus = 'succeeded' | 'failed' | 'rejected_schema' | 'rejected_citation';
type EvidenceStatus = 'supported' | 'uncertain' | 'missing_evidence';
type RubricDimension = 'opening_conflict' | 'character_goal' | 'complex_shots' | 'budget_risk';
type RubricRating = 'clear' | 'uncertain' | 'missing_evidence';
type ReviewTargetKind = 'structure_item' | 'character' | 'place' | 'rubric_dimension';
type ReviewDecisionKind = 'accept' | 'edit' | 'reject';

type AgentToolCategory = 'read' | 'propose' | 'execute_structure' | 'execute_paid' | 'recover';
type AgentToolRisk = 'low' | 'medium' | 'high' | 'critical';
type AgentPlannerMode = 'deterministic' | 'llm_assisted';
type AgentProposalStatus =
  | 'pending_structure' | 'structure_applied' | 'executing'
  | 'completed' | 'partially_failed' | 'failed' | 'rejected' | 'expired';
type AgentBatchPhase = 'structure' | 'execution';
type AgentBatchItemKind = 'canvas_command_batch' | 'node_generation';
type AgentBatchItemStatus = 'pending' | 'in_flight' | 'completed' | 'failed' | 'unknown' | 'skipped';
type AgentAuditEventKind =
  | 'context_read' | 'tool_rejected' | 'proposal_created' | 'proposal_rejected'
  | 'structure_confirmed' | 'structure_conflict' | 'execution_confirmed' | 'execution_conflict'
  | 'batch_recovered' | 'audit_circuit_blocked';
type AgentAuditOutcome =
  | 'allowed' | 'succeeded' | 'rejected' | 'conflict' | 'failed' | 'replayed' | 'blocked_by_audit';

type ArtifactReviewDecision = 'candidate' | 'adopted' | 'discarded' | 'rework';
type ArtifactReviewDisplayStatus = 'unreviewed' | ArtifactReviewDecision;
type ReworkReason = 'model_defect' | 'requirement_change' | 'manual_choice' | 'technical_failure';
type CostSource = 'estimated' | 'actual_reconciled' | 'unknown';
type MetricTaskKind =
  | 'keyframe_image' | 'motion_video' | 'voice_audio'
  | 'script_split' | 'script_analysis'
  | 'autonomous_visual' | 'autonomous_prose' | 'autonomous_sound';
type DifficultyTier = 'ref_0_1' | 'ref_2_4' | 'ref_5_plus' | 'short_script' | 'long_script';

type ProductionBlobSourceKind = 'upload' | 'chunked_upload' | 'task_output' | 'proxy' | 'export';
type UploadSessionStatus = 'uploading' | 'completed' | 'aborted' | 'expired';
type MediaDerivativeKind = 'thumbnail_image' | 'proxy_video';
type MediaDerivativeStatus = 'pending' | 'ready' | 'failed';
type AssetImpactKind = 'character' | 'look' | 'place' | 'prop' | 'artifact';
type VendorAdapterRuntimeMode = 'live' | 'mock' | 'unconfigured';
type VendorErrorCode =
  | 'rate_limited' | 'timeout' | 'upstream_down' | 'precheck_failed'
  | 'invalid_request' | 'auth_failed' | 'region_unavailable' | 'stale_revision'
  | 'invalid_reference' | 'job_failed';
```

- 任务重试只允许 `failed(retryable)` → `retrying` → `submitted`，重试次数上限由任务策略配置。
- `PreCheckVerdict` 为 `block` 时不创建任务（同步门禁）；`ReviewVerdict` 为 `block` 时产物不可导出（异步门禁）。
- 裁决记录写入 `compliance_record`，保留至法定期限。

---

### M3 内测约束

- 非本地模式只接受有效会话，注册邮箱必须在 `BETA_EMAILS` 逗号分隔名单内，缺省关闭注册。新租户赠送 `REGISTRATION_BONUS_POINTS` 点，默认 500。浏览器使用同源 Cookie，脚本无 Origin 且未声明 Web 客户端时可获取 Bearer 令牌。
- 三角色权限边界：`owner` 拥有全部读写及删除角色、本地测试充值等管理权限；`editor` 拥有创作读写、生成、取消与导出权限，无权调用 `DELETE /api/characters/{id}` 与 `POST /api/billing/dev-topup`；`reviewer` 允许只读查询、`POST /api/runs/estimate` 与阶段 ② `POST /api/candidates/{candidateId}/decisions` 人工复核决策，禁止导入/编辑候选剧本、触发分析、人工立项与任何扣费生成。
- 公开接口（`GET /api/engines`、`POST /api/runs/estimate`、`GET /api/billing/ledger`）统一裁剪内部供应商成本字段 `costMicros` / `totalCostMicros`，仅向客户端暴露整数算力点与币种。
- 每个租户同时运行一批。报价摘要绑定画布、排序后的节点、参数、上下游版本与价格。新请求缺摘要返回 400，报价变化返回 409。活动批次相同范围、版本的重复提交复用当前执行，失败或取消后用新令牌重试。`runScopeDigest` 包含排序后的范围与本次请求令牌。
- 取消只处理排队任务，运行中任务照常结算。同批上游失败导致下游 `skipped` 并退款。手动运行 Worker 的 `reconcile` 命令可处理超过十分钟且作业缺失或终止的孤儿批次，未完成的在途任务需人工核验。
- 作品详情返回 `casts`、`artifacts` 与 `activeRun`。镜头绑定的 `promptDigest` 由首帧和视频提示词各自 SHA-256 的前 32 个十六进制字符拼接，用于分别保护手改内容。主产物接口允许传入 `artifactId: null` 恢复跟随最新，保留节点版本。

## 3.12 契约演进规则

- 只做向前兼容的增量变更；重命名视为破坏性变更，必须走迁移与版本升级。
- 枚举只允许追加，不允许删除或改变既有语义；`kind × intent` 矩阵扩展需评审。
- 投影器映射变更必须提升 `projectorVersion`；价目表变更必须提升 `price_table_version`。
- 任何影响 `packages/contracts` 的变更，同步更新本文件与相关测试；文档先行，代码随后。
