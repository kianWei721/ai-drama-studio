# 05 · Phase 1 · M1 实施方案（国内首发最小端到端闭环）

> **M1 目标**：在本地完整跑通「输入一句故事 → LLM 结构化拆镜（带镜数硬预算 + 确定性时长归一化）→ Story Studio 浏览/切 Pro Canvas 精调与 `pin` 锁定 → 异步队列真实调用智谱免费引擎（图/视频）+ 账本幂等记账 + SSE 实时进度 → FFmpeg 拼接导出真实 MP4 + 标准 FCPXML 1.10 后期工程包」。
>
> **成本策略**：M1 开发联调默认走 **智谱 BigModel 免费线**（`cn.zhipu.glm-5-3-flash` / `cn.zhipu.cogview-3-flash` / `cn.zhipu.cogvideox-flash`），零算力支出验证全链路；同时保留火山方舟 `cn.volc.seedream-5-5` / `cn.volc.seedance-2-5-flash` 商用精渲适配器与阿里云百炼备用通道，零代码切换。

---

## 5.1 阶段 0 POC 实测结论回写（强制纳入 M1 实现）

| 来源 POC | 实测发现 | M1 强制落地项 |
|---|---|---|
| **POC-03** | LLM 拆镜 Schema 9/9，但未卡镜数时 60s 拆出 40~44 镜，时长误差 22%~118% | `packages/domain` 新增 `computeShotBudget`（按目标时长算 `minShots`/`maxShots`，如 60s → 12~18 镜）与 `normalizeShotDurations`（确定性线性缩放 + 余数分配，总时长误差归 **0%**） |
| **POC-01c** | 3.55 MB 参考图 Base64 经代理触发 TLS 断开 | 适配器层强制走对象存储/本地 `BlobStore` URL 或压缩至单张 <300 KB 内联，绝不直传 MB 级原图 |
| **POC-04** | `seedream-5.5` 删掉了 4.0 参数且 `size="2K"` 宽高比随机漂移、默认返回 5 MB PNG | 适配器白名单组装参数 + `aspectRatio` 显式映射精确像素尺寸 + `BlobStore` 按魔数识别真实 MIME 落盘 |
| **POC-01v** | 免费视频模型“固定机位+微动+≤3s”很稳，大推镜/5s 末段易穿模 | 默认分镜时长 3~4s，小白模式默认附加稳定微动运镜提示词 |

---

## 5.2 M1 API 与 SSE 契约（定稿，前后端按此并行）

所有请求/响应统一 `camelCase`，错误返回 `{ code, message, retryable }`；本地开发默认注入租户上下文头 `x-tenant-id`（默认 `01J00000000000000000000001`）与 `region=cn`。

| 方法与路径 | 说明 | 核心请求 / 响应 |
|---|---|---|
| `GET /api/health` | 健康检查 | `{ ok, region, mode, db, redis }` |
| `GET /api/engines` | 列出当前区域引擎能力 | `?mediaKind=image\|video\|text` → `EngineCapability[]` |
| `POST /api/productions` | 创建作品 + 默认集与画布 | `{ title, targetDurationSeconds?, aspectRatio? }` → `{ production, episode, canvas }` |
| `GET /api/productions/:id` | 获取作品详情（含分镜、节点与绑定） | `{ production, episode, shots, canvas, nodes, bindings }` |
| `POST /api/productions/:id/split` | 一句话故事 → LLM 拆镜 + 预算/时长归一化 + 自动投影节点 | `{ storyText, targetDurationSeconds, engineRef? }` → `{ budget, shots, nodes, bindings }` |
| `PATCH /api/nodes/:nodeId/params` | 保存节点受限 `CanonicalParams`（未 `pin` 时 `rev+1, dirty=true`） | `{ canvasId, params, engineRef?, pinned? }` → `{ node }` |
| `POST /api/shots/:shotId/primary` | 专业画布将某节点产物设为本镜主产物（仅回写指针） | `{ nodeId, artifactId }` → `{ shot }` |
| `POST /api/runs/estimate` | 提交前透明算力报价（含多参考图分档） | `{ canvasId, scopeNodeIds[] }` → `{ totalPoints, totalCostMicros, currency, items[] }` |
| `POST /api/runs` | 按显式 `scopeNodeIds` 提交执行（拒绝全图无 scope 运行） | `{ canvasId, scopeNodeIds[], clientToken }` → `{ run, tasks }`（三层幂等） |
| `GET /api/runs/:runId/events` | SSE 实时进度流 | `event: task.updated \| run.completed` → `RunProgressEvent` |
| `POST /api/productions/:id/export` | 提交 FFmpeg 拼接导出（MP4 + SRT + FCPXML 1.10） | `{ episodeId, mode: 'animatic' \| 'render', format: 'mp4_bundle' }` → `{ exportJob }` |
| `GET /api/exports/:exportId` | 查询导出状态与下载路径 | `{ exportId, status, mp4Url?, fcpxmlUrl?, srtUrl?, error? }` |
| `GET /api/blobs/:digest` | 读取本地 `BlobStore` 产物（带真实 `Content-Type`） | 二进制流 |

