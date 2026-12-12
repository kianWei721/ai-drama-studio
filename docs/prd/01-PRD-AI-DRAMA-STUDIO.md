# ai-drama-studio · 产品需求文档（PRD）

| 项 | 内容 |
|---|---|
| 文档编号 | `PRD-01` |
| 文档版本 | v1.0 · Phase 1（中国内地首发）完整基线 |
| 适用范围 | Phase 1 CN Cell 全链路（覆盖 M1 最小闭环至 M4 合规候选版），预留 Phase 2 Global Cell 扩展边界 |
| 权威对齐 | 命名与契约以 [03-DOMAIN-AND-CONTRACTS.md](../03-DOMAIN-AND-CONTRACTS.md) 为最高权威；架构边界对齐 [02-ARCHITECTURE-CN-FIRST.md](../02-ARCHITECTURE-CN-FIRST.md)；范围与合规对齐 [04-MVP-ROADMAP-AND-COMPLIANCE.md](../04-MVP-ROADMAP-AND-COMPLIANCE.md)；M1 落地细节对齐 [05-M1-IMPLEMENTATION-PLAN.md](../05-M1-IMPLEMENTATION-PLAN.md) |
| 最后更新 | 2026-12-12 |

---

## 1. 产品背景与定位

### 1.1 一句话定位

**ai-drama-studio 是一款面向中国内地首发的“分镜即画布、先预演后精渲”双模 AI 漫剧与短片生产工作台。**

产品通过 **Story Studio（计划层 / Plan）** 与 **Pro Canvas（现场层 / Stage）** 两个工作驾驶舱共享同一套剧本事实源：个人创作者可在 Story Studio 内用分镜表低门槛出片，专业团队可一键展开至 Pro Canvas 按镜锁版（`pinned`）、局部精渲、透明控费，并最终导出标准 **MP4 + FCPXML 1.10 + SRT** 后期工程包进入主流非编软件终剪。

### 1.2 核心痛点与差异化卖点

| 行业痛点 | 产品解法（三大卖点） | 阶段 0 实测与工程验证结论 |
|---|---|---|
| 编剧改剧本后，分镜与已生成的画面全面脱节；表格工具与节点画布割裂 | **卖点一 · Story Studio ⇄ Pro Canvas 双驾驶舱**：Plan→Stage 单向展开，Stage→Plan 仅回写产物指针白名单；改剧本仅标脏（`dirty`）受影响镜头，绝不清空历史产物 | 节点三层解耦（`kind`/`intent`/`engineRef`）+ `binding` 单一事实源可消除悬空连线，单向投影支持幂等重放 |
| 直接拿视频模型盲抽，60 秒成片返工导致算力成本失控；LLM 自由拆镜易膨胀至 40~120 镜 | **卖点二 · Animatic 先预演后精渲 + 硬预算控费**：后端按目标时长卡死镜数预算并确定性归一化时长；先用低价图 + TTS + 静态运镜完成 Animatic 拍板，再按镜锁版精渲；每次提交前强制透明报价 | 按 60 秒 15 镜基准测算（直出重抽率 35% vs 预演后 12%），先做 Animatic 预计节省 API 成本 **25.3%**（总 API 成本 ¥106.49 vs ¥142.57）；镜数硬预算可防止 2.7×~3× 成本失控 |
| 成片被锁死在云端平台，无法接入剪映/DaVinci/Premiere；换视频模型等于重做角色 | **卖点三 · 工程包直出 + 跨引擎角色圣经**：一键导出 MP4、FCPXML 1.10、SRT 与分层素材；角色圣经以 Canonical 规格 + 锚点参考图存储，通过适配器翻译跨模型复用 | 跨代际图引擎角色一致性实测 5/5 成立；双人同框与角色换装可保持身份区分；单张参考图经压缩或对象存储引用可规避大请求中断 |

### 1.3 阶段边界总览

