import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  CN_LAUNCH_CAPABILITIES, MockVendorAdapter, createSeedream55Adapter, createZhipuAdapters,
} from '@ai-drama-studio/adapters-engine';
import type { GenerationRequest, TextAnalysisRequest, TextAnalysisResult, VendorAdapter } from '@ai-drama-studio/adapters-engine';
import { LocalFsBlobStore, createCnPorts, createGlobalPorts } from '@ai-drama-studio/adapters-region';
import { readRuntimeProfile } from '@ai-drama-studio/contracts';
import type { ExecutionScope, PublicEngineStatusItem, Shot, ShotBudget } from '@ai-drama-studio/contracts';
import { defaultVendorLimitsFor } from '@ai-drama-studio/domain';
import { createBlobReferenceResolver } from './reference-images.ts';

const runFile = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
export const DEFAULT_DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:15432/ai_drama_studio';
export const DEFAULT_REDIS_URL = 'redis://127.0.0.1:16379';
export const SPLIT_ENGINE = 'cn.zhipu.glm-5-3-flash';
export const KEYFRAME_ENGINE = 'cn.zhipu.cogview-3-flash';
export const MOTION_ENGINE = 'cn.zhipu.cogvideox-flash';
export const VOICE_ENGINE = 'cn.volc.tts-1-0';

export type RunWork = { scope: ExecutionScope; runId: string };
export type ExportWork = {
  scope: ExecutionScope; episodeId: string; exportId: string;
  mode: 'animatic' | 'render'; createdAt: string;
};
export type ExportDownloads = { mp4Url: string; fcpxmlUrl: string; srtUrl: string };

export function hashKey(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function runChannel(runId: string) {
  return 'studio:run:' + runId;
}

export function mockShots(story: string, budget?: ShotBudget): Pick<Shot,
  'title' | 'script' | 'storyboard' | 'dialogue' | 'shotSize' | 'shotAngle' | 'durationSeconds'>[] {
  const count = budget?.minShots ?? 1;
  const sentences = story.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu) ?? [story];
  const units = sentences.length >= count ? sentences : Array.from(story);
  return Array.from({ length: count }, (_, index) => {
    const start = Math.floor(index * units.length / count);
    const end = Math.floor((index + 1) * units.length / count);
    const scene = units.slice(start, Math.max(start + 1, end)).join('').trim() || story;
    const beat = index === 0 ? '建立场景' : index === count - 1 ? '收束动作' : '跟进动作';
    return {
      title: '镜头 ' + (index + 1) + ' · ' + beat, script: scene, storyboard: beat + '：' + scene,
      dialogue: '', shotSize: index === 0 ? 'wide' : 'medium', shotAngle: 'eye_level', durationSeconds: 4,
    };
  });
}

export async function mockMedia(mediaKind: 'image' | 'video' | 'audio', aspectRatio?: string) {
  if (mediaKind === 'audio') {
    // 离线生成 2 秒 440Hz AAC M4A（M4A ftyp 魔数被 detectBlobMediaType 识别为 audio/mp4）
    const { stdout } = await runFile('ffmpeg', [
      '-nostdin', '-v', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:a', 'aac', '-b:a', '64k',
      '-movflags', '+frag_keyframe+empty_moov',
      '-f', 'ipod', 'pipe:1',
    ], { encoding: 'buffer', windowsHide: true, timeout: 30_000 });
    return stdout;
  }
  const dimensions: Readonly<Record<string, string>> = {
    '1:1': '320x320', '4:3': '320x240', '3:4': '240x320', '16:9': '320x180', '9:16': '180x320',
  };
  const size = dimensions[aspectRatio ?? '16:9'] ?? '320x180';
  const format = mediaKind === 'image'
    ? ['-frames:v', '1', '-threads', '1', '-c:v', 'png', '-f', 'image2pipe']
    : ['-t', '5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+frag_keyframe+empty_moov', '-f', 'mp4'];
  const { stdout } = await runFile('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=teal:s=' + size + ':r=30', ...format, 'pipe:1',
  ], { encoding: 'buffer', windowsHide: true, timeout: 30_000 });
  return stdout;
}

