# 03 · 本地开发与 CN Cell 部署运维手册

| 项 | 内容 |
|---|---|
| 文档编号 | `ENG-03` |
| 文档版本 | v1.1 · 本地 Docker 开发闭环、可复现部署验收与 CN Cell 生产部署基线 |
| 配置文件对照 | [docker-compose.yml](../../deploy/docker-compose.yml)、[region.cn.yaml](../../deploy/profiles/region.cn.yaml)、[region.global.yaml](../../deploy/profiles/region.global.yaml)、[package.json](../../package.json)、[verify-deploy.mjs](../../scripts/verify-deploy.mjs) |
| 最后更新 | 2026-12-14 |

---

## 1. 本地开发环境准备

### 1.1 运行时前置依赖

| 依赖项 | 最低版本要求 | 校验命令（Windows PowerShell 5.1） |
|---|---|---|
| Node.js | `>= 24.12.0`（支持原生 `fetch` 与内置 `node:test`） | `node -v` |
| npm | `11.x`（见根 `package.json` `packageManager`） | `npm.cmd -v` |
| Docker Desktop | 支持 Compose V2 | `docker --version; docker compose version` |
| FFmpeg / ffprobe | 需在 `PATH` 中，含 `libx264` 与 `aac` 编码器 | `ffmpeg -version; ffprobe -version` |

### 1.2 安装依赖与构建工作区

```powershell
# 在克隆后的仓库根目录执行
npm.cmd ci
npm.cmd run build
```

---

## 2. 本地基础设施启动（PostgreSQL 16 + Redis 7）

项目在 `deploy/docker-compose.yml` 提供了绑定本机回环地址（`127.0.0.1`）且带健康检查的本地基础服务：

- **PostgreSQL**：`postgres:16-alpine`，默认映射本机端口 `15432`（`POSTGRES_PORT` 可覆盖，避免与本机原生 `5432` 冲突），库名 `ai_drama_studio`，持久化卷 `postgres-data`；
- **Redis**：`redis:7-alpine`，默认映射本机端口 `16379`（`REDIS_PORT` 可覆盖，承接 BullMQ 队列 `studio-generation` / `studio-export` 与 L1 幂等令牌）。

### 启动与状态检查

```powershell
docker compose -f deploy/docker-compose.yml up -d
docker compose -f deploy/docker-compose.yml ps
```

确认 `postgres` 与 `redis` 均处于 `healthy` 状态。停止但保留数据卷使用 `docker compose -f deploy/docker-compose.yml down`（如需彻底清库重建再追加 `-v`）。

### 数据库迁移与不变量应用

- **推荐路径（自动串行引导）**：应用启动或测试调用 `@ai-drama-studio/db` 的 `bootstrapSchema(pool)`，自动获取 `pg_advisory_lock(351974, 1)`，依次执行 `packages/db/migrations/` 迁移与 `packages/db/sql/apply-invariants.sql`。
- **手动核对 / 回滚不变量**（仅限本地排障）：

```powershell
# 查看已建 23 张表
docker compose -f deploy/docker-compose.yml exec postgres psql -U postgres -d ai_drama_studio -c "\dt"

# 如需单独回滚附加触发器与循环外键
Get-Content packages/db/sql/revert-invariants.sql | docker compose -f deploy/docker-compose.yml exec -T postgres psql -U postgres -d ai_drama_studio
```

---

## 3. 环境变量参考（脱敏模板）

> 安全红线：本地可使用 `.env.local` 或当前终端会话变量注入，**严禁将任何真实 API Key 或口令提交至 Git**。