- **Phase 1（本文主范围 · CN Cell）**：中国内地独立部署单元，面向国内个人创作者与漫剧/短剧工作室，覆盖 M1（最小端到端闭环）→ M2（预演 Alpha）→ M3（精渲 Beta）→ M4（合规候选版）。
- **Phase 2（预留边界 · Global Cell）**：海外独立部署单元（Shared-Nothing），复用同一代码库与 4 个区域端口，扩展 MoR 支付、永不过期算力包、C2PA 内容凭证、EU AI Act Art. 50、GDPR 级联删除与多语种制作。
- **Phase 1 明确不做**：自训或微调基础模型、自建全量人工复审后台（仅保留申诉抽检）、实时协同/CRDT、移动端原生 App、全功能在线 NLE 剪辑器、通用工作流插件市场、画布端 `stage`（3D 构图台）与 `note` 渲染器。

---

## 2. 目标用户画像与典型场景

### 2.1 用户画像

| 画像 | 典型角色 | 核心目标（JTBD） | 主工作模式 | 核心敏感点 |
|---|---|---|---|---|
| **P1 · 个人创作者（一人剧组）** | 短视频博主、网文改漫作者、独立动画人 | 30 分钟内将一段故事做成 30~60 秒角色统一、可发布的成片 | Story Studio 为主，偶尔进画布微调 | 学习门槛低、免费/低价试错、单条可控预算、一键导出 |
| **P2 · 漫剧 / 短剧工作室** | 5~20 人团队（编剧、分镜师、导演、后期） | 周产多集连续短剧；角色跨集不崩；返工成本可审计；无缝交接非编后期 | Story Studio 编剧审片 + Pro Canvas 按镜精调 | 角色一致性、局部锁定省算力、FCPXML 帧级对齐、双账本对账与合规可上线 |
| **P3 · 出海内容团队（Phase 2）** | 海外短剧 MCN、多语发行方 | 同 IP 多语种快速本地化与海外合规发行 | Global Cell 双驾驶舱 | 永不过期算力包、多语 TTS/字幕、GDPR 与 C2PA |

### 2.2 反画像（Anti-persona）

- 仅需单张 AI 绘图或通用聊天问答的轻度娱乐用户。
- 需要逐帧关键帧调色、复杂多轨混音、特效合成的专业后期剪辑师（请通过导出工程包回专业 NLE 完成）。
- 需要自托管开源推理集群、训练 LoRA/底模的算法团队。

### 2.3 端到端核心用户旅程

```mermaid
flowchart LR
  A["1. 新建作品/集<br/>输入故事文本"] --> B["2. AI 结构化拆镜<br/>硬预算+0%时长归一化"]
  B --> C["3. 角色圣经/风格<br/>配置锚点参考图"]
  C --> D["4. Animatic 动态预演<br/>首帧+TTS+静态运镜"]
  D --> E{"5. 审片节奏是否通过?"}
  E -- "否：改剧本/调台词" --> B
  E -- "是：按镜锁版" --> F["6. Pro Canvas 精渲<br/>透明报价→冻结→异步执行"]
  F --> G["7. 自动合规复审<br/>+ GB 45438-2025 标识"]
  G --> H["8. 导出交付包<br/>MP4 + FCPXML 1.10 + SRT"]
```

---

## 3. 核心业务规则与系统边界

### 3.1 Plan ⇄ Stage 双驾驶舱与单向投影规则

1. **单一事实源**：剧本正文、镜头顺序、台词、景别、机位、时长及角色圣经仅存在于 Plan 层（`production` / `episode` / `shot` / `character` / `character_variant`）。
2. **Plan → Stage 单向投影**：
   - 每个 `shot` 由投影器（Projector）确定性展开为一组受管画布节点，通过 `(canvas_id, source_shot_id, slot_role)` 唯一约束保证幂等重放。
   - **M1 实装 4 槽位**：`script`（剧本草稿）→ `keyframe`（首帧图像）→ `motion`（图生视频）与 `voice`（对白音频）。
   - 依赖关系**仅落库到 `node_binding`**；画布连线（`edge`）在读取/渲染时从 `node_binding` 实时派生，**禁止持久化**。
3. **Stage → Plan 指针白名单回写**：
   - 画布侧生成产物并设为主产物时，仅允许回写产物引用指针（M1 为 `shot.primaryArtifactId`；Phase 1 完整形态扩展至 `shot.outputs` 白名单：`keyframeNodeId` / `videoNodeId` / `audioNodeId`）。
   - 严禁任何画布参数或节点编辑反向覆盖剧本文字、台词或分镜结构。
