# 02 · 国内首发双区 Cell 架构（Architecture · CN First）

| 项 | 内容 |
|---|---|
| 文档状态 | v0.1 · 架构基线（已定稿） |
| 决策效力 | 架构边界与 ADR 以本文为准；命名与契约以 `03` 为准 |
| 适用范围 | Phase 1 CN Cell 实现；Phase 2 Global Cell 复用同一代码与端口 |
| 最后更新 | 2026-12-11 |

---

## 2.1 架构原则

1. **CN First，Fail-Closed**：Phase 1 只部署中国内地 Cell；任何能力缺失时报错，绝不把 CN 流量降级到海外模型或海外服务。
2. **Shared-Nothing 双区**：CN Cell 与 Global Cell 在数据库、缓存、对象存储、账号体系上完全物理隔离；只共享代码、契约与镜像分发。
3. **端口优于分支**：区域差异只允许收敛到 4 个区域端口；业务层不得出现 `if (region)` 式分支。
4. **Plan / Stage 单向**：内容只从计划层投影到现场层；反向只回写产物指针。
5. **异步默认**：所有生成类长任务走队列与 Worker；API 只负责接单、鉴权、报价与查询。

---

## 2.2 双区 Cell 总览

```text
CN Cell（Phase 1 · 中国内地）                    Global Cell（Phase 2 · 海外）
┌───────────────────────────────┐               ┌───────────────────────────────┐
│ CDN / WAF（境内）             │               │ CDN / WAF（全球）             │
│ apps/web（React 19 + Vite）   │               │ apps/web（同源构建）          │
│ apps/api（NestJS + Fastify）  │               │ apps/api                      │
│ apps/worker（BullMQ+FFmpeg）  │               │ apps/worker                   │
│ PostgreSQL 16/17 + Redis/Valkey│              │ PostgreSQL + Redis/Valkey     │
│ BlobStore：国内 OSS / TOS     │               │ BlobStore：Cloudflare R2      │
│ 账号 / 支付 / 内容安全：境内  │               │ 账号 / MoR / 审核：海外       │
└───────────────┬───────────────┘               └───────────────┬───────────────┘
                │                                                │
                └──── 无运行时数据面互通（仅代码、契约、镜像分发） ────┘
```

### 2.2.1 Shared-Nothing 隔离清单

| 资源 | CN Cell | Global Cell | 隔离要求 |
|---|---|---|---|
| 数据库 | 境内 PostgreSQL 集群 | 海外 PostgreSQL 集群 | 独立实例、独立备份、无逻辑复制 |
| 缓存 / 队列 | 境内 Redis/Valkey | 海外 Redis/Valkey | 独立实例 |
| 对象存储 | 国内 OSS / TOS | Cloudflare R2 | 独立桶与凭证，不跨区读取 |
| 账号体系 | 境内账号与实名流程 | 海外账号体系 | 账号不互认、不迁移 |
| 支付 | 境内支付服务商 | MoR（Merchant of Record） | 资金流不跨区 |
| 内容安全 | 境内云内容安全 API | 海外审核服务 | 数据不出区 |

### 2.2.2 账号与数据

- 两个 Cell 的租户 ID、用户 ID 各自独立生成（ULID），**不存在跨 Cell 主键映射**。
- 用户资产导出是唯一离区通道：由用户主动导出文件，经客户端下载/上传，不经过服务端跨区数据面。
- 合规数据（审核记录、标识元数据、授权同意）随所在 Cell 留存。

---

## 2.3 四个区域端口（代码层唯一允许的区域抽象）

所有区域差异由 `packages/adapters-region` 实现，契约定义在 `packages/contracts`。业务层（`packages/domain` 与 `apps/api` 应用层）只依赖端口接口，不感知当前区域。

| 端口 | 职责 | CN Cell 实现方向 | Global Cell 实现方向 | 硬性禁止 |
|---|---|---|---|---|
| `VendorAdapterRegistry` | 引擎能力目录、适配器解析、提交/轮询/取消 | 仅注册境内可用引擎 | 海外可用引擎 | 解析失败时跨区兜底 |
| `CompliancePipeline` | 同步输入预检、异步输出复审、裁决与记录 | 境内云内容安全 API | 海外审核服务 + 区域政策 | 无审核直接放行 |
| `ContentLabeler` | 显式标识（可见水印/角标）、隐式元数据 | GB 45438-2025 显式 + 隐式 | C2PA / EU AI Act Art. 50 预留 | 未标识即进入导出 |
| `PaymentProvider` | 订阅、点包、Webhook、退款 | 境内支付服务商 | MoR | 跨区资金流 |

