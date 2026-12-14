# ai-drama-studio · 仓库工作规范

## 1. 适用范围与文档优先级

本文件随项目版本生效，不依赖个人目录或特定客户端。跨工作树执行时确认目标基线和适用规则，涉及本次工作的规则差异须先核实。草案与排期不自动授权开发。

先按 §2 定位任务，依次查 `docs/03`、`docs/02` 的相关章节。文档冲突按以下顺序裁决，完整路径见 §6。

`docs/03` 契约与命名 → `docs/02` 架构与 ADR → `docs/04` 范围、验收与合规 → `docs/01` 产品与商业 → `README.md` 导航。

契约与实现不符时标明差异。设计以已评审文档为准，现状以代码和实测为准。修订规范须先改文档并评审，再改代码。字段或枚举查无定义时先问，勿自创。

## 2. 按改动选择入口

| 任务 | 先核对 | 实现位置 |
|---|---|---|
| 契约与表结构 | `docs/03` §3.1–3.4、3.11–3.12 | `packages/contracts` 共享 Zod 契约，`packages/db` 管迁移与仓储 |
| 分镜、画布、参数 | `docs/03` §3.5–3.7、`docs/02` §2.5 | `apps/web` 展示，`packages/domain` 无框架和 I/O |
| 执行、计费与合规 | `docs/03` §3.8–3.11、`docs/02` §2.3、2.6 | `apps/api` 接单，`apps/worker` 执行，`packages/adapters-engine` 和 `packages/adapters-region` 负责适配 |

命名或契约变更先更新 `docs/03`，评审后全仓核对引用并附契约测试。枚举只可评审后追加，重命名须迁移并升版。表结构变更同步[数据库规范](docs/engineering/01-DATABASE-SCHEMA-AND-INVARIANTS.md)，区域端口变更同步 `docs/02` ADR。范围变更先修订 `docs/04`。

## 3. 保持领域语义

- API 用 `camelCase`，数据库用 `snake_case`，枚举用 `lower_snake_case`，TS 类型用 `PascalCase`。业务 ID 用 26 位 ULID，内容寻址用 SHA-256，供应商任务号原样透传。
- 节点产物版本只用 `rev`，过期只用 `dirty`，锁定用 `pinned`。依赖只写 `binding`，`edge` 仅派生，禁止写入或落库。
- 区分渲染 `kind`、执行 `intent`、引擎引用 `engineRef` 和媒体类型 `mediaKind`。保留 8 种 `kind`，Phase 1 画布只渲染 `visual`、`prose`、`sound`、`frame`。`script` 归分镜表，`cut` 归导出页。
- 参数仅用受限 `CanonicalParams` 和共用 `CanonicalParamForm`，控件见 `docs/03` §3.6。禁止逐引擎复制表单或引入重型表单库。

## 4. 架构与执行边界

- 读写租户数据时校验租户、区域和资源归属。隔离条件不能替代鉴权，业务层不得根据区域切换实现。
- CN 与 Global 的数据库、缓存、存储、账号完全隔离。区域差异只经 `VendorAdapterRegistry`、`CompliancePipeline`、`ContentLabeler`、`PaymentProvider`。业务层不读区域配置、不按区域分支。CN 缺能力即报错，禁止跨区降级。
- Plan 单向投影到 Stage，保留历史产物。反向只许回写 `shot.outputs` 的 `keyframeNodeId`、`videoNodeId`、`audioNodeId`。
- 按 `docs/03` §3.10.1 在提交前同步预检，拒绝则不创建任务。生成、转码等长任务只走 BullMQ 与 Worker，进度走 SSE。产物异步自动复审，通过后方可导出，CN 导出需显式和隐式标识。Phase 1 不建人工复审后台。
- 报价后在同一事务内冻结并创建任务，再结算或退款。请求、执行、账本分别用 `clientToken`、`node_task.idem_key`、`ledger_entry.idem_key` 防重。`points` 只用整数，`currency` 按 ISO-4217，内部 `cost_micros` 用 BIGINT 且不对外公开。禁用浮点计费。

## 5. 洁净室与提交规范