4. **改剧本保产物**：
   - 当编剧修改第 N 镜剧本/分镜并触发重展开（`reproject`）时，仅受影响槽位节点递增版本或标记 `dirty = true`，其余镜头节点与所有历史 `artifact`（按 `(node_id, rev)` 唯一留存）**零删除、零重算**。

### 3.2 `rev` / `consumed` / `dirty` / `pinned` 版本与失效规则

- **`rev`**：节点产物版本号（非负整数，DB 列名与 API 字段名严格统一为 `rev`）。每次生成新产物或非锁定态修改生效参数时单调递增，不可回退。
- **`consumed`**：节点最近一次成功产出时消费的自身 `rev` 与上游 `upstreamRevs` 快照（`{ rev, upstreamRevs: Record<nodeId, rev> }`）。
- **`dirty`**：当 `consumed` 为空、或自身 `rev !== consumed.rev`、或任一上游节点当前 `rev` 与 `consumed.upstreamRevs` 不一致（含上游增删）时，判定 `dirty = true`。
- **`pinned`**：用户显式锁定节点产物版本。
  - 当 `pinned = true` 时，**禁止因上游变化触发自动重算**（`shouldRecompute = !pinned && computeDirty(...)`）；
  - 当 `pinned = true` 时修改参数并保存，不递增 `rev`、不触发重算，界面必须给出明确提示；
  - 解锁后立即按当前上游状态重算 `dirty`，不会删除历史产物。

### 3.3 区域隔离与 Fail-Closed 规则

- CN Cell 与 Global Cell 物理隔离（数据库、Redis、对象存储、账号、支付、内容安全全部 Shared-Nothing）。
- 所有区域差异收敛在 4 个区域端口：`VendorAdapterRegistry`、`CompliancePipeline`、`ContentLabeler`、`PaymentProvider`。
- **Fail-Closed**：CN Cell 仅暴露境内合规注册引擎；解析到非本区引擎或缺失适配器时直接抛出路由错误（`RegionRoutingError`），**严禁静默降级或转发至海外引擎**。

---

## 4. 功能需求规格（FR-01 ~ FR-08）

### FR-01 · 租户、身份与区域上下文

| 项 | 需求规格 |
|---|---|
| 所属里程碑 | M1 提供本地租户上下文（`x-tenant-id` 默认本地租户 + `region=cn`）；M2~M4 补齐注册登录、实名与团队席位 |
| 租户隔离 | 全部业务表与对象存储按 `(tenant_id, region)` 复合隔离；跨租户/跨区主键读写由数据库复合外键与仓储层双重阻断 |
| 角色权限（Phase 1 完整） | `owner`（账单/席位/删除）、`editor`（编剧/画布/生成/导出）、`reviewer`（审片/批注，不可发起扣费生成） |
| 账户注销与删除（M4） | 支持账号注销与数据删除申请；异步级联清理用户资产引用，法定期限内的账本与合规记录按隐私政策保留例外 |

### FR-02 · 作品管理与 AI 结构化拆镜（Story Studio）

