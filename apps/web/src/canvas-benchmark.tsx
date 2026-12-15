import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import {
  Background, Controls, Handle, Position, ReactFlow, ReactFlowProvider,
  useNodesState, useReactFlow, useStore,
} from '@xyflow/react';
import type { Edge, Node, NodeProps } from '@xyflow/react';
import type { CanvasGroup } from '@ai-drama-studio/contracts';
import {
  clampBenchNodeCount, generateCanvasBenchFixture,
  type BenchFlowNodeData, type BenchNodeStatus, type BenchRendererKind,
} from './canvas-bench-fixture.ts';
import { zoomToLodTier } from './canvas-editor-logic.ts';
import { SHOT_STATUS_LABELS } from './studio-store.ts';

export type BenchMode = 'unoptimized_baseline' | 'optimized';

type BenchNodeType = BenchRendererKind | 'groupFrame';
type BenchFlowNode = Node<BenchFlowNodeData | { group: CanvasGroup }, BenchNodeType>;

interface BenchDynamicState {
  byId: Record<string, BenchFlowNodeData>;
  seedAll: (items: readonly BenchFlowNodeData[]) => void;
  patchBatch: (ids: ReadonlySet<string>, status: BenchNodeStatus) => void;
}

const useBenchNodeStore = create<BenchDynamicState>()((set) => ({
  byId: {},
  seedAll: (items) => {
    const byId: Record<string, BenchFlowNodeData> = {};
    for (const item of items) byId[item.nodeId] = item;
    set({ byId });
  },
  patchBatch: (ids, status) => set((state) => {
    const next = { ...state.byId };
    for (const id of ids) {
      const cur = next[id];
      if (!cur) continue;
      next[id] = { ...cur, status, rev: cur.rev + (status === 'ready' ? 1 : 0) };
    }
    return { byId: next };
  }),
}));

interface MemoryWithHeap extends Performance {
  memory?: {
    usedJSHeapSize: number;
    totalJSHeapSize: number;
    jsHeapSizeLimit: number;
  };
}

export interface CanvasBenchmarkReport {
  schemaVersion: 'f07-canvas-bench/v1';
  mode: BenchMode;
  seed: string;
  requestedNodeCount: number;
  nodeCount: number;
  shotCount: number;
  edgeCount: number;
  mediaNodeCount: number;
  groupCount: number;
  viewport: { width: number; height: number };
  devicePixelRatio: number;
  userAgent: string;
  initialMountMs: number;
  domStats: {
    reactFlowNodesMounted: number;
    reactFlowEdgesMounted: number;
    totalDomElements: number;
    cardMountCountBeforeUpdates: number;
    cardMountCountAfterUpdates: number;
    cardRenderCountTotal: number;
    remountedOnStatusUpdate: boolean;
  };
  pan: {
    frames: number;
    avgFps: number;
    p50FrameMs: number;
    p95FrameMs: number;
    maxFrameMs: number;
    dropRatioBelow45Fps: number;
  };
  zoom: {
    frames: number;
    avgFps: number;
    p50FrameMs: number;
    p95FrameMs: number;
    maxFrameMs: number;
    dropRatioBelow45Fps: number;
  };
  interaction: {
    samples: number;
    p50LatencyMs: number;
    p95LatencyMs: number;
    maxLatencyMs: number;
  };
  batchStatusUpdate: {
    rounds: number;
    nodesPerRound: number;
    p50CommitMs: number;
    p95CommitMs: number;
    maxCommitMs: number;
  };
  memory: {
    supported: boolean;
    beforeUsedMB: number | null;
    afterUsedMB: number | null;
    peakUsedMB: number | null;
  };
  thresholds: {
    targetMinFps: 45;
    targetMaxInteractionMs: 100;
    targetMaxMemoryMB: 1536;
  };
  environmentNotes: {
    visibilityState: DocumentVisibilityState;
    rafThrottledSuspected: boolean;
  };
  passedTargets: {
    panFps: boolean;
    zoomFps: boolean;
    interactionLatency: boolean;
    memory: boolean | null;
  };
  recordedAt: string;
}

declare global {
  interface Window {
    __STUDIO_CANVAS_BENCH__?: {
      run: () => Promise<CanvasBenchmarkReport>;
      getLastReport: () => CanvasBenchmarkReport | null;
    };
  }
}

const benchCounters = {
  mounts: 0,
  renders: 0,
};

