import assert from 'node:assert/strict';
import test from 'node:test';
import { detectCycle } from '@ai-drama-studio/domain';
import { clampBenchNodeCount, generateCanvasBenchFixture } from '../src/canvas-bench-fixture.ts';

test('F07 画布基准夹具确定性生成 300 与 2,500 节点混合媒体无环图', () => {
  const first = generateCanvasBenchFixture(300);
  const second = generateCanvasBenchFixture(300);
  assert.deepEqual(first.nodes, second.nodes);
  assert.deepEqual(first.edges, second.edges);
  assert.equal(first.nodeCount, 300);
  assert.equal(first.shotCount, 75);
  assert.equal(first.edgeCount, 300);
  assert.equal(first.mediaNodeCount, 150);
  assert.deepEqual(first.kindCounts, { visual: 75, prose: 75, sound: 75, frame: 75 });

  const nodeIds = new Set(first.nodes.map((node) => node.id));
  for (const edge of first.edges) {
    assert.ok(nodeIds.has(edge.source), `悬空源节点 ${edge.source}`);
    assert.ok(nodeIds.has(edge.target), `悬空目标节点 ${edge.target}`);
  }
  assert.equal(detectCycle(first.bindings), false);

  const maxGraph = generateCanvasBenchFixture(2_500);
  assert.equal(maxGraph.nodeCount, 2_500);
  assert.equal(maxGraph.shotCount, 625);
  assert.equal(maxGraph.edgeCount, 2_500);
  assert.equal(maxGraph.mediaNodeCount, 1_250);
  assert.equal(detectCycle(maxGraph.bindings), false);

  assert.equal(clampBenchNodeCount(0), 4);
  assert.equal(clampBenchNodeCount(9_999), 2_500);
  assert.equal(clampBenchNodeCount(Number.NaN), 300);
});