### 2.3.1 端口装配规则

```text
Cell 启动（bootstrap）
  ├── 读取部署配置（不含业务分支）：cell = cn | global
  ├── 装配 4 个端口的区域实现（依赖注入）
  └── 业务代码只拿到接口实例，拿不到 region 值
```

### 2.3.2 防呆（写死）

- `packages/domain`、`apps/api` 应用层**禁止**读取区域配置或出现 `if (region ...)` 分支；通过 ESLint 规则（禁止 `region` 标识符参与条件判断）+ Code Review 双重拦截。
- `VendorAdapterRegistry.resolve()` 在目标引擎不属于当前 Cell 时抛出 `RegionRoutingError`（fail-closed），**禁止**自动切换到其他区域引擎。
- 引擎能力列表在注册时即按当前 Cell 过滤；前端只展示可用的引擎。
- CI 增加架构测试：扫描业务层源码中的区域条件分支与跨区适配器 import。

---

## 2.4 技术栈决策（ADR）

### 2.4.1 决策总表

| ADR | 决策 | 理由 | 推翻条件 |
|---|---|---|---|
| ADR-101 | TypeScript 全栈 + npm workspaces Monorepo | 契约共享、类型贯通、单人可维护 | CI 全量构建 > 15 分钟且无法优化 → 引入 Turborepo/Nx，但仍保持单仓 |
| ADR-102 | Web：React 19 + Vite + `@xyflow/react` + Zustand + TanStack Query | 节点画布生态成熟；状态与请求分层清晰 | `@xyflow/react` 不能通过 POC-02（2,500 节点）→ 自研渲染层并保留其交互模型 |
| ADR-103 | API：NestJS + Fastify | 模块化单体、DI、SSE 友好；Fastify 吞吐足够 | p99 网关开销不可接受且无法优化 → 评估替代框架，需 ADR 复审 |
| ADR-104 | Worker：BullMQ + FFmpeg CLI | 长任务隔离、重试/延迟队列开箱；FFmpeg 是音视频处理唯一现实选择 | 队列可靠性/运维不达标 → 换托管 MQ，但必须封装在 QueuePort 之后 |
| ADR-105 | 数据：PostgreSQL 16/17 + Drizzle ORM；Redis/Valkey | JSONB 与事务能力匹配；Drizzle 类型贴近 SQL | JSONB 查询性能不达标 → 拆列/索引优化，不换关系型模型 |
| ADR-106 | 存储：统一 S3 协议 `BlobStore`（CN：OSS/TOS；Global：R2） | 厂商中立、内容寻址、生命周期管理 | 单区供应商能力缺口 → 换实现不改接口 |
| ADR-107 | 引擎接入：自建能力注册表 + 适配器插件，直连供应商 | 避免聚合层加价与参数黑盒；合规可控 | 供应商数量导致适配维护成本失衡 → 可引入聚合商作为**非合规关键**补充通道，CN 合规路径不得依赖 |
| ADR-108 | 契约优先：`packages/contracts` 定义 API/事件/端口 Zod Schema | 前后端与 Worker 共享唯一契约 | 无 |

### 2.4.2 仓库结构（目标形态）

```text
ai-drama-studio/
├── apps/
│   ├── web/                  # React 19 + Vite + @xyflow/react + Zustand + TanStack Query
│   ├── api/                  # NestJS + Fastify（模块化单体）
│   └── worker/               # BullMQ + FFmpeg CLI Worker（独立进程）
├── packages/
│   ├── contracts/            # API DTO、SSE 事件、区域端口、CanonicalParams Schema
│   ├── domain/               # 纯领域逻辑（无框架依赖）
│   ├── adapters-engine/      # 供应商适配器与能力注册表实现
│   ├── adapters-region/      # 4 个区域端口的 CN / Global 实现
│   └── db/                   # Drizzle schema、迁移、仓储实现
├── docs/                     # 01~04 权威设计文档
├── AGENTS.md                 # 研发与 AI Agent 规范
└── README.md
```

### 2.4.3 关键实现约束

- **表单**：画布参数区只实现受限 `CanonicalParams` Schema（8~10 个标准控件）+ 通用 `CanonicalParamForm`，禁止逐引擎写死表单，也禁止引入重型通用表单库（详见 `03` §3.6）。
- **画布渲染器**：Phase 1 只实现 `visual` / `prose` / `sound` / `frame` 四种（详见 `03` §3.7）。
- **性能红线**：画布目标 2,500 节点可操作（POC-02）；缩略图分级加载、视口裁剪、低频节点不挂载完整组件。
- **长任务**：视频生成、TTS 合成、FFmpeg 转码全部在 Worker；API 超时上限内只做接单与查询。
- **进度推送**：任务状态存 PostgreSQL，SSE 推送（见 §2.6）。

