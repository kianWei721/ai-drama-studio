import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  agentAuditRecordViewSchema,
  agentConfirmExecutionRequestSchema,
  agentPlanRequestSchema,
  planReplaceReferencesInputSchema,
  redactAgentPayload,
} from '../src/index.ts';

describe('阶段 ④ 受控画布 Agent 契约与脱敏', () => {
  test('严格拒绝未知字段与内部 costMicros 泄漏', () => {
    const valid = agentAuditRecordViewSchema.safeParse({
      id: '01J00000000000000000000001',
      proposalId: null,
      canvasId: '01J00000000000000000000002',
      actorUserId: null,
      actorRole: 'owner',
      eventKind: 'proposal_created',
      toolId: 'canvas.plan_replace_references',
      toolVersion: '1.0.0',
      outcome: 'succeeded',
      errorCode: null,
      errorSummary: null,
      payloadSummary: { estimatedPoints: 10 },
      createdAt: '2026-12-14T10:00:00.000Z',
    });
    assert.equal(valid.success, true);

    const leaked = agentAuditRecordViewSchema.safeParse({
      id: '01J00000000000000000000001',
      proposalId: null,
      canvasId: null,
      actorUserId: null,
      actorRole: 'owner',
      eventKind: 'proposal_created',
      toolId: null,
      toolVersion: null,
      outcome: 'succeeded',
      errorCode: null,
      errorSummary: null,
      payloadSummary: {},
      createdAt: '2026-12-14T10:00:00.000Z',
      costMicros: 12000,
    });
    assert.equal(leaked.success, false);
  });

  test('redactAgentPayload 递归剔除内部成本与凭据键并对文本脱敏', () => {
    const out = redactAgentPayload({
      estimatedPoints: 20,
      costMicros: 200_000,
      total_cost_micros: 400_000,
      apiKey: 'sk-secret1234567890',
      nested: {
        authorization: 'Bearer abcdef123456',
        cost_micros: 100,
        note: '连接失败 http://admin:pass@127.0.0.1:5432/db key=sk-abcdef123456',
      },
    });
    assert.equal('costMicros' in out, false);
    assert.equal('total_cost_micros' in out, false);
    assert.equal('apiKey' in out, false);
    assert.equal(out.estimatedPoints, 20);
    const nested = out.nested as Record<string, unknown>;
    assert.equal('authorization' in nested, false);
    assert.equal('cost_micros' in nested, false);
    assert.equal(typeof nested.note, 'string');
    assert.doesNotMatch(nested.note as string, /127\.0\.0\.1|sk-abcdef|admin:pass/);
  });

  test('提案与确认请求 Schema 校验必填项', () => {
    assert.equal(agentPlanRequestSchema.safeParse({}).success, false);
    assert.equal(planReplaceReferencesInputSchema.safeParse({ targetNodeIds: ['n1'] }).success, false);
    assert.equal(planReplaceReferencesInputSchema.safeParse({
      targetNodeIds: ['n1'],
      referenceArtifactIds: ['art_1'],
    }).success, true);
    assert.equal(agentConfirmExecutionRequestSchema.safeParse({
      confirmToken: 'tok_12345678',
      expectedQuoteDigest: 'a'.repeat(64),
      maxAcceptedPoints: 100,
    }).success, true);
    assert.equal(agentConfirmExecutionRequestSchema.safeParse({
      confirmToken: 'short',
      expectedQuoteDigest: 'not-hex',
      maxAcceptedPoints: -1,
    }).success, false);
  });
});
