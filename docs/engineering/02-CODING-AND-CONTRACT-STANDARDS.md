# 02 · 编码、契约与架构红线规范

| 项 | 内容 |
|---|---|
| 文档编号 | `ENG-02` |
| 文档版本 | v1.0 · 全栈 TypeScript Monorepo 研发规范 |
| 适用范围 | `apps/*` 与 `packages/*` 全部前后端、Worker 与测试代码 |
| 权威对齐 | [AGENTS.md](../../AGENTS.md)、[02-ARCHITECTURE-CN-FIRST.md](../02-ARCHITECTURE-CN-FIRST.md)、[03-DOMAIN-AND-CONTRACTS.md](../03-DOMAIN-AND-CONTRACTS.md) |
| 最后更新 | 2026-12-12 |

---

## 1. Monorepo 分层与依赖方向（强制单向）

仓库基于 **npm workspaces + TypeScript 5.9 ESM（`"type": "module"`）+ Node.js ≥ 24.12** 构建，依赖图必须严格保持为有向无环图（DAG），严禁反向引用或循环依赖：

```mermaid
flowchart BT
  contracts["packages/contracts<br/>Zod Schema · DTO · 枚举（零业务依赖）"]
  domain["packages/domain<br/>纯领域逻辑（无框架/IO 依赖）"]
  engine["packages/adapters-engine<br/>能力目录 · 供应商适配器"]
  region["packages/adapters-region<br/>4 区域端口 CN/Global 实现 · BlobStore"]
  db["packages/db<br/>Drizzle Schema · 迁移 · 仓储"]
  api["apps/api<br/>NestJS + Fastify 模块化单体"]
  worker["apps/worker<br/>BullMQ + FFmpeg 独立进程"]
  web["apps/web<br/>React 19 + Vite + @xyflow/react"]

  domain --> contracts
  engine --> contracts
  region --> contracts
  region --> engine
  db --> contracts
  db --> domain
  api --> contracts
  api --> domain
  api --> db
  api --> engine
  api --> region
  worker --> contracts
  worker --> engine
  worker --> region
  web --> contracts
  web --> domain
```

### 分层红线

1. **`packages/contracts`**：唯一共享契约源；所有对象统一使用 `z.strictObject(...)` 拒绝未声明脏字段；不依赖任何数据库、HTTP 或框架包。
2. **`packages/domain`**：纯函数与纯类型（如 `validateKindIntent`、`detectCycle`、`computeDirty`、`shouldRecompute`、`computeShotBudget`、`normalizeShotDurations`、投影器）；严禁引入 `pg`、`ioredis`、NestJS、React 或网络调用，确保毫秒级无外部依赖单测。
3. **`packages/adapters-region`**：仓库中**唯一允许按 `cn` / `global` 装配区域 SDK 与合规实现的包**。
4. **`apps/web`**：严禁引入 `packages/db`、`packages/adapters-engine` 或 `packages/adapters-region`；严禁在前端暴露内部供应商成本明细或密钥。

---

## 2. 命名与数据契约铁律（违反即打回）

完整禁用词与替换清单以 [03-DOMAIN-AND-CONTRACTS.md](../03-DOMAIN-AND-CONTRACTS.md) §3.2 为准，研发日常须严格遵守以下正面规范：

| 维度 | 强制规范 | 正例 |
|---|---|---|
| 分层风格 | API JSON `camelCase`；DB 列/表 `snake_case`；枚举 `lower_snake_case`；TS 类型 `PascalCase`；文件与 URL `kebab-case` | `nodeId` ⇄ `node_id`；`extreme_wide`；`ShotBudget`；`shot-durations.ts` |
| 核心状态字段 | 产物版本号在 API 与 DB 中统一为 `rev`；过期标记统一为 `dirty`；锁定标记统一为 `pinned`；依赖唯一事实源为 `binding` | `node_state.rev`、`node.state.dirty`、`node_binding` |
| 三组节点概念 | `kind`（渲染维度，8 枚举）、`intent`（执行维度，6 枚举）、`engineRef`（引擎引用）、`mediaKind`（端口/产物媒体类型，4 枚举）各司其职，不可混用 | `{ kind: 'visual', intent: 'produce', engineRef: { engineId: 'cn.zhipu.cogview-3-flash' } }` |
| ID 与哈希 | 业务实体使用 ULID（26 字符，由 `newEntityId()` 生成）；内容寻址使用 64 位小写 SHA-256 hex；`vendorJobId` 原样透传不解析 | `01J...`、`/^[0-9a-f]{64}$/` |
| 金额与精度 | 用户点数 `points` / `settledPoints` 为整数（BIGINT）；内部成本 `costMicros` 为 BIGINT 微元；币种 ISO-4217（`CNY` / `USD`）；**零浮点计费** | `costMicros: 200_000n`（表示 ¥0.20） |
| 布尔与时间 | 布尔使用清晰形容词（`dirty`、`pinned`、`retryable`）；时间列统一 `*_at` 存 UTC，API 输出 ISO-8601 | `created_at` → `createdAt` |

---

## 3. 架构安全与洁净室编码规范

### 3.1 四区域端口与 Fail-Closed

