import type {
  AgentLoopService,
  CapabilitySnapshot,
  CommandsService,
  Disposable,
  HostContext,
  LlmService,
  PanelService,
  SessionsService,
  SubmitHandler,
  SubmitHookStyle,
  SubmitMessage,
  SystemPromptService,
  ToolDefinition,
  ToolsService,
} from './contract.js';

export const NOOP_DISPOSABLE: Disposable = { dispose: () => undefined };

export function safeDispose(target: Disposable | null | undefined): void {
  if (!target) return;
  try {
    target.dispose();
  } catch {
    // 卸载路径不允许抛错：残留监听已由宿主回收兜底
  }
}

/** 统一消息形状，兼容字符串与对象两种提交形态 */
export function normalizeMessage(input: unknown): SubmitMessage {
  if (typeof input === 'string') return { text: input };
  if (input && typeof input === 'object' && typeof (input as { text?: unknown }).text === 'string') {
    return input as SubmitMessage;
  }
  return { text: '' };
}

export class SubmitBinding implements Disposable {
  readonly style: SubmitHookStyle;
  readonly loop: AgentLoopService;
  invocations = 0;
  lastInvokedAt = 0;
  disposed = false;

  private readonly disposable: Disposable;
  private readonly onInvoke: () => void;

  constructor(loop: AgentLoopService, style: SubmitHookStyle, disposable: Disposable, onInvoke: () => void = () => undefined) {
    this.loop = loop;
    this.style = style;
    this.disposable = disposable;
    this.onInvoke = onInvoke;
  }

  noteInvocation(): void {
    this.invocations += 1;
    this.lastInvokedAt = Date.now();
    this.onInvoke();
  }

  /** 首次提交前是 armed，首次提交后才是 alive（§3.3 第二层探测） */
  get state(): 'armed' | 'alive' {
    return this.invocations > 0 ? 'alive' : 'armed';
  }

  matches(loop: AgentLoopService | undefined): boolean {
    if (!loop || loop !== this.loop) return false;
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    safeDispose(this.disposable);
  }
}

/**
 * 按已知形态依次尝试绑定提交前拦截点。
 * 任何一种形态失败都不抛错，继续尝试下一种；全部失败返回 null，由调用方降级。
 */
export function bindSubmitHook(loop: AgentLoopService | undefined, handler: SubmitHandler): SubmitBinding | null {
  if (!loop) return null;

  const wrap = (bindingRef: { current: SubmitBinding | null }): SubmitHandler => {
    return async (message) => {
      bindingRef.current?.noteInvocation();
      return handler(normalizeMessage(message));
    };
  };

  const ref: { current: SubmitBinding | null } = { current: null };
  const wrapped = wrap(ref);

  const attempts: Array<{ style: SubmitHookStyle; mount: () => Disposable | null }> = [
    {
      style: 'registerPreSubmit',
      mount: () => (typeof loop.registerPreSubmit === 'function' ? loop.registerPreSubmit(wrapped) : null),
    },
    {
      style: 'onBeforeSubmit',
      mount: () => (typeof loop.onBeforeSubmit === 'function' ? loop.onBeforeSubmit(wrapped) : null),
    },
    {
      style: 'hooks.submit',
      mount: () => (typeof loop.hooks?.submit?.add === 'function' ? (loop.hooks.submit.add(wrapped) as Disposable) : null),
    },
    {
      style: 'middleware',
      mount: () => {
        if (typeof loop.use !== 'function') return null;
        return loop.use(async (message, next) => {
          ref.current?.noteInvocation();
          const updated = await handler(normalizeMessage(message));
          return typeof next === 'function' ? next(updated) : updated;
        }) as Disposable;
      },
    },
  ];

  for (const attempt of attempts) {
    try {
      const disposable = attempt.mount();
      if (disposable && typeof disposable.dispose === 'function') {
        const binding = new SubmitBinding(loop, attempt.style, disposable);
        ref.current = binding;
        return binding;
      }
    } catch {
      // 该形态不可用，试下一个
    }
  }
  return null;
}

