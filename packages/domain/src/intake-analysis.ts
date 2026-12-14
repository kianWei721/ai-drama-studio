import {
  RUBRIC_DIMENSIONS, STRUCTURE_ITEM_KEYS, rawAnalysisOutputSchema,
  verifiedAnalysisResultSchema,
} from '@ai-drama-studio/contracts';
import type {
  AnalysisStatus, AnalysisValidationSummary, EvidenceStatus, RawCitation,
  RejectedCitation, ReviewDecisionKind, ReviewDecisionOverride, ReviewTargetKind,
  RubricDimension, RubricRating, StructureItemKey, VerifiedAnalysisResult,
  VerifiedCharacterExtract, VerifiedCitation, VerifiedPlaceExtract,
  VerifiedRubricItem, VerifiedStructureItem,
} from '@ai-drama-studio/contracts';

export function normalizeEntityKey(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/\s+/gu, '_');
  return cleaned.slice(0, 120) || 'unnamed';
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const indices: number[] = [];
  if (!needle) return indices;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    indices.push(idx);
    from = idx + 1;
  }
  return indices;
}

function verifyCitationsForTarget(
  rawCitations: readonly RawCitation[],
  sourceText: string,
  sourceRev: number,
  targetKind: ReviewTargetKind,
  targetKey: string,
  counters: { total: number; valid: number; rejected: number; rejectedDetails: RejectedCitation[] },
): { verified: VerifiedCitation[]; invalidDetected: boolean } {
  const verified: VerifiedCitation[] = [];
  const seenRanges = new Set<string>();
  let invalidDetected = false;

  for (const raw of rawCitations) {
    counters.total += 1;
    const quote = raw.quote.replace(/\r\n?/gu, '\n').trim();
    if (quote.length < 2) {
      counters.rejected += 1;
      invalidDetected = true;
      if (counters.rejectedDetails.length < 50) {
        counters.rejectedDetails.push({
          targetKind, targetKey, quote: quote.slice(0, 300), reason: 'empty_or_too_short',
        });
      }
      continue;
    }

    // L1: 优先检验模型给出的偏移区间是否与原文精确一致。
    let resolvedStart = -1;
    let resolvedEnd = -1;
    let ambiguous = false;

    if (
      raw.startOffset !== undefined
      && raw.endOffset !== undefined
      && raw.startOffset >= 0
      && raw.endOffset > raw.startOffset
      && raw.endOffset <= sourceText.length
      && sourceText.slice(raw.startOffset, raw.endOffset) === quote
    ) {
      resolvedStart = raw.startOffset;
      resolvedEnd = raw.endOffset;
    } else {
      // L2: 在规范化原文中做严格精确子串锚定（禁止模糊匹配）。
      const matches = findAllOccurrences(sourceText, quote);
      if (matches.length === 1) {
        resolvedStart = matches[0]!;
        resolvedEnd = resolvedStart + quote.length;
      } else if (matches.length > 1) {
        ambiguous = true;
        if (raw.startOffset !== undefined) {
          let best = matches[0]!;
          let bestDist = Math.abs(best - raw.startOffset);
          for (const candidate of matches.slice(1)) {
            const dist = Math.abs(candidate - raw.startOffset);
            if (dist < bestDist) {
              best = candidate;
              bestDist = dist;
            }
          }
          resolvedStart = best;
        } else {
          resolvedStart = matches[0]!;
        }
        resolvedEnd = resolvedStart + quote.length;
      }
    }

    if (resolvedStart < 0 || resolvedEnd <= resolvedStart) {
      counters.rejected += 1;
      invalidDetected = true;
      if (counters.rejectedDetails.length < 50) {
        counters.rejectedDetails.push({
          targetKind, targetKey, quote: quote.slice(0, 300), reason: 'quote_not_found',
        });
      }
      continue;
    }

    counters.valid += 1;
    const rangeKey = `${resolvedStart}:${resolvedEnd}`;
    if (!seenRanges.has(rangeKey)) {
      seenRanges.add(rangeKey);
      verified.push({
        sourceRev,
        quote,
        startOffset: resolvedStart,
        endOffset: resolvedEnd,
        ambiguous,
      });
    }
  }

  return { verified, invalidDetected };
}

