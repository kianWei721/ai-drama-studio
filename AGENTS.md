# AGENTS.md · 研发与 AI Agent 工作规范

本文件约束所有在本仓库工作的工程师与 AI Agent。开始任何任务前，先读本文件，再读 `docs/03`（命名权威）与 `docs/02`（架构边界）。

---

## 1. 仓库定位与权威顺序

- 本仓库是 **ai-drama-studio** 的产品与工程单一事实源：文档先行，代码随后。
- 文档权威顺序：
  1. `docs/03-DOMAIN-AND-CONTRACTS.md` —— 命名、实体、契约（冲突时最高优先）
  2. `docs/02-ARCHITECTURE-CN-FIRST.md` —— 架构边界、ADR、区域端口
  3. `docs/04-MVP-ROADMAP-AND-COMPLIANCE.md` —— 范围、里程碑、验收、合规
  4. `docs/01-PRODUCT-CHARTER.md` —— 产品定位、卖点、商业与成本框架
  5. `README.md` —— 导航与简介
- 任何实现与文档冲突：先修订文档并评审，再改代码；禁止“代码即事实”的倒挂。

## 2. 目录导航（目标形态）

```text
apps/
  web/                 React 19 + Vite + @xyflow/react + Zustand + TanStack Query
  api/                 NestJS + Fastify（模块化单体）
  worker/              BullMQ + FFmpeg CLI（独立进程）
packages/
  contracts/           API DTO、SSE 事件、区域端口、CanonicalParams Schema（Zod）
  domain/              纯领域逻辑，无框架依赖
  adapters-engine/     供应商适配器与能力注册表
  adapters-region/     4 个区域端口的 CN / Global 实现
  db/                  Drizzle schema、迁移、仓储
docs/                  01~04 权威文档
```

当前仓库已落地 `docs/01~04`、`apps/`、`packages/` 与 `deploy/profiles/` 工程骨架；新增模块须先对齐 `docs/03` 契约并通过 `npm.cmd run typecheck` / `npm.cmd run test` / `npm.cmd run build`。

## 3. 命名铁律（违反即打回）

- 版本字段只叫 `rev`（API 字段与 DB 列同名）；禁止任何带 `current-` / `content-` 前缀的变体。
- 过期状态只叫 `dirty`；任何旧名、竞品名写法一律禁用。
- 依赖关系唯一事实源是 `binding`；`edge` 只是派生视图，**禁止落库、禁止写入**。
- ID：业务实体 ULID（26 字符）；内容寻址 SHA-256；供应商任务号原样透传。
- 金额：用户侧 `points` 只允许整数；币种 `currency` 用 ISO-4217；内部成本 `cost_micros` 为 BIGINT；禁止浮点计费。
- 命名风格：API `camelCase` / DB `snake_case` / 枚举 `lower_snake_case` / TS 类型 `PascalCase`，禁止跨层混用。
- 字段语义固定：`kind`（渲染维度）、`intent`（执行维度）、`engineRef`（引擎引用）、`mediaKind`（媒体类型），不得互相替代。
- `kind` 枚举 8 种，但 Phase 1 画布只实现 `visual` / `prose` / `sound` / `frame` 四种渲染器；`script` 落 Story Studio 分镜表，`cut` 落独立导出页。
- 参数表单只用受限 `CanonicalParams`（8~10 个标准控件）+ `CanonicalParamForm`；禁止逐引擎写死表单，禁止引入重型通用表单库。
- 枚举取值只允许 `docs/03` 定义的全集，禁止自创；新增需契约评审。

## 4. 洁净室红线

- 禁止把任何外部预研材料、竞品提示词原文、竞品字段名、样本数据或外部路径写入本仓库的文档、代码、测试、注释与提交信息。
- 禁止提交真实 API Key、令牌、数据库口令；`.env` 不入库。
- 文档与代码中禁止出现内部主机地址、真实 IP、真实凭证。
- 提示词模板、参数 Schema、审核规则、角色圣经结构必须在本仓库内自主设计与评审。
- 引用外部资料只能以“自主工程决策”的形式表述，不得携带原文与出处路径。

## 5. 架构边界速查