| 项 | 需求规格 |
|---|---|
| 创建作品与集 | 支持输入作品标题（1~200 字）、目标时长（支持 8~180 秒，快捷预设 15s / 30s / 60s）与画面比例（`16:9` / `9:16` / `1:1` / `4:3` / `3:4`），同步创建默认 `production`、`episode` 与 `canvas` |
| 故事文本输入 | 支持 10~10,000 字故事梗概或剧本正文；超过 1,200 字的长文本在 M2 起采用“先拆场分配预算 → 再逐场拆镜”两段式拆解，防止单次输出漂移 |
| 镜数硬预算闸门（核心规则） | 后端调用 `computeShotBudget(targetDurationMs)` 预计算合法镜数区间与单镜边界（默认单镜推荐 4,000 ms、最小 2,500 ms、最大 6,000 ms；如 30s 对应 6~10 镜、60s 对应 12~18 镜），将该硬预算写入 LLM 提示词与返回校验；超出预算直接拒绝或触发重试 |
| 确定性时长归一化 | 禁止信任 LLM 心算求和。后端调用 `normalizeShotDurations(shots, targetDurationMs)` 按相对权重执行精确整数毫秒线性缩放与最大余数分配，保证**总时长误差严格等于 0%** 且每镜处于 `[minMs, maxMs]` 内 |
| 镜头结构字段 | 每镜包含：`position`（集内唯一序号）、`title`、`script`（叙事动作）、`storyboard`（画面与运镜描述）、`dialogue`（对白，无则空串）、`shotSize`（9 枚举）、`shotAngle`（8 枚举）、`durationMs` / `durationSeconds`、`status`、`primaryArtifactId` |
| 景别节奏防呆 | 拆镜结果校验不得出现连续 ≥ 4 镜相同 `shotSize`（如出现则提示或重试修正） |
| 镜头手动编辑 | 支持分镜列表浏览、切换当前镜、修改剧本/分镜/对白/时长/景别/机位，以及重排顺序；编辑保存后通过投影器同步至画布并仅标记变更节点 `dirty` |

### FR-03 · 角色圣经与视觉风格资产

| 项 | 需求规格 |
|---|---|
| 角色与变体管理 | 在 `production` 下维护跨集共享的 `character`（名称、Canonical 外观与服饰特征描述）与 `character_variant`（造型变体，如常服/战损/西装，挂载 `referenceArtifactIds[]` 锚点参考图） |
| 一致性参考图约束 | 单角色与双人同框镜头通过 `referenceArtifactIds` 引用角色定妆锚点图（最大支持数量由引擎能力 `maxReferenceCount` 声明，上限 16）；实测表明有锚点参考图时单角色与双人同框可维持稳定身份区分 |
| 传输体积与格式防呆 | 适配器提交参考图时，优先走 `BlobStore` 预签名 URL；需内联传输时由 Worker 强制缩放压缩至长边 ≤ 1,024~1,280 px、单张 < 300 KB JPEG，严禁直传 MB 级原始图导致代理/TLS 断连 |
| 场景/道具/风格（M2） | 扩展 `place`、`prop`、`look` 资产表，保证全剧统一画风与光照描述跨引擎可翻译 |

### FR-04 · Animatic 动态分镜预演与审片锁版

| 项 | 需求规格 |
|---|---|
| 预演定位 | 在发起昂贵的视频精渲前，以“低价/免费首帧图 + TTS 配音（M2）+ 静态运镜”合成带声动态分镜，用于快速拍板叙事节奏与台词时长 |
| 视图切换 | Story Studio 顶部提供 `Animatic 预演` / `精渲` 分段预览模式切换；支持按镜顺序连播（依据每镜 `durationSeconds` 自动推进）及暂停/单镜回看 |
| 免费/低价默认策略 | M1 开发与体验默认使用低成本或免费线图像/视频引擎（如智谱 `glm-5-3-flash` / `cogview-3-flash` / `cogvideox-flash`）；商用精渲档支持无缝切换至高画质引擎（如火山方舟 `seedream-5-5` / `seedance-2-5-flash`） |
| 运镜与时长防呆（源自视频实测） | 针对免费/草稿级图生视频引擎，默认单镜建议 3~4 秒，并默认附加“固定机位 + 轻度微动”稳定提示词；避免主体正前方大幅推进运镜与 5 秒末段穿模风险 |
| 审片锁版门禁（M2~M3 完整态） | 用户确认某镜预演节奏后执行锁版（锁定输出节点 `pinned = true`）；未通过预演确认的镜头不可被批量纳入高价精渲批次 |

### FR-05 · Pro Canvas 专业画布

