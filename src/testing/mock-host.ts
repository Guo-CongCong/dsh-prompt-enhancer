import type {
  AgentLoopService,
  CommandsService,
  Disposable,
  HostContext,
  LlmRequest,
  LlmService,
  PanelService,
  SessionsService,
  SubmitHandler,
  SubmitMessage,
  SystemPromptService,
  ToolDefinition,
  ToolsService,
} from '../host/contract.js';
import type { RawConfig, ResolvedConfig } from '../types.js';
import { resolveConfig } from '../config.js';

export type HookStyle = 'registerPreSubmit' | 'onBeforeSubmit' | 'middleware' | 'hooks.submit' | 'none';

export interface MockHostOptions {
  hookStyle?: HookStyle;
  withSessions?: boolean;
  withEffect?: boolean;
  withTools?: boolean;
  withCommands?: boolean;
  withPanels?: boolean;
  withSystemPrompt?: boolean;
  withLlm?: boolean;
  llmResponse?: string | ((request: LlmRequest) => Promise<string> | string);
}

/**
 * 宿主替身：形状与 contract.ts 一致，用来验证插件在“有/无拦截点”“loop 被替换”
 * “effect 缺失”等条件下的行为。它不是 dsh 的模拟器，只保证接口契约。
 */
export class MockHost {
  readonly services = new Map<string, unknown>();
  readonly logs: string[] = [];
  readonly effectDisposers: Array<() => void> = [];
  readonly commands = new Map<string, (input: string) => unknown>();
  readonly tools = new Map<string, ToolDefinition>();
  readonly panels = new Map<string, { id: string; title: string; state: () => unknown }>();
  readonly llmRequests: LlmRequest[] = [];

  handlers: SubmitHandler[] = [];
  loop: AgentLoopService;
  readonly ctx: HostContext;
  readonly hookStyle: HookStyle;
  replacedLoops = 0;

  private readonly llmResponse: MockHostOptions['llmResponse'];

  constructor(options: MockHostOptions = {}) {
    this.hookStyle = options.hookStyle ?? 'registerPreSubmit';
    this.llmResponse = options.llmResponse ?? '【任务】\n改写的提示词\n\n【约束】\n- 不编造事实。';
    this.loop = this.buildLoop(this.hookStyle);
    this.services.set('agentLoop', this.loop);

    if (options.withSessions !== false) this.services.set('sessions', this.buildSessions());
    if (options.withSystemPrompt) this.services.set('systemPrompt', this.buildSystemPrompt());
    if (options.withTools) this.services.set('tools', this.buildTools());
    if (options.withCommands) this.services.set('commands', this.buildCommands());
    if (options.withPanels) this.services.set('panels', this.buildPanels());
    if (options.withLlm) this.services.set('llm', this.buildLlm());

    const host = this;
    this.ctx = {
      get<T>(name: string): T | undefined {
        return host.services.get(name) as T | undefined;
      },
      ...(options.withEffect === false
        ? {}
        : {
            effect(callback: () => void | Disposable | (() => void)): Disposable {
              const result = callback();
              let disposed = false;
              const dispose = (): void => {
                if (disposed) return;
                disposed = true;
                if (typeof result === 'function') result();
                else if (result && typeof result === 'object' && typeof result.dispose === 'function') result.dispose();
              };
              host.effectDisposers.push(dispose);
              return { dispose };
            },
          }),
      logger: {
        info: (message: string) => host.logs.push(`info:${message}`),
        warn: (message: string) => host.logs.push(`warn:${message}`),
        error: (message: string) => host.logs.push(`error:${message}`),
      },
    };
  }

  /** 模拟用户按下回车：依次经过当前 loop 的拦截器 */
  async submit(text: string, options: { sessionId?: string; turnId?: string; origin?: 'user' | 'subagent' | 'system' } = {}): Promise<SubmitMessage> {
    let message: SubmitMessage = {
      text,
      sessionId: options.sessionId ?? 'session-1',
      turnId: options.turnId ?? `turn-${Math.random().toString(36).slice(2, 8)}`,
      origin: options.origin ?? 'user',
    };
    for (const handler of [...this.handlers]) {
      const updated = await handler(message);
      if (updated) message = updated;
    }
    return message;
  }

