import assert from 'node:assert/strict';
import { evaluateAnalysisBenchmark, verifyScriptAnalysis } from '@ai-drama-studio/domain';
import { mockAnalyzeScript } from '@ai-drama-studio/worker';

const ORIGINAL_SAMPLES = [
  {
    sampleId: 'orig-01-ferry-rain',
    title: '暴雨夜渡口急件',
    category: 'complete',
    sourceText: [
      '人物：陈默、老周',
      '场景：旧站台、渡口、钟楼',
      '暴雨夜里，值夜邮差陈默在旧站台灯下拆开一封无署名急件。',
      '信中要求他在午夜十二点前把铜钥匙交到渡口钟楼，否则妹妹将被带走。',
      '巡警老周拦住去路，称渡口早已封锁，陈默只得借货运列车翻越围栏。',
      '钟楼顶层齿轮轰鸣，陈默推开铁门，却发现约见者竟是失踪三年的师父。',
    ].join('\n'),
    expectedCharacters: ['陈默', '老周'],
    expectedPlaces: ['旧站台', '渡口', '钟楼'],
    repeats: 2,
  },
  {
    sampleId: 'orig-02-office-audit',
    title: '凌晨档案馆对账',
    category: 'complete',
    sourceText: [
      '人物：林砚、程经理',
      '场景：档案馆、走廊',
      '凌晨一点，审计员林砚在档案馆调取最后一份封存合同，决定在早会前查清虚增账目。',
      '程经理带保安堵住走廊出口，威胁林砚交出硬盘否则立刻停职。',
      '两人对峙之际，打印机突然自动吐出备份回执，原来财务实习生早已远程同步证据。',
    ].join('\n'),
    expectedCharacters: ['林砚', '程经理'],
    expectedPlaces: ['档案馆', '走廊'],
    repeats: 2,
  },
  {
    sampleId: 'orig-03-alley-lantern',
    title: '雨巷灯笼铺',
    category: 'complete',
    sourceText: [
      '人物：沈舟、阿青',
      '场景：雨巷、码头',
      '深秋雨巷里，修灯匠沈舟必须赶在潮水涨满码头前修好失传的走马灯。',
      '商行管事阿青拒绝交付最后一块灯骨，百般阻挠施工。',
      '沈舟翻出旧契约，却意外发现阿青正是当年灯坊失火后流落的故人。',
    ].join('\n'),
    expectedCharacters: ['沈舟', '阿青'],
    expectedPlaces: ['雨巷', '码头'],
    repeats: 2,
  },
  {
    sampleId: 'orig-04-lab-countdown',
    title: '停电前十分钟',
    category: 'complete',
    sourceText: [
      '人物：许言、周博士',
      '场景：实验室、天台',
      '暴雨引发全区跳闸，研究员许言必须在备用电源耗尽前把低温样本送往天台交接点。',
      '周博士坚持封锁实验室以防样本污染，双方在气密门前激烈争执。',
      '警报突然转为绿灯，原来隔壁机组已提前完成并网切换。',
    ].join('\n'),
    expectedCharacters: ['许言', '周博士'],
    expectedPlaces: ['实验室', '天台'],
    repeats: 2,
  },
  {
    sampleId: 'orig-05-train-parcel',
    title: '末班地铁失物',
    category: 'complete',
    sourceText: [
      '人物：苏明、老陈',
      '场景：地铁站、车站',
      '末班车进站时，记者苏明在地铁站捡到一只反锁的胶片盒，打算追查盒主身份。',
      '站务老陈拦下苏明要求立即上交失物招领处，否则拒绝放行出站。',
      '打开外层封条后，苏明却发现胶片盒里夹着自己十年前寄出的明信片。',
    ].join('\n'),
    expectedCharacters: ['苏明', '老陈'],
    expectedPlaces: ['地铁站', '车站'],
    repeats: 2,
  },
  {
    sampleId: 'orig-06-clinic-reconcile',
    title: '雨夜急诊室',
    category: 'complete',
    sourceText: [
      '人物：陆川、叶医生',
      '场景：医院、诊所',
      '大雨夜里，外卖员陆川背着发高烧的老人冲进社区诊所，要求立刻转诊医院。',
      '值班叶医生指出转运车被积水阻断，情势陷入倒计时危机。',
      '陆川正准备冒雨背人出门，却发现窗外消防应急车已亮灯停在诊所门口。',
    ].join('\n'),
    expectedCharacters: ['陆川', '叶医生'],
    expectedPlaces: ['医院', '诊所'],
    repeats: 2,
  },
  {
    sampleId: 'sparse-01-bookstore',
    title: '清晨书店随笔',
    category: 'sparse_evidence',
    sourceText: '清晨微风吹过安静的书店，阳光落在木质书架和热茶杯上，窗外行人缓缓走过。',
    expectedCharacters: [],
    expectedPlaces: ['书店'],
    repeats: 1,
  },
  {
    sampleId: 'sparse-02-cafe-noon',
    title: '午后咖啡馆',
    category: 'sparse_evidence',
    sourceText: '午后咖啡馆放着轻柔爵士乐，玻璃窗上映着缓慢移动的云影。',
    expectedCharacters: [],
    expectedPlaces: ['咖啡馆'],
    repeats: 1,
  },
  {
    sampleId: 'sparse-03-attic-dust',
    title: '旧阁楼光影',
    category: 'sparse_evidence',
    sourceText: '老宅阁楼里浮尘在斜阳中飘荡，角落堆着泛黄的旧画册和木箱。',
    expectedCharacters: [],
    expectedPlaces: ['阁楼'],
    repeats: 1,
  },
  {
    sampleId: 'fault-01-invalid-schema',
    title: '故障注入：非法字段与结构错误',
    category: 'fault_injection',
    expectInvalidSchema: true,
    sourceText: '雨夜站台里陈默拿起旧信封，准备出发前往渡口钟楼。',
    expectedCharacters: [],
    expectedPlaces: [],
    repeats: 1,
    injectedRaw: {
      structure: [],
      rubric: [{ dimension: 'opening_conflict', rating: 'clear', rationale: '违规预测', viralProbability: 0.88 }],
    },
  },
  {
    sampleId: 'fault-02-mixed-citation',
    title: '故障注入：混合有效与编造引文触发局部强制降级',
    category: 'fault_injection',
    sourceText: '暴雨夜里邮差陈默在旧站台拆开急件，要求午夜前赶到渡口钟楼。',
    expectedCharacters: ['陈默'],
    expectedPlaces: ['旧站台'],
    repeats: 1,
    injectedRaw: {
      structure: [
        {
          key: 'opening',
          summary: '有效引文开篇',
          evidenceStatus: 'supported',
          citations: [{ quote: '暴雨夜里邮差陈默在旧站台拆开急件' }],
        },
        {
          key: 'conflict',
          summary: '含混入编造引文的冲突项（必须强制降级）',
          evidenceStatus: 'supported',
          citations: [
            { quote: '要求午夜前赶到渡口钟楼' },
            { quote: '原文中完全不存在的编造冲突台词' },
          ],
        },
      ],
      characters: [{ name: '陈默', aliases: [], description: '邮差', citations: [{ quote: '邮差陈默' }] }],
      places: [{ name: '旧站台', description: '雨夜站台', citations: [{ quote: '旧站台' }] }],
      rubric: [
        {
          dimension: 'opening_conflict',
          rating: 'clear',
          rationale: '开篇事件明确',
          constraints: ['雨夜反光'],
          uncertainties: [],
          citations: [{ quote: '暴雨夜里邮差陈默在旧站台拆开急件' }],
        },
        {
          dimension: 'budget_risk',
          rating: 'clear',
          rationale: '含编造预算引文必须降级',
          constraints: [],
          uncertainties: [],
          citations: [{ quote: '预算需两千万元实景爆破' }],
        },
      ],
    },
  },
  {
    sampleId: 'fault-03-all-fake-citations',
    title: '故障注入：全编造引文整次拒收',
    category: 'fault_injection',
    sourceText: '清晨渡口薄雾未散，船工收拾完缆绳准备开船。',
    expectedCharacters: [],
    expectedPlaces: [],
    repeats: 1,
    injectedRaw: {
      structure: [{
        key: 'opening',
        summary: '编造开篇',
        evidenceStatus: 'supported',
        citations: [{ quote: '这是完全编造的假句子一' }],
      }],
      characters: [],
      places: [],
      rubric: [{
        dimension: 'opening_conflict',
        rating: 'clear',
        rationale: '编造冲突',
        constraints: [],
        uncertainties: [],
        citations: [{ quote: '这是完全编造的假句子二' }],
      }],
    },
  },
];