| 变量名 | 作用域 | 默认值（本地） | 说明 |
|---|---|---|---|
| `REGION` | API / Worker | `cn` | 运行区域标识（`cn` / `global`），仅启动装配阶段读取 |
| `APP_MODE` | API / Worker | `local` | 运行模式（`local` / `production`）；`production` 禁用模拟引擎并强制外部复审 |
| `API_HOST` | API | `127.0.0.1` | Fastify 监听地址 |
| `API_PORT` | API | `3000` | API 端口（`1..65535` 整数），全局前缀 `/api` |
| `DATABASE_URL` | API / Worker / DB | `postgresql://postgres:postgres@127.0.0.1:15432/ai_drama_studio` | PostgreSQL 连接串（`production` 模式必配，禁止回退默认口令） |
| `REDIS_URL` | API / Worker | `redis://127.0.0.1:16379` | Redis 连接串（`production` 模式必配） |
| `BLOB_STORE_DIR` / `BLOB_ROOT` | API / Worker | `<repo>/.local-blobs` | 本地 `LocalFsBlobStore` 落盘根目录（相对路径统一按仓库根解析为绝对路径） |
| `USE_MOCK_ENGINES` / `MOCK_VENDOR` | API / Worker | 未设置 | 设为 `true` / `1` 时启用零外网模拟引擎（**仅限 `APP_MODE=local`**，生产模式启用即启动报错） |
| `ZHIPU_API_KEY` / `BIGMODEL_API_KEY` | Worker | 无 | 智谱免费线适配器密钥（`glm-5-3-flash` / `cogview-3-flash` / `cogvideox-flash`） |
| `ARK_API_KEY` | Worker | 无 | 火山方舟精渲适配器密钥（`cn.volc.seedream-5-5` 等） |
| `ARK_MODEL` | Worker | 适配器默认 | 可选覆盖方舟模型版本标识 |
| `AIGC_CONTENT_PRODUCER` | Worker | 默认主体标识 | GB 45438-2025 隐式元数据 `AIGC` 字段生产主体 |
| `FFMPEG_WATERMARK_FONT` | Worker | 系统默认字体 | 可选指定显式水印渲染字体文件路径 |
| `TEST_DATABASE_URL` | 集成测试 | 无 | DB 仓储集成测试管理连接串（自动创建并清理临时测试库） |
| `TEST_REDIS_URL` | 集成测试 | 无 | DB / Worker 集成测试 Redis 连接串（自动隔离键前缀） |

---

## 4. 本地全栈启动流程

### 4.1 一键启动（推荐）

仓库已内置 [apps/api/scripts/dev.mjs](../../apps/api/scripts/dev.mjs)，自动拉起 Docker PG16/Redis7、构建工作区并并行启动 API、Worker 与 Web：

```powershell
# 在仓库根目录执行（零外网演示模式；若本机 3000 端口被占用可额外设 $env:API_PORT = "3010"）
$env:USE_MOCK_ENGINES = "true"
npm.cmd run dev:studio

# 或连接智谱免费线真出图/真出视频（不要设置 USE_MOCK_ENGINES）
# $env:ZHIPU_API_KEY = "<your-key>"
# npm.cmd run dev:studio
```

### 4.2 分终端启动（便于单进程调试）

先完成 `npm.cmd run build` 并确认 Docker PostgreSQL / Redis 健康：

```powershell
# 终端 1：启动 API（NestJS + Fastify，默认 http://127.0.0.1:3000/api）
$env:REGION = "cn"; $env:APP_MODE = "local"
$env:DATABASE_URL = "postgresql://postgres:postgres@127.0.0.1:15432/ai_drama_studio"
$env:REDIS_URL = "redis://127.0.0.1:16379"
npm.cmd run start -w @ai-drama-studio/api

# 终端 2：启动 Worker（BullMQ 消费 studio-generation / studio-export）
# 零外网联调可设 $env:USE_MOCK_ENGINES = "true"；联调真实免费引擎则设置 $env:ZHIPU_API_KEY
$env:REGION = "cn"; $env:APP_MODE = "local"
$env:DATABASE_URL = "postgresql://postgres:postgres@127.0.0.1:15432/ai_drama_studio"
$env:REDIS_URL = "redis://127.0.0.1:16379"
npm.cmd run start -w @ai-drama-studio/worker

# 终端 3：启动 Web 前端（Vite Dev Server，API_PORT 非 3000 时同步设置 $env:API_PORT）
npm.cmd run dev -w @ai-drama-studio/web
```

