/**
 * Structural host contract.
 *
 * The real dsh runtime is a Cordis application: services are obtained through
 * declarative injection, and everything (including the agent loop) is a plugin.
 * We deliberately depend on the *shape* rather than importing the runtime
 * package, so that the plugin can be unit-tested against a mock host and can
 * survive a preview-period API rename.
 *
 * ASSUMPTION (documented in README): the host exposes a pre-submit hook in at
 * least one of the shapes listed in `SubmitHookStyle`. The adapter probes all of
 * them at mount time and degrades to slash-command mode when none is present.
 */

export interface Disposable {
  dispose(): void;
}

export interface Logger {
  debug?(message: string, meta?: unknown): void;
  info?(message: string, meta?: unknown): void;
  warn?(message: string, meta?: unknown): void;
  error?(message: string, meta?: unknown): void;
}

export interface SubmitMessage {
  text: string;
  sessionId?: string;
  turnId?: string;
  origin?: 'user' | 'subagent' | 'system';
  [key: string]: unknown;
}

export type SubmitHandler = (message: SubmitMessage) => SubmitMessage | Promise<SubmitMessage>;

export type SubmitHookStyle = 'registerPreSubmit' | 'onBeforeSubmit' | 'middleware' | 'hooks.submit';

export interface AgentLoopService {
  readonly id?: string;
  readonly version?: string;
  registerPreSubmit?(handler: SubmitHandler): Disposable;
  onBeforeSubmit?(handler: SubmitHandler): Disposable;
  use?(middleware: (message: SubmitMessage, next: (message: SubmitMessage) => unknown) => unknown): Disposable;
  hooks?: {
    submit?: {
      add?(handler: SubmitHandler): Disposable;
    };
  };
}

export interface SessionRef {
  readonly id: string;
}

export interface SessionsService {
  current?(): SessionRef | undefined;
  get?(id: string): unknown;
  /** 挂载原文只读引用；不支持时降级为内存快照 */
  setRef?(sessionId: string, key: string, value: unknown): Disposable;
}

export interface SystemPromptService {
  add?(section: { id: string; text: string; priority?: number }): Disposable;
  registerSection?(section: { id: string; text: string; priority?: number }): Disposable;
  prepend?(section: { id: string; text: string; priority?: number }): Disposable;
}

export interface LlmRequest {
  system: string;
  user: string;
  model?: string;
  signal?: AbortSignal;
}

export interface LlmService {
  complete(request: LlmRequest): Promise<{ text: string }>;
}

/** 官方工具 DSL：execute 返回规范 JSON 值，渲染交给 output.render（见 tool-dsl.md） */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: {
    /** JsonSchemaNode（官方 ValueSchemaSpec），此处只做结构化透传，不参与解析 */
    schema: unknown;
    render: (args: Record<string, unknown>, value: unknown) => Array<{ type: string; text: string }>;
    presentationMeta?: (args: Record<string, unknown>, value: unknown) => unknown;
  };
  execute: (
    args: Record<string, unknown>,
    exec: { signal?: AbortSignal },
  ) => Promise<unknown> | unknown;
}

export interface ToolsService {
  register?(tool: ToolDefinition): Disposable;
  add?(tool: ToolDefinition): Disposable;
}

export interface CommandsService {
  register?(name: string, definition: { description: string; handler: (input: string) => unknown }): Disposable;
  add?(definition: { name: string; description: string; handler: (input: string) => unknown }): Disposable;
}

export interface PanelService {
  register?(panel: { id: string; title: string; state: () => unknown }): Disposable;
  registerPanel?(panel: { id: string; title: string; state: () => unknown }): Disposable;
}

export interface HostContext {
  get<T>(name: string): T | undefined;
  effect?(callback: () => void | Disposable | (() => void)): Disposable;
  logger?: Logger;
  on?(event: string, listener: (...args: unknown[]) => void): Disposable;
}

export interface CapabilitySnapshot {
  agentLoop: boolean;
  sessions: boolean;
  systemPrompt: boolean;
  llm: boolean;
  tools: boolean;
  effect: boolean;
  /** 真实宿主 commands 服务是否可用（由 real-host 挂载结果回填） */
  commands?: boolean;
  submitHook: 'none' | 'armed' | 'alive' | 'missing' | 'changed';
  missingRequired: string[];
}