  /** 模拟另一个插件替换了 agentLoop */
  replaceAgentLoop(style: HookStyle = this.hookStyle): AgentLoopService {
    this.handlers = [];
    this.loop = this.buildLoop(style);
    this.services.set('agentLoop', this.loop);
    this.replacedLoops += 1;
    return this.loop;
  }

  unmount(): void {
    for (const dispose of [...this.effectDisposers].reverse()) dispose();
    this.effectDisposers.length = 0;
  }

  invokeCommand(input: string): unknown {
    for (const [name, handler] of this.commands) {
      if (input.startsWith(`/${name}`)) return handler(input.slice(name.length + 1).trim());
    }
    return undefined;
  }

  private buildLoop(style: HookStyle): AgentLoopService {
    const host = this;
    const add = (handler: SubmitHandler): Disposable => {
      host.handlers.push(handler);
      let disposed = false;
      return {
        dispose: () => {
          if (disposed) return;
          disposed = true;
          const index = host.handlers.indexOf(handler);
          if (index >= 0) host.handlers.splice(index, 1);
        },
      };
    };
    const base = { id: `mock-loop-${host.services.size}-${host.replacedLoops}`, version: '0.1.0' };
    switch (style) {
      case 'registerPreSubmit':
        return { ...base, registerPreSubmit: add };
      case 'onBeforeSubmit':
        return { ...base, onBeforeSubmit: add };
      case 'hooks.submit':
        return { ...base, hooks: { submit: { add } } };
      case 'middleware':
        return {
          ...base,
          use(middleware) {
            const handler: SubmitHandler = async (message) => {
              let nexted = false;
              const next = (updated: SubmitMessage): SubmitMessage => {
                nexted = true;
                return updated;
              };
              const result = await middleware(message, next);
              if (result && typeof result === 'object' && 'text' in result) return result as SubmitMessage;
              return nexted ? (result as SubmitMessage) : message;
            };
            return add(handler);
          },
        };
      default:
        return base;
    }
  }

  private buildSessions(): SessionsService {
    const refs = new Map<string, Map<string, unknown>>();
    return {
      current: () => ({ id: 'session-1' }),
      setRef: (sessionId, key, value) => {
        const bucket = refs.get(sessionId) ?? new Map<string, unknown>();
        bucket.set(key, value);
        refs.set(sessionId, bucket);
        return { dispose: () => bucket.delete(key) };
      },
    };
  }

  private buildSystemPrompt(): SystemPromptService {
    const sections: Array<{ id: string; text: string; priority?: number }> = [];
    const add = (section: { id: string; text: string; priority?: number }): Disposable => {
      sections.push(section);
      return {
        dispose: () => {
          const index = sections.indexOf(section);
          if (index >= 0) sections.splice(index, 1);
        },
      };
    };
    return { add, registerSection: add };
  }

  private buildTools(): ToolsService {
    return {
      register: (tool) => {
        this.tools.set(tool.name, tool);
        return { dispose: () => this.tools.delete(tool.name) };
      },
    };
  }

  private buildCommands(): CommandsService {
    return {
      register: (name, definition) => {
        this.commands.set(name, definition.handler);
        return { dispose: () => this.commands.delete(name) };
      },
    };
  }

  private buildPanels(): PanelService {
    return {
      register: (panel) => {
        this.panels.set(panel.id, panel);
        return { dispose: () => this.panels.delete(panel.id) };
      },
    };
  }

  private buildLlm(): LlmService {
    return {
      complete: async (request) => {
        this.llmRequests.push(request);
        if (typeof this.llmResponse === 'function') return { text: await this.llmResponse(request) };
        return { text: this.llmResponse ?? '' };
      },
    };
  }
}

/** 测试用配置：不读磁盘，只看传入的层 */
export function testConfig(profile: RawConfig = {}, project?: RawConfig): ResolvedConfig {
  return resolveConfig({ profile, project });
}

/** 可编排时钟：每次读取推进固定步长，用于预算/超时用例 */
export class FakeClock {
  private current: number;
  constructor(start = 0, private readonly step = 0) {
    this.current = start;
  }
  now(): number {
    const value = this.current;
    this.current += this.step;
    return value;
  }
  advance(ms: number): void {
    this.current += ms;
  }
}
