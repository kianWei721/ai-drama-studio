# ai-drama-studio

**分镜即画布、先预演后精渲的双模 AI 漫剧 / 短片工作台。**

一套剧本，双层驾驶舱：Story Studio 分镜工坊负责快速出片，Pro Canvas 专业画布负责按镜锁版与局部精渲。国内首发（CN Cell），海外作为第二阶段（Global Cell）独立展开；产物可导出到专业后期软件，不被平台锁死。

---

## 三大差异化卖点

1. **一套剧本，双层驾驶舱**：Story Studio（Plan）→ Pro Canvas（Stage）单向展开；反向只回写产物指针，改剧本不丢已生成产物。
2. **先动态分镜预演，再按镜锁定精渲**：低价图 + TTS + 静态运镜先拍板节奏；再凭 `rev` + `pinned` 局部精渲；提交前强制算力报价（预演档 / 精渲档、单人 / 双人同框 / 群像分档）。
3. **不锁死云端**：一键导出 FCPXML 工程包 + 按镜号分层素材 + 独立人声 + SRT，进剪映 / CapCut / Premiere / DaVinci 终剪；角色圣经跨引擎可迁移。

## 权威文档

| 文档 | 内容 |
|---|---|
| [`docs/01-PRODUCT-CHARTER.md`](docs/01-PRODUCT-CHARTER.md) | 产品立项书：定位、用户画像、三大卖点、双层驾驶舱交互流、定价与 60 秒成片成本模型框架 |
| [`docs/02-ARCHITECTURE-CN-FIRST.md`](docs/02-ARCHITECTURE-CN-FIRST.md) | 国内首发双区 Cell 架构、技术栈 ADR 与推翻条件、Plan→Stage 单向投影边界、5 大架构陷阱防呆 |
| [`docs/03-DOMAIN-AND-CONTRACTS.md`](docs/03-DOMAIN-AND-CONTRACTS.md) | 命名权威、实体与表边界、`kind × intent` 矩阵、双账本与三层幂等、4 区域端口契约 |
| [`docs/04-MVP-ROADMAP-AND-COMPLIANCE.md`](docs/04-MVP-ROADMAP-AND-COMPLIANCE.md) | 阶段 0 验证门槛、Phase 1 CN MVP 范围与验收、Phase 2 出海路线、CN / Global 合规对照表 |
| [`AGENTS.md`](AGENTS.md) | 研发与 AI Agent 规范：目录、命名铁律、洁净室红线、本地验证命令 |

冲突处理：命名与契约以 `03` 为准；架构边界以 `02` 为准；范围与合规以 `04` 为准。

## 架构速览

```text
React 19 + Vite + @xyflow/react + Zustand + TanStack Query   apps/web
NestJS + Fastify（模块化单体，API 只接单）                    apps/api
BullMQ + FFmpeg CLI（生成、合成、转码）                       apps/worker
PostgreSQL 16/17 + Drizzle ORM；Redis/Valkey                 packages/db
S3 协议 BlobStore：CN 用 OSS/TOS，Global 用 Cloudflare R2     packages/adapters-region
4 个区域端口：VendorAdapterRegistry / CompliancePipeline /
              ContentLabeler / PaymentProvider
```

- **共享代码、隔离数据**：CN Cell 与 Global Cell 的数据库、缓存、对象存储、账号完全隔离（Shared-Nothing）。
- **业务层零区域分支**：区域差异只允许出现在区域端口实现中；CN 路由 fail-closed，禁止降级到海外模型。
- **合规内置**：同步输入预检 + 异步输出自动复审 + AI 生成标识（GB 45438-2025）；海外预留 C2PA / EU AI Act Art. 50 / GDPR / MoR。

## 仓库状态

当前为 **立项与架构文档基线（v0.1）**。代码目录 `apps/`、`packages/` 按 `docs/04` 的里程碑逐步落地；当前仓库只包含文档与仓库级配置。

## 本地验证（文档基线）

```powershell
# UTF-8 有效性
node -e "const fs=require('fs');const files=['README.md','AGENTS.md','docs/01-PRODUCT-CHARTER.md','docs/02-ARCHITECTURE-CN-FIRST.md','docs/03-DOMAIN-AND-CONTRACTS.md','docs/04-MVP-ROADMAP-AND-COMPLIANCE.md'];for(const f of files){new TextDecoder('utf-8',{fatal:true}).decode(fs.readFileSync(f));console.log('OK',f);}"
```

禁用词扫描命令与预期见 `AGENTS.md` §6 与 `docs/03` §3.2。

## 洁净室声明

本仓库的产品、领域与工程决策均为自主设计，不包含任何外部预研材料、竞品提示词、字段样本、外部路径或第三方接入凭证。详见 `AGENTS.md` 的洁净室红线。