export interface VerifyScriptAnalysisOutcome {
  status: AnalysisStatus;
  validationSummary: AnalysisValidationSummary;
  result: VerifiedAnalysisResult | null;
  errorSummary: string | null;
}

export function verifyScriptAnalysis(
  rawInput: unknown,
  rawSourceText: string,
  sourceRev: number,
): VerifyScriptAnalysisOutcome {
  const sourceText = rawSourceText.replace(/\r\n?/gu, '\n');
  const parsed = rawAnalysisOutputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: 'rejected_schema',
      validationSummary: {
        schemaValid: false,
        totalCitations: 0,
        validCitations: 0,
        rejectedCitations: 0,
        downgradedClaims: 0,
        rejectedDetails: [],
      },
      result: null,
      errorSummary: '模型输出未通过结构化 Schema 校验，已拦截且未覆盖旧结果',
    };
  }

  const counters = {
    total: 0,
    valid: 0,
    rejected: 0,
    rejectedDetails: [] as RejectedCitation[],
  };
  let downgradedClaims = 0;

  // 1) 结构 5 要素核验 + 补齐缺项
  const rawStructureByKey = new Map(parsed.data.structure.map((item) => [item.key, item]));
  const structure: VerifiedStructureItem[] = STRUCTURE_ITEM_KEYS.map((key) => {
    const item = rawStructureByKey.get(key);
    if (!item) {
      return {
        key,
        summary: '',
        evidenceStatus: 'missing_evidence',
        missingReason: '分析结果未返回该项，按缺证处理',
        citations: [],
        downgradedFrom: null,
        invalidCitationDetected: false,
      };
    }
    const { verified, invalidDetected } = verifyCitationsForTarget(
      item.citations, sourceText, sourceRev, 'structure_item', key, counters,
    );
    let evidenceStatus: EvidenceStatus = item.evidenceStatus;
    let downgradedFrom: EvidenceStatus | null = null;
    let missingReason = item.missingReason ?? null;

    if ((evidenceStatus === 'supported' && verified.length === 0)
      || (invalidDetected && evidenceStatus !== 'missing_evidence')) {
      downgradedFrom = evidenceStatus;
      evidenceStatus = 'missing_evidence';
      downgradedClaims += 1;
      missingReason = invalidDetected
        ? '检测到无法在对应版本原文中定位的无效引用，该结论已强制降级为缺证待人工核查'
        : '缺少可定位原文引用，已自动降级为缺证待人工核查';
    }
    return {
      key,
      summary: item.summary,
      evidenceStatus,
      missingReason,
      citations: verified,
      downgradedFrom,
      invalidCitationDetected: invalidDetected,
    };
  });

  // 2) 人物与场景提取（按规范化 entityKey 去重）
  const seenCharKeys = new Set<string>();
  const characters: VerifiedCharacterExtract[] = [];
  for (const item of parsed.data.characters) {
    const entityKey = normalizeEntityKey(item.entityKey ?? item.name);
    if (seenCharKeys.has(entityKey)) continue;
    seenCharKeys.add(entityKey);
    const { verified, invalidDetected } = verifyCitationsForTarget(
      item.citations, sourceText, sourceRev, 'character', entityKey, counters,
    );
    const aliases = [...new Set(item.aliases.map((a) => a.trim()).filter((a) => a && a !== item.name))];
    characters.push({
      entityKey,
      name: item.name.trim(),
      aliases,
      description: item.description.trim(),
      citations: verified,
      invalidCitationDetected: invalidDetected,
    });
  }

  const seenPlaceKeys = new Set<string>();
  const places: VerifiedPlaceExtract[] = [];
  for (const item of parsed.data.places) {
    const entityKey = normalizeEntityKey(item.entityKey ?? item.name);
    if (seenPlaceKeys.has(entityKey)) continue;
    seenPlaceKeys.add(entityKey);
    const { verified, invalidDetected } = verifyCitationsForTarget(
      item.citations, sourceText, sourceRev, 'place', entityKey, counters,
    );
    places.push({
      entityKey,
      name: item.name.trim(),
      description: item.description.trim(),
      citations: verified,
      invalidCitationDetected: invalidDetected,
    });
  }

  // 3) 4 维选题量表核验 + 补齐缺项
  const rawRubricByDim = new Map(parsed.data.rubric.map((item) => [item.dimension, item]));
  const rubric: VerifiedRubricItem[] = RUBRIC_DIMENSIONS.map((dimension) => {
    const item = rawRubricByDim.get(dimension);
    if (!item) {
      return {
        dimension,
        rating: 'missing_evidence',
        rationale: '',
        constraints: [],
        uncertainties: ['分析结果未返回该维度评估，按缺证处理'],
        citations: [],
        downgradedFrom: null,
        invalidCitationDetected: false,
      };
    }
    const { verified, invalidDetected } = verifyCitationsForTarget(
      item.citations, sourceText, sourceRev, 'rubric_dimension', dimension, counters,
    );
    let rating: RubricRating = item.rating;
    let downgradedFrom: RubricRating | null = null;
    const uncertainties = [...item.uncertainties];

    if ((rating === 'clear' && verified.length === 0)
      || (invalidDetected && rating !== 'missing_evidence')) {
      downgradedFrom = rating;
      rating = 'missing_evidence';
      downgradedClaims += 1;
      const notice = invalidDetected
        ? '检测到无法在原文定位的无效引用，该维度已强制降级为缺证待人工核查'
        : '缺少有效原文引用，该维度已自动降级为缺证待核';
      if (!uncertainties.includes(notice) && uncertainties.length < 8) {
        uncertainties.push(notice);
      }
    }
    return {
      dimension,
      rating,
      rationale: item.rationale,
      constraints: [...item.constraints],
      uncertainties,
      citations: verified,
      downgradedFrom,
      invalidCitationDetected: invalidDetected,
    };
  });

  const validationSummary: AnalysisValidationSummary = {
    schemaValid: true,
    totalCitations: counters.total,
    validCitations: counters.valid,
    rejectedCitations: counters.rejected,
    downgradedClaims,
    rejectedDetails: counters.rejectedDetails,
  };

  // G11 整次拒收门禁：若存在无效引用且降级后没有任何有效确定结论，则整次拦截不覆盖旧分析。
  const hasAnyCertainClaim = structure.some((item) => item.evidenceStatus === 'supported')
    || rubric.some((item) => item.rating === 'clear');
  if (counters.rejected > 0 && !hasAnyCertainClaim) {
    return {
      status: 'rejected_citation',
      validationSummary,
      result: null,
      errorSummary: `检测到 ${counters.rejected} 条无效原文引用且无有效确定结论，已拦截且未覆盖旧结果`,
    };
  }

  const result = verifiedAnalysisResultSchema.parse({ structure, characters, places, rubric });
  return { status: 'succeeded', validationSummary, result, errorSummary: null };
}