| 项 | 需求规格 |
|---|---|
| Phase 1 画布渲染器（写死 4 种） | 尽管数据库 `node_kind` 保留全部 8 种枚举，**Phase 1 画布只实现 4 种节点渲染器**：`visual`（图像/视频生成卡片）、`prose`（文本块）、`sound`（音频/对白卡片）、`frame`（分组容器/宫格）。`script` 落在 Story Studio 分镜表，`cut` 落在独立导出区，`stage`/`note` Phase 1 不提供创建入口 |
| `kind × intent` 合法性 | 节点创建与更新必须满足契约矩阵（见 `docs/03` §3.7.2）：例如 `intent = produce` 必须提供合法 `engineRef`，`intent = import` 禁止携带 `engineRef` |
| 依赖连线与防环 | 用户仅编辑 `node_binding`（`sourceNodeId`、`targetNodeId`、`inputSlot`、`position`）；禁止自环（`sourceNodeId <> targetNodeId`）与有向环路（写入前调用 `detectCycle` 拦截） |
| 节点卡片信息密度 | 节点卡片必须清晰展示：`kind` 标签、执行状态徽标、节点标题、文本摘要、版本号（`v{rev}`）、`dirty`（过期）标记与 `pinned`（已锁定）标记 |
| 右侧节点检查器 | 选中节点后展示：引擎选择器（仅列出当前区域且匹配 `mediaKind` 的已注册引擎及单次点数）、`Pin` 锁定开关、`仅运行本节点` 按钮、`设为本镜主产物` 按钮、以及唯一参数组件 `CanonicalParamForm` |
| 受限参数表单 `CanonicalParamForm` | 全站仅维护一套由 Zod Schema 驱动的薄封装参数表单，禁止逐引擎写死表单、禁止引入重型通用表单构建器。M1 实装 9 控件：`prompt`、`negativePrompt`、`aspectRatio`、`resolution`、`durationSeconds`、`frameRate`、`seed`、`steps`、`referenceArtifactIds`（M2/M3 随契约迭代补齐 `qualityTier` / `motionStrength` / `referenceStrength` / `batchCount`）；引擎不支持的字段灰置并说明，绝不静默丢弃 |
| 性能门槛 | 画布支持平滑缩放/平移（`minZoom=0.2`、`maxZoom=2`），在 2,500 节点压测下参考机型 ≥ 45 FPS、选中/拖拽响应 < 100 ms、内存 < 1.5 GB（通过视口裁剪与分级缩略图实现） |

### FR-06 · 报价、双账本与三层幂等计费

#### 4.6.1 提交前强制透明报价

- 任何单镜、单节点或批量生成提交前，**必须先调用报价接口**（M1：`POST /api/runs/estimate`；Phase 1 完整态：`POST /api/quotes` 携带有效期与 `graphDigest`）。
- 报价单必须向用户明示：
  1. 本次显式执行范围（`scopeNodeIds` 数量与节点列表）；
  2. 每个节点使用的 `engineId`、参考图数量（`referenceCount`）与对应算力点数；
  3. 合计冻结上限点数（`totalPoints` / `pointsCeiling`）与币种（CN Cell 固定 `CNY`）；
  4. **分档透明**：按预演档 / 精渲档及参考图/出场角色复杂度分档计费（单人基础档 / 多参考图与双人同框附加档 `referenceSurcharge` / 群像档）。
- 用户点击“确认生成”后才允许发起 `POST /api/runs`；**严禁绕过报价直接扣费，严禁对全图无显式 `scopeNodeIds` 执行**（防止画布中大量未连线草稿节点误烧算力）。

#### 4.6.2 双账本与三阶段资金流

- **用户账本（对外）**：仅使用整数 `points`（BIGINT），禁止浮点金额。`ledger` 表严格**追加写不可变**（数据库触发器 `ledger_append_only` 拦截一切 `UPDATE` / `DELETE` / `TRUNCATE`）。
  - 五种流水类型：`reserve`（冻结，`points <= 0`）、`settle`（结算，`points = 0`，记录 `settled_points >= 0`）、`refund`（退款/退差额，`points >= 0`）、`grant`（赠送/充值，`points >= 0`）、`expire`（到期核销，`points <= 0`）。
  - 余额由租户所有流水汇总得出，冻结与任务创建必须在同一数据库事务内完成，**余额不得为负**。
- **内部成本账本（对内）**：按 `cost_micros`（BIGINT，本币 10⁻⁶ 单位）记录每次任务真实供应商成本，用于毛利核算与每日三方对账，**永不通过公开端 API 返回给普通用户**（M1 调试估算除外，正式上线前对外脱敏裁剪）。
- **三阶段资金流**：`报价 → 提交时 reserve 冻结上限 → 成功则 settle 实际消耗并 refund 差额；失败或取消则全额 refund`。

