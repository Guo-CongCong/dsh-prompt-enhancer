import type { CapabilitySnapshot } from '../host/contract.js';
import type { PanelState, PreviewProposal, ResolvedConfig, RuntimeMetrics, SessionSnapshot, Tier } from '../types.js';
import { buildFingerprint } from '../core/build-info.js';

export interface PanelInput {
  config: ResolvedConfig;
  capabilities: CapabilitySnapshot;
  enabled: boolean;
  tier: Tier;
  health: { degraded: boolean; reasons: string[]; reRegistered: number; invocations: number };
  session?: SessionSnapshot;
  preview?: PreviewProposal;
  metrics?: RuntimeMetrics;
}

/** 兼容旧导出：统一指向构建指纹版本；运行时面板状态每次从 buildFingerprint() 读取 */
export const PANEL_VERSION = buildFingerprint().version;

/** 面板只读视图模型：不可变、无副作用，headless 下可直接序列化输出 */
export function buildPanelState(input: PanelInput): PanelState {
  const { config, session } = input;
  return {
    version: buildFingerprint().version,
    enabled: input.enabled,
    tier: input.tier,
    configSources: { ...config.sources },
    lockedByPolicy: [...config.lockedByPolicy],
    configDiagnostics: {
      schemaVersion: config.diagnostics.schemaVersion,
      observedVersions: { ...config.diagnostics.observedVersions },
      migratedLayers: [...config.diagnostics.migratedLayers],
      lockedByPolicy: [...config.diagnostics.lockedByPolicy],
      conflicts: config.diagnostics.conflicts.map((item) => ({ ...item })),
      ignoredLegacyKeys: config.diagnostics.ignoredLegacyKeys.map((item) => ({ ...item })),
      unknownKeys: config.diagnostics.unknownKeys.map((item) => ({ ...item })),
      unsupportedLayers: [...config.diagnostics.unsupportedLayers],
      unsupportedPolicy: config.diagnostics.unsupportedPolicy,
      parseErrors: config.diagnostics.parseErrors.map((item) => ({ ...item })),
    },
    capabilities: { ...input.capabilities, commands: input.capabilities.commands ?? false },
    health: {
      degraded: input.health.degraded,
      reasons: [...input.health.reasons],
      reRegistered: input.health.reRegistered,
      invocations: input.health.invocations,
    },
    session: session
      ? {
          sessionId: session.sessionId,
          turnId: session.turnId,
          tier: session.tier,
          status: session.status,
          changeCount: session.changes.length,
          placeholderCount: session.placeholders.length,
          createdAt: session.createdAt,
          reverted: session.reverted,
          reasonCode: session.reasonCode ?? null,
          originalText: session.originalText,
          enhancedText: session.enhancedText,
          changes: session.changes.map((item) => ({ ...item })),
        }
      : null,
    policyLocks: [...config.lockedByPolicy],
    metrics: input.metrics ?? {
      localApplied: 0,
      cloudApplied: 0,
      cloudAttempts: 0,
      cloudFallbacks: 0,
      guardRejected: 0,
      previews: 0,
      previewAccepted: 0,
      cacheHits: 0,
      routes: {},
    },
    preview: input.preview
      ? {
          ...input.preview,
          changes: input.preview.changes.map((item) => ({ ...item })),
          placeholders: input.preview.placeholders.map((item) => ({ ...item })),
          guard: {
            ...input.preview.guard,
            missingSlots: [...input.preview.guard.missingSlots],
            newFacts: [...input.preview.guard.newFacts],
            failures: [...input.preview.guard.failures],
            softFindings: [...input.preview.guard.softFindings],
          },
          diff: input.preview.diff.map((line) => ({ ...line })),
          review: [...input.preview.review],
        }
      : null,
  };
}

/** headless profile：一条 JSON，足以让用户与 CI 判断发生了什么 */
export function headlessPanelLine(state: PanelState): string {
  return JSON.stringify({
    event: 'prompt_enhancer_panel',
    version: state.version,
    enabled: state.enabled,
    tier: state.tier,
    degraded: state.health.degraded,
    reasons: state.health.reasons,
    hook: state.capabilities.submitHook,
    lastStatus: state.session?.status ?? null,
  });
}
