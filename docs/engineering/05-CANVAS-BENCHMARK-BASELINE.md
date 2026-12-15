# 05 · Pro Canvas 性能基准与优化对比报告（F07 / F26 / F27 / F28）

| 项 | 内容 |
|---|---|
| 文档编号 | `ENG-05` |
| 关联里程碑 | 阶段 ①（F07 基线）→ 阶段 ③（F26 视口虚拟化/LOD/O(1) 索引、F27 300 节点展示、F28 2,500 节点含分组压测） |
| 对照模式 | `unoptimized_baseline`（F07 优化前） vs `optimized`（Stage ③ `onlyRenderVisibleElements` + 3 档离散缩放 LOD + `React.memo` + O(1) 状态订阅 + 视觉分组） |
| 夹具与采样入口 | [canvas-bench-fixture.ts](../../apps/web/src/canvas-bench-fixture.ts)、[canvas-benchmark.tsx](../../apps/web/src/canvas-benchmark.tsx) |
| 最后更新 | 2026-12-15 |

---

## 1. 固定夹具与操作轨迹

为保证后续优化前后在同构条件下横向对比，所有采样均使用确定性夹具与固定轨迹：

- **确定性夹具种子**：`f07-baseline-v1`（由 `generateCanvasBenchFixture(nodeCount)` 生成，经 `apps/web/test/canvas-bench-fixture.test.ts` 校验确定性与 `detectCycle === false`）。
- **节点与边构成**：每 4 个节点组成 1 镜（`prose` 分镜文案 + `visual` 关键首帧 + `frame` 动态精渲 + `sound` 对白人声），每镜含 4 条由 `binding` 派生的边；其中 `visual` 与 `frame` 节点各挂载 1 张 160×90 确定性内联 SVG 缩略图（占总节点数 50%），所有媒体与文案均为合成数据，无真实用户内容或外部网络请求。
- **固定 4 段操作轨迹**：
  1. **平移（Pan）**：`zoom = 0.65`，连续 36 帧按固定椭圆叠加线性位移轨迹调用 `setViewport`；
  2. **缩放（Zoom）**：连续 30 帧在 `0.25x → 1.40x → 0.25x` 往返缩放；
  3. **选中与拖拽（Select & Drag）**：固定单节点连续 20 步选中+位移，测每次事件到双 `requestAnimationFrame`（double-rAF）渲染提交耗时；
  4. **批量状态更新（Batch Status Update）**：6 轮 × 每轮 30 节点轮转 `queued → rendering → ready` 并递增 `rev`，测提交耗时与是否引发 `NodeCard` 重挂载。

### 复现步骤

```powershell
# 1. 构建生产包（避免 dev HMR 干扰）
npm.cmd run build

# 2. 启动本地生产静态预览
Set-Location apps/web
node ../../node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port 4173 --strictPort
```

在**前台活跃浏览器窗口**分别打开以下地址并点击「运行固定轨迹基准」（支持 `mode=optimized` 与 `mode=unoptimized_baseline` 同种子切换对照）：

- `http://127.0.0.1:4173/?bench=canvas&nodes=300&mode=optimized`（300 节点 / 75 镜 / 300 边 / 150 媒体节点 / 17 视觉分组）
- `http://127.0.0.1:4173/?bench=canvas&nodes=1000&mode=optimized`（1,000 节点 / 250 镜 / 1,000 边 / 500 媒体节点）
- `http://127.0.0.1:4173/?bench=canvas&nodes=2500&mode=optimized`（2,500 节点 / 625 镜 / 2,500 边 / 1,250 媒体节点 / 125 视觉分组）
- 优化前对照追加 `&mode=unoptimized_baseline`

---

## 2. 优化前实测基线数据（2026-12-14）

- **测试环境（脱敏）**：Windows 11 x64，Node.js `v24.15.0`，Vite 7.3.8 生产构建包，受控自动化 Chromium 152 WebView（窗口上报视口 `1280×800`，`devicePixelRatio = 1.5`，控制台报错 0）。
- **重要观测（rAF 节流说明）**：本次自动化 WebView 采样处于非前台聚焦标签页状态，Chromium 触发了约 `1 Hz`（`p50FrameMs ≈ 1,000 ms`）的后台 `requestAnimationFrame` 节流底噪；因此下表中的 `FPS` 与低负载 `P50` 受后台节流影响，**不作为无节流前台 FPS 达标判定**，仅作后台自动化对照基线。与节流无关的**挂载量、初始挂载耗时、内存增长及远超 1s 底噪的 1,000/2,500 节点长帧卡顿（4–15 秒）**均真实反映了当前未优化架构的主线程与 DOM 瓶颈。