// --- 人工复核与实体修正叠加层（F10 / F13） ---

export interface StoredReviewDecision {
  id: string;
  targetKind: ReviewTargetKind;
  targetKey: string;
  decision: ReviewDecisionKind;
  sourceAnalysisId: string | null;
  sourceRev: number;
  originalSnapshotJson: Record<string, unknown> | null;
  overridePayloadJson: ReviewDecisionOverride | null;
  reason: string;
  decidedBy: string | null;
  createdAt: Date | string;
}

export interface MergedStructureItem extends VerifiedStructureItem {
  reviewDecision: ReviewDecisionKind | null;
  reviewReason: string | null;
  reviewDirty: boolean;
  originalSummary: string | null;
}

export interface MergedCharacterItem extends VerifiedCharacterExtract {
  source: 'extracted' | 'manual';
  reviewDecision: ReviewDecisionKind | null;
  reviewReason: string | null;
  reviewDirty: boolean;
  mergedFromKeys: string[];
  excluded: boolean;
}

export interface MergedPlaceItem extends VerifiedPlaceExtract {
  source: 'extracted' | 'manual';
  reviewDecision: ReviewDecisionKind | null;
  reviewReason: string | null;
  reviewDirty: boolean;
  mergedFromKeys: string[];
  excluded: boolean;
}

export interface MergedRubricItem extends VerifiedRubricItem {
  reviewDecision: ReviewDecisionKind | null;
  reviewReason: string | null;
  reviewDirty: boolean;
  originalRating: RubricRating | null;
}