- 双区 Cell：CN Cell（Phase 1）与 Global Cell（Phase 2）Shared-Nothing，数据库/缓存/对象存储/账号完全隔离。
- 区域差异只允许收敛到 4 个端口：`VendorAdapterRegistry`、`CompliancePipeline`、`ContentLabeler`、`PaymentProvider`；业务层禁止 `if (region)` 分支。
- 路由 fail-closed：CN 缺引擎时报错，严禁降级到海外模型或海外服务。
- Plan→Stage 单向投影：Stage→Plan 只允许回写 `shot.outputs` 白名单指针（`keyframeNodeId` / `videoNodeId` / `audioNodeId`）。
- 长任务只走 BullMQ + Worker；API 不做同步生成。进度用 SSE。
- 计费三阶段：报价 → 冻结 → 结算/退款；三层幂等（`clientToken` / `node_task.idem_key` / 账本 `idem_key`）。
- 合规：Phase 1 同步输入预检 + 异步输出自动复审 + 合规标识；不建自建人工复审后台。

## 6. 本地验证命令

当前文档基线下，在仓库根执行：

```powershell
# 1) 六份文档存在
Get-ChildItem README.md, AGENTS.md, docs\01-PRODUCT-CHARTER.md, `
  docs\02-ARCHITECTURE-CN-FIRST.md, docs\03-DOMAIN-AND-CONTRACTS.md, `
  docs\04-MVP-ROADMAP-AND-COMPLIANCE.md

# 2) UTF-8 有效性（Node.js）
node -e "const fs=require('fs');const files=['README.md','AGENTS.md','docs/01-PRODUCT-CHARTER.md','docs/02-ARCHITECTURE-CN-FIRST.md','docs/03-DOMAIN-AND-CONTRACTS.md','docs/04-MVP-ROADMAP-AND-COMPLIANCE.md'];for(const f of files){const b=fs.readFileSync(f);const s=new TextDecoder('utf-8',{fatal:true}).decode(b);if(s.includes('\uFFFD'))throw new Error(f+' 存在替换字符');console.log('OK',f);}"

# 3) 禁用词扫描（模式串见 docs/03 §3.2；只允许该节“禁止使用”规则句命中）
Select-String -Path README.md, AGENTS.md, docs\*.md `
  -Pattern 'is[_]?Stale','current[_]?[Rr]ev','content[_]?[Rr]ev'

# 4) 严格检查：除 docs/03 命名规范外，其余文档 0 命中
Select-String -Path README.md, AGENTS.md, docs\01-PRODUCT-CHARTER.md, `
  docs\02-ARCHITECTURE-CN-FIRST.md, docs\04-MVP-ROADMAP-AND-COMPLIANCE.md `
  -Pattern 'is[_]?Stale','current[_]?[Rr]ev','content[_]?[Rr]ev'
```

代码落地后（以根 `package.json` 实际脚本为准，禁止杜撰不存在的命令）：

```bash
npm install
npm run lint
npm run test
npm run build
```

## 7. 变更与提交规范

- 一次提交只做一类事：`docs:` 与 `feat:` / `fix:` 分开。
- Conventional Commits：`feat` / `fix` / `docs` / `refactor` / `test` / `chore`。
- 命名或契约变更：先改 `docs/03`，再全仓检索替换，并附契约测试。
- 架构端口变更：先改 `docs/03` 端口契约与 `docs/02` ADR。
- 范围变更：先改 `docs/04`。
- 禁止 `git push` 除非任务明确授权；禁止 `git reset --hard` 等破坏性操作。
- 不修改与本任务无关的并行 worker 目录；不触碰 `apps/**`、`packages/**` 中的他人改动。

## 8. 给 AI Agent 的特别约定

- 命名不确定时禁止猜测：查 `docs/03`，仍无答案则提问，不得自创字段。
- 只改任务允许的文件；超出范围先说明并等待确认。
- 汇报必须基于真实命令输出；禁止编造测试结果、扫描结果或提交 SHA。
- 不引入新依赖、不升级依赖版本，除非任务明确要求且完成评审。
- 不在文档中写入任何密钥、内部地址或外部预研材料内容。