function percentile(values: readonly number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

function summarizeFrames(frameDeltas: readonly number[]) {
  const valid = frameDeltas.filter((d) => Number.isFinite(d) && d > 0);
  const totalMs = valid.reduce((sum, d) => sum + d, 0);
  const avgFps = totalMs > 0 ? Number(((valid.length * 1_000) / totalMs).toFixed(2)) : 0;
  const dropped = valid.filter((d) => d > 1_000 / 45).length;
  return {
    frames: valid.length,
    avgFps,
    p50FrameMs: percentile(valid, 50),
    p95FrameMs: percentile(valid, 95),
    maxFrameMs: valid.length ? Number(Math.max(...valid).toFixed(2)) : 0,
    dropRatioBelow45Fps: valid.length ? Number((dropped / valid.length).toFixed(4)) : 0,
  };
}

function readHeapMB(): number | null {
  const mem = (performance as MemoryWithHeap).memory;
  if (!mem || !Number.isFinite(mem.usedJSHeapSize)) return null;
  return Number((mem.usedJSHeapSize / (1024 * 1024)).toFixed(2));
}

function nextFrame(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame((ts) => resolve(ts)));
}

async function waitDoubleFrame(): Promise<void> {
  await nextFrame();
  await nextFrame();
}

function BaselineBenchNodeCard({ data, selected }: NodeProps<BenchFlowNode>) {
  benchCounters.renders += 1;
  useEffect(() => {
    benchCounters.mounts += 1;
  }, []);
  const item = data as BenchFlowNodeData;

  return (
    <article className={`flow-card flow-${item.kind} bench-flow-card${selected ? ' flow-selected' : ''}`}>
      <Handle type="target" position={Position.Left} />
      <div className="node-topline">
        <span className="node-kind">{item.kind}</span>
        <span className={`node-run node-run-${item.status}`}>{SHOT_STATUS_LABELS[item.status]}</span>
      </div>
      <strong>{item.title}</strong>
      {item.thumbnailUrl && (
        <img className="bench-thumb" src={item.thumbnailUrl} alt={item.title} width={160} height={90} decoding="async" />
      )}
      <p>{item.excerpt}</p>
      <div className="node-badges">
        <span className="badge">v{item.rev}</span>
        {item.dirty && <span className="badge badge-dirty">过期</span>}
        {item.pinned && <span className="badge badge-pinned">已锁定</span>}
      </div>
      <Handle type="source" position={Position.Right} />
    </article>
  );
}

const benchLodSelector = (state: { transform: [number, number, number] }) => zoomToLodTier(state.transform[2]);

const OptimizedBenchNodeCard = memo(function OptimizedBenchNodeCard({ id, selected }: NodeProps<BenchFlowNode>) {
  const item = useBenchNodeStore((state) => state.byId[id]);
  const lod = useStore(benchLodSelector);
  benchCounters.renders += 1;
  useEffect(() => {
    benchCounters.mounts += 1;
  }, []);

  if (!item) return null;
  if (lod === 'micro') {
    return (
      <div className={`flow-micro flow-${item.kind}${selected ? ' flow-selected' : ''}`}>
        <Handle type="target" position={Position.Left} className="flow-handle-micro" />
        <i className={`micro-dot node-run-${item.status}`} aria-hidden="true" />
        <span className="micro-title">{item.title}</span>
        <Handle type="source" position={Position.Right} className="flow-handle-micro" />
      </div>
    );
  }
  return (
    <article className={`flow-card flow-${item.kind} bench-flow-card${selected ? ' flow-selected' : ''}`}>
      <Handle type="target" position={Position.Left} />
      <div className="node-topline">
        <span className="node-kind">{item.kind}</span>
        <span className={`node-run node-run-${item.status}`}>{SHOT_STATUS_LABELS[item.status]}</span>
      </div>
      <strong>{item.title}</strong>
      {lod === 'detail' && item.thumbnailUrl && (
        <img className="bench-thumb" src={item.thumbnailUrl} alt={item.title} width={160} height={90} loading="lazy" decoding="async" />
      )}
      {lod === 'detail' && <p>{item.excerpt}</p>}
      <div className="node-badges">
        <span className="badge">v{item.rev}</span>
        {item.dirty && <span className="badge badge-dirty">过期</span>}
        {item.pinned && <span className="badge badge-pinned">已锁定</span>}
      </div>
      <Handle type="source" position={Position.Right} />
    </article>
  );
});

