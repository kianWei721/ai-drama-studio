import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  agentConfirmExecutionRequestSchema,
  agentConfirmStructureRequestSchema,
  agentRecoverBatchRequestSchema,
  agentToolMetadataSchema,
  planGraphPatchInputSchema,
  planReplaceReferencesInputSchema,
  planUpdatePromptsInputSchema,
} from '@ai-drama-studio/contracts';
import type { AgentToolId, AgentToolMetadata, MembershipRole } from '@ai-drama-studio/contracts';
import { apiError } from '../../studio.module.ts';
import type { RequestPrincipal } from '../../studio.module.ts';

const readContextInputSchema = z.strictObject({
  canvasId: z.string().trim().min(1).max(64),
});

export interface RegisteredToolDefinition<TInput = unknown> {
  readonly metadata: AgentToolMetadata;
  readonly inputSchema: z.ZodType<TInput>;
}

const TOOL_DEFINITIONS: readonly RegisteredToolDefinition[] = [
  {
    metadata: agentToolMetadataSchema.parse({
      toolId: 'canvas.read_context',
      version: '1.0.0',
      title: '读取画布上下文',
      description: '按租户与区域权限读取指定画布的节点、绑定依赖、锁定状态、版本与项目参考资产，禁止跨项目访问。',
      category: 'read',
      risk: 'low',
      allowedRoles: ['owner', 'editor', 'reviewer'],
      requiresAudit: false,
      requiresConfirmation: false,
      parameterNames: ['canvasId'],
    }),
    inputSchema: readContextInputSchema,
  },
  {
    metadata: agentToolMetadataSchema.parse({
      toolId: 'canvas.plan_replace_references',
      version: '1.0.0',
      title: '批量替换参考输入提案',
      description: '为目标节点批量替换参考图产物或参考连线，自动跳过已锁定节点并预览下游影响与预计点数。',
      category: 'propose',
      risk: 'medium',
      allowedRoles: ['owner', 'editor', 'reviewer'],
      requiresAudit: false,
      requiresConfirmation: true,
      parameterNames: ['targetNodeIds', 'referenceArtifactIds', 'replaceBindingSourceNodeId', 'sourceBindingNodeIdToRemove', 'includeExecution', 'reason'],
    }),
    inputSchema: planReplaceReferencesInputSchema,
  },
  {
    metadata: agentToolMetadataSchema.parse({
      toolId: 'canvas.plan_update_prompts',
      version: '1.0.0',
      title: '批量调整提示词提案',
      description: '为目标节点批量追加或替换标准 CanonicalParams 提示词，自动跳过已锁定节点并预览影响范围。',
      category: 'propose',
      risk: 'medium',
      allowedRoles: ['owner', 'editor', 'reviewer'],
      requiresAudit: false,
      requiresConfirmation: true,
      parameterNames: ['targetNodeIds', 'promptAppend', 'promptReplace', 'negativePrompt', 'includeExecution', 'reason'],
    }),
    inputSchema: planUpdatePromptsInputSchema,
  },
  {
    metadata: agentToolMetadataSchema.parse({
      toolId: 'canvas.plan_graph_patch',
      version: '1.0.0',
      title: '受控画布补丁提案',
      description: '校验一组标准 GraphCommand 批量操作（复用环检测、端口类型与受管主干保护），跳过锁定目标并输出预览。',
      category: 'propose',
      risk: 'medium',
      allowedRoles: ['owner', 'editor', 'reviewer'],
      requiresAudit: false,
      requiresConfirmation: true,
      parameterNames: ['commands', 'skipPinnedTargets', 'executionScopeNodeIds', 'reason'],
    }),
    inputSchema: planGraphPatchInputSchema,
  },
  {
    metadata: agentToolMetadataSchema.parse({
      toolId: 'canvas.apply_structure_proposal',
      version: '1.0.0',
      title: '确认应用结构变更',
      description: '核验版本乐观锁、状态摘要、实时权限与审计可用性后，复用人工命令引擎落盘结构变更。',
      category: 'execute_structure',
      risk: 'high',
      allowedRoles: ['owner', 'editor'],
      requiresAudit: true,
      requiresConfirmation: true,
      parameterNames: ['confirmToken'],
    }),
    inputSchema: agentConfirmStructureRequestSchema,
  },
  {
    metadata: agentToolMetadataSchema.parse({
      toolId: 'canvas.execute_generation_proposal',
      version: '1.0.0',
      title: '确认冻结积分并生成',
      description: '基于结构落盘后的正式报价摘要二次确认，复用三层幂等提交局部生成任务，严禁自动运行全图。',
      category: 'execute_paid',
      risk: 'critical',
      allowedRoles: ['owner', 'editor'],
      requiresAudit: true,
      requiresConfirmation: true,
      parameterNames: ['confirmToken', 'expectedQuoteDigest', 'maxAcceptedPoints'],
    }),
    inputSchema: agentConfirmExecutionRequestSchema,
  },
  {
    metadata: agentToolMetadataSchema.parse({
      toolId: 'canvas.recover_batch',
      version: '1.0.0',
      title: '批处理中断核查与恢复',
      description: '区分已完成、失败与未知项，先查服务端真实任务与账本再决定补投或局部重试，禁止盲目重放已计费操作。',
      category: 'recover',
      risk: 'high',
      allowedRoles: ['owner', 'editor'],
      requiresAudit: true,
      requiresConfirmation: true,
      parameterNames: ['mode', 'confirmToken', 'expectedQuoteDigest', 'maxAcceptedPoints'],
    }),
    inputSchema: agentRecoverBatchRequestSchema,
  },
];

@Injectable()
export class ToolRegistry {
  private readonly byId = new Map<string, RegisteredToolDefinition>();

  constructor() {
    for (const def of TOOL_DEFINITIONS) {
      if (this.byId.has(def.metadata.toolId)) {
        throw new Error(`重复注册受控工具：${def.metadata.toolId}`);
      }
      this.byId.set(def.metadata.toolId, def);
    }
  }

  listMetadata(): AgentToolMetadata[] {
    return [...this.byId.values()].map((def) => structuredClone(def.metadata));
  }

  get(toolId: string): RegisteredToolDefinition | undefined {
    return this.byId.get(toolId);
  }

  has(toolId: string): toolId is AgentToolId {
    return this.byId.has(toolId);
  }

  resolveAndValidate<TInput = unknown>(
    toolId: string,
    principal: RequestPrincipal,
    rawInput: unknown,
    options?: { requiredRoles?: readonly MembershipRole[]; requiredCategory?: AgentToolMetadata['category'] },
  ): { metadata: AgentToolMetadata; input: TInput } {
    const def = this.byId.get(toolId);
    if (!def) {
      apiError(400, 'unregistered_tool', `未注册的工具禁止调用：${toolId}`);
    }
    if (options?.requiredCategory && def.metadata.category !== options.requiredCategory) {
      apiError(400, 'invalid_tool_category', `工具 ${toolId} 不允许在当前入口调用`);
    }
    const allowedRoles = options?.requiredRoles ?? def.metadata.allowedRoles;
    if (!allowedRoles.includes(principal.role)) {
      apiError(403, 'forbidden', `当前角色（${principal.role}）无权调用工具 ${toolId}`);
    }
    const parsed = def.inputSchema.safeParse(rawInput);
    if (!parsed.success) {
      apiError(400, 'invalid_tool_params', `工具 ${toolId} 参数不符合契约`);
    }
    return { metadata: def.metadata, input: parsed.data as TInput };
  }
}