---

## 2.5 Plan → Stage 单向投影边界

### 2.5.1 两层职责

| 维度 | Plan（Story Studio） | Stage（Pro Canvas） |
|---|---|---|
| 核心聚合 | Production / Episode / Shot / Character / Look | Canvas / Node / Binding / NodeState |
| 回答 | 这部片子是什么 | 这一帧怎么生成 |
| 写入方 | 分镜编辑、剧本导入、角色圣经 | 画布操作、生成结果 |
| 变更频率 | 低 | 高 |
| 数据体量 | KB 级 | GB 级（产物在 BlobStore） |

### 2.5.2 投影器契约

```ts
interface PlanToStageProjector {
  // 计划变现场：幂等键 (shotId, projectorVersion)
  project(shot: Shot, ctx: ProjectContext): ProjectionPlan;

  // 现场回写计划：白名单只允许产物指针
  applyOutputs(shot: Shot, outputs: ShotOutputs): Shot;
}

interface ShotOutputs {
  keyframeNodeId?: string;
  videoNodeId?: string;
  audioNodeId?: string;
}
```

### 2.5.3 边界铁律

1. **内容单向**：`project` 只读 Plan、只写 Stage；Stage 的节点参数、绑定、产物永远不修改剧本内容。
2. **回写白名单**：`applyOutputs` 只接受上述三个指针字段；任何其他字段的写回请求视为契约违规。
3. **保留产物**：重新展开不删除历史 Artifact；受影响的镜头/节点标记 `dirty`，用户决定重演或保留。
4. **不落 `edge`**：依赖关系唯一事实源是 `binding`；画布连线的可视化 `edge` 由 `binding` 派生，禁止持久化。
5. **删除软处理**：剧本删镜只软删除关联节点（`deleted` 标记），产物与账本记录不物理删除。

### 2.5.4 失败模式与处理

| 失败模式 | 处理 |
|---|---|
| 投影器版本升级 | 记录 `projectorVersion`；旧映射可重放，不强制全量重建 |
| 剧本与画布同时被编辑 | 以 `rev` 与 `consumed` 对比得出 `dirty`，进入“待处理镜头”列表，不自动覆盖 |
| 投影中断 | 投影是幂等操作，可安全重试；以 `(shotId, projectorVersion)` 去重 |
| 节点被手工删除但 Shot 仍引用 | 巡检任务修复指针；引用失效的 Shot 标记待重展开 |

---

## 2.6 运行时拓扑与请求流

### 2.6.1 CN Cell 拓扑

```text
Browser ── CDN/WAF ── Gateway/API（NestJS + Fastify，×N）
                          │        ▲
                          │        │ SSE（任务进度）
                          ▼        │
                    PostgreSQL 16/17（主 + 读副本）
                          │
                    Redis/Valkey（BullMQ 队列、限流、clientToken）
                          │
                    Worker（BullMQ 消费者，×M）
                     ├── 调用引擎供应商（VendorAdapter）
                     ├── FFmpeg 合成 / 转码
                     └── 写入 BlobStore（OSS/TOS）
                          │
                    BlobStore（S3 协议）── CDN 回源分发
```

### 2.6.2 请求生命周期（一次精渲）

1. 前端选择镜头 → `POST /quotes` 获取双档报价（含分档明细）。
2. 用户确认 → `POST /runs`（携带 `quoteId` 与 `Idempotency-Key`）→ 服务端校验报价、冻结 `reserve`、创建 Run 与 NodeTask。
3. Worker 从 BullMQ 取任务 → 同步输入预检 → 调用引擎 → 轮询/回调 → 产物写入 BlobStore → 异步复审 → 写 Artifact、更新 `rev`、结算 `settle/refund`。
4. 前端通过 SSE 接收 `task.*` / `run.*` / `compliance.*` 事件；断线重连按 `seq` 续传。
5. 任一环节失败：任务按 `CanonicalError.retryable` 决定重试或失败；账本退款由幂等键保证只发生一次。

### 2.6.3 扩展顺序

按瓶颈出现顺序扩容：Worker → API → PostgreSQL 读副本 → Redis 集群。Worker 优先，因为生成任务是最先打满的资源。

---

## 2.7 五大架构陷阱与防呆

### 陷阱 1 · 图结构双事实源（binding 与 edge 双写）