---

## 5.3 M1 基础设施与新增依赖清单

- **本地基础设施**：`deploy/docker-compose.yml`（`postgres:16-alpine` 端口 `5432`、`redis:7-alpine` 端口 `6379`，均带 `healthcheck`）+ 本地文件存储目录 `.local-blobs/`（通过统一 `BlobStore` 接口，后期零改动切 OSS/TOS/R2）。
- **新增必要依赖（严格按 ADR 选定）**：
  - `packages/db`：`pg`、`@types/pg`、`drizzle-kit`
  - `apps/api` & `apps/worker`：`bullmq`、`ioredis`
  - HTTP 请求使用 Node 24 原生 `fetch`；FFmpeg 调本机 `ffmpeg` / `ffprobe` CLI；零额外重型库。

---

## 5.4 两波并行拆分与目录隔离（严禁跨分支文件冲突）

### Wave 1（3 个独立 worktree 并行）

| Worker | 代理 | 独占改动目录 | 核心交付与验收 |
|---|---|---|---|
| **M1-W1** | `codex` | `deploy/docker-compose.yml`、`packages/db/**`、`packages/domain/**` | 1) PG16+Redis7 Compose + 真实建表/应用 `apply-invariants.sql`；2) 核心仓储 + 三层幂等账本事务集成测试（真实连 Docker PG）；3) `packages/domain` 新增 `computeShotBudget` + `normalizeShotDurations` 纯函数与单测 |
| **M1-W2** | `codex` | `packages/adapters-engine/**`、`packages/adapters-region/**`、`apps/worker/**` | 1) 智谱免费 3 引擎 + 火山 5.5 适配器（支持环境变量代理，白名单参数，精确尺寸）；2) `LocalFsBlobStore`（SHA-256 去重 + MIME 魔数）；3) `apps/worker` BullMQ 处理器 + 本机 FFmpeg 拼接 MP4 + SRT + 标准 FCPXML 1.10 导出器与真实 FFmpeg 单测 |
| **M1-W3** | `qoder-cn` | `apps/web/**` | 按 §5.2 契约升级 Story Studio ⇄ Pro Canvas：故事拆镜表单、单镜生成首帧/视频、透明报价弹窗、SSE 进度状态、节点 `pin` 锁、设为本镜主产物、导出 MP4/FCPXML 面板（后端未连时平滑回退本地演示模式） |

### Wave 2（Wave 1 合并后单线贯通 + 异构审查 + 端到端真跑）

| 步骤 | 代理 | 核心内容 |
|---|---|---|
| **M1-W4** | `codex` | 落地 `apps/api` 全部 §5.2 真实控制器/SSE/BullMQ 生产者，与 `packages/db`、`apps/worker`、`apps/web` 全栈贯通，跑通真实集成测试 |
| **M1-R1** | `copilot` | 异构只读审查 M1 全部 diff（重点查事务边界、三层幂等、租户/区域隔离、FFmpeg 命令注入、敏感信息泄露） |
| **M1 验收** | `antigravity` | 起本地 Docker PG/Redis + API + Worker + Web，在 **Orca 内置浏览器**真实点击走通「输入故事 → 智谱免费拆镜 → 生成首帧/视频 → 导出真实 MP4 + FCPXML」并截图留证 |

---

## 5.5 M1 验收硬标准（全过才算 M1 完成）

1. `npm.cmd run typecheck`、`npm.cmd run test`、`npm.cmd run build` 全绿；
2. 真实连本地 Docker PostgreSQL 16 建表并通过 `apply-invariants.sql` 与三层幂等账本集成测试（连点 3 次同 `clientToken`/`idemKey` 只落 1 条任务与 1 条账本）；
3. 真实调用本机 `ffmpeg` 输出可播放 MP4 + 合法 FCPXML 1.10 + SRT 文件；
4. 在 Orca 内置浏览器走通 Story Studio ⇄ Pro Canvas 与后端真实接口联动，控制台 0 报错。