const BenchGroupFrame = memo(function BenchGroupFrame({ data }: NodeProps<BenchFlowNode>) {
  const { group } = data as { group: CanvasGroup };
  return (
    <div
      className={`canvas-group-frame canvas-group-${group.color}`}
      style={{ width: group.width, height: group.height }}
    >
      <div className="canvas-group-header">
        <strong>{group.title}</strong>
      </div>
    </div>
  );
});

function VisualBaselineNode(props: NodeProps<BenchFlowNode>) { return <BaselineBenchNodeCard {...props} />; }
function ProseBaselineNode(props: NodeProps<BenchFlowNode>) { return <BaselineBenchNodeCard {...props} />; }
function SoundBaselineNode(props: NodeProps<BenchFlowNode>) { return <BaselineBenchNodeCard {...props} />; }
function FrameBaselineNode(props: NodeProps<BenchFlowNode>) { return <BaselineBenchNodeCard {...props} />; }

const baselineNodeTypes = {
  visual: VisualBaselineNode,
  prose: ProseBaselineNode,
  sound: SoundBaselineNode,
  frame: FrameBaselineNode,
  groupFrame: BenchGroupFrame,
};

const VisualOptNode = memo((props: NodeProps<BenchFlowNode>) => <OptimizedBenchNodeCard {...props} />);
const ProseOptNode = memo((props: NodeProps<BenchFlowNode>) => <OptimizedBenchNodeCard {...props} />);
const SoundOptNode = memo((props: NodeProps<BenchFlowNode>) => <OptimizedBenchNodeCard {...props} />);
const FrameOptNode = memo((props: NodeProps<BenchFlowNode>) => <OptimizedBenchNodeCard {...props} />);

const optimizedNodeTypes = {
  visual: VisualOptNode,
  prose: ProseOptNode,
  sound: SoundOptNode,
  frame: FrameOptNode,
  groupFrame: BenchGroupFrame,
};