export function mockAnalyzeScript(request: TextAnalysisRequest): TextAnalysisResult {
  const started = Date.now();
  // 支持阶段 ④ 受控画布 Agent 的离线确定性规划（零外网依赖、可复现验收）
  const agentStartTag = '<AGENT_PLAN_CONTEXT>';
  const agentEndTag = '</AGENT_PLAN_CONTEXT>';
  const agentStartIdx = request.userPrompt.indexOf(agentStartTag);
  const agentEndIdx = request.userPrompt.lastIndexOf(agentEndTag);
  if (agentStartIdx !== -1 && agentEndIdx > agentStartIdx) {
    const rawJson = request.userPrompt.slice(agentStartIdx + agentStartTag.length, agentEndIdx).trim();
    const ctx = JSON.parse(rawJson) as {
      instruction?: string;
      selectedNodeIds?: string[];
      includeExecution?: boolean;
      nodes?: { id: string; kind: string; intent: string; slotRole?: string | null; title: string; pinned: boolean }[];
      availableReferenceAssets?: { artifactId: string; label: string }[];
    };
    const instruction = ctx.instruction ?? '';
    const nodes = ctx.nodes ?? [];
    const visualNodes = nodes.filter((n) => n.kind === 'visual' && n.intent === 'produce');
    const selected = (ctx.selectedNodeIds ?? []).filter((id) => nodes.some((n) => n.id === id));
    const targetNodeIds = selected.length
      ? selected
      : (visualNodes.length ? visualNodes.map((n) => n.id) : nodes.map((n) => n.id)).slice(0, 20);
    const includeExecution = Boolean(ctx.includeExecution) || /并生成|同时生成|重新生成|执行生成|精渲/u.test(instruction);

    if (/参考|换图|替换图|参考输入|引用/u.test(instruction)) {
      const assets = ctx.availableReferenceAssets ?? [];
      const firstAsset = assets[0];
      const visualSource = nodes.find((n) => n.kind === 'visual' && n.slotRole !== 'motion' && !targetNodeIds.includes(n.id));
      const toolInput = firstAsset
        ? {
          targetNodeIds,
          referenceArtifactIds: [firstAsset.artifactId],
          includeExecution,
          reason: `根据指令「${instruction.slice(0, 80)}」批量替换参考图`,
        }
        : visualSource
          ? {
            targetNodeIds,
            replaceBindingSourceNodeId: visualSource.id,
            includeExecution,
            reason: `根据指令「${instruction.slice(0, 80)}」批量替换参考连线`,
          }
          : {
            targetNodeIds,
            referenceArtifactIds: [],
            includeExecution,
            reason: `根据指令「${instruction.slice(0, 80)}」清理参考输入`,
          };
      return {
        rawText: JSON.stringify({
          toolId: 'canvas.plan_replace_references',
          toolInput,
          rationale: '已识别批量替换参考输入意图，将自动跳过已锁定节点并生成变更预览。',
        }),
        engineId: request.engineRef.engineId,
        latencyMs: Math.max(1, Date.now() - started),
        usage: { promptTokens: null, completionTokens: null, totalTokens: null },
      };
    }

    const promptAppend = instruction.replace(/^(请|帮我|批量)?(更新|修改|补充|追加)?(提示词|prompt)[：:，,\s]*/iu, '').trim()
      || '电影级光影与细节增强';
    return {
      rawText: JSON.stringify({
        toolId: 'canvas.plan_update_prompts',
        toolInput: {
          targetNodeIds,
          promptAppend: promptAppend.slice(0, 300),
          includeExecution,
          reason: `根据指令「${instruction.slice(0, 80)}」批量补充提示词`,
        },
        rationale: '已识别批量调整提示词意图，将自动跳过已锁定节点并生成变更预览。',
      }),
      engineId: request.engineRef.engineId,
      latencyMs: Math.max(1, Date.now() - started),
      usage: { promptTokens: null, completionTokens: null, totalTokens: null },
    };
  }

  const startTag = '<SCRIPT_SOURCE>';
  const endTag = '</SCRIPT_SOURCE>';
  const startIdx = request.userPrompt.indexOf(startTag);
  const endIdx = request.userPrompt.lastIndexOf(endTag);
  const extracted = startIdx !== -1 && endIdx > startIdx
    ? request.userPrompt.slice(startIdx + startTag.length, endIdx).replace(/^\r?\n|\r?\n$/gu, '')
    : request.userPrompt;
  const rawSource = extracted.replace(/\r\n?/gu, '\n');
  const sentences = (rawSource.match(/[^。！？!?\n]+[。！？!?]?/gu) ?? [])
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);

  const firstSentence = sentences[0] ?? '';
  const goalSentence = sentences.find((s) => /要求|必须|寻找|想要|打算|决定|追查|救出|交给|赶到|守住|逃离|证明/u.test(s));
  const conflictSentence = sentences.find((s) => /拦|阻|威胁|否则|冲突|拒绝|追捕|封锁|对峙|争执|背叛|危机|倒计时/u.test(s));
  const turningSentence = sentences.find((s) => /却|竟|突然|原来|反转|真相|意外|直到|猛然|终于发现/u.test(s));
  const challengeSentence = sentences.find((s) => /暴雨|大雨|雨夜|夜景|列车|追逐|爆炸|高空|航拍|钟楼|群像|人群|特效|水下|火场|齿轮/u.test(s));

  const structure = [
    firstSentence
      ? {
        key: 'opening',
        summary: `开篇场景与初始事件：${firstSentence.slice(0, 60)}`,
        evidenceStatus: 'supported',
        citations: [{ quote: firstSentence }],
      }
      : {
        key: 'opening',
        summary: '',
        evidenceStatus: 'missing_evidence',
        missingReason: '原文缺少可定位的开篇事件描述',
        citations: [],
      },
    goalSentence
      ? {
        key: 'goal',
        summary: `核心目标线索：${goalSentence.slice(0, 60)}`,
        evidenceStatus: 'supported',
        citations: [{ quote: goalSentence }],
      }
      : {
        key: 'goal',
        summary: '',
        evidenceStatus: 'missing_evidence',
        missingReason: '原文未明确给出主角行动目标',
        citations: [],
      },
    conflictSentence
      ? {
        key: 'conflict',
        summary: `核心阻力与冲突：${conflictSentence.slice(0, 60)}`,
        evidenceStatus: 'supported',
        citations: [{ quote: conflictSentence }],
      }
      : {
        key: 'conflict',
        summary: '',
        evidenceStatus: 'missing_evidence',
        missingReason: '原文未出现明确的对抗或阻碍冲突',
        citations: [],
      },
    turningSentence
      ? {
        key: 'turning_point',
        summary: `叙事转折节点：${turningSentence.slice(0, 60)}`,
        evidenceStatus: 'supported',
        citations: [{ quote: turningSentence }],
      }
      : {
        key: 'turning_point',
        summary: '',
        evidenceStatus: 'uncertain',
        missingReason: '原文转折线索不显著，需人工复核确认',
        citations: [],
      },
    challengeSentence
      ? {
        key: 'production_challenges',
        summary: `视觉与制作难点：${challengeSentence.slice(0, 60)}`,
        evidenceStatus: 'supported',
        citations: [{ quote: challengeSentence }],
      }
      : {
        key: 'production_challenges',
        summary: '常规室内外镜头为主，未检出显著高难度视效关键词',
        evidenceStatus: 'uncertain',
        missingReason: '未在原文检出明确复杂视效描述',
        citations: [],
      },
  ];

  // 提取人物（匹配显式「人物：」声明或称谓+姓名模式）
  const charMap = new Map<string, { name: string; aliases: string[]; description: string; quote: string }>();
  const addChar = (name: string, desc: string, quote: string, alias?: string) => {
    const clean = name.trim();
    if (clean.length < 2 || clean.length > 10) return;
    const existing = charMap.get(clean);
    if (existing) {
      if (alias && alias !== clean && !existing.aliases.includes(alias)) existing.aliases.push(alias);
      return;
    }
    charMap.set(clean, {
      name: clean,
      aliases: alias && alias !== clean ? [alias] : [],
      description: desc,
      quote,
    });
  };
  for (const m of rawSource.matchAll(/(?:人物|角色)[：:]\s*([^\n。；;]+)/gu)) {
    for (const part of m[1]!.split(/[、,，/]/u)) {
      const cleaned = part.trim().replace(/[（(][^）)]*[）)]/gu, '');
      if (cleaned) addChar(cleaned, '剧本声明角色', m[0]);
    }
  }
  const rolePatterns: readonly RegExp[] = [
    /(?:值夜邮差|邮差|巡警|侦探|律师|医生|船工|记者|保安|摄影师|店长|经理|学生|女孩|少年|老船长|审计员|研究员|外卖员|修灯匠|管事)([\u4e00-\u9fa5]{2})(?![\u4e00-\u9fa5]?(?:的|了|着))/gu,
    /([\u4e00-\u9fa5]{2,3})[：:][“"「]/gu,
  ];
  const stopCharNames = /^(?:自己|大家|他们|我们|众人|所有人|这个|那个|指出|带保|立刻|决定|要求|拒绝|坚持|发现)$/u;
  for (const sentence of sentences) {
    for (const pattern of rolePatterns) {
      for (const m of sentence.matchAll(pattern)) {
        const name = m[1]?.trim();
        if (name && !stopCharNames.test(name) && !/[在拦说看走站笑问喊拿推递追带指把将背冲捡翻从向往的]/u.test(name)) {
          addChar(name, `出场于：${sentence.slice(0, 40)}`, sentence);
        }
      }
    }
    for (const m of sentence.matchAll(/(老[\u4e00-\u9fa5]|阿[\u4e00-\u9fa5]|小[\u4e00-\u9fa5])(?=[拦说看走站笑问喊拿推递追拒绝])/gu)) {
      const name = m[1]?.trim();
      if (name) addChar(name, `出场于：${sentence.slice(0, 40)}`, sentence);
    }
  }

  // 提取场景（按长词优先匹配标准地点名词，避免贪婪吞入前序动词或人名）
  const placeMap = new Map<string, { name: string; description: string; quote: string }>();
  const addPlace = (name: string, desc: string, quote: string) => {
    const clean = name.trim();
    if (clean.length < 2 || clean.length > 16 || placeMap.has(clean)) return;
    placeMap.set(clean, { name: clean, description: desc, quote });
  };
  for (const m of rawSource.matchAll(/(?:场景|地点)[：:]\s*([^\n。；;]+)/gu)) {
    for (const part of m[1]!.split(/[、,，/]/u)) {
      const cleaned = part.trim();
      if (cleaned) addPlace(cleaned, '剧本声明场景', m[0]);
    }
  }
  const placeRegex = /(旧站台|旧船厂|地铁站|咖啡馆|档案馆|实验室|站台|渡口|钟楼|船厂|天台|雨巷|车站|诊所|仓库|街口|客厅|走廊|码头|废墟|书店|阁楼|医院|教室)/gu;
  for (const sentence of sentences) {
    for (const m of sentence.matchAll(placeRegex)) {
      const cleaned = m[1]?.trim();
      if (cleaned && cleaned.length >= 2) addPlace(cleaned, `场景线索：${sentence.slice(0, 40)}`, sentence);
    }
  }

  const rubric = [
    {
      dimension: 'opening_conflict',
      rating: firstSentence && conflictSentence ? 'clear' : firstSentence ? 'uncertain' : 'missing_evidence',
      rationale: conflictSentence
        ? '开篇与冲突线索均可在原文直接定位'
        : '开篇存在场景描述但缺少强对抗冲突证据',
      constraints: firstSentence ? ['前 5 秒建立核心悬念画面'] : [],
      uncertainties: conflictSentence ? [] : ['缺少明确开篇冲突，建议人工补强钩子'],
      citations: [firstSentence, conflictSentence]
        .filter((s): s is string => Boolean(s))
        .filter((s, i, arr) => arr.indexOf(s) === i)
        .map((quote) => ({ quote })),
    },
    {
      dimension: 'character_goal',
      rating: goalSentence ? 'clear' : 'missing_evidence',
      rationale: goalSentence ? '主角任务目标与时限在原文中清晰可见' : '原文未明确交代主角行动目标',
      constraints: goalSentence ? ['保持主角外貌与动机连贯'] : [],
      uncertainties: goalSentence ? [] : ['主角动机待补充确认'],
      citations: goalSentence ? [{ quote: goalSentence }] : [],
    },
    {
      dimension: 'complex_shots',
      rating: challengeSentence ? 'clear' : 'uncertain',
      rationale: challengeSentence
        ? '原文含雨夜/高空/列车/群像等高复杂度镜头要素，需控制运镜与一致性'
        : '未检出明显高难特效描述，需按实际分镜评估',
      constraints: challengeSentence ? ['优先以首帧定妆+静态运镜预演，复杂动作再局部精渲'] : ['按常规中近景控制成本'],
      uncertainties: challengeSentence ? [] : ['实拍镜头运动幅度尚未在分镜中确定'],
      citations: challengeSentence ? [{ quote: challengeSentence }] : [],
    },
    {
      dimension: 'budget_risk',
      rating: challengeSentence ? 'clear' : 'uncertain',
      rationale: challengeSentence
        ? '复杂夜景/多场景或动态大场面存在返工与算力超支风险'
        : '常规制作体量，但需结合最终角色数与参考图档位复核报价',
      constraints: ['60 秒短片建议控制在 12–18 镜并启用按镜锁版'],
      uncertainties: ['最终精渲比例取决于 Animatic 预演审片结论'],
      citations: challengeSentence ? [{ quote: challengeSentence }] : [],
    },
  ];

  const payload = {
    structure,
    characters: [...charMap.values()].slice(0, 12).map(({ name, aliases, description, quote }) => ({
      name, aliases, description, citations: quote ? [{ quote }] : [],
    })),
    places: [...placeMap.values()].slice(0, 12).map(({ name, description, quote }) => ({
      name, description, citations: quote ? [{ quote }] : [],
    })),
    rubric,
  };

  return {
    rawText: JSON.stringify(payload),
    engineId: request.engineRef.engineId,
    latencyMs: Math.max(1, Date.now() - started),
    usage: { promptTokens: null, completionTokens: null, totalTokens: null },
  };
}