| 指标 | 300 节点（75 镜） | 1,000 节点（250 镜） | 2,500 节点（625 镜） | POC-02 目标阈值 |
|---|---:|---:|---:|---:|
| 挂载 `.react-flow__node` 数 | 300 | 1,000 | 2,500 | 仅视口内渲染（待优化） |
| 挂载 `.react-flow__edge` 数 | 300 | 1,000 | 2,500 | 仅视口内渲染（待优化） |
| 画布内总 DOM 元素数 | 4,703 | 15,613 | 38,992 | 随视口常数量级 |
| 媒体缩略图节点数 | 150 | 500 | 1,250 | 离屏卸载/分级加载 |
| 首次挂载耗时 (`initialMountMs`) | 837.5 ms | 6,603.1 ms | 5,003.0 ms | < 1,000 ms（建议） |
| 卡片累计渲染次数 (`cardRenderCountTotal`) | 1,100 | 3,200 | 7,700 | 仅变更节点局部重绘 |
| 状态更新是否卸载重挂载 | `false` (300→300) | `false` (1000→1000) | `false` (2500→2500) | `false` |
| 平移 P95 / Max 帧耗时 | 2,000.1 / 2,016.9 ms | 4,050.0 / 4,066.5 ms | 11,133.2 / 15,433.1 ms | ≤ 22.2 ms（≥ 45 FPS） |
| 缩放 P95 / Max 帧耗时 | 1,016.7 / 1,016.9 ms | 4,033.2 / 4,050.0 ms | 6,050.0 / 6,050.1 ms | ≤ 22.2 ms（≥ 45 FPS） |
| 选中/拖拽 P95 / Max 延迟 | 3,114.6 / 3,117.0 ms | 5,099.2 / 5,486.7 ms | 7,751.8 / 12,251.6 ms | < 100 ms |
| 批量状态更新 P95（30 节点/轮） | 3,203.1 ms | 2,344.6 ms | 12,746.4 ms | < 100 ms（建议） |
| JS Heap 峰值 (`peakUsedMB`) | 42.40 MB | 63.04 MB | 111.88 MB | < 1,536 MB（1.5 GB） |

---

## 3. 瓶颈定位与后续优化清单（供 F26 / F27 / F28 对照）

1. **全量 DOM 挂载导致 2,500 节点下总元素达 38,992**：当前默认关闭视口裁剪，全部 2,500 个节点与 2,500 条 SVG 边同时参与浏览器样式计算、布局与合成，平移和缩放长帧高达 6–15 秒。
   - **优化方向（F26）**：启用 `onlyRenderVisibleElements`，配合按缩放档位切换的 LOD（低缩放隐藏正文/缩略图仅渲染色块骨架，中高缩放按需挂载媒体）。
2. **全数组 `setNodes(prev => prev.map(...))` 引发无差别卡片重渲染**：单次批量更新仅修改 30 个节点，但 2,500 节点场景下累计卡片渲染次数达到 7,700 次；此外实际 `ProCanvas` 的 `NodeCard` 当前在选择器内执行 `state.nodes.find(...)` 线性扫描。
   - **优化方向（F26）**：`NodeCard` 统一包裹 `React.memo`，工作台状态增加 `nodesById` 字典索引实现 $O(1)$ 细粒度订阅，确保单节点状态更新仅重绘目标卡片。
3. **前台桌面浏览器复跑要求**：在自动化非聚焦 WebView 中受 Chromium 后台 `1 Hz` rAF 节流影响（`rafThrottledSuspected: true`），需在同一物理机**前台聚焦桌面 Chrome 窗口**确认 `rafThrottledSuspected === false` 后记录最终 ≥45 FPS 终审值。

---

## 4. 阶段 ③ 优化后对照实测（F26 / F27 / F28，2026-12-15）

### 4.1 落地优化项（与生产 `ProCanvas` 同源架构）