#### 4.6.3 三层幂等防重扣

| 幂等层级 | 键与载体 | 防护故障场景 |
|---|---|---|
| L1 请求层 | `clientToken` / `Idempotency-Key`（Redis `SETNX` + TTL） | 用户双击按钮、前端超时自动重试 |
| L2 执行层 | `node_task.(tenant_id, region, idem_key)` 唯一约束 | 队列重投、Worker 崩溃重启、网关重复派发 |
| L3 账务层 | `ledger.(tenant_id, region, idem_key)` + `(tenant_id, region, task_id, kind)` 部分唯一索引 | 供应商重复 Webhook、重复结算、重复退款 |

#### 4.6.4 60 秒成片成本基准（阶段 0 公开单价测算）

按 60 秒成片（15 镜 × 4 秒，单人 10 镜 + 双人 5 镜，参考售价 ¥299.00，720p/24fps 商用精渲公开费率）测算：

| 生产路径 | 基准重抽率 | API 总成本（常规） | API 口径毛利率（常规） | 3.2× 双人压力情景总成本 | 达标评估（40% 成本红线 ¥119.60） |
|---|---:|---:|---:|---:|---|
| 全量直接精渲 | 35% | ¥142.57 | 52.3% | ¥244.92 | ❌ 超出成本上限 |
| 先 Animatic 预演后精渲 | 12% | **¥106.49**（省 25.3%） | **64.4%** | ¥182.09（省 25.7%） | ✅ 常规达标；双人镜头须启用附加分档与 `pinned` 控返工 |

> 说明：商用定价前须用对应付费视频引擎的真实 `usage` 账单替换估算参数；多图输入引擎（如单张输入图附加计费）须将 `input_images` 纳入成本核算。

### FR-07 · 异步执行队列与 SSE 实时进度

| 项 | 需求规格 |
|---|---|
| 异步强制 | 所有文生图、图生视频、TTS、FFmpeg 导出均通过 BullMQ（`studio-generation` / `studio-export` 队列）由独立 Worker 异步执行；API 层只负责接单、鉴权、冻结与状态查询，绝不阻塞同步生成 |
| 适配器白名单与精确尺寸 | 不同供应商与同厂商跨代引擎存在破坏性协议差异，适配器必须按能力白名单组装请求体，并将 `aspectRatio` 显式映射为精确像素尺寸，杜绝横竖屏漂移 |
| 内容寻址落盘 | 产物由 `BlobStore` 按 SHA-256 哈希去重存储，**必须按文件魔数识别真实 MIME 类型**（不得盲信 URL 后缀），并异步生成画布用轻量缩略图 |
| SSE 实时推送 | 前端通过 `GET /api/runs/:runId/events` 订阅 `task.updated` 与 `run.completed` 事件，实时刷新节点状态、产物预览与错误信息；断线后支持重连与状态同步 |
| 错误归一与重试 | 供应商错误统一映射为 8 类 `CanonicalError.code` 并标明 `retryable`；可重试错误按指数退避重试至上限，不可重试或超限即标记 `failed` 并触发账本全额退款 |

### FR-08 · 导出交付与合规门禁

#### 4.8.1 导出工程包规格

- 支持两种导出模式：`animatic`（预演包）与 `render`（精渲成片包），输出包含：
  1. **MP4 成片**：H.264 (`libx264`, `yuv420p`) + AAC 音频，统一 1280×720（或目标分辨率）30fps，缺失音轨的镜头自动补静音轨避免拼接错位；
  2. **FCPXML 1.10 工程文件**：按镜号顺序编排时间线、保留镜头标题与对白注释、正确转义 XML 特殊字符；
  3. **SRT 字幕文件**：与镜头时间轴帧级对齐（误差 ≤ ±1 帧），多行对白保留换行；
  4. **按镜号分层素材与独立人声轨**（Phase 1 完整交付）：支持导入 DaVinci Resolve / Premiere Pro（至少 1 款深度验收、2 款基本可用），剪映 / CapCut 通过素材包 + SRT 兜底。

