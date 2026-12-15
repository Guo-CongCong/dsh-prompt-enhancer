// 诊断：确认宿主是否真的 import 了本模块（仅在调试开关下写盘）
if (process.env.DSH_PROMPT_ENHANCER_DEBUG === '1') {
  try {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = path.join(os.homedir(), '.dsh', 'prompt-enhancer');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'imported.json'), JSON.stringify({ at: new Date().toISOString() }), 'utf8');
  } catch {
    // 诊断失败忽略
  }
}

export type {
  AuditRecord,
  Budgets,
  ChangeItem,
  CloudMode,
  ConfigLayerName,
  ContextDigest,
  EffectiveConfig,
  EnhanceRequest,
  EnhanceResult,
  GuardFailure,
  GuardReport,
  IntentKind,
  Language,
  InteractionMode,
  PanelState,
  Placeholder,
  PolicyFlags,
  PreviewProposal,
  RawConfig,
  ReasonCode,
  RenderStyle,
  ResolvedConfig,
  ResultStatus,
  RuntimeMetrics,
  SessionSnapshot,
  SubmitInput,
  SubmitOutcome,
  Tier,
} from './types.js';

export { DEFAULT_BUDGETS } from './types.js';

export {
  PromptEnhancerRuntime,
  createPromptEnhancer,
  apply,
  plugin,
  name,
  inject,
  type CreatePromptEnhancerOptions,
  type PromptEnhancerConfig,
  type SlashOutcome,
} from './plugin.js';

export {
  DEFAULTS,
  LAYER_ORDER,
  flattenConfig,
  loadConfigLayers,
  resolveConfig,
  findProjectConfig,
  isDisabledInProject,
  type ConfigLayers,
} from './config.js';

export {
  runPipeline,
  type DraftCache,
  type EnhanceEngine,
  type EngineInput,
  type EngineStats,
  type LocalDraft,
  type PipelineDeps,
} from './core/pipeline.js';
export { createEnhancerEngine, type EngineOptions } from './core/engine.js';
export {
  renderPrompt,
  renderFromSlots,
  type CloudSlots,
  type RenderInput,
  type RenderOutput,
} from './core/render.js';
export { guardPrompt, type GuardInput } from './core/guard.js';
export { preprocess, type PreprocessResult } from './core/preprocess.js';
export { classifyIntent, selectTier, type ClassifyResult } from './core/classify.js';
export { SessionStore, IdempotencyStore } from './runtime/store.js';
export { CloudCache } from './runtime/cache.js';
export { AuditSink, headlessRecordLine } from './runtime/audit.js';
export { buildPanelState, headlessPanelLine, PANEL_VERSION } from './runtime/panel.js';
export type {
  AgentLoopService,
  CapabilitySnapshot,
  Disposable,
  HostContext,
  LlmService,
  SubmitMessage,
  SystemPromptService,
  ToolDefinition,
} from './host/contract.js';

/** Cordis 支持 default 导出形态，一并提供 */
export { default } from './plugin.js';
