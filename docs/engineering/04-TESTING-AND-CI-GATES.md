# 04 · 测试策略、验证命令与 CI 门禁规范

| 项 | 内容 |
|---|---|
| 文档编号 | `ENG-04` |
| 文档版本 | v1.0 · 分层测试矩阵与自动化质量门禁 |
| 脚本对照 | 根 [package.json](../../package.json) 与各 workspace `package.json` |
| 最后更新 | 2026-12-12 |

---

## 1. 测试金字塔与分层职责

本仓库使用 Node.js 内置测试运行器（`node --conditions=source --test`），零重型第三方测试框架负担，按“快反馈 → 真依赖 → 全链路”构建五层质量防线：

```mermaid
flowchart TB
  L1["L1 · 静态类型、契约与洁净室门禁<br/>tsc typecheck · 禁用词扫描 · UTF-8 · 区域分支扫描（秒级）"]
  L2["L2 · 纯领域与契约单元测试<br/>packages/contracts · packages/domain（毫秒级，零外部依赖）"]
  L3["L3 · 适配器与存储单元测试<br/>packages/adapters-engine · packages/adapters-region（HTTP Mock / 本地 FS）"]
  L4["L4 · 真实基础设施集成测试<br/>packages/db（Docker PG16 + Redis7）· apps/worker（真 FFmpeg + BullMQ）"]
  L5["L5 · 端到端与专项压测<br/>浏览器全流程验收 · 2,500 节点压测 · 故障注入 0 重扣 · 合规漏标率 0"]

  L1 --> L2 --> L3 --> L4 --> L5
```

---

## 2. 各 Workspace 测试覆盖矩阵

| Workspace | 测试文件 | 验证重点 | 外部依赖 |
|---|---|---|---|
| `@ai-drama-studio/contracts` | `packages/contracts/test/contracts.test.ts` | Zod `strictObject` 拒绝脏字段、`engineCapabilitySchema` 多参考图分档递增与全覆盖校验、枚举与协议边界 | 无 |
| `@ai-drama-studio/domain` | `packages/domain/test/domain.test.ts`<br/>`packages/domain/test/shot-durations.test.ts` | `kind × intent` 矩阵、`detectCycle` 环检测、`computeDirty` / `shouldRecompute`（`pinned` 保护）、Plan→Stage 幂等投影与保产物、`computeShotBudget` 镜数硬预算、`normalizeShotDurations` 0% 误差确定性时长归一化 | 无 |
| `@ai-drama-studio/adapters-engine` | `packages/adapters-engine/test/registry.test.ts`<br/>`packages/adapters-engine/test/vendors.test.ts` | `scopedRegistry` 区域隔离与 `RegionRoutingError` fail-closed、智谱/火山适配器白名单拼装、精确尺寸映射、错误码与重试退避 | 无（内置桩/Mock） |
| `@ai-drama-studio/adapters-region` | `packages/adapters-region/test/blob-store.test.ts` | `LocalFsBlobStore` SHA-256 去重、二进制魔数 MIME 识别、路径穿越防护、CN/Global 4 区域端口装配 | 本地临时目录 |
| `@ai-drama-studio/db` | `packages/db/test/repositories.test.ts` | 并发 `bootstrapSchema` 咨询锁迁移、23 张表约束与 `apply-invariants.sql`、`ledger_append_only` 触发器拦截 UPDATE/DELETE/TRUNCATE、跨租户/跨区复合外键阻断、三层幂等（连点 3 次同 `clientToken`/`idemKey` 仅落 1 条任务与 1 条冻结流水） | **需 Docker PG16 + Redis7**（未配 env 时自动 skip） |
| `@ai-drama-studio/worker` | `apps/worker/test/exporter.test.ts` | 真实调用本机 `ffmpeg` / `ffprobe` 拼接异构分辨率与缺音轨片段、验证 H.264/AAC/30fps 与时长误差 ≤ 0.05s、校验 GB 45438-2025 元数据（`title=AI生成`、`comment`、`AIGC.ProduceID`）、特殊字符 XML 转义 FCPXML 1.10 与 SRT 字幕、BullMQ 队列端到端消费 | **需本机 `ffmpeg`/`ffprobe`**（可选 Redis） |

---

## 3. 本地验证命令全集（Windows PowerShell 5.1）

> 注意：PowerShell 5.1 不支持 `&&`，串联命令请使用 `;` 并检查 `$LASTEXITCODE`。

### 3.1 基础三件套（每次提交必跑）

```powershell
Set-Location E:\IDEA_Project\ai-drama-studio

# 1) 全仓严格 TypeScript 类型检查
npm.cmd run typecheck

# 2) 全仓单元测试（含 FFmpeg 导出实测）
npm.cmd run test

# 3) 全仓生产构建（后端复合工程 + Vite 前端打包）
npm.cmd run build
```