1. **视口虚拟化（`onlyRenderVisibleElements` + 确定性节点宽高）**：React Flow 直接按已知尺寸做空间裁剪，仅挂载当前视口内可见节点与边，消除离屏节点 DOM 压力。
2. **三档离散缩放 LOD（`zoomToLodTier`）**：订阅离散档位而非连续缩放浮点值（`micro < 0.40` 仅渲染色块胶囊并卸载缩略图与正文；`compact 0.40–0.70` 隐藏缩略图与正文；`detail >= 0.70` 渲染完整卡片与懒加载缩略图）。
3. **$O(1)$ 状态分片与 `React.memo`**：节点动态状态外置至 `nodesById` 字典，批量状态更新与 SSE 进度仅重绘受影响卡片，避免全数组 `setNodes` 重建。
4. **含分组压测夹具（F28）**：在同一种子 `f07-baseline-v1` 上叠加确定性 `canvas_group` 视觉分组（300 节点含 17 组，2,500 节点含 125 组）。

### 4.2 优化前（F07）vs 优化后（F27 / F28）同环境对照数据

> **测试环境**：与 §2 相同（Windows 11 x64，Vite 7.3.8 生产构建包，Chromium 152 自动化 WebView `1280×800` / `dpr=1.5`，0 控制台报错，0 异常网络请求）。**注**：本轮自动化 WebView 仍触发了约 `1 Hz` 后台 rAF 节流（`environmentNotes.rafThrottledSuspected === true`，单帧底噪约 `1,000 ms`、双帧底噪约 `2,000 ms`），因此下表 `FPS` 不代表前台桌面浏览器实测帧率；但**DOM 挂载规模、首屏挂载耗时、长帧卡顿消除幅度、批量更新主线程耗时与 JS 堆峰值**均为不受节流干扰的真实架构收益。

| 指标 | 300 节点 优化前 | 300 节点 优化后（+17组） | 2,500 节点 优化前 | 2,500 节点 优化后（+125组） | 2,500 节点变化幅度 |
|---|---:|---:|---:|---:|---:|
| 挂载 `.react-flow__node` 数 | 300 | **19** | 2,500 | **19** | **-99.2%（常数量级）** |
| 挂载 `.react-flow__edge` 数 | 300 | **16** | 2,500 | **16** | **-99.4%（常数量级）** |
| 画布内总 DOM 元素数 | 4,703 | **290** | 38,992 | **290** | **-99.3%（缩减 134×）** |
| 首次挂载耗时 (`initialMountMs`) | 837.5 ms | **95.7 ms** | 5,003.0 ms | **506.4 ms** | **-89.9%（提速 9.9×）** |
| 平移 Max 帧耗时（含 1s 后台底噪） | 2,016.9 ms | 2,033.2 ms | 15,433.1 ms | **1,016.9 ms**（贴底噪） | **主线程阻塞消除（-93.4%）** |
| 缩放 P95 帧耗时（含 1s 后台底噪） | 1,016.7 ms | 1,017.0 ms | 6,050.0 ms | **1,016.8 ms**（贴底噪） | **主线程阻塞消除（-83.2%）** |
| 选中/拖拽 P95（含 2s 双帧底噪） | 3,114.6 ms | 2,033.7 ms | 7,751.8 ms | **2,033.3 ms**（贴底噪） | **-73.8%（消除长任务）** |
| 批量更新 P50 / P95（30 节点/轮） | — / 3,203.1 ms | 2,015.9 / 2,033.4 ms | — / 12,746.4 ms | **33.4 ms** / 1,199.6 ms | **主线程提交降至 33ms 级** |
| JS Heap 峰值 (`peakUsedMB`) | 42.40 MB | 57.29 MB | 111.88 MB | **45.18 MB** | **-59.6%（远低于 1,536 MB 阈值）** |

### 4.3 未验证边界与前台终验说明

- 上表数据已证实 2,500 节点（含 125 分组）的 DOM 挂载量（`290` 元素）、首屏挂载（`506.4 ms`）与内存峰值（`45.18 MB`）达到 O(视口) 常数规模且彻底消除了原 6–15 秒主线程长帧阻塞。
- 因内置自动化 WebView 存在 1 Hz 后台 rAF 节流（`rafThrottledSuspected: true`），**无节流前台 ≥45 FPS 终审指标**须在物理机前台聚焦桌面 Chrome 中打开 `http://127.0.0.1:4173/?bench=canvas&nodes=2500&mode=optimized` 执行一次点击采样，确认 `environmentNotes.rafThrottledSuspected === false` 且 `passedTargets` 全部为 `true`。