export interface MergedCandidateAnalysisView {
  dirty: boolean;
  sourceRev: number | null;
  structure: MergedStructureItem[];
  characters: MergedCharacterItem[];
  places: MergedPlaceItem[];
  rubric: MergedRubricItem[];
  effectiveCharacters: { entityKey: string; name: string; aliases: string[]; description: string }[];
  effectivePlaces: { entityKey: string; name: string; description: string }[];
}

export function mergeAnalysisWithDecisions(
  analysis: { sourceRev: number; result: VerifiedAnalysisResult | null } | null,
  decisions: readonly StoredReviewDecision[],
  candidateRev: number,
): MergedCandidateAnalysisView {
  const decisionByKey = new Map<string, StoredReviewDecision>();
  for (const dec of decisions) {
    decisionByKey.set(`${dec.targetKind}:${dec.targetKey}`, dec);
  }
  const getDec = (kind: ReviewTargetKind, key: string) => decisionByKey.get(`${kind}:${key}`);
  const result = analysis?.result ?? null;
  const dirty = analysis !== null ? analysis.sourceRev !== candidateRev : false;

  const structure: MergedStructureItem[] = (result?.structure ?? []).map((item) => {
    const dec = getDec('structure_item', item.key);
    const override = dec?.decision === 'edit' ? dec.overridePayloadJson : null;
    return {
      ...item,
      summary: override?.summary ?? item.summary,
      evidenceStatus: override?.evidenceStatus ?? item.evidenceStatus,
      missingReason: override?.missingReason !== undefined ? override.missingReason : item.missingReason,
      reviewDecision: dec?.decision ?? null,
      reviewReason: dec ? dec.reason : null,
      reviewDirty: dec ? dec.sourceRev !== candidateRev : false,
      originalSummary: dec?.decision === 'edit' ? item.summary : null,
    };
  });

  // 收集被合并吸收的旧实体键（仅 edit 生效，且防止 A/B 互相吸收导致双双消失）
  const absorbedCharKeys = new Set<string>();
  const absorbedPlaceKeys = new Set<string>();
  const activeCharMergers = new Set<string>();
  const activePlaceMergers = new Set<string>();
  for (const dec of decisions) {
    if (dec.decision !== 'edit') continue;
    const merged = dec.overridePayloadJson?.mergedFromKeys ?? [];
    if (!merged.length) continue;
    if (dec.targetKind === 'character') {
      if (absorbedCharKeys.has(dec.targetKey)) continue;
      activeCharMergers.add(dec.targetKey);
      for (const k of merged) {
        if (k !== dec.targetKey && !activeCharMergers.has(k)) absorbedCharKeys.add(k);
      }
    } else if (dec.targetKind === 'place') {
      if (absorbedPlaceKeys.has(dec.targetKey)) continue;
      activePlaceMergers.add(dec.targetKey);
      for (const k of merged) {
        if (k !== dec.targetKey && !activePlaceMergers.has(k)) absorbedPlaceKeys.add(k);
      }
    }
  }

  const charByKey = new Map<string, VerifiedCharacterExtract>((result?.characters ?? []).map((c) => [c.entityKey, c]));
  const characters: MergedCharacterItem[] = [];
  for (const item of result?.characters ?? []) {
    if (absorbedCharKeys.has(item.entityKey)) continue;
    const dec = getDec('character', item.entityKey);
    const override = dec?.decision === 'edit' ? dec.overridePayloadJson : null;
    const mergedKeys = override?.mergedFromKeys ?? [];
    const absorbedAliases = mergedKeys.flatMap((k) => {
      const target = charByKey.get(k);
      return target ? [target.name, ...target.aliases] : [];
    });
    const finalName = override?.name ?? item.name;
    const finalAliases = [...new Set([
      ...(override?.aliases ?? item.aliases),
      ...absorbedAliases,
    ].map((a) => a.trim()).filter((a) => a && a !== finalName))];

    characters.push({
      ...item,
      name: finalName,
      aliases: finalAliases,
      description: override?.description ?? item.description,
      source: 'extracted',
      reviewDecision: dec?.decision ?? null,
      reviewReason: dec ? dec.reason : null,
      reviewDirty: dec ? dec.sourceRev !== candidateRev : false,
      mergedFromKeys: mergedKeys,
      excluded: dec?.decision === 'reject',
    });
  }

  // 叠加纯手工新增的人物（重跑分析永不覆盖；若合并了提取人物则同时吸收其名称与别名）
  for (const dec of decisions) {
    if (dec.targetKind !== 'character' || charByKey.has(dec.targetKey) || absorbedCharKeys.has(dec.targetKey)) continue;
    const payload = dec.overridePayloadJson;
    if (!payload?.name) continue;
    const mergedKeys = dec.decision === 'edit' ? (payload.mergedFromKeys ?? []) : [];
    const absorbedAliases = mergedKeys.flatMap((k) => {
      const target = charByKey.get(k);
      return target ? [target.name, ...target.aliases] : [];
    });
    const finalAliases = [...new Set([
      ...(payload.aliases ?? []),
      ...absorbedAliases,
    ].map((a) => a.trim()).filter((a) => a && a !== payload.name))];
    characters.push({
      entityKey: dec.targetKey,
      name: payload.name,
      aliases: finalAliases,
      description: payload.description ?? '',
      citations: [],
      invalidCitationDetected: false,
      source: 'manual',
      reviewDecision: dec.decision,
      reviewReason: dec.reason,
      reviewDirty: dec.sourceRev !== candidateRev,
      mergedFromKeys: mergedKeys,
      excluded: dec.decision === 'reject',
    });
  }

  const placeByKey = new Map<string, VerifiedPlaceExtract>((result?.places ?? []).map((p) => [p.entityKey, p]));
  const places: MergedPlaceItem[] = [];
  for (const item of result?.places ?? []) {
    if (absorbedPlaceKeys.has(item.entityKey)) continue;
    const dec = getDec('place', item.entityKey);
    const override = dec?.decision === 'edit' ? dec.overridePayloadJson : null;
    places.push({
      ...item,
      name: override?.name ?? item.name,
      description: override?.description ?? item.description,
      source: 'extracted',
      reviewDecision: dec?.decision ?? null,
      reviewReason: dec ? dec.reason : null,
      reviewDirty: dec ? dec.sourceRev !== candidateRev : false,
      mergedFromKeys: override?.mergedFromKeys ?? [],
      excluded: dec?.decision === 'reject',
    });
  }

  for (const dec of decisions) {
    if (dec.targetKind !== 'place' || placeByKey.has(dec.targetKey) || absorbedPlaceKeys.has(dec.targetKey)) continue;
    const payload = dec.overridePayloadJson;
    if (!payload?.name) continue;
    places.push({
      entityKey: dec.targetKey,
      name: payload.name,
      description: payload.description ?? '',
      citations: [],
      invalidCitationDetected: false,
      source: 'manual',
      reviewDecision: dec.decision,
      reviewReason: dec.reason,
      reviewDirty: dec.sourceRev !== candidateRev,
      mergedFromKeys: payload.mergedFromKeys ?? [],
      excluded: dec.decision === 'reject',
    });
  }

  const rubric: MergedRubricItem[] = (result?.rubric ?? []).map((item) => {
    const dec = getDec('rubric_dimension', item.dimension);
    const override = dec?.decision === 'edit' ? dec.overridePayloadJson : null;
    return {
      ...item,
      rating: override?.rating ?? item.rating,
      rationale: override?.rationale ?? item.rationale,
      constraints: override?.constraints ?? item.constraints,
      uncertainties: override?.uncertainties ?? item.uncertainties,
      reviewDecision: dec?.decision ?? null,
      reviewReason: dec ? dec.reason : null,
      reviewDirty: dec ? dec.sourceRev !== candidateRev : false,
      originalRating: dec?.decision === 'edit' ? item.rating : null,
    };
  });

  const effectiveCharacters = characters
    .filter((c) => !c.excluded)
    .map(({ entityKey, name, aliases, description }) => ({ entityKey, name, aliases, description }));
  const effectivePlaces = places
    .filter((p) => !p.excluded)
    .map(({ entityKey, name, description }) => ({ entityKey, name, description }));

  return {
    dirty,
    sourceRev: analysis?.sourceRev ?? null,
    structure,
    characters,
    places,
    rubric,
    effectiveCharacters,
    effectivePlaces,
  };
}