### 4.3 独立环境可复现部署与重启恢复验收（F08 / G12）

仓库提供零污染、可复现的端到端部署验收脚本 [scripts/verify-deploy.mjs](../../scripts/verify-deploy.mjs)。脚本自动在本机 Docker PostgreSQL 中创建随机临时库、独立临时 `BLOB_STORE_DIR` 与独立 Redis `BULLMQ_PREFIX`（默认严格限制仅连接本机回环地址），完整验证「**启动 → 健康检查 → 示例作品拆镜 → 透明报价与 SSE 生成 → 脱敏诊断 → Animatic 导出与 `ffprobe` 合规标识校验 → 全进程停机冷重启 → 重启后数据/诊断/MP4 HTTP 206 Range 恢复**」，并在结束后自动清理临时资源、输出完全脱敏 JSON 摘要：

```powershell
# 1. 拉起本地依赖基础设施（默认映射 127.0.0.1:15432 与 127.0.0.1:16379）
docker compose -f deploy/docker-compose.yml up -d --wait

# 2. 构建并运行独立部署与重启恢复验证
npm.cmd run build
npm.cmd run verify:deploy
```

#### 去敏验证样本（2026-12-14 实测）

```json
{
  "schemaVersion": "f08-deploy-verify/v1",
  "ok": true,
  "redacted": true,
  "environment": {
    "node": "v24.15.0",
    "platform": "win32",
    "region": "cn",
    "appMode": "local",
    "useMockEngines": true
  },
  "checks": {
    "initialHealth": true,
    "splitShotCount": 2,
    "quoteTotalPoints": 0,
    "sseEventsCount": 4,
    "runFinalStatus": "succeeded",
    "diagnosticsRedacted": true,
    "exportStatus": "succeeded",
    "exportResolution": "1280x720",
    "exportDurationSeconds": 8.02,
    "explicitAndImplicitAigcLabel": true,
    "restartRecoveryArtifactMatch": true,
    "restartRecoveryRange206": true
  },
  "timingsMs": {
    "bootMs": 4386,
    "generateFlowMs": 551,
    "exportMs": 2858,
    "restartRecoverMs": 2614,
    "totalMs": 10584
  }
}
```

### 4.4 常见故障排查与已知限制

| 现象 | 常见原因与排查方式 |
|---|---|
| `docker compose up` 报错找不到配置文件 | 须指定 `-f deploy/docker-compose.yml`，或直接运行 `npm.cmd run dev:studio` |
| API 启动提示连不上 PostgreSQL / Redis | 检查 `docker compose -f deploy/docker-compose.yml ps` 是否均 `healthy`，并核对本机端口 `15432` / `16379` 未被占用 |
| `EADDRINUSE` 监听 3000 端口失败 | 通过环境变量设置 `$env:API_PORT = "3010"` 后重启 |
| 导出任务失败提示 `ffmpeg` / `ffprobe` 不可用 | 确认 `ffmpeg -version` 与 `ffprobe -version` 均在当前终端 `PATH` 中，且包含 `libx264` 与 `aac` |
| `APP_MODE=production` 启动拒绝 | 生产模式强制 fail-closed：禁止开启 `USE_MOCK_ENGINES=true`，且必须显式提供 `DATABASE_URL` 与 `REDIS_URL` |
| 已知限制（当前阶段） | 1）默认验收运行在 `USE_MOCK_ENGINES=true` 模拟模式，验证真实模型质量与供应商账单需显式配置对应 API Key；2）本地默认使用 `LocalFsBlobStore`，生产部署须切换境内 S3 兼容对象存储（OSS/TOS）；3）当前 M4 生产外部复审与 2,500 节点画布优化尚未结项，详见 [05-CANVAS-BENCHMARK-BASELINE.md](05-CANVAS-BENCHMARK-BASELINE.md) |