export function probeCapabilities(ctx: HostContext, binding: SubmitBinding | null): CapabilitySnapshot {
  const agentLoop = Boolean(ctx.get<AgentLoopService>('agentLoop'));
  const sessions = Boolean(ctx.get<SessionsService>('sessions'));
  const effect = typeof ctx.effect === 'function';
  const missingRequired: string[] = [];
  if (!agentLoop) missingRequired.push('agentLoop');
  // sessions 缺失只影响“原文只读引用”，内存快照仍可回退，因此不算硬缺失
  if (!effect) missingRequired.push('effect');

  return {
    agentLoop,
    sessions,
    systemPrompt: Boolean(ctx.get<SystemPromptService>('systemPrompt')),
    llm: Boolean(ctx.get<LlmService>('llm')),
    tools: Boolean(ctx.get<ToolsService>('tools')),
    effect,
    commands: false,
    submitHook: binding ? binding.state : agentLoop ? 'missing' : 'none',
    missingRequired,
  };
}

/** 可回收挂载；宿主没有 effect 时返回 noop，并由能力探测判定为不兼容（§3.1） */
export function mountEffect(ctx: HostContext, callback: () => void | Disposable | (() => void)): Disposable {
  if (typeof ctx.effect === 'function') {
    try {
      const disposable = ctx.effect(callback);
      if (disposable && typeof disposable.dispose === 'function') return disposable;
    } catch {
      // 落到 noop
    }
  }
  return NOOP_DISPOSABLE;
}

export function attachSystemPrompt(service: SystemPromptService | undefined, section: { id: string; text: string; priority?: number }): Disposable | null {
  if (!service) return null;
  const attempt = service.add ?? service.registerSection ?? service.prepend;
  if (typeof attempt !== 'function') return null;
  try {
    const disposable = attempt.call(service, section);
    return disposable && typeof disposable.dispose === 'function' ? disposable : null;
  } catch {
    return null;
  }
}

export function registerTool(service: ToolsService | undefined, tool: ToolDefinition): Disposable | null {
  if (!service) return null;
  const attempt = service.register ?? service.add;
  if (typeof attempt !== 'function') return null;
  try {
    const disposable = attempt.call(service, tool);
    return disposable && typeof disposable.dispose === 'function' ? disposable : null;
  } catch {
    return null;
  }
}

export function registerCommand(
  service: CommandsService | undefined,
  name: string,
  definition: { description: string; handler: (input: string) => unknown },
): Disposable | null {
  if (!service) return null;
  try {
    if (typeof service.register === 'function') {
      const disposable = service.register(name, definition);
      return disposable && typeof disposable.dispose === 'function' ? disposable : null;
    }
    if (typeof service.add === 'function') {
      const disposable = service.add({ name, ...definition });
      return disposable && typeof disposable.dispose === 'function' ? disposable : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function registerPanel(service: PanelService | undefined, panel: { id: string; title: string; state: () => unknown }): Disposable | null {
  if (!service) return null;
  const attempt = service.register ?? service.registerPanel;
  if (typeof attempt !== 'function') return null;
  try {
    const disposable = attempt.call(service, panel);
    return disposable && typeof disposable.dispose === 'function' ? disposable : null;
  } catch {
    return null;
  }
}

/**
 * 兼容两种宿主上下文形态：Cordis 的 ctx.get(name) 与直接属性挂载。
 * 真实 dsh 的注入方式若与契约不同，只需要在这里加一层适配，不影响其余代码。
 */
export function normalizeHostContext(raw: HostContext | Record<string, unknown>): HostContext {
  const candidate = raw as HostContext;
  if (candidate && typeof candidate.get === 'function') return candidate;
  const record = raw as Record<string, unknown>;
  const context: HostContext = {
    get<T>(name: string): T | undefined {
      return record[name] as T | undefined;
    },
  };
  if (typeof record.effect === 'function') {
    context.effect = (record.effect as NonNullable<HostContext['effect']>).bind(record);
  }
  if (record.logger) context.logger = record.logger as HostContext['logger'];
  if (typeof record.on === 'function') {
    context.on = (record.on as NonNullable<HostContext['on']>).bind(record);
  }
  return context;
}

export function resolveService<T>(ctx: HostContext, name: string): T | undefined {
  try {
    return ctx.get<T>(name);
  } catch {
    return undefined;
  }
}