// --- F16 离线回归评测内核 ---

export interface BenchmarkSample {
  sampleId: string;
  sourceText: string;
  expectInvalidSchema?: boolean;
  expectedCharacters: readonly string[];
  expectedPlaces: readonly string[];
}

export interface BenchmarkRunRecord {
  sampleId: string;
  runIndex: number;
  latencyMs: number;
  outcome: VerifyScriptAnalysisOutcome;
}

export interface BenchmarkEvaluationReport {
  totalRuns: number;
  schemaValidCount: number;
  schemaValidRate: number;
  invalidSchemaTotal: number;
  invalidSchemaIntercepted: number;
  invalidSchemaInterceptRate: number;
  rawTotalCitations: number;
  rawValidCitations: number;
  rawCitationValidRate: number;
  displayedCertainClaims: number;
  displayedCertainCitationsTotal: number;
  displayedCertainCitationsValid: number;
  displayedCertainCitationValidRate: number;
  entityMetrics: {
    characterPrecision: number;
    characterRecall: number;
    placePrecision: number;
    placeRecall: number;
    missedCharacters: { sampleId: string; names: string[] }[];
    extraCharacters: { sampleId: string; names: string[] }[];
    missedPlaces: { sampleId: string; names: string[] }[];
    extraPlaces: { sampleId: string; names: string[] }[];
  };
  repeatRunConsistencyRate: number | null;
  latencyMs: { avg: number; p50: number; p95: number; max: number };
}