#### 4.8.2 合规门禁（CN First · 不可绕过）

| 合规环节 | 触发时机 | 要求与门禁行为 |
|---|---|---|
| **同步输入预检** | 任何生成任务提交前（`CompliancePipeline.precheckInput`） | 接入境内云内容安全 API；附加延迟 P95 ≤ 500 ms；命中必拦词/违规提示词直接拦截（`content_blocked`），不创建任务、不扣费 |
| **异步输出自动复审** | 产物落盘后（`CompliancePipeline.reviewOutput`） | 生产模式强制外部复审（`requireExternalReview = true`）；未通过或服务不可用时产物不可设为可导出状态，阻断导出页 |
| **GB 45438-2025 显式与隐式标识** | 产物标注与 MP4 导出时（`ContentLabeler`） | 100% 写入可见「AI生成」显式标识与文件容器隐式元数据（含 `title=AI生成`、`comment` 合规声明及 `AIGC` JSON 元数据字段含 `ProduceID`）；**合规漏标率必须为 0** |
| **申诉抽检机制** | 用户对误拦发起申诉 | Phase 1 不建全量人工复审后台，仅提供申诉工单与合规记录查询留痕（留存 ≥ 6 个月） |

---

## 5. 核心状态机定义

### 5.1 镜头状态（`ShotStatus`）

- **M1 实装枚举（对齐 `packages/contracts` 与 `packages/db`）**：
  `draft` → `queued` → `rendering` → `ready` / `failed`
  - `draft`：刚拆镜或尚未生成主产物；
  - `queued`：已提交至生成队列等待执行；
  - `rendering`：Worker 正在生成中；
  - `ready`：主产物就绪且可预览/导出；
  - `failed`：生成失败（可修复参数后重试）。
- **Phase 1 完整业务态演进（M2~M3 增补审片锁版态）**：
  `draft` → `storyboarded` → `animatic_ready` → `locked` → `producing` → `done`（通过在镜头层引入锁版状态与 M1 执行态解耦，平滑演进不破坏已有字段）。

### 5.2 任务状态（`TaskStatus`）与执行状态（`RunStatus`）

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> submitted
  submitted --> running
  running --> succeeded
  running --> failed
  running --> canceled
  failed --> retrying : retryable = true 且未超重试上限
  retrying --> submitted
  queued --> skipped : 节点已 pinned 且未强制重算
  succeeded --> [*]
  canceled --> [*]
  skipped --> [*]