export function createStudioConfig(env: NodeJS.ProcessEnv = process.env) {
  const profile = readRuntimeProfile(env);
  const rawBlobRoot = env.BLOB_STORE_DIR?.trim() || env.BLOB_ROOT?.trim();
  const blobRoot = rawBlobRoot ? resolve(REPO_ROOT, rawBlobRoot) : resolve(REPO_ROOT, '.local-blobs');
  const blobStore = new LocalFsBlobStore(blobRoot);
  const mock = env.USE_MOCK_ENGINES === 'true' || env.MOCK_VENDOR === '1';
  if (mock && profile.mode !== 'local') {
    throw new Error('生产模式禁止启用模拟引擎');
  }
  const databaseUrl = env.DATABASE_URL?.trim() || (profile.mode === 'local' ? DEFAULT_DATABASE_URL : '');
  const redisUrl = env.REDIS_URL?.trim() || (profile.mode === 'local' ? DEFAULT_REDIS_URL : '');
  if (!databaseUrl || !redisUrl) {
    throw new Error('生产模式必须显式配置 DATABASE_URL 与 REDIS_URL');
  }

  const adapters: VendorAdapter[] = [];
  if (profile.region === 'cn') {
    const outputStore = blobStore;
    const resolveReference = createBlobReferenceResolver(blobStore);
    const zhipuKey = env.ZHIPU_API_KEY?.trim() || env.BIGMODEL_API_KEY?.trim();
    if (!mock && zhipuKey) {
      const { image, video, text } = createZhipuAdapters({ apiKey: zhipuKey, outputStore, resolveReference });
      adapters.push(text, image, video);
    }
    if (!mock && env.ARK_API_KEY?.trim()) {
      adapters.push(createSeedream55Adapter({
        apiKey: env.ARK_API_KEY, outputStore, resolveReference, ...(env.ARK_MODEL && { model: env.ARK_MODEL }),
      }));
    }
    if (mock) {
      for (const capability of CN_LAUNCH_CAPABILITIES) {
        adapters.push(new MockVendorAdapter(
          capability,
          outputStore,
          (request: GenerationRequest) => {
            if (capability.mediaKind === 'text') {
              return Buffer.from(JSON.stringify({ shots: mockShots(request.params.prompt ?? '', request.shotBudget) }));
            }
            return mockMedia(capability.mediaKind, request.params.aspectRatio);
          },
          capability.mediaKind === 'text' ? mockAnalyzeScript : undefined,
        ));
      }
    }
  }
  const ports = profile.region === 'cn' ? createCnPorts(adapters, {
    requireExternalReview: profile.mode === 'production',
    ...(env.AIGC_CONTENT_PRODUCER && { contentProducer: env.AIGC_CONTENT_PRODUCER }),
  }) : createGlobalPorts();

  const liveEngineIds = new Set(mock ? [] : adapters.map((a) => a.capability.engineId));
  const mockEngineIds = new Set(mock ? adapters.map((a) => a.capability.engineId) : []);
  const parseEnvInt = (key: string) => {
    const raw = env[key]?.trim();
    if (!raw || !/^\d+$/.test(raw)) return undefined;
    return Number(raw);
  };
  const schedulerOverrides = {
    ...(parseEnvInt('VENDOR_MAX_CONCURRENCY') !== undefined && { maxConcurrent: parseEnvInt('VENDOR_MAX_CONCURRENCY')! }),
    ...(parseEnvInt('VENDOR_RATE_LIMIT_PER_MIN') !== undefined && { rateLimitPerMinute: parseEnvInt('VENDOR_RATE_LIMIT_PER_MIN')! }),
    ...(parseEnvInt('VENDOR_TIMEOUT_MS') !== undefined && { timeoutMs: parseEnvInt('VENDOR_TIMEOUT_MS')! }),
  };

  const engineStatuses: PublicEngineStatusItem[] = ports.vendorAdapterRegistry.list().map((cap) => {
    const mode = liveEngineIds.has(cap.engineId)
      ? 'live'
      : mockEngineIds.has(cap.engineId)
        ? 'mock'
        : 'unconfigured';
    const note = cap.mediaKind === 'audio'
      ? (mode === 'mock'
        ? 'CN 语音目录占位：本地 Mock 生成离线音频，真实 HTTP TTS 适配器待采购与配置密钥'
        : 'CN 语音目录占位：尚未配置真实 HTTP TTS 适配器，默认 Fail-Closed 不跨区降级')
      : mode === 'live'
        ? '已配置本区真实 HTTP 适配器'
        : mode === 'mock'
          ? '本地开发模拟适配器（生产模式禁用）'
          : '未配置该引擎供应商密钥（默认 Fail-Closed，不静默回退）';
    return {
      engineId: cap.engineId,
      mediaKind: cap.mediaKind,
      regions: [...cap.regions],
      mode,
      fallbackPolicy: 'fail_closed_no_cross_region' as const,
      limits: defaultVendorLimitsFor(cap.mediaKind, schedulerOverrides),
      note,
    };
  });

  return {
    profile, ports, blobStore, blobRoot,
    databaseUrl,
    redisUrl,
    queuePrefix: env.BULLMQ_PREFIX ?? 'bull',
    schedulerOverrides,
    engineStatuses,
  };
}