function ratio(num: number, den: number): number {
  return den === 0 ? 1 : Number((num / den).toFixed(4));
}

function pct(values: readonly number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

export function evaluateAnalysisBenchmark(
  samples: readonly BenchmarkSample[],
  runs: readonly BenchmarkRunRecord[],
): BenchmarkEvaluationReport {
  const sampleById = new Map(samples.map((s) => [s.sampleId, s]));
  let schemaValidCount = 0;
  let invalidSchemaTotal = 0;
  let invalidSchemaIntercepted = 0;
  let rawTotalCitations = 0;
  let rawValidCitations = 0;
  let displayedCertainClaims = 0;
  let displayedCertainCitationsTotal = 0;
  let displayedCertainCitationsValid = 0;

  let charTP = 0; let charPred = 0; let charGold = 0;
  let placeTP = 0; let placePred = 0; let placeGold = 0;
  const missedCharacters: { sampleId: string; names: string[] }[] = [];
  const extraCharacters: { sampleId: string; names: string[] }[] = [];
  const missedPlaces: { sampleId: string; names: string[] }[] = [];
  const extraPlaces: { sampleId: string; names: string[] }[] = [];

  const ratingsBySample = new Map<string, string[]>();
  const latencies: number[] = [];

  for (const run of runs) {
    latencies.push(run.latencyMs);
    const sample = sampleById.get(run.sampleId);
    if (!sample) continue;
    const normalizedSource = sample.sourceText.replace(/\r\n?/gu, '\n');

    if (sample.expectInvalidSchema) {
      invalidSchemaTotal += 1;
      if (run.outcome.status === 'rejected_schema') invalidSchemaIntercepted += 1;
    }
    if (run.outcome.validationSummary.schemaValid) schemaValidCount += 1;
    rawTotalCitations += run.outcome.validationSummary.totalCitations;
    rawValidCitations += run.outcome.validationSummary.validCitations;

    const result = run.outcome.result;
    if (!result) continue;

    // 实测已展示确定结论的每一条引文都必须精确命中原文切片（G11 = 100%）。
    for (const item of result.structure) {
      if (item.evidenceStatus !== 'supported') continue;
      displayedCertainClaims += 1;
      if (item.citations.length === 0) {
        displayedCertainCitationsTotal += 1;
        continue;
      }
      for (const cite of item.citations) {
        displayedCertainCitationsTotal += 1;
        if (normalizedSource.slice(cite.startOffset, cite.endOffset) === cite.quote) {
          displayedCertainCitationsValid += 1;
        }
      }
    }
    for (const item of result.rubric) {
      if (item.rating !== 'clear') continue;
      displayedCertainClaims += 1;
      if (item.citations.length === 0) {
        displayedCertainCitationsTotal += 1;
        continue;
      }
      for (const cite of item.citations) {
        displayedCertainCitationsTotal += 1;
        if (normalizedSource.slice(cite.startOffset, cite.endOffset) === cite.quote) {
          displayedCertainCitationsValid += 1;
        }
      }
    }

    const sig = result.rubric.map((r) => `${r.dimension}:${r.rating}`).join('|');
    const sigList = ratingsBySample.get(run.sampleId) ?? [];
    sigList.push(sig);
    ratingsBySample.set(run.sampleId, sigList);

    if (run.runIndex === 0 && !sample.expectInvalidSchema) {
      const goldChars = new Set(sample.expectedCharacters.map(normalizeEntityKey));
      const predChars = new Set(result.characters.map((c) => normalizeEntityKey(c.name)));
      charGold += goldChars.size;
      charPred += predChars.size;
      const missedC: string[] = [];
      for (const g of sample.expectedCharacters) {
        if (predChars.has(normalizeEntityKey(g))) charTP += 1;
        else missedC.push(g);
      }
      const extraC = result.characters.filter((c) => !goldChars.has(normalizeEntityKey(c.name))).map((c) => c.name);
      if (missedC.length) missedCharacters.push({ sampleId: sample.sampleId, names: missedC });
      if (extraC.length) extraCharacters.push({ sampleId: sample.sampleId, names: extraC });

      const goldPlaces = new Set(sample.expectedPlaces.map(normalizeEntityKey));
      const predPlaces = new Set(result.places.map((p) => normalizeEntityKey(p.name)));
      placeGold += goldPlaces.size;
      placePred += predPlaces.size;
      const missedP: string[] = [];
      for (const g of sample.expectedPlaces) {
        if (predPlaces.has(normalizeEntityKey(g))) placeTP += 1;
        else missedP.push(g);
      }
      const extraP = result.places.filter((p) => !goldPlaces.has(normalizeEntityKey(p.name))).map((p) => p.name);
      if (missedP.length) missedPlaces.push({ sampleId: sample.sampleId, names: missedP });
      if (extraP.length) extraPlaces.push({ sampleId: sample.sampleId, names: extraP });
    }
  }

  let repeatComparable = 0;
  let repeatConsistent = 0;
  for (const sigs of ratingsBySample.values()) {
    if (sigs.length < 2) continue;
    repeatComparable += 1;
    if (sigs.every((s) => s === sigs[0])) repeatConsistent += 1;
  }

  const avgLatency = latencies.length
    ? Number((latencies.reduce((sum, v) => sum + v, 0) / latencies.length).toFixed(2))
    : 0;

  return {
    totalRuns: runs.length,
    schemaValidCount,
    schemaValidRate: ratio(schemaValidCount, runs.length),
    invalidSchemaTotal,
    invalidSchemaIntercepted,
    invalidSchemaInterceptRate: ratio(invalidSchemaIntercepted, invalidSchemaTotal),
    rawTotalCitations,
    rawValidCitations,
    rawCitationValidRate: ratio(rawValidCitations, rawTotalCitations),
    displayedCertainClaims,
    displayedCertainCitationsTotal,
    displayedCertainCitationsValid,
    displayedCertainCitationValidRate: ratio(displayedCertainCitationsValid, displayedCertainCitationsTotal),
    entityMetrics: {
      characterPrecision: ratio(charTP, charPred),
      characterRecall: ratio(charTP, charGold),
      placePrecision: ratio(placeTP, placePred),
      placeRecall: ratio(placeTP, placeGold),
      missedCharacters,
      extraCharacters,
      missedPlaces,
      extraPlaces,
    },
    repeatRunConsistencyRate: repeatComparable > 0 ? ratio(repeatConsistent, repeatComparable) : null,
    latencyMs: {
      avg: avgLatency,
      p50: pct(latencies, 50),
      p95: pct(latencies, 95),
      max: latencies.length ? Number(Math.max(...latencies).toFixed(2)) : 0,
    },
  };
}

export type { StructureItemKey, RubricDimension };