---

## 5. 生产部署拓扑与配置（CN Cell · Phase 1）

生产环境严格加载 `deploy/profiles/region.cn.yaml` 声明的区域端口组合：

- `region: cn` · `APP_MODE: production`
- `vendorAdapterRegistry: cn`（仅挂载境内合规引擎，fail-closed）
- `compliancePipeline: cn`（同步预检 + 强制外部异步复审）
- `contentLabeler: gb_45438_2025`（显式可见标识 + 隐式容器元数据）
- `paymentProvider: [wechat_pay, alipay]`

### 5.1 生产组件清单与扩容顺序

| 层级 | 组件 | 生产部署要求 | 优先扩容顺序 |
|---|---|---|---|
| 接入层 | 境内 CDN / WAF + 负载均衡 | HTTPS 终结、回调验签、SSE 长连接超时放宽（≥ 15 分钟） | 按需 |
| 应用层 | `apps/api`（无状态 ×N） | 禁止同步生成；启动前串行完成 `bootstrapSchema` | 第 2 顺位 |
| 计算层 | `apps/worker`（无状态 ×M） | 镜像内置固定版本 `ffmpeg`/`ffprobe` 与中文字体；独立并发配额隔离生成队列与导出队列 | **第 1 顺位** |
| 数据层 | 境内 PostgreSQL 16/17（主+备）+ Redis/Valkey | 定时物理备份 + PITR；`ledger` 只追加；`run_event` 按月分区 | 第 3 顺位 |
| 存储层 | 境内 OSS / TOS（S3 协议 `BlobStore`） | 独立桶与最小权限 RAM/IAM；前端通过预签名 URL 读写，不直暴凭证 | 自动弹性 |

### 5.2 密钥与网络隔离规范

1. 全部数据库口令、Redis 密码、支付私钥与模型供应商密钥统一由云端 KMS / Secret Manager 注入容器环境变量，禁止落地镜像或明文配置仓库。
2. CN Cell 与未来 Phase 2 Global Cell（`deploy/profiles/region.global.yaml`）之间**无任何运行时数据面连接**，独立 VPC、独立域名与独立监控告警栈。

---

## 6. 可观测性与每日对账运维 Runbook

### 6.1 核心监控指标与 P0/P1 告警

| 监控维度 | 核心指标 | 处置基线 |
|---|---|---|
| 任务与队列 | `studio-generation` / `studio-export` 队列堆积深度、死信队列数量、任务 P95 耗时 | 堆积持续 > 10 分钟扩容 Worker；死信需排查 `CanonicalError` 后受控重放 |
| 供应商健康 | 按 `engineId` 统计成功率、限流命中率、P95 响应时延 | 单引擎错误率 > 5% 触发熔断降权或通知切换推荐引擎（**CN 绝不跨区切换**） |
| 合规与标识 | 预检 P95 延迟、复审失败率、导出件标识覆盖率 | 预检 P95 > 500 ms 告警；**标识覆盖率 < 100% 立即 P0 止血暂停导出** |
| 账务一致性 | `reserve` 与 (`settle` + `refund`) 未闭环悬挂任务数、余额异常校验 | 出现未闭合悬挂冻结任务触发告警并核查任务终态 |

### 6.2 每日三方对账流程

每日定时任务按自然日（UTC+8）核对三方数据，差异目标严格归 **0**：

1. **内部闭环核对**：核对昨日全部已终结 `node_task` 与 `ledger` 流水，确认每笔 `reserve` 均有唯一对应的 `settle`（成功）或全额 `refund`（失败/取消），无孤立冻结。
2. **供应商账单核对**：用 `node_task.vendor_job_id` 关联供应商导出的用量账单与内部 `ledger.cost_micros`，识别漏记、多记或单价漂移。
3. **差异处置**：发现差异只允许通过追加补偿流水（带唯一 `idem_key`）修正，严禁尝试修改或删除历史 `ledger` 记录。
