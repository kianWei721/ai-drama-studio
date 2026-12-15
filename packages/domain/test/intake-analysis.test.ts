import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateAnalysisBenchmark, mergeAnalysisWithDecisions, normalizeEntityKey, verifyScriptAnalysis,
} from '../src/index.ts';

const SAMPLE_SCRIPT = [
  '暴雨夜里，值夜邮差陈默在旧站台灯下拆开一封无署名急件。',
  '信中要求他在午夜十二点前把铜钥匙交到渡口钟楼，否则妹妹将被带走。',
  '站台巡警老周拦住去路，称渡口早已封锁，陈默只得借货运列车翻越围栏。',
  '钟楼顶层齿轮轰鸣，陈默在雨幕中推开铁门，却发现约见者竟是失踪三年的师父。',
].join('\n');

test('F09/F11/G11 精确引文校验、局部无效引文强制降级与整次拒收门禁', () => {
  const validRaw = {
    structure: [
      {
        key: 'opening',
        summary: '暴雨夜站台拆开无署名急件引入悬念',
        evidenceStatus: 'supported',
        citations: [{ quote: '值夜邮差陈默在旧站台灯下拆开一封无署名急件' }],
      },
      {
        key: 'conflict',
        summary: '巡警阻拦与时间倒计时形成冲突（附一条编造引文测试局部降级）',
        evidenceStatus: 'supported',
        citations: [{ quote: '这是一段原文里根本不存在的编造台词' }],
      },
    ],
    characters: [
      {
        name: '陈默',
        aliases: ['邮差'],
        description: '值夜邮差',
        citations: [{ quote: '值夜邮差陈默' }],
      },
    ],
    places: [
      {
        name: '旧站台',
        description: '雨夜车站',
        citations: [{ quote: '旧站台灯下' }],
      },
    ],
    rubric: [
      {
        dimension: 'opening_conflict',
        rating: 'clear',
        rationale: '开篇即抛出倒计时威胁',
        constraints: ['雨夜反光与暗部噪点'],
        uncertainties: [],
        citations: [{ quote: '午夜十二点前把铜钥匙交到渡口钟楼，否则妹妹将被带走' }],
      },
      {
        dimension: 'budget_risk',
        rating: 'clear',
        rationale: '高空齿轮特效成本高（缺失有效引文测试强制降级）',
        constraints: ['钟楼顶层夜景'],
        uncertainties: [],
        citations: [{ quote: '预算超过五百万的航拍长镜头' }],
      },
    ],
  };

  const checked = verifyScriptAnalysis(validRaw, SAMPLE_SCRIPT, 2);
  assert.equal(checked.status, 'succeeded');
  assert.ok(checked.result);
  assert.equal(checked.validationSummary.schemaValid, true);
  assert.equal(checked.validationSummary.rejectedCitations, 2);
  assert.equal(checked.validationSummary.downgradedClaims, 2);

  // opening 保留 supported 且服务端精确回填了 UTF-16 偏移
  const opening = checked.result.structure.find((s) => s.key === 'opening')!;
  assert.equal(opening.evidenceStatus, 'supported');
  assert.equal(opening.citations.length, 1);
  const openingCite = opening.citations[0]!;
  assert.equal(openingCite.sourceRev, 2);
  assert.equal(SAMPLE_SCRIPT.slice(openingCite.startOffset, openingCite.endOffset), openingCite.quote);

  // conflict 因引用无效被强制降级为 missing_evidence，不留无效引文
  const conflict = checked.result.structure.find((s) => s.key === 'conflict')!;
  assert.equal(conflict.evidenceStatus, 'missing_evidence');
  assert.equal(conflict.downgradedFrom, 'supported');
  assert.equal(conflict.invalidCitationDetected, true);
  assert.equal(conflict.citations.length, 0);

  // 未返回的维度自动按 missing_evidence 补齐（5 结构项 + 4 量表项）
  assert.equal(checked.result.structure.length, 5);
  assert.equal(checked.result.rubric.length, 4);
  const budgetRisk = checked.result.rubric.find((r) => r.dimension === 'budget_risk')!;
  assert.equal(budgetRisk.rating, 'missing_evidence');
  assert.equal(budgetRisk.downgradedFrom, 'clear');
  assert.equal(budgetRisk.citations.length, 0);

  // 混合有效 + 无效引文：清除无效引用并强制将该结论降级为 missing_evidence（决策 2）
  const mixedInvalid = verifyScriptAnalysis({
    structure: [
      {
        key: 'opening',
        summary: '仅有真实引文的开篇保留 supported',
        evidenceStatus: 'supported',
        citations: [{ quote: '值夜邮差陈默在旧站台灯下拆开一封无署名急件' }],
      },
      {
        key: 'goal',
        summary: '含 1 条真实引文 + 1 条编造引文必须强制降级',
        evidenceStatus: 'supported',
        citations: [
          { quote: '把铜钥匙交到渡口钟楼' },
          { quote: '这是一句混入的假台词' },
        ],
      },
    ],
    characters: [],
    places: [],
    rubric: [
      {
        dimension: 'opening_conflict',
        rating: 'clear',
        rationale: '混合有效+无效引文也必须强制降级',
        constraints: [],
        uncertainties: [],
        citations: [
          { quote: '否则妹妹将被带走' },
          { quote: '编造的冲突句' },
        ],
      },
    ],
  }, SAMPLE_SCRIPT, 2);
  assert.equal(mixedInvalid.status, 'succeeded');
  const mixedGoal = mixedInvalid.result!.structure.find((s) => s.key === 'goal')!;
  assert.equal(mixedGoal.evidenceStatus, 'missing_evidence');
  assert.equal(mixedGoal.downgradedFrom, 'supported');
  assert.equal(mixedGoal.invalidCitationDetected, true);
  assert.equal(mixedGoal.citations.length, 1);
  const mixedRubric = mixedInvalid.result!.rubric.find((r) => r.dimension === 'opening_conflict')!;
  assert.equal(mixedRubric.rating, 'missing_evidence');
  assert.equal(mixedRubric.downgradedFrom, 'clear');
  assert.equal(mixedRubric.invalidCitationDetected, true);

  // 全部引用均编造且无有效确定结论 → 整次拦截 rejected_citation
  const allFake = verifyScriptAnalysis({
    structure: [{
      key: 'opening',
      summary: '编造开篇',
      evidenceStatus: 'supported',
      citations: [{ quote: '不存在的句子甲' }],
    }],
    characters: [],
    places: [],
    rubric: [{
      dimension: 'opening_conflict',
      rating: 'clear',
      rationale: '编造冲突',
      constraints: [],
      uncertainties: [],
      citations: [{ quote: '不存在的句子乙' }],
    }],
  }, SAMPLE_SCRIPT, 2);
  assert.equal(allFake.status, 'rejected_citation');
  assert.equal(allFake.result, null);

  // 结构非法（含未声明的爆款概率字段）→ rejected_schema
  const badSchema = verifyScriptAnalysis({
    structure: [],
    rubric: [{ dimension: 'opening_conflict', rating: 'clear', rationale: 'x', viralScore: 99 }],
  }, SAMPLE_SCRIPT, 2);
  assert.equal(badSchema.status, 'rejected_schema');
  assert.equal(badSchema.result, null);
});

