import {
  createDb, createDbPool, LOCAL_TENANT_ID, MetricsRepository,
} from '@ai-drama-studio/db';
import type { RepositoryScope } from '@ai-drama-studio/db';
import {
  CURRENCIES, costSourceSchema, internalCostReconciliationBucketSchema, regionCodeSchema,
} from '@ai-drama-studio/contracts';
import type { CostSource, Currency } from '@ai-drama-studio/contracts';
import { computeInternalCostReconciliationSummary } from '@ai-drama-studio/domain';
import { createStudioConfig } from './studio-config.ts';

/**
 * 内部财务对账 CLI（G10 强约束）：
 * 仅允许通过受控运维终端查询与核对内部供应商成本（cost_micros），
 * 严禁通过任何公开 Web/HTTP 接口暴露。
 *
 * 用法：
 *   npm run reconcile:cost -- [--tenant <id>] [--region cn|global]
 *   npm run reconcile:cost -- --task <taskId> --actual-micros <int> --bill-ref <ref> [--by <op>] [--tenant <id>]
 *   npm run reconcile:cost -- --analysis <analysisId> --actual-micros <int> --bill-ref <ref> [--by <op>] [--tenant <id>]
 */
function parseArgs(argv: readonly string[]) {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token || !token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      map.set(key, next);
      i += 1;
    } else {
      map.set(key, 'true');
    }
  }
  return map;
}

function parseCurrencyFlag(raw: string | undefined): Currency | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!(CURRENCIES as readonly string[]).includes(trimmed)) {
    throw new Error(`非法 --currency 参数「${raw}」，仅支持 ${CURRENCIES.join(' / ')}`);
  }
  return trimmed as Currency;
}

function parseSourceFlag(raw: string | undefined): CostSource | undefined {
  if (raw === undefined) return undefined;
  return costSourceSchema.parse(raw.trim());
}

const args = parseArgs(process.argv.slice(2));
const config = createStudioConfig();
const region = args.has('region') ? regionCodeSchema.parse(args.get('region')) : config.profile.region;
const tenantId = args.get('tenant')?.trim() || LOCAL_TENANT_ID;
const currencyFlag = parseCurrencyFlag(args.get('currency'));
const sourceFlag = parseSourceFlag(args.get('source'));
const scope: RepositoryScope = { tenantId, region };

const pool = createDbPool(config.databaseUrl);
try {
  const repo = new MetricsRepository(createDb(pool), scope);
  const taskId = args.get('task')?.trim();
  const analysisId = args.get('analysis')?.trim();

  if (taskId || analysisId) {
    const rawMicros = args.get('actual-micros')?.trim();
    const billRef = args.get('bill-ref')?.trim();
    if (!rawMicros || !/^\d+$/.test(rawMicros)) {
      throw new Error('请通过 --actual-micros 提供非负整数微元成本');
    }
    if (!billRef) {
      throw new Error('请通过 --bill-ref 提供供应商账单凭证号');
    }
    const updated = await repo.recordActualCostReconciliation({
      ...(taskId ? { taskId } : {}),
      ...(analysisId ? { analysisId } : {}),
      ...(currencyFlag ? { currency: currencyFlag } : {}),
      actualCostMicros: BigInt(rawMicros),
      vendorBillRef: billRef,
      reconciledBy: args.get('by')?.trim() || process.env.USERNAME || process.env.USER || 'internal-cli',
    });
    console.info(JSON.stringify({
      action: 'reconciled',
      id: updated.id,
      tenantId: updated.tenantId,
      region: updated.region,
      taskId: updated.taskId,
      analysisId: updated.analysisId,
      currency: updated.currency,
      costSource: updated.costSource,
      estimatedCostMicros: updated.estimatedCostMicros.toString(),
      actualCostMicros: updated.actualCostMicros?.toString() ?? null,
      vendorBillRef: updated.vendorBillRef,
      reconciledAt: updated.reconciledAt?.toISOString() ?? null,
      reconciledBy: updated.reconciledBy,
    }, null, 2));
  } else {
    const rows = await repo.listInternalCostReconciliations({
      ...(currencyFlag ? { currency: currencyFlag } : {}),
      ...(sourceFlag ? { costSource: sourceFlag } : {}),
    });
    const summary = computeInternalCostReconciliationSummary(rows).map((bucket) =>
      internalCostReconciliationBucketSchema.parse({
        currency: bucket.currency,
        estimatedCount: bucket.estimatedCount,
        estimatedCostMicros: bucket.estimatedCostMicros.toString(),
        actualReconciledCount: bucket.actualReconciledCount,
        actualReconciledCostMicros: bucket.actualReconciledCostMicros.toString(),
        unknownCount: bucket.unknownCount,
      }));
    console.info(JSON.stringify({
      action: 'summary',
      scope,
      totalRecords: rows.length,
      buckets: summary,
    }, null, 2));
  }
} finally {
  await pool.end();
}