- 文档、代码、注释、测试与提交信息不得包含外部预研材料、竞品提示词或字段名、外部样本与路径、内部主机地址、真实 IP 或凭据。`.env` 不入库。外部参考只保留自主工程决策。提示词模板、参数 Schema、审核规则和角色圣经结构在仓内自主设计并评审。
- 只改授权文件，扩大范围须先确认。保护他人改动与并行工作区。新增或升级依赖须任务明确要求且通过评审。
- 按 Conventional Commits 分开提交 `docs`、`feat`、`fix`、`refactor`、`test`、`chore`。禁止 `git reset --hard` 等破坏性操作。未经明确授权不得推送。

## 6. 本地验证与合并条件

### 6.1 确认验证对象

在目标工作树内用 PowerShell 定位仓库根。不要照抄工程文档中的固定主仓路径。先核对下列输出，若与任务不符，停止在该目录执行。存在未提交改动时记录实际差异范围，不能只用 HEAD 代表验证对象。

```powershell
$root = git rev-parse --show-toplevel
if ($LASTEXITCODE -ne 0 -or -not $root) { throw "无法定位目标工作树" }
Set-Location -LiteralPath $root -ErrorAction Stop
Get-Location
git status --short --branch
if ($LASTEXITCODE -ne 0) { throw "无法获取工作树状态" }
git rev-parse HEAD
if ($LASTEXITCODE -ne 0) { throw "无法获取基线提交" }
```

### 6.2 文档及差异检查

文档变更核对引用并运行下列检查。禁用词按 `docs/03` §3.2 逐项核对，以下扫描覆盖版本和过期状态的常见错误写法，仅该节规则说明可命中。

```powershell
Get-Item README.md, AGENTS.md, docs/01-PRODUCT-CHARTER.md, `
  docs/02-ARCHITECTURE-CN-FIRST.md, docs/03-DOMAIN-AND-CONTRACTS.md, `
  docs/04-MVP-ROADMAP-AND-COMPLIANCE.md -ErrorAction Stop
$docs = @(Get-ChildItem -File *.md) + @(Get-ChildItem docs -Recurse -File -Filter *.md)
$utf8 = [Text.UTF8Encoding]::new($false, $true)
foreach ($file in $docs) {
  try { $s = $utf8.GetString([IO.File]::ReadAllBytes($file.FullName)) } catch { throw $file.FullName }
  if ($s.Contains([char]0xFFFD)) { throw $file.FullName }
}
Select-String -LiteralPath $docs.FullName -Encoding UTF8 -Pattern 'is_?stale|(?:current|content)_?rev'
git diff --check
if ($LASTEXITCODE -ne 0) { throw "工作区差异检查失败" }
git diff --cached --check
if ($LASTEXITCODE -ne 0) { throw "暂存区差异检查失败" }
```

### 6.3 代码与提交前检查

代码变更先做针对性验证。新增模块及每次提交前按[测试与合并规范](docs/engineering/04-TESTING-AND-CI-GATES.md) §3.1 在目标工作树根逐项执行以下命令并记录退出码。测试前确认数据库和 Redis 的实际连接目标及默认值均指向已隔离的测试环境。无法确认时暂停相关测试，标明缺失条件，继续其他安全检查。未通过必跑项不得宣称达到提交条件。

```powershell
npm.cmd run typecheck
$typecheckExit = $LASTEXITCODE
npm.cmd run test
$testExit = $LASTEXITCODE
npm.cmd run build
$buildExit = $LASTEXITCODE
if ($typecheckExit -ne 0 -or $testExit -ne 0 -or $buildExit -ne 0) {
  throw "提交前检查失败，typecheck=$typecheckExit test=$testExit build=$buildExit"
}
```

### 6.4 合并与交付

- 依测试与合并规范 §4 核对全部合并条件，发布前另查 §5。根脚本成功不能代替 CI、架构检查或真实集成证明。未取得流水线结果时标明未核实。
- 契约、DDL、权限、租户、计费幂等、FFmpeg 或外部调用变更须独立审查，合并前解决全部 P0/P1。符合要求且覆盖最终变更的同一次独立审查可满足多处要求。自检、只读纪律检查和任务完成通知不能代替审查结论。
- 依据实际输出报告验证对象、命令、退出码、覆盖范围、失败、跳过与未验证原因。区分模拟、处理函数直调、真实队列、数据库及外部服务调用。未配置测试脚本的模块不得记为已测。提交号须经 Git 核实。