function BenchInner({ initialNodeCount, initialMode }: { initialNodeCount: number; initialMode: BenchMode }) {
  const [nodeCount, setNodeCount] = useState(initialNodeCount);
  const [mode, setMode] = useState<BenchMode>(initialMode);
  const fixture = useMemo(() => {
    benchCounters.mounts = 0;
    benchCounters.renders = 0;
    return generateCanvasBenchFixture(nodeCount);
  }, [nodeCount, mode]);

  useEffect(() => {
    if (mode === 'optimized') {
      useBenchNodeStore.getState().seedAll(fixture.nodes.map((n) => n.data));
    }
  }, [fixture, mode]);

  const initialNodes = useMemo<BenchFlowNode[]>(() => {
    if (mode === 'optimized') {
      const groupNodes: BenchFlowNode[] = fixture.groups.map((group) => ({
        id: `group:${group.id}`,
        type: 'groupFrame',
        position: { x: group.posX, y: group.posY },
        width: group.width,
        height: group.height,
        zIndex: -1,
        selectable: false,
        draggable: false,
        data: { group },
      }));
      const cardNodes: BenchFlowNode[] = fixture.nodes.map((item) => ({
        id: item.id,
        type: item.type,
        position: item.position,
        width: 210,
        height: 186,
        data: item.data,
      }));
      return [...groupNodes, ...cardNodes];
    }
    return fixture.nodes.map((item) => ({ ...item, data: { ...item.data } }));
  }, [fixture, mode]);

  const edges = useMemo<Edge[]>(() => fixture.edges.map((edge) => ({ ...edge })), [fixture]);
  const [nodes, setNodes, onNodesChange] = useNodesState<BenchFlowNode>(initialNodes);
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<CanvasBenchmarkReport | null>(null);
  const [statusText, setStatusText] = useState('就绪：点击按钮运行固定轨迹采样');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mountStartRef = useRef(performance.now());
  const mountDurationRef = useRef(0);
  const lastReportRef = useRef<CanvasBenchmarkReport | null>(null);
  const runningRef = useRef(false);
  const { setViewport } = useReactFlow();

  useEffect(() => {
    mountStartRef.current = performance.now();
    if (mode === 'optimized') {
      useBenchNodeStore.getState().seedAll(fixture.nodes.map((n) => n.data));
    }
    setNodes(initialNodes);
    let live = true;
    void waitDoubleFrame().then(() => {
      if (live) mountDurationRef.current = Number((performance.now() - mountStartRef.current).toFixed(2));
    });
    return () => { live = false; };
  }, [initialNodes, fixture, mode, setNodes]);

  const runBenchmark = useCallback(async (): Promise<CanvasBenchmarkReport> => {
    if (runningRef.current) {
      throw new Error('基准采样正在运行中');
    }
    runningRef.current = true;
    setRunning(true);
    setStatusText('正在准备视口与采集基线…');
    try {
      await setViewport({ x: 40, y: 40, zoom: 0.65 }, { duration: 0 });
      await waitDoubleFrame();

      const beforeUsedMB = readHeapMB();
      let peakUsedMB = beforeUsedMB;
      const samplePeak = () => {
        const current = readHeapMB();
        if (current !== null && (peakUsedMB === null || current > peakUsedMB)) {
          peakUsedMB = current;
        }
      };

      const rootEl = containerRef.current;

      // 1) 固定轨迹平移（36 帧）
      setStatusText('1/4 平移采样中（36 帧）…');
      const panDeltas: number[] = [];
      let prevTs = await nextFrame();
      for (let step = 0; step < 36; step += 1) {
        const angle = (step / 36) * Math.PI * 2;
        await setViewport({
          x: -240 + Math.cos(angle) * 280 - step * 10,
          y: -140 + Math.sin(angle) * 180 - step * 6,
          zoom: 0.65,
        }, { duration: 0 });
        const now = await nextFrame();
        panDeltas.push(now - prevTs);
        prevTs = now;
        if (step % 6 === 0) samplePeak();
      }

      // 2) 固定轨迹缩放（30 帧，跨 0.25 ~ 1.40 触发全部 3 档 LOD）
      setStatusText('2/4 缩放采样中（30 帧）…');
      const zoomDeltas: number[] = [];
      prevTs = await nextFrame();
      for (let step = 0; step < 30; step += 1) {
        const ratio = step < 15 ? step / 15 : (30 - step) / 15;
        const zoom = 0.25 + ratio * 1.15;
        await setViewport({ x: -160, y: -120, zoom }, { duration: 0 });
        const now = await nextFrame();
        zoomDeltas.push(now - prevTs);
        prevTs = now;
        if (step % 6 === 0) samplePeak();
      }

      // 3) 固定轨迹选中与拖拽（20 步）
      setStatusText('3/4 选中与拖拽响应采样中（20 步）…');
      await setViewport({ x: 40, y: 40, zoom: 0.8 }, { duration: 0 });
      await waitDoubleFrame();
      const targetId = fixture.nodes[0]?.id;
      const interactionLatencies: number[] = [];
      if (targetId) {
        for (let step = 0; step < 20; step += 1) {
          const started = performance.now();
          setNodes((prev) => prev.map((item) => (
            item.id === targetId
              ? {
                ...item,
                selected: true,
                position: { x: item.position.x + (step % 2 === 0 ? 18 : -18), y: item.position.y + 8 },
              }
              : item.selected ? { ...item, selected: false } : item
          )));
          await waitDoubleFrame();
          interactionLatencies.push(performance.now() - started);
        }
      }
      samplePeak();

      // 4) 固定轨迹批量状态更新（6 轮 × 30 节点）
      setStatusText('4/4 批量状态更新采样中（6 轮 × 30 节点）…');
      const cardMountCountBeforeUpdates = benchCounters.mounts;
      const cycleStatuses: readonly BenchNodeStatus[] = ['queued', 'rendering', 'ready'];
      const batchSize = Math.min(30, fixture.nodes.length);
      const batchCommits: number[] = [];
      for (let round = 0; round < 6; round += 1) {
        const nextStatus = cycleStatuses[round % cycleStatuses.length]!;
        const startIdx = (round * batchSize) % fixture.nodes.length;
        const batchIds = new Set<string>();
        for (let i = 0; i < batchSize; i += 1) {
          batchIds.add(fixture.nodes[(startIdx + i) % fixture.nodes.length]!.id);
        }
        const started = performance.now();
        if (mode === 'optimized') {
          useBenchNodeStore.getState().patchBatch(batchIds, nextStatus);
        } else {
          setNodes((prev) => prev.map((item) => {
            if (!batchIds.has(item.id)) return item;
            const d = item.data as BenchFlowNodeData;
            return { ...item, data: { ...d, status: nextStatus, rev: d.rev + (nextStatus === 'ready' ? 1 : 0) } };
          }));
        }
        await waitDoubleFrame();
        batchCommits.push(performance.now() - started);
        samplePeak();
      }

      const afterUsedMB = readHeapMB();
      const panSummary = summarizeFrames(panDeltas);
      const zoomSummary = summarizeFrames(zoomDeltas);
      const p95Interaction = percentile(interactionLatencies, 95);
      const domStats = {
        reactFlowNodesMounted: rootEl?.querySelectorAll('.react-flow__node').length ?? 0,
        reactFlowEdgesMounted: rootEl?.querySelectorAll('.react-flow__edge').length ?? 0,
        totalDomElements: rootEl?.querySelectorAll('*').length ?? 0,
        cardMountCountBeforeUpdates,
        cardMountCountAfterUpdates: benchCounters.mounts,
        cardRenderCountTotal: benchCounters.renders,
        remountedOnStatusUpdate: benchCounters.mounts > cardMountCountBeforeUpdates,
      };

      const nextReport: CanvasBenchmarkReport = {
        schemaVersion: 'f07-canvas-bench/v1',
        mode,
        seed: fixture.seed,
        requestedNodeCount: fixture.requestedNodeCount,
        nodeCount: fixture.nodeCount,
        shotCount: fixture.shotCount,
        edgeCount: fixture.edgeCount,
        mediaNodeCount: fixture.mediaNodeCount,
        groupCount: mode === 'optimized' ? fixture.groupCount : 0,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        devicePixelRatio: window.devicePixelRatio || 1,
        userAgent: navigator.userAgent,
        initialMountMs: mountDurationRef.current,
        domStats,
        pan: panSummary,
        zoom: zoomSummary,
        interaction: {
          samples: interactionLatencies.length,
          p50LatencyMs: percentile(interactionLatencies, 50),
          p95LatencyMs: p95Interaction,
          maxLatencyMs: interactionLatencies.length ? Number(Math.max(...interactionLatencies).toFixed(2)) : 0,
        },
        batchStatusUpdate: {
          rounds: batchCommits.length,
          nodesPerRound: batchSize,
          p50CommitMs: percentile(batchCommits, 50),
          p95CommitMs: percentile(batchCommits, 95),
          maxCommitMs: batchCommits.length ? Number(Math.max(...batchCommits).toFixed(2)) : 0,
        },
        memory: {
          supported: beforeUsedMB !== null || afterUsedMB !== null,
          beforeUsedMB,
          afterUsedMB,
          peakUsedMB,
        },
        thresholds: {
          targetMinFps: 45,
          targetMaxInteractionMs: 100,
          targetMaxMemoryMB: 1536,
        },
        environmentNotes: {
          visibilityState: document.visibilityState,
          rafThrottledSuspected: document.visibilityState !== 'visible'
            || panSummary.p50FrameMs >= 900
            || zoomSummary.p50FrameMs >= 900,
        },
        passedTargets: {
          panFps: panSummary.avgFps >= 45,
          zoomFps: zoomSummary.avgFps >= 45,
          interactionLatency: p95Interaction < 100,
          memory: peakUsedMB !== null ? peakUsedMB < 1536 : null,
        },
        recordedAt: new Date().toISOString(),
      };

      lastReportRef.current = nextReport;
      setReport(nextReport);
      setStatusText(`完成（${mode === 'optimized' ? '优化后' : '优化前'}）：DOM ${domStats.totalDomElements} · 交互 P95 ${p95Interaction} ms · 批更 P95 ${nextReport.batchStatusUpdate.p95CommitMs} ms`);
      return nextReport;
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  }, [fixture, mode, setNodes, setViewport]);

  useEffect(() => {
    window.__STUDIO_CANVAS_BENCH__ = {
      run: runBenchmark,
      getLastReport: () => lastReportRef.current,
    };
    return () => {
      delete window.__STUDIO_CANVAS_BENCH__;
    };
  }, [runBenchmark]);

  async function copyReport() {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      setStatusText('已复制基准 JSON 报告');
    } catch {
      setStatusText('剪贴板复制失败，请从下方结果框手动复制');
    }
  }

  return (
    <section className="bench-shell" aria-label="画布性能基准对比">
      <header className="bench-header">
        <div>
          <p className="eyebrow">F07 / F27 / F28 · Canvas Benchmark</p>
          <h1>Pro Canvas {mode === 'optimized' ? '优化后高性能压测（虚拟化 + LOD + 分组）' : '优化前基线'}</h1>
          <p className="form-status">
            种子 `{fixture.seed}` · {fixture.nodeCount} 节点（{fixture.mediaNodeCount} 媒体节点{mode === 'optimized' ? ` · ${fixture.groupCount} 分组` : ''}）· {fixture.edgeCount} 派生边 · {statusText}
          </p>
        </div>
        <div className="bench-controls">
          <label>模式
            <select
              value={mode}
              disabled={running}
              onChange={(event) => {
                setReport(null);
                setMode(event.target.value as BenchMode);
              }}
            >
              <option value="optimized">优化后（视口虚拟化 + 3档LOD + O(1)状态）</option>
              <option value="unoptimized_baseline">优化前基线（F07）</option>
            </select>
          </label>
          <label>规模
            <select
              value={nodeCount}
              disabled={running}
              onChange={(event) => {
                setReport(null);
                setNodeCount(clampBenchNodeCount(Number(event.target.value)));
              }}
            >
              <option value={300}>300 节点（75 镜 · F27 展示基线）</option>
              <option value={1000}>1,000 节点（250 镜 · 中规模）</option>
              <option value={2500}>2,500 节点（625 镜 · F28 POC-02 目标）</option>
            </select>
          </label>
          <button className="primary" type="button" disabled={running} onClick={() => void runBenchmark()}>
            {running ? '采样运行中…' : '运行固定轨迹基准'}
          </button>
          {report && (
            <button className="ghost" type="button" onClick={() => void copyReport()}>复制 JSON</button>
          )}
          <a className="ghost" href="/">返回工作台</a>
        </div>
      </header>

      <div className="bench-stage" ref={containerRef}>
        <ReactFlow
          key={`${mode}-${nodeCount}`}
          nodes={nodes}
          edges={edges}
          nodeTypes={mode === 'optimized' ? optimizedNodeTypes : baselineNodeTypes}
          onNodesChange={onNodesChange}
          onlyRenderVisibleElements={mode === 'optimized'}
          nodesConnectable={false}
          deleteKeyCode={null}
          minZoom={0.1}
          maxZoom={2}
          aria-label="画布性能压测画布"
        >
          <Controls showInteractive={false} />
          <Background gap={18} color="#cac5b9" />
        </ReactFlow>
      </div>

      {report && (
        <section className="bench-report" aria-label="基准采样结果">
          <h2>{report.mode === 'optimized' ? '优化后' : '优化前'}采样结果（{report.nodeCount} 节点 / {report.edgeCount} 边 / {report.groupCount} 分组）</h2>
          <div className="bench-metrics">
            <div><span>平移 FPS</span><strong>{report.pan.avgFps}</strong><small>P95 {report.pan.p95FrameMs} ms</small></div>
            <div><span>缩放 FPS</span><strong>{report.zoom.avgFps}</strong><small>P95 {report.zoom.p95FrameMs} ms</small></div>
            <div><span>选中/拖拽 P95</span><strong>{report.interaction.p95LatencyMs} ms</strong><small>P50 {report.interaction.p50LatencyMs} ms</small></div>
            <div><span>批量更新 P95</span><strong>{report.batchStatusUpdate.p95CommitMs} ms</strong><small>30 节点/批</small></div>
            <div><span>DOM 挂载</span><strong>{report.domStats.reactFlowNodesMounted} / {report.domStats.reactFlowEdgesMounted}</strong><small>总元素 {report.domStats.totalDomElements}</small></div>
            <div><span>JS 堆峰值</span><strong>{report.memory.peakUsedMB !== null ? `${report.memory.peakUsedMB} MB` : '浏览器未暴露'}</strong><small>初始挂载 {report.initialMountMs} ms</small></div>
          </div>
          <pre data-testid="bench-report-json">{JSON.stringify(report, null, 2)}</pre>
        </section>
      )}
    </section>
  );
}

export function CanvasBenchmark({
  initialNodeCount,
  initialMode = 'optimized',
}: {
  initialNodeCount: number;
  initialMode?: BenchMode;
}) {
  return (
    <ReactFlowProvider>
      <BenchInner initialNodeCount={clampBenchNodeCount(initialNodeCount)} initialMode={initialMode} />
    </ReactFlowProvider>
  );
}