- **症状**：画布连线同时写 `binding` 表和 `edge` 表，二者不一致时执行顺序错乱。
- **根因**：把可视化连线当成数据事实。
- **防呆**：`binding` 是唯一事实源，`edge` 仅由 API 读取时派生；任何写入路径只写 `binding`；巡检任务可从 `binding` 重建全部 `edge`；契约测试禁止出现 `edge` 持久化代码或表。

### 陷阱 2 · 区域分支蔓延与跨区降级

- **症状**：业务代码四处 `if (region)`；CN 缺某个引擎时静默调用海外接口。
- **根因**：区域差异没有收敛到端口，且默认“可用优先”。
- **防呆**：4 个区域端口 + Cell 启动时依赖注入；业务层禁止读取区域配置；`VendorAdapterRegistry` 对非本区引擎抛 `RegionRoutingError`；CI 架构测试扫描区域条件分支与跨区 import；CN 合规路径不得依赖聚合商。

### 陷阱 3 · 长任务同步化

- **症状**：视频生成 60~300 秒被塞进 HTTP 请求，网关超时、连接堆积。
- **根因**：把“生成”当成普通 CRUD。
- **防呆**：API 只接单并立即返回 `runId/taskId`；全部生成走 BullMQ + Worker；进度用 SSE；超时、取消、重试由任务状态机管理；POC 压测验证网关不持有长连接。

### 陷阱 4 · 计费后置与幂等缺失

- **症状**：先跑任务后扣费；用户双击、网关重试、Worker 重投导致重复扣费。
- **根因**：执行与账务未解耦、没有唯一幂等键。
- **防呆**：强制“报价 → 冻结 → 结算/退款”三阶段；三层幂等（`clientToken` / `node_task.idem_key` / 账本 `idem_key`）全部落库或落 Redis；账本追加写、不可变；每日与供应商对账。

### 陷阱 5 · Plan / Stage 双向写回

- **症状**：用户在画布改了一个参数，剧本字段被覆盖；或改剧本后画布产物被整批清空。
- **根因**：把“同步”理解为双向同步，把“重展开”理解为重建。
- **防呆**：内容严格单向投影；回写白名单仅产物指针；重展开保留产物并标记 `dirty`；契约测试覆盖“改剧本保产物”场景（POC-03）。

---

## 2.8 安全与密钥

- 所有供应商密钥、数据库口令、支付密钥只存在于部署环境的密钥管理系统中；仓库与文档零凭证。
- 供应商回调必须验签（时间戳 + 签名 + 重放窗口）；`vendorJobId` 原样透传用于对账。
- 日志脱敏：不记录个人信息、提示词中的敏感内容、令牌与密钥。
- 最小权限：Worker 只持有任务所需凭证；前端不直连对象存储写接口，统一走预签名 URL。
- 文档与代码中禁止出现内部主机地址、真实 IP、API Key。

---

## 2.9 可观测性

| 维度 | 指标 | 告警阈值（示意，POC 后校准） |
|---|---|---|
| 任务 | 队列深度、任务时长 P50/P95、失败率、重试率 | 队列深度持续 > 10 分钟基线 |
| 供应商 | 调用时延、错误率、限流命中、对账差异 | 单引擎错误率 > 5% |
| 计费 | reserve/settle/refund 数量差异、幂等冲突数 | 任何未匹配的 settlement |
| 合规 | 预检拒绝率、复审拦截率、标识覆盖率 | 标识覆盖率 < 100% 立即 P0 |
| 系统 | API p95、SSE 连接数、DB 慢查询、BlobStore 错误率 | 按容量基线 |

每日对账：用户账本 ↔ 任务结算 ↔ 供应商账单，三方差异必须归零或进入人工核查队列。

---

## 2.10 架构决策汇总与复审

| 决策 | 置信度 | 复审触发条件 |
|---|---|---|
| 模块化单体 API + 独立 Worker | 高 | API QPS 或团队规模超出单仓单体的协作上限 |
| 双区 Shared-Nothing | 高 | 合规要求或成本结构发生根本变化 |
| 4 区域端口 | 高 | 出现第 5 类跨区差异（需新 ADR） |
| 直连供应商 + 适配器 | 高 | 适配维护成本 > 收益（需 ADR 复审） |
| `@xyflow/react` | 中 | POC-02 未通过 |
| BullMQ + Redis | 中 | 队列可靠性/运维成本不达标 |

任何推翻都必须新开 ADR，更新本文与 `03` 的相关契约，并同步 `04` 的里程碑与验收标准。