test('F10/F11/F13 人工复核叠加、实体合并、重跑不覆盖与源文升 rev 自动 dirty', () => {
  const analysisOutcome = verifyScriptAnalysis({
    structure: [{
      key: 'opening',
      summary: 'AI 初版开篇',
      evidenceStatus: 'supported',
      citations: [{ quote: '值夜邮差陈默在旧站台灯下拆开一封无署名急件' }],
    }],
    characters: [
      { name: '陈默', aliases: [], description: '邮差', citations: [{ quote: '陈默' }] },
      { name: '阿默', aliases: [], description: '疑似同名别名', citations: [] },
      { name: '误报路人', aliases: [], description: '误提取实体', citations: [] },
    ],
    places: [
      { name: '旧站台', description: '雨夜车站', citations: [{ quote: '旧站台' }] },
    ],
    rubric: [{
      dimension: 'opening_conflict',
      rating: 'clear',
      rationale: 'AI 认为明确',
      constraints: [],
      uncertainties: [],
      citations: [{ quote: '否则妹妹将被带走' }],
    }],
  }, SAMPLE_SCRIPT, 1);
  assert.equal(analysisOutcome.status, 'succeeded');

  const decisions = [
    {
      id: 'dec-1',
      targetKind: 'structure_item' as const,
      targetKey: 'opening',
      decision: 'edit' as const,
      sourceAnalysisId: 'an-1',
      sourceRev: 1,
      originalSnapshotJson: { summary: 'AI 初版开篇' },
      overridePayloadJson: { summary: '人工精修开篇：雨夜急件引爆营救倒计时' },
      reason: '更贴合分镜开场节奏',
      decidedBy: 'user-1',
      createdAt: '2026-12-14T10:00:00.000Z',
    },
    {
      id: 'dec-2',
      targetKind: 'character' as const,
      targetKey: normalizeEntityKey('陈默'),
      decision: 'edit' as const,
      sourceAnalysisId: 'an-1',
      sourceRev: 1,
      originalSnapshotJson: null,
      overridePayloadJson: {
        name: '陈默',
        aliases: ['夜班邮差'],
        mergedFromKeys: [normalizeEntityKey('阿默')],
        description: '主角，值夜邮差',
      },
      reason: '合并同名别名',
      decidedBy: 'user-1',
      createdAt: '2026-12-14T10:01:00.000Z',
    },
    {
      id: 'dec-3',
      targetKind: 'character' as const,
      targetKey: normalizeEntityKey('误报路人'),
      decision: 'reject' as const,
      sourceAnalysisId: 'an-1',
      sourceRev: 1,
      originalSnapshotJson: null,
      overridePayloadJson: null,
      reason: '原文并无此角色',
      decidedBy: 'user-1',
      createdAt: '2026-12-14T10:02:00.000Z',
    },
    {
      id: 'dec-4',
      targetKind: 'character' as const,
      targetKey: 'manual_shifu',
      decision: 'accept' as const,
      sourceAnalysisId: null,
      sourceRev: 1,
      originalSnapshotJson: null,
      overridePayloadJson: { name: '师父', description: '失踪三年的神秘约见者' },
      reason: '补充遗漏关键人物',
      decidedBy: 'user-1',
      createdAt: '2026-12-14T10:03:00.000Z',
    },
  ];

  // 源文升到 rev=2 时，旧分析（sourceRev=1）与旧决策均自动 dirty=true，且人工修改/合并/新增全部保留
  const merged = mergeAnalysisWithDecisions(
    { sourceRev: 1, result: analysisOutcome.result },
    decisions,
    2,
  );
  assert.equal(merged.dirty, true);
  const opening = merged.structure.find((s) => s.key === 'opening')!;
  assert.equal(opening.summary, '人工精修开篇：雨夜急件引爆营救倒计时');
  assert.equal(opening.originalSummary, 'AI 初版开篇');
  assert.equal(opening.reviewDecision, 'edit');
  assert.equal(opening.reviewDirty, true);

  // 被合并的「阿默」已吸收进「陈默」别名中且不再单列；「误报路人」被排除；手工「师父」保留
  assert.deepEqual(merged.effectiveCharacters.map((c) => c.name), ['陈默', '师父']);
  const chenmo = merged.effectiveCharacters.find((c) => c.name === '陈默')!;
  assert.ok(chenmo.aliases.includes('阿默'));
  assert.ok(chenmo.aliases.includes('夜班邮差'));
});