- 业务模块（`packages/domain`、`apps/api` 应用服务、`apps/web`）只依赖 `RegionPorts` 接口（`vendorAdapterRegistry`、`compliancePipeline`、`contentLabeler`、`paymentProvider`），**严禁出现 `if (region === 'cn')` 式区域条件分支**。
- `VendorAdapterRegistry.resolve()` 在目标引擎不属于当前 Cell 或未注册时抛出 `RegionRoutingError`，绝不静默切换至跨区引擎。
- 生产模式（`APP_MODE=production`）严禁开启 `MOCK_VENDOR=1`，且必须启用外部合规复审（`requireExternalReview: true`）。

### 3.2 供应商适配器与媒体安全规范

1. **请求体白名单组装**：严禁将 `CanonicalParams` 整包透传给供应商；不同代际引擎存在破坏性字段变更，必须按目标引擎协议显式白名单映射参数，并将 `aspectRatio` 显式映射为精确像素宽高（如 `16:9` → `1344x768` 等）。
2. **参考图体积上限**：通过 `resolveReference` 优先输出对象存储 URL；如需内联 Base64，必须先经压缩器限制长边与体积（单张 < 300 KB），防止大请求触发代理或 TLS 中断。
3. **文件魔数识别**：落盘 `BlobStore` 时一律按二进制魔数识别真实 `mediaType`（`detectBlobMediaType`），不得信任远端 URL 后缀。
4. **FFmpeg 零命令注入**：所有本机 `ffmpeg` / `ffprobe` 调用**必须使用 `child_process.execFile('ffmpeg', argsArray, ...)` 参数数组形式**，显式传入 `-nostdin` 与合理超时，严禁通过 `exec()` / shell 拼接用户输入（标题、对白、路径等）。
5. **FCPXML 安全转义**：镜头标题、项目名与对白写入 FCPXML 1.10 前必须完整转义 `&`、`<`、`>`、`"`、`'` 五个 XML 特殊字符。

### 3.3 后端（NestJS + Fastify + Drizzle）规范

- **模块化单体边界**：`apps/api/src/modules/` 按上下文划分为 `plan`、`stage`、`execution`、`billing`、`health`，跨上下文协作通过注入服务或事件，严禁跨模块直接裸查别家表并绕过不变量。
- **长任务异步化**：API 控制器严禁同步等待模型生成或 FFmpeg 渲染；统一落库 + 冻结 + 投递 BullMQ 后立刻返回 `runId` / `exportId`。
- **事务边界**：`reserve` 冻结流水、余额校验、`run` 与 `node_task` 写入必须在同一 PostgreSQL 事务内完成；重试与重复请求由三层幂等键（Redis `clientToken` + `node_task.idem_key` + `ledger.idem_key`）兜底。
- **错误响应**：统一返回 `CanonicalError` 结构 `{ code, message, retryable, details? }`，日志脱敏不输出密钥、令牌与用户敏感提示词原文。

### 3.4 前端（React 19 + `@xyflow/react` + Zustand）规范

- **单一受限表单**：仅维护 `CanonicalParamForm`，由 `canonicalParamsSchema.safeParse` 做提交前本地校验，禁止按引擎复制多套表单组件，禁止引入重型通用表单库。
- **Phase 1 渲染器白名单**：`nodeTypes` 仅注册 `{ visual, prose, sound, frame }`，不得在画布侧为未落地 `kind` 暴露创建入口。
- **细粒度订阅**：React Flow 节点传入空 `data: {}`，由 `NodeCard` 按 `id` 精确选择 Zustand 切片，杜绝整图重渲染。
- **离线平滑回退**：通过 `/api/health` 探测后端状态，离线时进入明确标注的本地演示态，不崩溃白屏。

### 3.5 洁净室红线

- 本仓库所有文档、代码、注释、测试样例与提交信息中，**严禁**出现外部预研目录路径、竞品提示词原文、竞品私有字段名、真实 API Key、数据库口令或内部主机/出口 IP。
- 新增第三方依赖前须对照 `docs/02` ADR 评审，禁止擅自引入重型框架或未评审依赖。

---

## 4. Git 提交与 Code Review 门禁清单

### 4.1 提交规范

- 严格使用 **Conventional Commits**：`feat:` / `fix:` / `docs:` / `refactor:` / `test:` / `chore:`。
- 一次提交只做一类事：文档变更（`docs:`）与业务代码变更（`feat:` / `fix:`）拆分提交。
- 变更影响顺序：**契约/表结构变更先改 `docs/03` 与 `docs/engineering/01` → 改代码与迁移 → 补测试**。
- 未经明确授权严禁 `git push` 或 `git reset --hard`。

### 4.2 Code Review 必查清单（高风险变更）

- [ ] 是否严格遵守 `rev` / `dirty` / `pinned` / `binding` 命名，且无 `edge` 落库？
- [ ] 是否所有表查询与写入均强制绑定 `(tenantId, region)` 作用域，无跨租户越权？
- [ ] 业务层是否零 `if (region)` 条件分支，且非本区引擎保持 fail-closed？
- [ ] 计费/执行改动是否维持 `报价 → reserve → settle/refund` 与三层幂等，且金额零浮点？
- [ ] FFmpeg / 文件路径 / XML 输出是否免疫命令注入、路径穿越与 XML 注入？
- [ ] 是否零明文密钥、零真实 IP、零外部预研材料残留？