```

- `RunStatus`：`pending` → `planning` → `running`（可 `paused`）→ 终态 `succeeded` / `partially_failed` / `failed` / `cancelled`。

### 5.3 导出任务状态（`ExportStatus`）

`queued` → `running` → `succeeded` / `failed`。仅当 `status = succeeded` 时返回 `mp4Url`、`fcpxmlUrl`、`srtUrl` 下载入口。

---

## 6. 异常边界与防呆矩阵

| # | 异常 / 边界场景 | 系统拦截与处理逻辑 | 用户界面反馈 |
|---|---|---|---|
| E1 | 用户未获取报价直接发起生成，或报价过期/图结构已变 | 服务端校验拒绝（`invalid_params`），不冻结不建任务 | 弹出提示并重新触发透明报价 |
| E2 | 租户算力点余额不足 | 冻结事务失败并回滚（`quota_exceeded`），余额永不为负 | 提示当前余额与所需点数，引导充值或改用免费/预演档 |
| E3 | 提交运行请求未指定 `scopeNodeIds` 或包含跨画布节点 | 契约校验直接拒绝（`scopeNodeIds` 长度 `1..200` 且全属同画布） | 禁用运行按钮并提示“请选择要执行的镜头或节点” |
| E4 | 选中节点已 `pinned = true` 或未配置 `engineRef` | `canRunNode` 返回 false，阻断无效提交 | 按钮置灰，Hover 说明“运行需要已配置引擎且未锁定的生成节点” |
| E5 | 用户双击提交或网络抖动导致重复请求 | L1 Redis `clientToken` + L2 `node_task.idem_key` + L3 `ledger.idem_key` 拦截 | 返回首次运行指针，**0 重复任务、0 重复扣费** |
| E6 | 画布连线形成自环或闭环 | 数据库约束 `node_binding_self_check` + 领域层 `detectCycle` 拒绝保存 | 提示“节点连线不能形成循环依赖” |
| E7 | 请求调用非当前区域注册的引擎（如 CN 请求海外引擎） | `VendorAdapterRegistry.resolve()` 抛出 `RegionRoutingError`（fail-closed） | 仅在下拉中展示本区可用引擎；非法请求报错不降级 |
| E8 | LLM 拆镜输出镜数超预算或非法 JSON | 适配器校验拦截并提示错误，不污染现有分镜表 | 提示拆镜未满足镜数预算，允许一键重试 |
| E9 | 生成触发内容安全预检拦截或输出复审不通过 | 预检拒绝不扣费；复审拦截阻断设为导出产物，写入 `compliance_record` | 明确展示违规原因类别与修改建议（不泄露内部审核细则） |
| E10 | 供应商限流、超时或 5xx | 映射 `rate_limited` / `timeout` / `upstream_down`（`retryable=true`），退避重试；最终失败自动全额 `refund` | 实时 SSE 展示重试或失败状态，并提示“已自动退还冻结算力点” |
| E11 | 导出阶段某镜缺失视频/音频或标题含特殊字符（`& < > '`） | FFmpeg 缺音补静音轨、无视频镜以首帧静图转片段；FCPXML 严格 XML 转义；严禁 shell 拼接防命令注入 | 正常输出可播放 MP4 + 合法 FCPXML + SRT |
| E12 | 本地开发时前端未连接后端 API | 前端自动探测 `/api/health` 并在离线时平滑降级为“本地演示模式” | 顶部状态灯显示黄色“本地演示模式”，标明不调用真实模型、不产生真实文件 |

---

## 7. 非功能需求与验收标准

### 7.1 非功能指标（Phase 1）

| 维度 | 指标要求 |
|---|---|
| 接口响应 | 非生成类 REST 接口 P95 ≤ 300 ms；同步合规预检附加延迟 P95 ≤ 500 ms |
| 画布流畅度 | 2,500 节点规模下平移/缩放 ≥ 45 FPS，拖拽/选中响应 < 100 ms，前端内存 < 1.5 GB |
| 计费一致性 | 故障注入（双击/重投/重放 Webhook）下 **0 重复扣费**；每日三方对账（用户账本 ↔ 任务 ↔ 供应商账单）差异为 **0** |
| 合规覆盖率 | 必拦样本拦截率 100%；导出件显式与隐式 AI 标识覆盖率 **100%**（漏标率为 0）；CN 网络日志留存 ≥ 6 个月 |
| 安全基线 | 仓库与日志零明文密钥、零内部 IP；供应商 Webhook 强制验签；前端文件读写走预签名 URL 或受控代理 |

### 7.2 里程碑交付与端到端验收清单

| 里程碑 | 核心验收标准 |
|---|---|
| **M1 · 最小端到端闭环** | 1) `typecheck` / `test` / `build` 全绿；2) 连本地 Docker PG16 应用 15 张表迁移与不变量脚本，三层幂等集成测试通过；3) 真实调用本机 FFmpeg 输出可播放 MP4 + FCPXML 1.10 + SRT 且含 GB 45438-2025 元数据；4) 浏览器跑通“输入故事 → 拆镜 → 生成首帧/视频 → 透明报价 → SSE 进度 → 导出” |
| **M2 · 预演 Alpha** | 完整角色圣经管理、TTS 配音与 Animatic 批量合成、60 秒预演音画漂移 < 100 ms、改第 5 镜重展开仅标脏关联节点且 0 产物丢失 |
| **M3 · 精渲 Beta** | Pro Canvas 4 渲染器完整交互与 2,500 节点压测达标、双档与多参考图分档报价、按镜锁版精渲、FCPXML 工程包在 ≥ 1 款目标 NLE 深度验收通过 |
| **M4 · 合规候选版** | 境内云内容安全预检与复审联调达标、备案材料与协议齐全、故障注入 0 重复扣费、60 秒 30 镜全链路验收 7 项场景全通过 |