test('F16 离线评测聚合保留原始失败并强制校验已展示确定结论引文 100% 有效', () => {
  const sampleA = {
    sampleId: 's1',
    sourceText: SAMPLE_SCRIPT,
    expectedCharacters: ['陈默', '老周'],
    expectedPlaces: ['旧站台'],
  };
  const sampleInvalid = {
    sampleId: 's_bad',
    sourceText: SAMPLE_SCRIPT,
    expectInvalidSchema: true,
    expectedCharacters: [],
    expectedPlaces: [],
  };

  const goodOutcome = verifyScriptAnalysis({
    structure: [{
      key: 'opening',
      summary: '开篇',
      evidenceStatus: 'supported',
      citations: [{ quote: '值夜邮差陈默在旧站台灯下拆开一封无署名急件' }],
    }],
    characters: [{ name: '陈默', aliases: [], description: '主角', citations: [{ quote: '陈默' }] }],
    places: [{ name: '旧站台', description: '站台', citations: [{ quote: '旧站台' }] }],
    rubric: [
      {
        dimension: 'opening_conflict',
        rating: 'clear',
        rationale: '明确',
        constraints: [],
        uncertainties: [],
        citations: [{ quote: '否则妹妹将被带走' }],
      },
      {
        dimension: 'budget_risk',
        rating: 'clear',
        rationale: '含假引用应降级',
        constraints: [],
        uncertainties: [],
        citations: [{ quote: '原文不存在的预算句' }],
      },
    ],
  }, SAMPLE_SCRIPT, 1);

  const badOutcome = verifyScriptAnalysis({ broken: true }, SAMPLE_SCRIPT, 1);

  const report = evaluateAnalysisBenchmark(
    [sampleA, sampleInvalid],
    [
      { sampleId: 's1', runIndex: 0, latencyMs: 120, outcome: goodOutcome },
      { sampleId: 's1', runIndex: 1, latencyMs: 150, outcome: goodOutcome },
      { sampleId: 's_bad', runIndex: 0, latencyMs: 40, outcome: badOutcome },
    ],
  );

  assert.equal(report.totalRuns, 3);
  assert.equal(report.invalidSchemaInterceptRate, 1);
  // 原始假引文不剔除计入 rawCitationValidRate < 1，但已展示确定结论引文有效率必须为 100%
  assert.ok(report.rawCitationValidRate < 1);
  assert.equal(report.displayedCertainCitationValidRate, 1);
  assert.equal(report.entityMetrics.characterRecall, 0.5);
  assert.equal(report.entityMetrics.missedCharacters[0]?.names[0], '老周');
  assert.equal(report.entityMetrics.placeRecall, 1);
  assert.equal(report.repeatRunConsistencyRate, 1);
});
