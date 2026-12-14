# ai-drama-studio

![AI Drama Studio — Storyboard to canvas. Preview to precision render.](docs/branding/banner.svg)


中文 | [English](./README.en.md)

**分镜即画布、先预演后精渲的双模 AI 漫剧 / 短片工作台。**

一套剧本，双层驾驶舱：**Story Studio** 分镜工坊负责低门槛快速出片，**Pro Canvas** 专业画布负责按镜锁版与局部精渲。国内首发（CN Cell），海外作为第二阶段（Global Cell）独立展开；成片与工程文件可一键导出至专业后期软件，不被平台锁死。

---

## 核心特性

1. **一套剧本，双层驾驶舱**：Story Studio（Plan）→ Pro Canvas（Stage）单向展开；反向仅回写产物指针，修改剧本或分镜绝不丢失已生成产物。
2. **先动态分镜预演，再按镜锁定精渲**：先以低价首帧图 + 静态运镜（Ken Burns）完成 Animatic 节奏拍板，再凭 `rev` / `dirty` / `pinned` 按镜锁版与局部精渲；提交前强制透明算力报价（按引擎与参考图数量分档）。
3. **角色圣经与跨引擎一致**：按作品维护角色、装扮变体（多图参考）、全剧风格（Look）、场景与道具，配合经验证的导演预设自动组装四段式提示词。
4. **不锁死云端**：一键导出标准 **MP4 成片 + Apple FCPXML 1.10 工程 + SRT 字幕**，无缝衔接剪映 / CapCut / Premiere / DaVinci Resolve 终剪。

---

## 权威文档

| 文档 | 内容 |
|---|---|
| [`docs/01-PRODUCT-CHARTER.md`](docs/01-PRODUCT-CHARTER.md) | 产品立项书：定位、用户画像、三大差异化卖点、双层驾驶舱交互流与成本模型框架 |
| [`docs/02-ARCHITECTURE-CN-FIRST.md`](docs/02-ARCHITECTURE-CN-FIRST.md) | 国内首发双区 Cell 架构、技术栈 ADR、Plan→Stage 单向投影边界与核心防呆设计 |
| [`docs/03-DOMAIN-AND-CONTRACTS.md`](docs/03-DOMAIN-AND-CONTRACTS.md) | 命名权威、实体与表边界、`kind × intent` 矩阵、双账本与三层幂等、4 区域端口契约 |
| [`docs/04-MVP-ROADMAP-AND-COMPLIANCE.md`](docs/04-MVP-ROADMAP-AND-COMPLIANCE.md) | 阶段验证门槛、Phase 1 CN MVP 路线图与验收标准、Phase 2 出海路线与合规对照 |
| [`docs/prd/01-PRD-AI-DRAMA-STUDIO.md`](docs/prd/01-PRD-AI-DRAMA-STUDIO.md) | Phase 1 完整产品需求文档（PRD） |
| [`docs/ui-ux/01-UI-UX-DESIGN-SPEC.md`](docs/ui-ux/01-UI-UX-DESIGN-SPEC.md) | UI/UX 设计规范与视觉系统 |
| [`docs/engineering/`](docs/engineering/) | 数据库 DDL 与不变量、编码规范、本地开发与部署、测试与门禁手册 |
| [`AGENTS.md`](AGENTS.md) | 工程与协作约定：目录边界、命名规范与本地验证命令 |

---

## 架构速览

```mermaid
flowchart TD
    Story["Story Studio / Plan"] -->|单向投影| Canvas["Pro Canvas / Stage"]
    Canvas -. 仅回写产物指针 .-> Story
    Story --> API["API / NestJS + Fastify"]
    Canvas --> API
    API --> Precheck["同步输入预检"]
    Precheck --> Quote["报价、冻结与任务创建"]
    Quote --> Queue["BullMQ"]
    Queue --> Worker["Worker / 引擎适配"]
    Worker --> Review["异步产物复审"]
    Review --> Export["通过后允许导出 / FFmpeg"]
    Worker -. 进度事件 .-> API
    API -. SSE .-> Canvas
    API --- DB[("PostgreSQL")]
    Queue --- Redis[("Redis")]
```

上图为核心业务逻辑示意，不代表所有异常分支或生产部署拓扑。权威契约及区域隔离边界见[架构文档](docs/02-ARCHITECTURE-CN-FIRST.md)与[领域契约](docs/03-DOMAIN-AND-CONTRACTS.md)。

```text
React 19 + Vite + @xyflow/react + Zustand + TanStack Query   apps/web
NestJS + Fastify（模块化单体，API 仅接单与事件流）             apps/api
BullMQ + FFmpeg CLI（异步生成、Animatic 合成与导出）          apps/worker
PostgreSQL 16/17 + Drizzle ORM；Redis 7                      packages/db
S3 协议 BlobStore：CN 用 OSS/TOS，Global 用 Cloudflare R2     packages/adapters-region
4 个区域端口：VendorAdapterRegistry / CompliancePipeline /
              ContentLabeler / PaymentProvider
```

- **共享代码、隔离数据**：CN Cell 与 Global Cell 的数据库、缓存、对象存储与账号完全隔离（Shared-Nothing）。
- **业务层零区域分支**：区域差异收敛在 4 个端口实现中；路由严格 fail-closed，CN 请求绝不静默降级至海外模型。
- **合规内置**：同步输入预检 + 异步输出复审 + 导出显式/隐式 AI 生成标识（GB 45438-2025）；海外预留 C2PA / EU AI Act Art. 50 / GDPR / MoR。

---

## 当前进展

已完成 **M1（全链路闭环）**、**M2（角色圣经、导演预设、镜头内联编辑、Ken Burns Animatic 导出与 Worker 终态退款兜底）** 与 **M3（批量调度与取消退款、账号三角色鉴权、算力余额流水、9:16 竖屏动态画幅导出、`rev` 历史版本与 `shot_cast` 持久化）**，23 张租户+区域隔离表与全链路端到端测试（PostgreSQL 16 + Redis 7 + FFmpeg）已通过验证，正在收口基础加固并推进 **M4 / 下一阶段扩展**。

---

## 本地开发与验证

依赖：Node.js >= 24.12.0, npm 11.x、Docker（PostgreSQL 16 + Redis 7）、FFmpeg。

```powershell
# 启动本地数据库与 Redis
docker compose -f deploy/docker-compose.yml up -d

# 安装依赖并运行全仓门禁
npm.cmd install
npm.cmd run typecheck
npm.cmd run build
npm.cmd run test
```

更多环境配置与启动方式见 [`docs/engineering/03-LOCAL-DEV-AND-DEPLOYMENT.md`](docs/engineering/03-LOCAL-DEV-AND-DEPLOYMENT.md)。