### 3.2 开启真实 PostgreSQL 16 + Redis 7 集成测试

```powershell
# 先确保本地 Docker 服务健康
docker compose -f deploy/docker-compose.yml up -d

# 注入测试连接串（匹配 deploy/docker-compose.yml 默认端口 15432/16379；测试脚本会自动新建独立 m1_test_* 库并在结束后清理）
$env:TEST_DATABASE_URL = "postgresql://postgres:postgres@127.0.0.1:15432/postgres"
$env:TEST_REDIS_URL = "redis://127.0.0.1:16379"
npm.cmd run test -w @ai-drama-studio/db
```

### 3.3 文档质量与洁净室静态门禁

```powershell
# 1) 全仓 Markdown UTF-8 完整性校验（拒绝损坏字节与 U+FFFD 替换字符）
node -e "const fs=require('fs'),path=require('path');function walk(d){let r=[];for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isDirectory()&&!['node_modules','.git','dist'].includes(e.name))r.push(...walk(p));else if(e.isFile()&&e.name.endsWith('.md'))r.push(p);}return r;}for(const f of walk('.')){const s=new TextDecoder('utf-8',{fatal:true}).decode(fs.readFileSync(f));if(s.includes('\uFFFD'))throw new Error('UTF-8 损坏: '+f);console.log('OK',f);}"

# 2) 禁用命名全仓扫描（预期：仅 docs/03-DOMAIN-AND-CONTRACTS.md §3.2 规则说明句允许命中，其余文件必须 0 命中）
# 具体正则模式见 AGENTS.md §6，严禁新增任何旧版/竞品别名

# 3) 架构边界核验：检查 packages/domain 与 apps/api 应用层无跨区条件分支、无 edge 持久化建表
Select-String -Path packages\db\src\*.ts, packages\db\migrations\*.sql -Pattern 'create table.*edge'
```

---

## 4. CI 流水线门禁设计（Merge Blocking）

任何 Pull Request 合入主干前，CI 必须按阶段全绿，任一门禁失败即阻断合并：

| 阶段 | 执行项 | 通过门槛 |
|---|---|---|
| **Stage 1 · 静态与洁净室门禁** | UTF-8 校验、禁用词扫描、敏感信息扫描（拦截 API Key / 私钥 / 内部 IP）、`npm run typecheck` | 0 报错、0 违规命中 |
| **Stage 2 · 架构规则门禁** | 校验 `packages/domain` 与 `apps/api` 无区域分支 `if (region)`、无跨区适配器 import、`packages/db` 无 `edge` 落库表、Monorepo 无循环依赖 | 100% 通过 |
| **Stage 3 · 单元与构建门禁** | `packages/contracts`、`packages/domain`、`packages/adapters-engine`、`packages/adapters-region` 单测 + `npm run build` | 100% 通过 |
| **Stage 4 · 基础设施集成门禁** | CI Service Container 启动 `postgres:16-alpine` + `redis:7-alpine`，容器预装 `ffmpeg`，运行 `packages/db` 与 `apps/worker` 全量集成测试 | 100% 通过（0 skipped 关键用例） |
| **Stage 5 · 异构人工 / AI 审查门禁** | 涉及契约、DDL、权限、租户、计费幂等、FFmpeg/外部调用的 PR 须经独立代码审查，重点核查 P0/P1 触发路径 | 0 未解决 P0/P1 |

---

## 5. 发布前专项验收门禁（M2 ~ M4）

| 专项验证 | 目标里程碑 | 量化通过线 |
|---|---|---|
| **画布大图压测（POC-02）** | M3 | 2,500 节点场景下平移/缩放 ≥ 45 FPS、拖拽/选中 < 100 ms、内存 < 1.5 GB |
| **改剧本保产物回归（POC-03）** | M2 | 修改第 5 镜重展开后仅关联槽位 `dirty=true`，其余镜头 0 改动、0 历史 Artifact 丢失、重放幂等 |
| **计费故障注入（POC-06）** | M4 | 双击提交、网关重试、Webhook 重放、Worker 崩溃注入下 0 重复扣费，三方对账差异为 0 |
| **NLE 导入兼容矩阵（POC-05）** | M3 | FCPXML 1.10 + 分层素材 + 独立人声 + SRT 在 ≥ 1 款目标 NLE 深度通过、≥ 2 款基本可用，音画帧对齐 ±1 帧 |
| **合规门禁验收（POC-07）** | M4 | 预检附加延迟 P95 ≤ 500 ms；必拦样本拦截率 100%；导出件 GB 45438-2025 显式与隐式标识覆盖率 100% |