function main() {
  const runRecords = [];
  const sampleOutcomes = [];

  for (const sample of ORIGINAL_SAMPLES) {
    for (let runIndex = 0; runIndex < sample.repeats; runIndex += 1) {
      const started = performance.now();
      let outcome;
      if ('injectedRaw' in sample && sample.injectedRaw !== undefined) {
        outcome = verifyScriptAnalysis(sample.injectedRaw, sample.sourceText, 1);
      } else {
        const mockRes = mockAnalyzeScript({
          scope: { tenantId: 'eval-tenant', region: 'cn' },
          engineRef: { engineId: 'cn.zhipu.glm-5-3-flash' },
          templateVersion: 'intake_analysis.v1',
          systemPrompt: 'eval',
          userPrompt: `<SCRIPT_SOURCE>\n${sample.sourceText}\n</SCRIPT_SOURCE>`,
        });
        outcome = verifyScriptAnalysis(JSON.parse(mockRes.rawText), sample.sourceText, 1);
      }
      const latencyMs = Number((performance.now() - started).toFixed(2));
      runRecords.push({ sampleId: sample.sampleId, runIndex, latencyMs, outcome });
      if (runIndex === 0) {
        sampleOutcomes.push({
          sampleId: sample.sampleId,
          category: sample.category,
          status: outcome.status,
          validCitations: outcome.validationSummary.validCitations,
          rejectedCitations: outcome.validationSummary.rejectedCitations,
          downgradedClaims: outcome.validationSummary.downgradedClaims,
          latencyMs,
        });
      }
    }
  }

  const report = evaluateAnalysisBenchmark(ORIGINAL_SAMPLES, runRecords);

  // F16 / G11 强制门禁断言：非法结构 100% 拦截，已展示确定结论引文有效率 100%，故障注入精准命中
  assert.equal(report.invalidSchemaInterceptRate, 1, '非法结构必须 100% 拦截');
  assert.equal(report.displayedCertainCitationValidRate, 1, '已展示确定结论引文有效率必须为 100% (G11)');
  assert.equal(report.repeatRunConsistencyRate, 1, '离线确定性重复运行评级一致率必须为 100%');
  const mixed = sampleOutcomes.find((s) => s.sampleId === 'fault-02-mixed-citation');
  assert.equal(mixed?.status, 'succeeded');
  assert.equal(mixed?.downgradedClaims, 2);
  const allFake = sampleOutcomes.find((s) => s.sampleId === 'fault-03-all-fake-citations');
  assert.equal(allFake?.status, 'rejected_citation');

  console.log(JSON.stringify({
    schemaVersion: 'f16-intake-eval/v1',
    mode: 'offline_deterministic_mock_plus_fault_injection',
    sampleCount: ORIGINAL_SAMPLES.length,
    totalRuns: report.totalRuns,
    rawFailuresRetained: true,
    gates: {
      invalidSchemaIntercept100Pct: report.invalidSchemaInterceptRate === 1,
      displayedCertainCitation100Pct: report.displayedCertainCitationValidRate === 1,
      faultMixedDowngradeTriggered: mixed?.downgradedClaims === 2,
      faultAllFakeRejected: allFake?.status === 'rejected_citation',
    },
    metrics: report,
    perSampleFirstRun: sampleOutcomes,
    recordedAt: new Date().toISOString(),
  }, null, 2));
}

main();
