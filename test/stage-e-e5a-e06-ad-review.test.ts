import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy, type EffectiveAccessPolicy } from '../src/core/access-policy.js';
import {
  buildAdReview,
  collectAdReviewInput,
  extractGuardedNumericTokens,
  parseAdReviewTemplate,
  renderAdReviewTemplate,
  validateAdReviewCandidate,
  withCandidateNumericGuard,
} from '../src/core/ad-review.js';
import { buildConstraintPack } from '../src/core/constraints.js';
import { buildRewriteMessages } from '../src/core/rewrite.js';
import { SessionTraceRegistry } from '../src/core/retention.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { RESULTS_FILE } from '../src/host/results-store.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_PATH = join(ROOT, 'client', 'index.js');
const SOURCE = readFileSync(CLIENT_PATH, 'utf8');
const PROJECT_A = 'aaaaaaaaaaaaaaaa';
const STATS = { steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' };
const FULL_INPUT = [
  '站点：美国站',
  '周期：2026-11-01~2026-11-30',
  '币种：USD',
  '活动层级：广告组',
  '库存标记：有货',
  '建议权限：只分析不建议',
  '金额：预算 1000 USD，ACOS 阈值 25%',
].join('\n');

function defaultNoticePayload() {
  return {
    ok: true,
    id: 'nt-1',
    sourceText: '原文abc',
    constraintText: '补充约束：必须保留金额 100 元',
    composedText: '原文abc\n补充约束：必须保留金额 100 元',
    noticeText: '',
    decision: { inject: true, reason: 'ok', schemaVersion: 1 },
    keyRequirements: {
      schemaVersion: 1,
      goal: { id: 'goal', text: '撰写 · 文档', quote: null, source: 'original', autoAdded: false, verified: false },
      hardRequirements: [],
      pendingQuestions: [],
      suggestions: [],
    },
  };
}

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    draft: '原文abc',
    draftVersionId: 'v1',
    selectionStart: 1,
    selectionEnd: 2,
    ...overrides,
  };
}

function createHarness(options: any = {}) {
  const fetchCalls: any[] = [];
  const clipboard: string[] = [];
  const storage = new Map<string, string>();
  const storageWrites: string[] = [];
  const timers: any[] = [];
  const inputCalls = {
    setDraft: [] as string[],
    setSelection: [] as any[],
    send: 0,
    submit: 0,
  };
  let snapshot: any = options.snapshot === undefined ? makeSnapshot() : options.snapshot;
  const noticePayload = options.noticePayload || defaultNoticePayload();
  let rewriteSeq = 0;
  const rt: any = {
    hooks: [],
    hookIndex: 0,
    dirty: false,
    first: true,
    pendingEffects: [],
    focusedNode: null,
    tree: null,
    refObjects: [],
    documentListeners: new Map<string, Array<{ fn: any; capture: boolean }>>(),
    windowListeners: new Map<string, any[]>(),
  };
  let currentRt: any = null;

  function depsEqual(a: any, b: any) {
    if (!a || !b) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false;
    return true;
  }
  function scheduleEffect(fn: any, deps: any) {
    const r = currentRt;
    const idx = r.hookIndex++;
    let slot = r.hooks[idx];
    if (!slot) slot = r.hooks[idx] = { kind: 'effect', deps: null, cleanup: null, initialized: false };
    const changed = !slot.initialized || !deps || !depsEqual(slot.deps, deps);
    slot.deps = deps ? deps.slice() : null;
    slot.initialized = true;
    if (changed) r.pendingEffects.push({ idx, fn });
  }

  const React: any = {
    createElement(type: any, props: any, ...kids: any[]) {
      const nextProps = props ? { ...props } : {};
      if (kids.length === 1) nextProps.children = kids[0];
      else if (kids.length > 1) nextProps.children = kids;
      return { __el: true, type, props: nextProps };
    },
    useState(init: any) {
      const r = currentRt;
      const idx = r.hookIndex++;
      if (!(idx in r.hooks)) {
        const value = typeof init === 'function' ? init() : init;
        const setter = (next: any) => {
          const slot = r.hooks[idx];
          const prev = slot.value;
          const resolved = typeof next === 'function' ? next(prev) : next;
          if (Object.is(resolved, prev)) return;
          slot.value = resolved;
          r.dirty = true;
        };
        r.hooks[idx] = { kind: 'state', value, setter };
      }
      return [r.hooks[idx].value, r.hooks[idx].setter];
    },
    useRef(init: any) {
      const r = currentRt;
      const idx = r.hookIndex++;
      if (!(idx in r.hooks)) r.hooks[idx] = { kind: 'ref', current: init };
      return r.hooks[idx];
    },
    useCallback(fn: any, deps: any) {
      const r = currentRt;
      const idx = r.hookIndex++;
      const prev = r.hooks[idx];
      if (!prev || !depsEqual(prev.deps, deps)) r.hooks[idx] = { kind: 'callback', fn, deps: deps ? deps.slice() : null };
      return r.hooks[idx].fn;
    },
    useEffect(fn: any, deps?: any) {
      scheduleEffect(fn, deps);
    },
    useLayoutEffect(fn: any, deps?: any) {
      scheduleEffect(fn, deps);
    },
  };

  const documentObj: any = {
    body: {
      tagName: 'BODY',
      style: {},
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
      focus() {
        documentObj.activeElement = documentObj.body;
      },
    },
    documentElement: { tagName: 'HTML', style: {}, clientWidth: 1280, clientHeight: 800 },
    activeElement: null,
    querySelector(selector: string) {
      const root = rt.tree;
      if (!root) return null;
      return queryAll(root, selector, true)[0] || null;
    },
    querySelectorAll(selector: string) {
      const root = rt.tree;
      if (!root) return [];
      return queryAll(root, selector, true);
    },
    addEventListener(type: string, fn: any, capture?: any) {
      const list = rt.documentListeners.get(type) || [];
      list.push({ fn, capture: Boolean(capture) });
      rt.documentListeners.set(type, list);
    },
    removeEventListener(type: string, fn: any, capture?: any) {
      const list = rt.documentListeners.get(type) || [];
      rt.documentListeners.set(
        type,
        list.filter((entry: any) => !(entry.fn === fn && entry.capture === Boolean(capture))),
      );
    },
    dispatch(type: string, target: any) {
      const list = (rt.documentListeners.get(type) || []).slice();
      for (const entry of list) entry.fn({ type, target });
    },
    createElement() {
      return makeHost('div', {});
    },
  };
  documentObj.activeElement = documentObj.body;

  const windowObj: any = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type: string, fn: any) {
      const list = rt.windowListeners.get(type) || [];
      list.push(fn);
      rt.windowListeners.set(type, list);
    },
    removeEventListener(type: string, fn: any) {
      const list = rt.windowListeners.get(type) || [];
      rt.windowListeners.set(type, list.filter((entry: any) => entry !== fn));
    },
    dispatch(type: string) {
      const list = (rt.windowListeners.get(type) || []).slice();
      for (const fn of list) fn({ type });
    },
    document: documentObj,
    localStorage: null,
  };

  function matchesSelector(node: any, selector: string): boolean {
    if (!node || !node.props) return false;
    for (const rawPart of String(selector).split(',')) {
      let part = rawPart.trim();
      if (!part) continue;
      if (part.endsWith(':not([tabindex="-1"])')) part = part.slice(0, -':not([tabindex="-1"])'.length);
      if (part.startsWith('.')) {
        if (typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes(part.slice(1))) return true;
      } else if (/^[a-zA-Z0-9]+$/.test(part)) {
        if (String(node.type).toLowerCase() === part.toLowerCase()) return true;
      } else {
        const m = part.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/);
        if (m) {
          const name = m[1];
          const expected = m[2];
          if (expected === undefined) {
            if (name in node.props && node.props[name] !== undefined && node.props[name] !== null && node.props[name] !== false) return true;
          } else if (String(node.props[name]) === expected) {
            return true;
          }
        }
      }
    }
    return false;
  }

  function descendants(root: any): any[] {
    const out: any[] = [];
    const walk = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          if (child && typeof child === 'object') {
            out.push(child);
            walk(child);
          }
        }
      }
    };
    walk(root);
    return out;
  }

  function queryAll(root: any, selector: string, allowRoot = false): any[] {
    if (!root || typeof root !== 'object') return [];
    const pool = [];
    if (allowRoot) pool.push(root);
    pool.push(...descendants(root));
    return pool.filter((node) => matchesSelector(node, selector));
  }

  function makeHost(type: string, props: any) {
    const node: any = {
      type,
      tagName: String(type).toUpperCase(),
      props,
      children: [],
      parent: null,
      focusCalls: 0,
      scrollTop: 0,
      scrollHeight: 1000,
      clientHeight: 200,
      clientWidth: 100,
      style: props.style || {},
      isConnected: true,
      offsetParent: {},
      hidden: props.hidden === true,
      disabled: props.disabled === true,
    };
    node.focus = () => {
      if (node.disabled) return;
      node.focusCalls += 1;
      rt.focusedNode = node;
      documentObj.activeElement = node;
      documentObj.dispatch('focusin', node);
    };
    node.blur = () => {};
    node.scrollIntoView = () => {};
    node.setSelectionRange = () => {};
    node.getBoundingClientRect = () => ({ top: 0, bottom: 20, left: 0, right: 100, width: 100, height: 20 });
    node.querySelector = (selector: string) => queryAll(node, selector, false)[0] || null;
    node.querySelectorAll = (selector: string) => queryAll(node, selector, false);
    node.addEventListener = () => {};
    node.removeEventListener = () => {};
    node.appendChild = () => {};
    node.removeChild = () => {};
    node.remove = () => {};
    node.contains = (target: any) => {
      let cur = target;
      while (cur) {
        if (cur === node) return true;
        cur = cur.parent || null;
      }
      return false;
    };
    node.classList = {
      contains(token: string) {
        return typeof props.className === 'string' && props.className.split(/\s+/).includes(token);
      },
    };
    node.getAttribute = (name: string) => {
      if (name === 'disabled') return props.disabled ? '' : null;
      if (name === 'aria-hidden') return props['aria-hidden'] !== undefined ? String(props['aria-hidden']) : null;
      if (name in props && props[name] !== undefined && props[name] !== null) return String(props[name]);
      return null;
    };
    node.click = () => {
      if (typeof props.onClick === 'function') return props.onClick({});
      return undefined;
    };
    return node;
  }

  function materialize(raw: any): any {
    if (raw === null || raw === undefined || raw === false || raw === true) return null;
    if (typeof raw === 'string' || typeof raw === 'number') return String(raw);
    if (Array.isArray(raw)) {
      const list: any[] = [];
      for (const item of raw) {
        const m = materialize(item);
        if (Array.isArray(m)) list.push(...m);
        else if (m !== null && m !== undefined) list.push(m);
      }
      return list;
    }
    if (raw && raw.__el) {
      const props = raw.props || {};
      if (typeof raw.type === 'function') return materialize(raw.type(props));
      const node = makeHost(String(raw.type), props);
      const kids = materialize(props.children);
      node.children = Array.isArray(kids) ? kids : kids == null ? [] : [kids];
      for (const child of node.children) {
        if (child && typeof child === 'object') child.parent = node;
      }
      if (props.ref && typeof props.ref === 'object') {
        props.ref.current = node;
        rt.refObjects.push(props.ref);
      } else if (typeof props.ref === 'function') {
        props.ref(node);
      }
      return node;
    }
    return raw;
  }

  function renderOnce() {
    for (const ref of rt.refObjects) {
      if (ref && typeof ref === 'object' && 'current' in ref) ref.current = null;
    }
    rt.refObjects = [];
    rt.hookIndex = 0;
    rt.pendingEffects = [];
    currentRt = rt;
    let raw: any;
    try {
      raw = Dock(props);
    } finally {
      currentRt = null;
    }
    rt.tree = materialize(raw);
    rt.dirty = false;
    const effects = rt.pendingEffects.slice();
    for (const eff of effects) {
      const slot = rt.hooks[eff.idx];
      if (slot && typeof slot.cleanup === 'function') {
        const cleanup = slot.cleanup;
        slot.cleanup = null;
        cleanup();
      }
      if (slot && slot.removed) continue;
      const cleanup = eff.fn();
      if (slot && !slot.removed) slot.cleanup = typeof cleanup === 'function' ? cleanup : null;
    }
  }

  function flush() {
    let guard = 0;
    while ((rt.first || rt.dirty) && guard < 100) {
      rt.first = false;
      renderOnce();
      guard += 1;
    }
    if (guard >= 100) throw new Error('fake react render loop did not settle');
  }

  function textOf(x: any): string {
    if (x === null || x === undefined || x === false || x === true) return '';
    if (typeof x === 'string' || typeof x === 'number') return String(x);
    if (Array.isArray(x)) return x.map(textOf).join('');
    if (x.children) return x.children.map(textOf).join('');
    return '';
  }

  function allNodes(): any[] {
    const out: any[] = [];
    const walk = (node: any) => {
      if (!node || typeof node !== 'object') return;
      out.push(node);
      if (Array.isArray(node.children)) node.children.forEach(walk);
    };
    walk(rt.tree);
    return out;
  }

  const localStorageObj = {
    getItem(key: string) {
      return storage.has(key) ? storage.get(key) : null;
    },
    setItem(key: string, value: string) {
      storageWrites.push(String(key));
      storage.set(String(key), String(value));
    },
    removeItem(key: string) {
      storage.delete(String(key));
    },
    key() {
      return null;
    },
    get length() {
      return storage.size;
    },
  };
  windowObj.localStorage = localStorageObj;

  const timerStub = (fn: any, ms?: number) => {
    const id = timers.length + 1;
    timers.push({ id, fn, ms: Number(ms) || 0, cleared: false });
    return id;
  };
  const clearTimerStub = (id: any) => {
    const found = timers.find((item: any) => item.id === id);
    if (found) found.cleared = true;
  };

  const fetchImpl = async (url: any, init?: any) => {
    const u = String(url);
    fetchCalls.push({ url: u, init: init || null });
    let payload: any = { ok: true };
    if (options.failConstraints && u.includes('/prompt-enhancer/constraints')) {
      payload = { ok: false, error: 'stub failure' };
    } else if (u.includes('/prompt-enhancer/state')) {
      payload = {
        ok: true,
        projectId: 'proj-1',
        persistenceEnabled: options.persistenceEnabled !== false,
        trace: { enabled: false },
        policy: { allowed: true, channels: { localTemplate: true } },
      };
    } else if (u.includes('/prompt-enhancer/constraints')) {
      let reqBody: any = {};
      try {
        reqBody = JSON.parse(String(init && init.body ? init.body : '{}'));
      } catch {
        reqBody = {};
      }
      payload = typeof noticePayload === 'function' ? noticePayload(reqBody) : noticePayload;
    } else if (u.includes('/prompt-enhancer/rewrite/capabilities')) {
      payload = { ok: true, streaming: false };
    } else if (/\/prompt-enhancer\/rewrite(?:\?|$)/.test(u)) {
      let body: any = {};
      try {
        body = JSON.parse(String(init && init.body ? init.body : '{}'));
      } catch {
        body = {};
      }
      rewriteSeq += 1;
      payload = {
        ok: true,
        id: `rw-${rewriteSeq}`,
        text: body.stage === 'refine' ? `按要求重生成：${body.baseText || ''}` : '扩写结果正文',
        provider: 'local-template',
        model: 'local-model',
        intent: 'general',
        sourceText: body.sourceText,
        constraintText: body.constraintText,
        baseText: body.baseText,
        stage: body.stage,
        sessionId: body.sessionId,
        draftVersionId: body.draftVersionId,
        requestId: body.requestId,
        decision: { inject: true, reason: 'ok', schemaVersion: 1 },
        keyRequirements: defaultNoticePayload().keyRequirements,
        constraintLedger: body.constraintLedger,
        ...(typeof options.rewriteAdReview === 'function'
          ? { adReview: options.rewriteAdReview(body) }
          : options.rewriteAdReview
            ? { adReview: options.rewriteAdReview }
            : {}),
      };
    } else if (u.includes('/draft/version')) {
      payload = { ok: true };
    } else if (/\/prompt-enhancer\/results\/[^/?]+\/applied/.test(u)) {
      payload = { ok: true };
    } else if (/\/prompt-enhancer\/results\/[^/?]+/.test(u) && (!init || !init.method || init.method === 'GET')) {
      payload = {
        ok: true,
        item: options.resultItem || {
          id: 'res-1',
          text: '扩写详情正文',
          stage: 'expand',
          provider: 'local-template',
          model: 'local-model',
          at: '2026-12-30T00:00:00.000Z',
          applied: false,
        },
      };
    } else if (u.includes('/prompt-enhancer/providers/health')) {
      payload = { ok: true, items: [] };
    } else if (u.includes('/prompt-enhancer/providers')) {
      payload = { ok: true, items: [], activeId: null };
    } else if (u.includes('/prompt-enhancer/retention')) {
      payload = { ok: true, layers: [] };
    } else if (u.includes('/prompt-enhancer/history')) {
      payload = { ok: true, items: [] };
    } else if (u.includes('/prompt-enhancer/results')) {
      if (init && init.method === 'DELETE') payload = { ok: true };
      else payload = { ok: true, items: options.resultsItems || [], matched: (options.resultsItems || []).length, total: (options.resultsItems || []).length };
    }
    return { ok: true, status: 200, json: async () => payload };
  };

  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    navigator: {
      clipboard: {
        writeText: async (value: any) => {
          clipboard.push(String(value));
        },
      },
    },
    localStorage: localStorageObj,
    fetch: fetchImpl,
    setTimeout: timerStub,
    clearTimeout: clearTimerStub,
    setInterval: () => {
      const id = timers.length + 1;
      timers.push({ id, fn: () => {}, ms: 200, cleared: false });
      return id;
    },
    clearInterval: clearTimerStub,
    console,
    AbortController,
    TextDecoder,
    URL,
    URLSearchParams,
  });

  let captured: any;
  windowObj.__ModuleLoader__ = {
    load(definition: any) {
      captured = definition;
    },
  };
  vm.runInContext(SOURCE, context, { filename: CLIENT_PATH });
  assert.ok(captured, 'client bundle 应通过 __ModuleLoader__.load 注册');
  const languages: Record<string, Record<string, string>> = {};
  let Dock: any = null;
  const client = captured.factory((name: string) => {
    if (name === 'react') return React;
    if (name === 'react-dom') return {};
    throw new Error(`unexpected client require: ${name}`);
  });
  const ctx: any = {
    effect(fn: any) {
      fn();
      return () => {};
    },
    locale: {
      register(_ns: string, lang: string, dict: Record<string, string>) {
        languages[lang] = dict;
        return () => {};
      },
      bind() {
        return (key: string) => (languages.zh && languages.zh[key]) || (languages.en && languages.en[key]) || key;
      },
    },
    slots: {
      inject(_name: string, fn: any) {
        return fn();
      },
      register(_spec: any, component: any) {
        Dock = component;
        return () => {};
      },
    },
  };
  client.apply(ctx);
  assert.ok(Dock, 'client.apply 应注册 Dock 组件');

  const inputActions: any = {
    setDraft(value: string) {
      inputCalls.setDraft.push(value);
      if (typeof options.onSetDraft === 'function') options.onSetDraft(value);
    },
    setSelection(selection: any) {
      inputCalls.setSelection.push({ ...selection });
    },
    send() {
      inputCalls.send += 1;
    },
    submit() {
      inputCalls.submit += 1;
    },
  };
  const props: any = {
    useInput(selector: any) {
      return selector(snapshot);
    },
    inputActions,
  };

  const harness: any = {
    rt,
    document: documentObj,
    window: windowObj,
    inputCalls,
    fetchCalls,
    clipboard,
    storageWrites,
    timers,
    get snapshot() {
      return snapshot;
    },
    setSnapshot(next: any) {
      snapshot = next;
      rt.dirty = true;
      flush();
    },
    flush,
    async settle(rounds = 16) {
      for (let i = 0; i < rounds; i += 1) {
        flush();
        await Promise.resolve();
        await Promise.resolve();
      }
      flush();
    },
    runTimers(predicate?: (t: any) => boolean) {
      const matched = timers.filter((t: any) => !t.cleared && (!predicate || predicate(t)));
      for (const t of matched) {
        t.cleared = true;
        t.fn();
      }
      flush();
      return matched.length;
    },
    all() {
      return allNodes();
    },
    find(predicate: (node: any) => boolean) {
      return allNodes().find(predicate) || null;
    },
    filter(predicate: (node: any) => boolean) {
      return allNodes().filter(predicate);
    },
    byAttr(name: string, value?: any) {
      return allNodes().filter((node) => {
        if (!node.props || !(name in node.props)) return false;
        if (value === undefined) return true;
        return node.props[name] === value;
      });
    },
    byAction(action: string) {
      return harness.byAttr('data-pe-action', action).filter((node: any) => typeof node.props.onClick === 'function' || node.type === 'button');
    },
    byClass(token: string) {
      return allNodes().filter((node) => {
        const cn = node.props && node.props.className;
        return typeof cn === 'string' && cn.split(/\s+/).includes(token);
      });
    },
    byText(text: string) {
      return allNodes().filter((node) => node.type === 'button' && textOf(node) === text);
    },
    text(node: any) {
      return textOf(node);
    },
    focus(node: any) {
      assert.ok(node, 'focus target should exist');
      node.focus();
      flush();
    },
    setActive(el: any) {
      documentObj.activeElement = el;
    },
    click(node: any, eventOverrides: any = {}) {
      assert.ok(node, 'click target should exist');
      if (node.props && node.props.disabled) return undefined;
      const event: any = {
        type: 'click',
        target: node,
        currentTarget: node,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.propagationStopped = true;
        },
        ...eventOverrides,
      };
      if (typeof node.props.onClick === 'function') return node.props.onClick(event);
      return undefined;
    },
    change(node: any, value: string) {
      assert.ok(node, 'change target should exist');
      if (typeof node.props.onChange === 'function') node.props.onChange({ target: { value } });
      flush();
    },
    dispatchKey(node: any, key: string, extra: any = {}) {
      assert.ok(node, 'key target should exist');
      const event: any = {
        type: 'keydown',
        key,
        target: node,
        currentTarget: node,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.propagationStopped = true;
        },
        ...extra,
      };
      let cur = node;
      while (cur && !event.propagationStopped) {
        if (cur.props && typeof cur.props.onKeyDown === 'function') cur.props.onKeyDown(event);
        cur = cur.parent;
      }
      flush();
      return event;
    },
    compositionStart(node: any) {
      assert.ok(node, 'composition start target should exist');
      let cur = node;
      while (cur) {
        if (cur.props && typeof cur.props.onCompositionStart === 'function') cur.props.onCompositionStart({ target: node });
        cur = cur.parent;
      }
      flush();
    },
    compositionEnd(node: any) {
      assert.ok(node, 'composition end target should exist');
      let cur = node;
      while (cur) {
        if (cur.props && typeof cur.props.onCompositionEnd === 'function') cur.props.onCompositionEnd({ target: node });
        cur = cur.parent;
      }
      flush();
    },
    dispatchWindow(type: string) {
      windowObj.dispatch(type);
      flush();
    },
    guard() {
      return harness.byAttr('data-pe-write-guard', 'true')[0] || null;
    },
    guardAttr(name: string) {
      const node = harness.byAttr(name)[0];
      return node ? textOf(node) : null;
    },
    liveNode() {
      return harness.byClass('pe-live')[0] || null;
    },
    liveText() {
      return textOf(harness.liveNode());
    },
    toastText() {
      const node = harness.byClass('pe-toast-text')[0];
      return node ? textOf(node) : '';
    },
    bodyNode() {
      return harness.byClass('pe-body')[0] || null;
    },
    drawer() {
      return harness.byClass('pe-drawer')[0] || null;
    },
    fetchCount() {
      return fetchCalls.length;
    },
    fetchUrlsSince(start: number) {
      return fetchCalls.slice(start).map((item) => item.url);
    },
  };

  flush();
  return harness;
}

async function openDrawer(h: any) {
  const main = h.byClass('pe-dock-main')[0];
  assert.ok(main, 'dock main trigger should exist');
  h.click(main);
  await h.settle();
}

async function generateNotice(h: any) {
  const gen = h.byAttr('data-pe-action', 'generate-notice').find((n: any) => !n.props.disabled);
  assert.ok(gen, 'generate-notice button should exist');
  h.click(gen);
  await h.settle();
}

async function openAndGenerate(h: any) {
  await openDrawer(h);
  await generateNotice(h);
}

async function generateFull(h: any) {
  const tabFull = h.filter((n: any) => n.props && n.props.role === 'tab' && h.text(n).includes('扩写结果'))[0];
  assert.ok(tabFull, 'full tab should exist');
  h.click(tabFull);
  await h.settle();
  const gen = h.byAttr('data-pe-action', 'generate-full').find((n: any) => !n.props.disabled && typeof n.props.onClick === 'function');
  assert.ok(gen, 'generate-full button should exist');
  h.click(gen);
  await h.settle();
}

async function openNoticeAndFull(h: any) {
  await openAndGenerate(h);
  await generateFull(h);
}

async function enterEditDirty(h: any) {
  const editStart = h.byAttr('data-pe-action', 'edit-start').find((n: any) => typeof n.props.onClick === 'function');
  assert.ok(editStart, 'edit-start should exist');
  h.click(editStart);
  await h.settle();
  const area = h.byClass('pe-edit-area')[0];
  assert.ok(area, 'edit textarea should exist');
  h.change(area, '未保存的手改内容');
  await h.settle();
}

function applyButton(h: any) {
  const node = h
    .filter(
      (item: any) =>
        item.type === 'button' &&
        item.props &&
        item.props.title === '替换输入框当前内容，写入后可撤销' &&
        typeof item.props.onClick === 'function',
    )[0];
  assert.ok(node, 'apply button should exist');
  return node;
}

function undoButton(h: any) {
  return h.byText('撤销写入')[0] || null;
}

function copyButton(h: any) {
  return (
    h.filter(
      (item: any) =>
        item.type === 'button' &&
        typeof item.props.onClick === 'function' &&
        /^(复制结果|复制上次结果)$/.test(h.text(item).trim()),
    )[0] || null
  );
}

function focusIs(h: any, node: any, message: string) {
  assert.ok(h.document.activeElement === node, message);
}

// ---------- E5a 路由本地桩（0 真模型 / 0 真外连 / 0 真等待） ----------
function makeWebServer() {
  const routes = new Map<string, (req: any, res: any) => unknown>();
  return {
    routes,
    register(route: { path: string; handler: (req: any, res: any) => unknown }) {
      routes.set(route.path, route.handler);
      return () => routes.delete(route.path);
    },
  };
}
function makeRes() {
  const emitter = new EventEmitter();
  const out = { status: 0, body: '' };
  const res: any = {
    out,
    writableEnded: false,
    writeHead(status: number) {
      out.status = status;
    },
    flushHeaders() {},
    write(chunk: string) {
      out.body += chunk;
      return true;
    },
    end(body?: string) {
      if (typeof body === 'string') out.body += body;
      this.writableEnded = true;
    },
    on(event: 'close', listener: () => void) {
      emitter.on(event, listener);
    },
    off(event: 'close', listener: () => void) {
      emitter.off(event, listener);
    },
    emit(event: 'close') {
      emitter.emit(event);
    },
  };
  return res;
}
function makeReq(method: string, url: string, payload?: unknown) {
  if (payload === undefined) return { method, url };
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return Object.assign(Readable.from([Buffer.from(raw, 'utf8')]), { method, url });
}
function findHandler(server: ReturnType<typeof makeWebServer>, url: string) {
  const pathname = new URL(url, 'http://127.0.0.1').pathname;
  let handler = server.routes.get(pathname);
  if (!handler) {
    let best = '';
    for (const candidate of server.routes.keys()) {
      if ((pathname === candidate || pathname.startsWith(`${candidate}/`)) && candidate.length > best.length) {
        best = candidate;
        handler = server.routes.get(candidate);
      }
    }
  }
  return handler;
}
async function call(server: ReturnType<typeof makeWebServer>, method: string, path: string, payload?: unknown) {
  const url = `${PREVIEW_ROUTE_PREFIX}${path}`;
  const handler = findHandler(server, url);
  assert.ok(handler, `route not mounted: ${method} ${url}`);
  const res = makeRes();
  await handler(makeReq(method, url, payload), res);
  const raw = res.out.body;
  let body: any = {};
  try {
    body = raw.trim().length > 0 ? JSON.parse(raw) : {};
  } catch {
    body = {};
  }
  return { status: res.out.status, raw, body };
}
function streamEvents(raw: string): Array<Record<string, any>> {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, any>);
}
function defaultProfile(overrides: Record<string, unknown> = {}) {
  return {
    interaction: { mode: 'auto' },
    cloud: { enabled: true, retry: 0 },
    channel: { hostModel: true, ownKey: true },
    telemetry: { enabled: true },
    persistence: { enabled: true },
    ...overrides,
  };
}
interface RouteEnv {
  server: ReturnType<typeof makeWebServer>;
  dir: string;
  trace: SessionTraceRegistry;
  config: ReturnType<typeof resolveConfig>;
  llmInputs: Array<Record<string, any>>;
  llmCalls: () => number;
  fetchCalls: () => number;
  allow: { value: boolean };
  cleanup: () => void;
}
function mountRoute(options: {
  stateDir?: string;
  profile?: Record<string, unknown>;
  llm?: { complete: (input: Record<string, unknown>) => Promise<unknown> };
  policyFactory?: () => EffectiveAccessPolicy;
} = {}): RouteEnv {
  const dir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'pe-e5a-route-'));
  const owned = !options.stateDir;
  const previousState = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const config = resolveConfig({ profile: (options.profile ?? defaultProfile()) as never });
  const server = makeWebServer();
  const allow = { value: true };
  const trace = new SessionTraceRegistry();
  const llmInputs: Array<Record<string, any>> = [];
  let llmCalls = 0;
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('E5a 禁止真实外连');
  }) as unknown as typeof fetch;
  const llm = options.llm
    ? {
        complete: async (input: Record<string, unknown>) => {
          llmCalls += 1;
          llmInputs.push({ ...input });
          return options.llm!.complete(input);
        },
      }
    : undefined;
  const policyOf = (runtimeEnabled: boolean, revision = 1): EffectiveAccessPolicy =>
    computeAccessPolicy({
      disposed: false,
      configuredEnabled: config.values.enabled,
      runtimeEnabled,
      managedLocked: false,
      pathDisabled: false,
      cloudEnabled: config.values.cloudEnabled,
      channelHostModel: config.values.channelHostModel,
      channelOwnKey: config.values.channelOwnKey,
      channelAllowedProviders: config.values.channelAllowedProviders,
      revision,
      providerFingerprint: 'e5a:test',
    });
  const report = mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config,
    stateDir: dir,
    snapshot: () => STATS,
    trace,
    ...(llm ? { llm } : {}),
    policy: options.policyFactory ? options.policyFactory : () => policyOf(allow.value, 1),
  } as never);
  assert.equal(report.mounted, true);
  return {
    server,
    dir,
    trace,
    config,
    llmInputs,
    llmCalls: () => llmCalls,
    fetchCalls: () => fetchCalls,
    allow,
    cleanup: () => {
      report.dispose?.();
      globalThis.fetch = originalFetch;
      if (previousState === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
      else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousState;
      if (owned) rmSync(dir, { recursive: true, force: true });
    },
  };
}
function refineBody(sourceText: string, extra: Record<string, unknown> = {}) {
  return {
    stage: 'refine',
    sourceText,
    constraintText: '复盘约束：严格按本次输入列事实，金额与阈值保持原币种单位。',
    text: '补充要求：按广告复盘模板输出，保留 1000 USD 与 25%',
    tier: 'standard',
    sessionId: 'sess-e5a',
    requestId: 'req-e5a',
    projectId: PROJECT_A,
    ...extra,
  };
}
function hasKey(obj: unknown, key: string): boolean {
  return Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key));
}

test('E5a ① 未带 template：/constraints 与 /preview 无 adReview 键，约束包与旧分支字节一致', async () => {
  const env = mountRoute();
  try {
    const res = await call(env.server, 'POST', '/constraints', { text: FULL_INPUT, sessionId: 'sess-r1' });
    assert.equal(res.body.ok, true, JSON.stringify(res.body).slice(0, 300));
    assert.equal(hasKey(res.body, 'adReview'), false, '未启用不得出现 adReview 键');
    assert.equal(res.raw.includes('"adReview"'), false);
    const baseline = buildConstraintPack(FULL_INPUT, env.config);
    assert.ok(baseline);
    assert.equal(res.body.constraintText, baseline!.constraintText, '未启用约束包应与旧分支字节一致');
    assert.equal(res.body.noticeText, baseline!.noticeText);
    assert.equal(res.body.composedText, baseline!.composedText);
    assert.equal(res.body.constraintText.includes('广告复盘模板'), false);

    const preview = await call(env.server, 'POST', '/preview', { text: FULL_INPUT, view: 'notice' });
    assert.equal(preview.body.ok, true, JSON.stringify(preview.body).slice(0, 300));
    assert.equal(hasKey(preview.body, 'adReview'), false);
    assert.equal(preview.raw.includes('"adReview"'), false);
    const nullTemplate = await call(env.server, 'POST', '/constraints', { text: FULL_INPUT, template: null });
    assert.equal(nullTemplate.body.ok, true);
    assert.equal(hasKey(nullTemplate.body, 'adReview'), false, 'template:null 不启用');
    assert.equal(nullTemplate.body.constraintText, baseline!.constraintText);
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5a ② 未带 template：/rewrite 与 /rewrite/stream 无 adReview 键，prompt 无模板块', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: FULL_INPUT }) } });
  try {
    const body = refineBody(FULL_INPUT, { sessionId: 'sess-r2-plain', requestId: 'req-r2-plain' });
    const plain = await call(env.server, 'POST', '/rewrite', body);
    assert.equal(plain.body.ok, true, JSON.stringify(plain.body).slice(0, 300));
    assert.equal(hasKey(plain.body, 'adReview'), false);
    assert.equal(plain.raw.includes('"adReview"'), false);
    const systemPlain = String(env.llmInputs[0]?.system ?? '');
    const userPlain = String(env.llmInputs[0]?.user ?? '');

    const stream = await call(env.server, 'POST', '/rewrite/stream', {
      ...body,
      sessionId: 'sess-r2-stream',
      requestId: 'req-r2-stream',
    });
    const events = streamEvents(stream.raw);
    const done = events.find((event) => event.type === 'done');
    assert.ok(done, `流式必须有 done: ${stream.raw.slice(0, 300)}`);
    assert.equal(hasKey(done!.payload, 'adReview'), false);
    assert.equal(JSON.stringify(events).includes('"adReview"'), false);
    assert.equal(env.llmInputs.length, 2);
    assert.equal(String(env.llmInputs[1]?.system ?? ''), systemPlain, '普通/流式默认 prompt 应一致');
    assert.equal(String(env.llmInputs[1]?.user ?? ''), userPlain);
    assert.equal(systemPlain.includes('## 广告复盘模板'), false);
    assert.equal(systemPlain.includes('广告复盘模板（硬约束'), false);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5a ③ template=ad_review：/constraints 新增七要素模板段，adReview 完整且 source=current_request', async () => {
  const env = mountRoute();
  try {
    const first = await call(env.server, 'POST', '/constraints', {
      text: FULL_INPUT,
      template: 'ad_review',
      sessionId: 'sess-r3-a',
      requestId: 'req-r3-a',
    });
    assert.equal(first.body.ok, true, JSON.stringify(first.body).slice(0, 300));
    const ar = first.body.adReview;
    assert.equal(ar.schemaVersion, 1);
    assert.equal(ar.enabled, true);
    assert.equal(ar.template, 'ad_review');
    assert.equal(ar.source, 'current_request');
    assert.deepEqual(ar.sourceFields, ['text']);
    assert.equal(ar.fields.site.value, '美国站');
    assert.equal(ar.fields.period.value, '2026-11-01~2026-11-30');
    assert.equal(ar.fields.currency.value, 'USD');
    assert.equal(ar.fields.campaignLevel.value, '广告组');
    assert.equal(ar.fields.inventoryFlag.value, '有货');
    assert.equal(ar.fields.recommendationPermission.value, 'forbidden');
    assert.equal(ar.gaps.length, 0);
    assert.equal(ar.numericGuard.passed, true);
    assert.equal(ar.numericGuard.unsupportedCount, 0);
    assert.ok(ar.numericGuard.checked >= 2);
    assert.equal(first.body.constraintText.includes('广告复盘模板'), true);
    assert.equal(first.body.constraintText.includes('不输出可执行优化建议'), true);
    assert.equal(first.body.constraintText.includes('1000 USD'), true);
    assert.equal(first.body.constraintText.includes('25%'), true);
    assert.equal(first.body.noticeText.includes('广告复盘模板'), true);

    const second = await call(env.server, 'POST', '/constraints', {
      text: FULL_INPUT,
      template: 'ad_review',
      sessionId: 'sess-r3-b',
      requestId: 'req-r3-b',
    });
    assert.deepEqual(second.body.adReview, ar, '同输入抽取必须稳定');
    assert.equal(second.body.constraintText, first.body.constraintText);
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5a ④ template=ad_review：/preview 与 /constraints 同源抽取一致，/rewrite 响应带 current_request adReview', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: FULL_INPUT }) } });
  try {
    const constraints = await call(env.server, 'POST', '/constraints', { text: FULL_INPUT, template: 'ad_review' });
    const preview = await call(env.server, 'POST', '/preview', { text: FULL_INPUT, template: 'ad_review', view: 'notice' });
    assert.equal(preview.body.ok, true, JSON.stringify(preview.body).slice(0, 300));
    assert.equal(preview.body.adReview.source, 'current_request');
    assert.deepEqual(preview.body.adReview, constraints.body.adReview);
    const rewrite = await call(env.server, 'POST', '/rewrite', refineBody(FULL_INPUT, { template: 'ad_review' }));
    assert.equal(rewrite.body.ok, true, JSON.stringify(rewrite.body).slice(0, 300));
    assert.equal(rewrite.body.adReview.source, 'current_request');
    assert.equal(rewrite.body.adReview.template, 'ad_review');
    assert.deepEqual(rewrite.body.adReview.fields, constraints.body.adReview.fields);
    assert.deepEqual(rewrite.body.adReview.gaps, constraints.body.adReview.gaps);
    assert.deepEqual(rewrite.body.adReview.sourceFields, ['sourceText', 'constraintText', 'text']);
    assert.equal(rewrite.body.adReview.numericGuard.passed, true);
    const system = String(env.llmInputs[0]?.system ?? '');
    assert.equal(system.includes('广告复盘模板'), true, 'rewrite prompt 必须注入同一模板');
    assert.equal(system.includes('只列事实与数据缺口，不输出可执行优化建议'), true);
    assert.equal(env.llmCalls(), 1);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5a ⑤ 非法 template 四端点均 400 invalid_template，不写 history/results、不改状态', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: '不应调用' }) } });
  try {
    const stateBefore = await call(env.server, 'GET', '/state');
    const expected = { ok: false, code: 'invalid_template', error: 'invalid_template', field: 'template' };
    const cases: Array<[string, unknown]> = [
      ['/constraints', 'other'],
      ['/preview', 123],
      ['/rewrite', { bad: true }],
      ['/rewrite/stream', ''],
    ];
    for (const [path, template] of cases) {
      const payload =
        path === '/rewrite' || path === '/rewrite/stream'
          ? { ...refineBody(FULL_INPUT), template, sessionId: 'sess-e5a-invalid' }
          : { text: FULL_INPUT, template, sessionId: 'sess-e5a-invalid' };
      const res = await call(env.server, 'POST', path, payload);
      assert.equal(res.status, 400, `${path} invalid template 必须 HTTP 400`);
      assert.deepEqual(res.body, expected, `${path} 错误体必须固定`);
    }
    for (const bad of ['AD_REVIEW', 'ad-review', 0, true, [], '']) {
      const res = await call(env.server, 'POST', '/constraints', { text: FULL_INPUT, template: bad });
      assert.equal(res.status, 400);
      assert.deepEqual(res.body, expected);
    }
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, '非法 template 不得写 results');
    const hist = await call(env.server, 'GET', '/history?sessionId=sess-e5a-invalid');
    assert.equal(hist.body.items.length, 0, '非法 template 不得写 history');
    const stateAfter = await call(env.server, 'GET', '/state');
    assert.deepEqual(stateAfter.body.lastRewrite, stateBefore.body.lastRewrite);
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5a ⑥ 默认关闭：输入含广告复盘/库存/站点/币种关键词但未选 template，不自动启用且输出同基线', async () => {
  const text = '广告复盘 库存 站点 币种 美国站 有货 预算 1000 USD 阈值 25%';
  const env = mountRoute({ llm: { complete: async () => ({ text }) } });
  try {
    const constraints = await call(env.server, 'POST', '/constraints', { text });
    assert.equal(constraints.body.ok, true);
    assert.equal(hasKey(constraints.body, 'adReview'), false);
    assert.equal(constraints.body.constraintText.includes('## 广告复盘模板'), false);
    assert.equal(constraints.body.constraintText, buildConstraintPack(text, env.config)!.constraintText);

    const preview = await call(env.server, 'POST', '/preview', { text });
    assert.equal(preview.body.ok, true);
    assert.equal(hasKey(preview.body, 'adReview'), false);

    const rewrite = await call(env.server, 'POST', '/rewrite', refineBody(text));
    assert.equal(rewrite.body.ok, true, JSON.stringify(rewrite.body).slice(0, 300));
    assert.equal(hasKey(rewrite.body, 'adReview'), false);
    assert.equal(String(env.llmInputs[0]?.system ?? '').includes('## 广告复盘模板'), false);

    const stream = await call(env.server, 'POST', '/rewrite/stream', {
      ...refineBody(text),
      sessionId: 'sess-r6-stream',
      requestId: 'req-r6-stream',
    });
    const done = streamEvents(stream.raw).find((event) => event.type === 'done');
    assert.ok(done);
    assert.equal(hasKey(done!.payload, 'adReview'), false);
    assert.equal(JSON.stringify(streamEvents(stream.raw)).includes('## 广告复盘模板'), false);
    assert.equal(JSON.stringify(streamEvents(stream.raw)).includes('广告复盘模板（硬约束'), false);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5a ⑦ 七要素全显式：逐项准确抽取、gaps 为空、numerics 保留原 token', () => {
  const ar = buildAdReview(FULL_INPUT);
  assert.equal(ar.fields.site?.value, '美国站');
  assert.equal(ar.fields.site?.status, 'explicit');
  assert.equal(ar.fields.period?.value, '2026-11-01~2026-11-30');
  assert.equal(ar.fields.currency?.value, 'USD');
  assert.equal(ar.fields.campaignLevel?.value, '广告组');
  assert.equal(ar.fields.inventoryFlag?.value, '有货');
  assert.equal(ar.fields.recommendationPermission?.value, 'forbidden');
  assert.equal(ar.fields.recommendationPermission?.status, 'explicit');
  assert.deepEqual(ar.gaps, []);
  assert.deepEqual(ar.numerics.amounts, ['1000 USD']);
  assert.ok(ar.numerics.thresholds.includes('25%'));
  assert.equal(ar.numericGuard.passed, true);
  assert.equal(ar.numericGuard.unsupportedCount, 0);
  const zh = renderAdReviewTemplate(ar, 'zh');
  const en = renderAdReviewTemplate(ar, 'en');
  for (const piece of ['站点：美国站', '周期：2026-11-01~2026-11-30', '币种：USD', '活动层级：广告组', '库存标记：有货', '只分析不建议', '1000 USD', '25%', '无数据缺口']) {
    assert.ok(zh.includes(piece), `中文模板缺 ${piece}`);
  }
  for (const piece of ['Site: 美国站', 'Period: 2026-11-01~2026-11-30', 'Currency: USD', 'Campaign level: 广告组', 'Inventory status: 有货', 'forbidden (analysis only', '1000 USD', '25%', 'Data gaps: none']) {
    assert.ok(en.includes(piece), `英文模板缺 ${piece}`);
  }
  assert.equal(zh.includes('【数据缺口：站点】'), false);
  assert.equal(zh.includes('【数据缺口：周期】'), false);
  assert.equal(zh.includes('【数据缺口：金额】'), false);
  assert.equal(zh.includes('【数据缺口：阈值】'), false);
  assert.equal(en.includes('[Data gap: site]'), false);
  assert.equal(en.includes('[Data gap: period]'), false);
  assert.equal(en.includes('[Data gap: amount]'), false);
  assert.equal(en.includes('[Data gap: threshold]'), false);
});

test('E5a ⑧ 站点抽取：显式标签/站市场正例；缺失 gap 不从 locale 或界面语言推断', async () => {
  assert.equal(buildAdReview('站点：德国站').fields.site?.value, '德国站');
  assert.equal(buildAdReview('面向日本市场').fields.site?.value, '日本市场');
  assert.equal(buildAdReview('Amazon US 站').fields.site?.value, 'Amazon US 站');
  const missing = buildAdReview('请做一份广告复盘，分析预算与转化');
  assert.equal(missing.fields.site, null);
  assert.ok(missing.gaps.some((gap) => gap.field === 'site' && gap.code === 'missing'));
  const env = mountRoute();
  try {
    const zh = await call(env.server, 'POST', '/constraints', { text: '广告复盘', template: 'ad_review' });
    assert.equal(zh.body.adReview.fields.site, null);
    assert.equal(zh.raw.includes('"site":null'), true);
    assert.ok(zh.body.adReview.gaps.some((gap: any) => gap.field === 'site' && gap.code === 'missing'));
    assert.equal(zh.body.constraintText.includes('【数据缺口：站点】'), true);
    assert.equal(zh.body.adReview.fields.site, null, '不得按界面语言/地区补出站点');
  } finally {
    env.cleanup();
  }
});

test('E5a ⑨ 周期抽取：显式日期区间/相对周期正例；缺失 gap 不从系统日期倒推', () => {
  assert.equal(buildAdReview('周期：2026-11-01~2026-11-30').fields.period?.value, '2026-11-01~2026-11-30');
  assert.equal(buildAdReview('近30天广告数据').fields.period?.value, '近30天');
  assert.equal(buildAdReview('2026年11月复盘').fields.period?.value, '2026年11月');
  const missing = buildAdReview('广告复盘');
  assert.equal(missing.fields.period, null);
  assert.ok(missing.gaps.some((gap) => gap.field === 'period' && gap.code === 'missing'));
  const template = renderAdReviewTemplate(missing, 'zh');
  assert.equal(template.includes('【数据缺口：周期】'), true);
  assert.equal(template.includes('2026-12-30'), false, '模板不得用系统当前日期倒推周期');
  assert.equal(template.includes('2026'), false);
  const first = buildAdReview('广告复盘');
  const second = buildAdReview('广告复盘');
  assert.deepEqual(first, second, '无日期依赖，多次抽取结果稳定');
});

test('E5a ⑩ 币种抽取：显式 ISO/币种词正例；裸符号 ambiguous gap；不换算不改币种', () => {
  assert.equal(buildAdReview('币种：EUR').fields.currency?.value, 'EUR');
  assert.equal(buildAdReview('以美元结算').fields.currency?.value, '美元');
  assert.equal(buildAdReview('预算 1000 JPY').fields.currency?.value, 'JPY');
  const ambiguous = buildAdReview('预算 $1000，阈值 25%');
  assert.equal(ambiguous.fields.currency?.status, 'ambiguous');
  assert.equal(ambiguous.fields.currency?.value, '$');
  assert.ok(ambiguous.gaps.some((gap) => gap.field === 'currency' && gap.code === 'ambiguous'));
  const zh = renderAdReviewTemplate(ambiguous, 'zh');
  const en = renderAdReviewTemplate(ambiguous, 'en');
  assert.equal(zh.includes('$（数据缺口：歧义）'), true);
  assert.equal(en.includes('$ (ambiguous data gap)'), true);
  assert.equal(zh.includes('USD'), false, '裸 $ 不得默认 USD');
  assert.equal(zh.includes('CNY'), false, '裸 $ 不得默认 CNY');
  assert.equal(ambiguous.numerics.amounts.includes('$1000'), true);
  assert.equal(ambiguous.numerics.amounts.some((item) => item.includes('USD') || item.includes('CNY')), false);
  assert.equal(buildAdReview('预算 ¥1000').fields.currency?.status, 'ambiguous');
  const explicit = buildAdReview('币种：USD，预算 1000 USD');
  assert.equal(explicit.fields.currency?.value, 'USD');
  assert.ok(explicit.numerics.amounts.includes('1000 USD'));
  assert.equal(explicit.numerics.amounts.some((item) => item.includes('CNY')), false, '不换算汇率不改币种');
});

test('E5a ⑪ 活动层级：显式中英文正例；缺失 gap 无默认层级，广告复盘不误判为广告', () => {
  assert.equal(buildAdReview('活动层级：广告组').fields.campaignLevel?.value, '广告组');
  assert.equal(buildAdReview('层级：账户').fields.campaignLevel?.value, '账户');
  assert.equal(buildAdReview('查看关键词表现').fields.campaignLevel?.value, '关键词');
  assert.equal(buildAdReview('campaign').fields.campaignLevel?.value, '广告活动');
  assert.equal(buildAdReview('ad group').fields.campaignLevel?.value, '广告组');
  assert.equal(buildAdReview('account level').fields.campaignLevel?.value, '账户');
  const missing = buildAdReview('请做一次广告复盘');
  assert.equal(missing.fields.campaignLevel, null, '广告复盘不得被当成广告层级');
  assert.ok(missing.gaps.some((gap) => gap.field === 'campaignLevel' && gap.code === 'missing'));
  const template = renderAdReviewTemplate(missing, 'zh');
  assert.equal(template.includes('【数据缺口：活动层级】'), true);
  assert.equal(template.includes('- 活动层级：【数据缺口：活动层级】'), true);
  assert.equal(template.includes('广告组'), false, '不得假设默认层级');
  assert.equal(template.includes('广告活动'), false, '不得假设默认层级');
});

test('E5a ⑫ 库存标记：显式状态正例；缺失 gap 不推断售罄/积压/有货', () => {
  for (const word of ['有货', '缺货', '低库存', '售罄', '在库', 'out of stock']) {
    const ar = buildAdReview(`库存标记：${word}`);
    assert.ok(ar.fields.inventoryFlag, `应识别库存状态 ${word}`);
    assert.equal(ar.fields.inventoryFlag?.status, 'explicit');
    assert.equal(ar.fields.inventoryFlag?.value, word);
  }
  const missing = buildAdReview('销量下降，库存情况待补充');
  assert.equal(missing.fields.inventoryFlag, null);
  assert.ok(missing.gaps.some((gap) => gap.field === 'inventoryFlag' && gap.code === 'missing'));
  const zh = renderAdReviewTemplate(missing, 'zh');
  assert.equal(zh.includes('【数据缺口：库存标记】'), true);
  for (const guess of ['售罄', '积压', '有货', '缺货']) {
    assert.equal(zh.includes(`库存标记：${guess}`), false, `缺失不得推断 ${guess}`);
  }
});

test('E5a ⑬ 建议权限：缺失 gap 且硬规则只列事实不给执行建议；明确禁止/明确允许正例', () => {
  const missing = buildAdReview('站点：美国站');
  assert.equal(missing.fields.recommendationPermission, null);
  assert.ok(missing.gaps.some((gap) => gap.field === 'recommendationPermission' && gap.code === 'missing'));
  const zh = renderAdReviewTemplate(missing, 'zh');
  const en = renderAdReviewTemplate(missing, 'en');
  assert.equal(zh.includes('建议权限缺失时只列事实与数据缺口，不输出可执行优化建议'), true);
  assert.equal(zh.includes('【数据缺口：建议权限】'), true);
  assert.equal(en.includes('If recommendation permission is missing, list only facts and data gaps and output no executable optimization suggestions'), true);
  assert.equal(en.includes('[Data gap: recommendation permission]'), true);

  const forbidden = buildAdReview('建议权限：只分析不建议');
  assert.equal(forbidden.fields.recommendationPermission?.value, 'forbidden');
  assert.equal(forbidden.fields.recommendationPermission?.status, 'explicit');
  assert.equal(renderAdReviewTemplate(forbidden, 'zh').includes('明确禁止时不输出可执行优化建议'), true);
  assert.equal(buildAdReview('不要建议').fields.recommendationPermission?.value, 'forbidden');

  const allowed = buildAdReview('建议权限：可给建议');
  assert.equal(allowed.fields.recommendationPermission?.value, 'allowed');
  assert.equal(allowed.fields.recommendationPermission?.status, 'explicit');
  assert.equal(renderAdReviewTemplate(allowed, 'zh').includes('仅明确允许时才可给出建议，且每条建议必须附本次输入证据'), true);
  assert.equal(renderAdReviewTemplate(allowed, 'en').includes('only when explicitly allowed may suggestions be given, and every suggestion must cite evidence from this input'), true);
});

test('E5a ⑭ 数据缺口汇总：前六项缺失/歧义及金额/阈值缺失，去重、稳定顺序、中英文可读', () => {
  const missing = buildAdReview('广告复盘');
  assert.deepEqual(
    missing.gaps.map((gap) => `${gap.field}:${gap.code}`),
    [
      'site:missing',
      'period:missing',
      'currency:missing',
      'campaignLevel:missing',
      'inventoryFlag:missing',
      'recommendationPermission:missing',
      'amount:missing',
      'threshold:missing',
    ],
  );
  assert.equal(new Set(missing.gaps.map((gap) => gap.field)).size, missing.gaps.length, '缺口不得重复');
  for (const gap of missing.gaps) {
    assert.ok(gap.label.length > 0 && gap.labelEn.length > 0, '中英文标签必须可读');
  }
  const zh = renderAdReviewTemplate(missing, 'zh');
  const en = renderAdReviewTemplate(missing, 'en');
  for (const placeholder of ['【数据缺口：站点】', '【数据缺口：周期】', '【数据缺口：币种】', '【数据缺口：活动层级】', '【数据缺口：库存标记】', '【数据缺口：建议权限】', '【数据缺口：金额】', '【数据缺口：阈值】']) {
    assert.equal(zh.includes(placeholder), true, `中文缺 ${placeholder}`);
  }
  for (const placeholder of ['[Data gap: site]', '[Data gap: period]', '[Data gap: currency]', '[Data gap: campaign level]', '[Data gap: inventory status]', '[Data gap: recommendation permission]', '[Data gap: amount]', '[Data gap: threshold]']) {
    assert.equal(en.includes(placeholder), true, `英文缺 ${placeholder}`);
  }
  const mixed = buildAdReview('预算 $1000');
  const currencyGap = mixed.gaps.find((gap) => gap.field === 'currency');
  assert.equal(currencyGap?.code, 'ambiguous');
  assert.equal(mixed.gaps.some((gap) => gap.field === 'amount'), false, '已有金额不应报金额缺失');
  assert.equal(mixed.gaps.some((gap) => gap.field === 'threshold'), true);
  assert.deepEqual(buildAdReview('预算 $1000').gaps, mixed.gaps, '缺口顺序与内容必须稳定');
});

test('E5a ⑮ 金额/阈值抽取：保留原币种单位，不换算/不舍入/不补量级；缺金额阈值仅占位无示例数字', () => {
  const tokens = extractGuardedNumericTokens('预算 1000 USD，ACOS 阈值 25%，出价 1.25 GBP，最低 10 CNY，约 20%');
  const rawTokens = tokens.map((token) => token.raw);
  for (const raw of ['1000 USD', '25%', '1.25 GBP', '10 CNY', '20%']) {
    assert.ok(rawTokens.includes(raw), `应保留原 token ${raw}: ${rawTokens.join('|')}`);
  }
  assert.equal(rawTokens.some((raw) => raw.includes('7200') || raw.includes('7.2')), false, '不得换算汇率');
  assert.equal(rawTokens.some((raw) => raw === '1.3 GBP'), false, '不得四舍五入');
  assert.equal(rawTokens.some((raw) => raw === '1k USD'), false, '不得补量级');
  const ar = buildAdReview('站点：美国站\n预算 1000 USD，ACOS 阈值 25%');
  assert.ok(ar.numerics.amounts.includes('1000 USD'));
  assert.ok(ar.numerics.thresholds.includes('25%'));
  const zh = renderAdReviewTemplate(ar, 'zh');
  assert.equal(zh.includes('1000 USD'), true);
  assert.equal(zh.includes('25%'), true);
  assert.equal(zh.includes('【数据缺口：金额】'), false);
  assert.equal(zh.includes('【数据缺口：阈值】'), false);

  const noNumbers = buildAdReview('站点：美国站');
  const noZh = renderAdReviewTemplate(noNumbers, 'zh');
  const noEn = renderAdReviewTemplate(noNumbers, 'en');
  assert.equal(noZh.includes('【数据缺口：金额】'), true);
  assert.equal(noZh.includes('【数据缺口：阈值】'), true);
  assert.equal(noEn.includes('[Data gap: amount]'), true);
  assert.equal(noEn.includes('[Data gap: threshold]'), true);
  assert.equal(/[0-9]/.test(noZh), false, '无数据时模板不得出现示例数字或默认 0');
  assert.equal(/[0-9]/.test(noEn), false, '英文无数据模板不得出现示例数字或默认 0');
});

test('E5a ⑯ 数值支持性校验：原值通过；改金额/换币种/四舍五入/编造阈值/历史值不通过', () => {
  const combined = FULL_INPUT;
  const ok = validateAdReviewCandidate('预算保持 1000 USD，ACOS 阈值 25%。', combined);
  assert.equal(ok.passed, true, JSON.stringify(ok));
  assert.ok(ok.checked >= 2);
  assert.equal(ok.unsupportedCount, 0);
  assert.equal(validateAdReviewCandidate('预算 1,000 USD，ACOS 阈值 25%。', combined).passed, true, '规范化千分位可匹配');

  const cases: Array<[string, string]> = [
    ['改金额', '预算调整为 1200 USD，ACOS 阈值 25%。'],
    ['换币种', '预算保持 1000 CNY，ACOS 阈值 25%。'],
    ['四舍五入', '预算保持 1000.00 USD，ACOS 阈值 25%。'],
    ['编造阈值', '预算保持 1000 USD，ACOS 阈值 30%。'],
    ['伪造历史数值', '参考历史预算 900 USD，ACOS 阈值 25%。'],
    ['更改货币符号', '预算保持 $1000，ACOS 阈值 25%。'],
  ];
  for (const [name, candidate] of cases) {
    const checked = validateAdReviewCandidate(candidate, combined);
    assert.equal(checked.passed, false, `${name} 必须判不支持`);
    assert.ok(checked.unsupportedCount >= 1, `${name} 应报告未支持数值`);
  }
  const guarded = withCandidateNumericGuard(buildAdReview(combined), '预算 1200 USD', combined);
  assert.equal(guarded.numericGuard.passed, false);
  assert.equal(guarded.numericGuard.unsupportedCount >= 1, true);
});

test('E5a ⑰ 改写与流式数值校验不通过：阻断不返回违规候选、不写版本/history/results；流式无 done 不保留违规片段', async () => {
  const badText = '预算调整为 1200 USD，ACOS 阈值 25%。';
  const env = mountRoute({ llm: { complete: async () => ({ text: badText }) } });
  try {
    const stateBefore = await call(env.server, 'GET', '/state');
    const res = await call(env.server, 'POST', '/rewrite', refineBody(FULL_INPUT, { template: 'ad_review', sessionId: 'sess-r17', requestId: 'req-r17' }));
    assert.equal(res.body.ok, false, JSON.stringify(res.body).slice(0, 400));
    assert.equal(res.body.error, 'ad_review_numeric_unsupported');
    assert.equal(hasKey(res.body, 'adReview'), false, '失败响应不得带 adReview');
    assert.equal(res.raw.includes('1200 USD'), false, '不得把违规候选作为可接受改写返回');
    assert.equal(res.body.text, undefined);
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, '数值校验失败不得写 results');
    const hist = await call(env.server, 'GET', '/history?sessionId=sess-r17');
    assert.equal(hist.body.items.length, 0);
    const state = await call(env.server, 'GET', '/state');
    assert.equal(JSON.stringify(state.body.lastRewrite ?? {}).includes('1200 USD'), false);
    assert.deepEqual(state.body.lastRewrite ?? null, stateBefore.body.lastRewrite ?? null);

    const stream = await call(env.server, 'POST', '/rewrite/stream', {
      ...refineBody(FULL_INPUT, { template: 'ad_review' }),
      sessionId: 'sess-r17-stream',
      requestId: 'req-r17-stream',
    });
    const streamHist = await call(env.server, 'GET', '/history?sessionId=sess-r17-stream');
    assert.equal(streamHist.body.items.length, 0);
    const events = streamEvents(stream.raw);
    assert.equal(events.some((event) => event.type === 'done'), false, '校验失败不得发 done');
    const err = events.find((event) => event.type === 'error');
    assert.ok(err, `流式失败必须有 error 事件: ${stream.raw.slice(0, 300)}`);
    assert.equal(err!.message, 'ad_review_numeric_unsupported');
    assert.equal(JSON.stringify(events).includes('"adReview"'), false);
    assert.equal(events.some((event) => event.type === 'done' && JSON.stringify(event).includes('1200 USD')), false);
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, '流式失败不得写 results');
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5a ⑱ 伪造请求载荷（adReview/字段/金额）被忽略，只从本次 combined 抽取', async () => {
  const fake = {
    adReview: {
      schemaVersion: 1,
      enabled: true,
      template: 'ad_review',
      source: 'history',
      sourceFields: ['forged'],
      fields: { site: { value: '伪造站', status: 'explicit' }, currency: { value: 'EUR', status: 'explicit' } },
      gaps: [],
      numericGuard: { passed: true, checked: 0, unsupportedCount: 0 },
      numerics: { amounts: ['9999 USD'], thresholds: [] },
    },
    fields: { site: { value: '伪造站' } },
    amount: '9999 USD',
    sourceFields: ['forged'],
  };
  const expectedConstraints = buildAdReview(FULL_INPUT);
  const env = mountRoute({ llm: { complete: async () => ({ text: FULL_INPUT }) } });
  try {
    const c = await call(env.server, 'POST', '/constraints', { text: FULL_INPUT, template: 'ad_review', ...fake });
    assert.equal(c.body.ok, true);
    assert.deepEqual(c.body.adReview, expectedConstraints, '伪造 adReview/字段/金额必须被忽略');
    assert.equal(c.raw.includes('9999 USD'), false);
    assert.equal(c.raw.includes('伪造站'), false);
    assert.deepEqual(c.body.adReview.sourceFields, ['text']);

    const body = refineBody(FULL_INPUT, { template: 'ad_review', ...fake });
    const expectedRewrite = buildAdReview(
      collectAdReviewInput({
        sourceText: body.sourceText,
        constraintText: body.constraintText,
        baseText: (body as any).baseText,
        text: body.text,
      }),
    );
    const r = await call(env.server, 'POST', '/rewrite', body);
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 300));
    assert.deepEqual(r.body.adReview.fields, expectedRewrite.fields);
    assert.deepEqual(r.body.adReview.gaps, expectedRewrite.gaps);
    assert.deepEqual(r.body.adReview.numerics, expectedRewrite.numerics);
    assert.deepEqual(r.body.adReview.sourceFields, expectedRewrite.sourceFields);
    assert.equal(r.raw.includes('9999 USD'), false);
    assert.equal(r.raw.includes('伪造站'), false);
  } finally {
    env.cleanup();
  }
});

test('E5a ⑲ 中英文模板：七要素/缺口/数值硬规则齐全、无示例数字、确定可重复', () => {
  const ar = buildAdReview('广告复盘');
  const zh1 = renderAdReviewTemplate(ar, 'zh');
  const zh2 = renderAdReviewTemplate(ar, 'zh');
  const en1 = renderAdReviewTemplate(ar, 'en');
  const en2 = renderAdReviewTemplate(ar, 'en');
  assert.equal(zh1, zh2, '中文模板确定可重复');
  assert.equal(en1, en2, '英文模板确定可重复');
  assert.notEqual(zh1, en1);
  for (const label of ['站点：', '周期：', '币种：', '活动层级：', '库存标记：', '建议权限：', '数据缺口汇总：', '金额（仅取本次输入）：', '阈值（仅取本次输入）：']) {
    assert.ok(zh1.includes(label), `中文模板缺 ${label}`);
  }
  for (const label of ['Site:', 'Period:', 'Currency:', 'Campaign level:', 'Inventory status:', 'Recommendation permission:', 'Data gaps:', 'Amount (current input only):', 'Threshold (current input only):']) {
    assert.ok(en1.includes(label), `英文模板缺 ${label}`);
  }
  for (const rule of ['只列事实与数据缺口，不输出可执行优化建议', '不换算汇率', '不四舍五入', '不补量级', '不推导阈值', '不得编造或引用历史数值', '每条建议必须附本次输入证据']) {
    assert.ok(zh1.includes(rule), `中文硬规则缺 ${rule}`);
  }
  for (const rule of ['no executable optimization suggestions', 'never convert currency', 'round', 'add magnitude', 'derive thresholds', 'invent numbers', 'reuse historical values', 'every suggestion must cite evidence from this input']) {
    assert.ok(en1.includes(rule), `英文硬规则缺 ${rule}`);
  }
  assert.equal(/[0-9]/.test(zh1), false, '中文缺失输入模板不得出现示例数字');
  assert.equal(/[0-9]/.test(en1), false, '英文缺失输入模板不得出现示例数字');
});

test('E5a ⑳ 同输入多次生成模板输出稳定；/constraints 与 /rewrite 抽取结果不漂移', async () => {
  const input = { sourceText: FULL_INPUT, constraintText: '补充约束', baseText: '', text: '补充要求' };
  const a = buildAdReview(collectAdReviewInput(input));
  const b = buildAdReview(collectAdReviewInput(input));
  assert.deepEqual(a, b);
  assert.equal(renderAdReviewTemplate(a, 'zh'), renderAdReviewTemplate(b, 'zh'));
  const env = mountRoute({ llm: { complete: async () => ({ text: FULL_INPUT }) } });
  try {
    const c = await call(env.server, 'POST', '/constraints', { text: FULL_INPUT, template: 'ad_review' });
    const r = await call(env.server, 'POST', '/rewrite', refineBody(FULL_INPUT, { template: 'ad_review' }));
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 300));
    assert.deepEqual(r.body.adReview.fields, c.body.adReview.fields);
    assert.deepEqual(r.body.adReview.gaps, c.body.adReview.gaps);
    assert.deepEqual(r.body.adReview.numerics, c.body.adReview.numerics);
    assert.equal(r.body.adReview.source, 'current_request');
    assert.equal(c.body.adReview.source, 'current_request');
    assert.equal(renderAdReviewTemplate(r.body.adReview, 'zh'), renderAdReviewTemplate(c.body.adReview, 'zh'));
  } finally {
    env.cleanup();
  }
});

test('E5a ㉑ trace 模式四端点成功仍带内存 adReview，但不落盘/不新增持久化字段/results-store 形态不变', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: FULL_INPUT }) } });
  try {
    const sessionId = 'sess-e5a-trace';
    const traced = await call(env.server, 'POST', '/session/trace', { sessionId, trace: true });
    assert.equal(traced.body.ok, true);
    const c = await call(env.server, 'POST', '/constraints', { text: FULL_INPUT, template: 'ad_review', sessionId });
    assert.equal(c.body.ok, true, JSON.stringify(c.body).slice(0, 300));
    assert.equal(c.body.adReview?.source, 'current_request', 'trace 下约束端点仍返回内存 adReview');
    assert.equal(c.body.persisted, false);
    assert.equal(c.body.persistError, 'trace');
    const p = await call(env.server, 'POST', '/preview', { text: FULL_INPUT, template: 'ad_review', view: 'notice', sessionId });
    assert.equal(p.body.ok, true);
    assert.equal(p.body.adReview?.source, 'current_request');
    assert.equal(p.body.persisted, false);
    assert.equal(p.body.persistError, 'trace');
    const body = refineBody(FULL_INPUT, { template: 'ad_review', sessionId, requestId: 'req-e5a-trace' });
    const r = await call(env.server, 'POST', '/rewrite', body);
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 300));
    assert.equal(r.body.adReview?.source, 'current_request');
    assert.equal(r.body.persisted, false);
    assert.equal(r.body.outcome.retention.reason, 'trace');
    const s = await call(env.server, 'POST', '/rewrite/stream', { ...body, requestId: 'req-e5a-trace-s' });
    const done = streamEvents(s.raw).find((event) => event.type === 'done');
    assert.ok(done, `流式 trace 应有 done: ${s.raw.slice(0, 300)}`);
    assert.equal(done!.payload.adReview?.source, 'current_request');
    assert.equal(done!.payload.persisted, false);
    assert.equal(done!.payload.outcome.retention.reason, 'trace');
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, 'trace 不得写 results');
    const hist = await call(env.server, 'GET', `/history?sessionId=${sessionId}`);
    assert.equal(hist.body.items.length, 0);
    const state = await call(env.server, 'GET', '/state');
    assert.equal(JSON.stringify(state.body).includes('adReview'), false, 'state/lastRewrite 不新增 adReview 持久化字段');
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5a ㉒ persistence 关闭四端点成功仍带 adReview 且不落盘；敏感/拦截/错误/超限/空输入早退不生成 adReview', async () => {
  const env = mountRoute({
    profile: defaultProfile({ persistence: { enabled: false } }),
    llm: { complete: async () => ({ text: FULL_INPUT }) },
  });
  try {
    const c = await call(env.server, 'POST', '/constraints', { text: FULL_INPUT, template: 'ad_review', sessionId: 'sess-r22' });
    assert.equal(c.body.ok, true, JSON.stringify(c.body).slice(0, 300));
    assert.equal(c.body.adReview?.source, 'current_request');
    assert.equal(c.body.persisted, false);
    assert.equal(c.body.persistError, 'persistence_disabled');
    const p = await call(env.server, 'POST', '/preview', { text: FULL_INPUT, template: 'ad_review', view: 'notice', sessionId: 'sess-r22' });
    assert.equal(p.body.ok, true);
    assert.equal(p.body.adReview?.source, 'current_request');
    assert.equal(p.body.persisted, false);
    const body = refineBody(FULL_INPUT, { template: 'ad_review', sessionId: 'sess-r22', requestId: 'req-e5a-nopersist' });
    const r = await call(env.server, 'POST', '/rewrite', body);
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 300));
    assert.equal(r.body.adReview?.source, 'current_request');
    assert.equal(r.body.persisted, false);
    assert.equal(r.body.outcome.retention.reason, 'persistence_disabled');
    const s = await call(env.server, 'POST', '/rewrite/stream', { ...body, requestId: 'req-e5a-nopersist-s' });
    const done = streamEvents(s.raw).find((event) => event.type === 'done');
    assert.ok(done);
    assert.equal(done!.payload.adReview?.source, 'current_request');
    assert.equal(done!.payload.persisted, false);
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
    const hist = await call(env.server, 'GET', '/history?sessionId=sess-r22');
    assert.equal(hist.body.items.length, 0);

    const secret = 'sk-e5asensitive1234567890';
    const sensitive = await call(env.server, 'POST', '/constraints', { text: `正常内容 ${secret}`, template: 'ad_review' });
    assert.equal(sensitive.body.ok, false);
    assert.equal(hasKey(sensitive.body, 'adReview'), false);
    assert.equal(sensitive.raw.includes(secret), false);
    const sensitiveStream = await call(env.server, 'POST', '/rewrite/stream', {
      ...refineBody(FULL_INPUT, { template: 'ad_review' }),
      text: `补充 ${secret}`,
    });
    const streamEventsList = streamEvents(sensitiveStream.raw);
    assert.equal(streamEventsList.some((event) => event.type === 'done'), false);
    assert.ok(streamEventsList.some((event) => event.type === 'error'));
    assert.equal(JSON.stringify(streamEventsList).includes('"adReview"'), false);
    assert.equal(JSON.stringify(streamEventsList).includes(secret), false);

    const empty = await call(env.server, 'POST', '/constraints', { text: '', template: 'ad_review' });
    assert.equal(empty.body.ok, false);
    assert.equal(hasKey(empty.body, 'adReview'), false);
    const tooLong = await call(env.server, 'POST', '/constraints', { text: '字'.repeat(100000), template: 'ad_review' });
    assert.equal(tooLong.body.ok, false);
    assert.equal(hasKey(tooLong.body, 'adReview'), false);

    env.allow.value = false;
    const denied = await call(env.server, 'POST', '/constraints', { text: FULL_INPUT, template: 'ad_review' });
    assert.equal(denied.body.ok, false);
    assert.equal(hasKey(denied.body, 'adReview'), false);
    const deniedStream = await call(env.server, 'POST', '/rewrite/stream', refineBody(FULL_INPUT, { template: 'ad_review' }));
    const deniedEvents = streamEvents(deniedStream.raw);
    assert.ok(deniedEvents.some((event) => event.type === 'error'));
    assert.equal(JSON.stringify(deniedEvents).includes('"adReview"'), false);
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5a ㉓ A-91 输入集合边界：固定顺序/空字段忽略/重复去重/未知伪造字段不进入；/constraints 与 /preview 仅取 text', async () => {
  const input = {
    sourceText: '  S  ',
    constraintText: '',
    baseText: 'S',
    text: ' T ',
    legacyResidue: '站点：法国站\n预算 9999 EUR',
  } as any;
  const collected = collectAdReviewInput(input);
  assert.equal(collected.combined, 'S\nT');
  assert.deepEqual(collected.sourceFields, ['sourceText', 'text'], '空/重复/未知字段忽略');
  const allDistinct = collectAdReviewInput({
    text: 'FOUR',
    baseText: 'THREE',
    constraintText: 'TWO',
    sourceText: 'ONE',
  });
  assert.equal(allDistinct.combined, 'ONE\nTWO\nTHREE\nFOUR');
  assert.deepEqual(allDistinct.sourceFields, ['sourceText', 'constraintText', 'baseText', 'text']);
  assert.deepEqual(collectAdReviewInput({ text: '   ' }), { combined: '', sourceFields: [] });
  assert.deepEqual(collectAdReviewInput({ text: 123 as any, sourceText: null as any }), { combined: '', sourceFields: [] });
  const residue = buildAdReview({ text: '站点：美国站', history: '周期：近30天 预算 9999 EUR' } as any);
  assert.equal(residue.fields.period, null, '未知/历史字段不得进入 combined');
  assert.equal(residue.numerics.amounts.length, 0);

  const env = mountRoute();
  try {
    const c = await call(env.server, 'POST', '/constraints', {
      text: '站点：美国站',
      sourceText: '周期：近30天',
      baseText: '库存标记：有货',
      legacy: '预算 9999 EUR',
      template: 'ad_review',
    });
    assert.equal(c.body.ok, true, JSON.stringify(c.body).slice(0, 300));
    assert.deepEqual(c.body.adReview.sourceFields, ['text']);
    assert.equal(c.body.adReview.fields.site?.value, '美国站');
    assert.equal(c.body.adReview.fields.period, null, '/constraints 只看 text');
    assert.equal(c.body.adReview.fields.inventoryFlag, null);
    assert.equal(JSON.stringify(c.body.adReview).includes('9999 EUR'), false);

    const p = await call(env.server, 'POST', '/preview', {
      text: '站点：美国站',
      sourceText: '周期：近30天',
      baseText: '库存标记：有货',
      template: 'ad_review',
    });
    assert.equal(p.body.ok, true, JSON.stringify(p.body).slice(0, 300));
    assert.deepEqual(p.body.adReview.sourceFields, ['text']);
    assert.equal(p.body.adReview.fields.period, null, '/preview 只看 text');
    assert.equal(p.body.adReview.fields.inventoryFlag, null);
  } finally {
    env.cleanup();
  }
});

test('E5a ㉔ A-91 refine/expand 四字段去重全集：refine 补充要求/当前稿/原文均入抽取与白名单，旧值不误阻断、新金额可识别、跨请求不泄漏', async () => {
  const fields = {
    sourceText: '站点：美国站\n周期：近30天\n金额：预算 1000 USD',
    constraintText: '币种：USD\n活动层级：广告组\n库存标记：有货\n建议权限：只分析不建议',
    baseText: 'ACOS 阈值 25%\n站点：美国站',
    text: '补充要求：新增阈值 30%，保留预算 1000 USD',
  };
  const collected = collectAdReviewInput(fields);
  assert.deepEqual(collected.sourceFields, ['sourceText', 'constraintText', 'baseText', 'text']);
  assert.equal(collected.combined, [fields.sourceText, fields.constraintText, fields.baseText, fields.text].join('\n'));
  const ar = buildAdReview(collected);
  assert.equal(ar.fields.site?.value, '美国站');
  assert.equal(ar.fields.period?.value, '近30天');
  assert.equal(ar.fields.currency?.value, 'USD');
  assert.equal(ar.fields.campaignLevel?.value, '广告组');
  assert.equal(ar.fields.inventoryFlag?.value, '有货');
  assert.equal(ar.fields.recommendationPermission?.value, 'forbidden');
  assert.deepEqual(ar.gaps, []);
  assert.ok(ar.numerics.amounts.includes('1000 USD'));
  assert.ok(ar.numerics.thresholds.includes('25%'));
  assert.ok(ar.numerics.thresholds.includes('30%'));
  const candidate = [
    fields.sourceText,
    fields.constraintText,
    fields.baseText,
    fields.text,
  ].join('\n');
  const check = validateAdReviewCandidate(candidate, collected.combined);
  assert.equal(check.passed, true, 'refine 当前请求内已有金额/阈值/新金额均不应误阻断');
  assert.equal(validateAdReviewCandidate(`${candidate}\n历史预算 900 USD`, collected.combined).passed, false, '历史旧值仍应阻断');

  const env = mountRoute({ llm: { complete: async () => ({ text: candidate }) } });
  try {
    const plain = await call(env.server, 'POST', '/rewrite', { ...fields, stage: 'refine', tier: 'standard', template: 'ad_review', sessionId: 'sess-r24', requestId: 'req-r24' });
    assert.equal(plain.body.ok, true, JSON.stringify(plain.body).slice(0, 500));
    assert.deepEqual(plain.body.adReview.sourceFields, ['sourceText', 'constraintText', 'baseText', 'text']);
    assert.deepEqual(plain.body.adReview.fields, ar.fields);
    assert.deepEqual(plain.body.adReview.gaps, []);
    assert.equal(plain.body.adReview.numericGuard.passed, true);
    assert.ok(plain.body.adReview.numerics.thresholds.includes('30%'), 'refine 补充要求的新金额/阈值必须识别');
    const stream = await call(env.server, 'POST', '/rewrite/stream', {
      ...fields,
      stage: 'refine',
      tier: 'standard',
      template: 'ad_review',
      sessionId: 'sess-r24-s',
      requestId: 'req-r24-s',
    });
    const done = streamEvents(stream.raw).find((event) => event.type === 'done');
    assert.ok(done, `流式应有 done: ${stream.raw.slice(0, 400)}`);
    assert.deepEqual(done!.payload.adReview.fields, ar.fields);
    assert.deepEqual(done!.payload.adReview.sourceFields, ['sourceText', 'constraintText', 'baseText', 'text']);
    assert.equal(done!.payload.adReview.numericGuard.passed, true);
  } finally {
    env.cleanup();
  }

  const staleEnv = mountRoute({ llm: { complete: async () => ({ text: '预算保持 1000 USD' }) } });
  try {
    const res = await call(staleEnv.server, 'POST', '/rewrite', {
      stage: 'refine',
      sourceText: '站点：美国站',
      constraintText: '建议权限：只分析不建议',
      text: '请复盘当前数据',
      tier: 'standard',
      template: 'ad_review',
      sessionId: 'sess-r24-stale',
      requestId: 'req-r24-stale',
    });
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error, 'ad_review_numeric_unsupported', '跨请求旧值不进入本次白名单');
    assert.equal(hasKey(res.body, 'adReview'), false);
    assert.equal(res.raw.includes('1000 USD'), false);
  } finally {
    staleEnv.cleanup();
  }
});

test('E5a ㉕ 0 真实模型/0 真实外连/0 真实等待：纯函数与本地桩确定性', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('E5a 禁止真实外连');
  }) as unknown as typeof fetch;
  try {
    const ar1 = buildAdReview(FULL_INPUT);
    const ar2 = buildAdReview(FULL_INPUT);
    assert.deepEqual(ar1, ar2);
    assert.equal(renderAdReviewTemplate(ar1, 'zh'), renderAdReviewTemplate(ar2, 'zh'));
    assert.equal(extractGuardedNumericTokens('预算 10 USD').length > 0, true);
    assert.equal(validateAdReviewCandidate('预算 10 USD', '预算 10 USD').passed, true);
    assert.equal(parseAdReviewTemplate(undefined).ok, true);
    assert.equal(parseAdReviewTemplate(null).ok, true);
    assert.equal(parseAdReviewTemplate('ad_review').ok, true);
    assert.equal(parseAdReviewTemplate('ad_review ').ok, false);
    assert.equal(fetchCalls, 0);
    const env = mountRoute({ llm: { complete: async () => ({ text: FULL_INPUT }) } });
    try {
      const res = await call(env.server, 'POST', '/rewrite', refineBody(FULL_INPUT, { template: 'ad_review' }));
      assert.equal(res.body.ok, true);
      assert.equal(env.llmCalls(), 1, '仅使用本地 llm 桩');
      assert.equal(env.fetchCalls(), 0, '0 真实外连');
    } finally {
      env.cleanup();
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchCalls, 0);
});

function sampleAdReview(overrides: Record<string, any> = {}) {
  const ar: any = {
    schemaVersion: 1,
    enabled: true,
    template: 'ad_review',
    source: 'current_request',
    sourceFields: ['text'],
    fields: {
      site: { value: '美国站', status: 'explicit' },
      period: null,
      currency: { value: '$', status: 'ambiguous', label: '跨币种符号，未给出明确币种' },
      campaignLevel: { value: '广告组', status: 'explicit' },
      inventoryFlag: null,
      recommendationPermission: null,
    },
    gaps: [
      { field: 'period', code: 'missing', label: '周期', labelEn: 'Period' },
      { field: 'currency', code: 'ambiguous', label: '币种', labelEn: 'Currency' },
      { field: 'inventoryFlag', code: 'missing', label: '库存标记', labelEn: 'Inventory status' },
      { field: 'recommendationPermission', code: 'missing', label: '建议权限', labelEn: 'Recommendation permission' },
      { field: 'amount', code: 'missing', label: '金额', labelEn: 'Amount' },
      { field: 'threshold', code: 'missing', label: '阈值', labelEn: 'Threshold' },
    ],
    numericGuard: { passed: true, checked: 0, unsupportedCount: 0 },
    numerics: { amounts: [], thresholds: [] },
  };
  return { ...ar, ...overrides };
}
function toggleOf(h: any) {
  return h.byAttr('data-pe-action', 'ad-review-toggle')[0] || null;
}
function setToggle(h: any, checked: boolean) {
  const toggle = toggleOf(h);
  assert.ok(toggle, 'ad-review checkbox should exist');
  assert.equal(typeof toggle.props.onChange, 'function');
  toggle.props.onChange({ target: { checked } });
  h.flush();
}
function parseFetchBody(calls: any[], match: (url: string) => boolean, fromIndex = 0) {
  const found = calls.slice(fromIndex).filter((item) => match(item.url)).pop();
  assert.ok(found, 'expected fetch call not found');
  const raw = found.init && found.init.body;
  return JSON.parse(String(raw || '{}'));
}
async function switchTab(h: any, label: string) {
  const tab = h.filter((n: any) => n.props && n.props.role === 'tab' && h.text(n).includes(label))[0];
  assert.ok(tab, `tab ${label} should exist`);
  h.click(tab);
  await h.settle();
}

test('E5a C① 客户端 checkbox 默认未勾选、可读标签/可键盘聚焦；open/close 重置；不读写 localStorage', async () => {
  const h = createHarness({ snapshot: makeSnapshot({ draft: '广告复盘 库存 站点 币种 美国站 有货' }) });
  assert.equal(h.storageWrites.length, 0);
  await openDrawer(h);
  const toggle = toggleOf(h);
  assert.ok(toggle, 'checkbox 必须存在');
  assert.equal(toggle.type, 'input');
  assert.equal(toggle.props.type, 'checkbox');
  assert.equal(toggle.props.checked, false, '默认必须未勾选，不按关键词自动勾选');
  assert.equal(toggle.props.disabled === true, false);
  assert.equal(toggle.props.tabIndex === -1, false, '键盘可达');
  assert.ok(String(toggle.props['aria-label'] || '').includes('广告复盘模板（试点）'));
  assert.ok(h.text(toggle.parent).includes('广告复盘模板（试点）'), 'checkbox 应有可读标签');
  h.focus(toggle);
  focusIs(h, toggle, 'checkbox 应可获得焦点');
  assert.equal(h.storageWrites.length, 0, '打开面板不写 localStorage');
  assert.equal(h.fetchCalls.filter((c: any) => String(c.url).includes('localStorage')).length, 0);

  const beforeFetch = h.fetchCalls.length;
  setToggle(h, true);
  assert.equal(toggleOf(h).props.checked, true);
  assert.equal(h.storageWrites.length, 0, '勾选不写 localStorage');
  assert.equal(h.fetchCalls.length, beforeFetch, '勾选不触发 fetch');

  const closeBtn = h.byClass('pe-btn-icon')[1];
  assert.ok(closeBtn, 'close button should exist');
  h.click(closeBtn);
  await h.settle();
  assert.equal(h.byClass('pe-drawer').length, 0);
  await openDrawer(h);
  assert.equal(toggleOf(h).props.checked, false, '关闭重开必须重置未勾选');
  assert.equal(h.storageWrites.length, 0);
});

test('E5a C② 勾选/取消只改内存：0 fetch/0 模型/不改输入与当前结果，切后显示重新生成提示且旧结果保留', async () => {
  const h = createHarness({
    noticePayload: (req: any) => ({
      ...defaultNoticePayload(),
      ...(req && req.template === 'ad_review' ? { adReview: sampleAdReview() } : {}),
    }),
  });
  await openAndGenerate(h);
  const beforeFetch = h.fetchCalls.length;
  const beforeDraftCalls = h.inputCalls.setDraft.length;
  const beforeSnapshot = { ...h.snapshot };
  const beforeText = h.text(h.bodyNode());
  assert.equal(h.byAttr('data-pe-ad-review', 'true').length, 0);
  const firstNoticeText = beforeText;
  assert.ok(firstNoticeText.includes('补充约束'));

  setToggle(h, true);
  assert.equal(h.fetchCalls.length, beforeFetch, '勾选必须 0 fetch');
  assert.equal(h.inputCalls.setDraft.length, beforeDraftCalls, '不改输入');
  assert.equal(h.inputCalls.send, 0);
  assert.equal(h.inputCalls.submit, 0);
  assert.deepEqual({ ...h.snapshot }, beforeSnapshot);
  assert.ok(h.text(h.bodyNode()).includes('补充约束'), '不改当前结果');
  const hint = h.byAttr('data-pe-ad-review-hint', 'true')[0];
  assert.ok(hint, '已有旧结果按另一选择态生成时必须提示重新生成');
  assert.ok(h.text(hint).includes('模板选择已变更，重新生成后生效'));
  assert.equal(h.byAttr('data-pe-ad-review', 'true').length, 0, '未重生成前不伪造 adReview 区域');

  await generateNotice(h);
  assert.ok(h.fetchCalls.length > beforeFetch, '重新生成才触发请求');
  assert.equal(toggleOf(h).props.checked, true);
  assert.equal(h.byAttr('data-pe-ad-review', 'true').length, 1, '重新生成后渲染 adReview 区域');
  assert.equal(h.byAttr('data-pe-ad-review-hint', 'true').length, 0, '重生成匹配后提示消失');
  const afterAdReviewText = h.text(h.byAttr('data-pe-ad-review', 'true')[0]);
  assert.ok(afterAdReviewText.includes('美国站'));

  const fetchBeforeOff = h.fetchCalls.length;
  setToggle(h, false);
  assert.equal(h.fetchCalls.length, fetchBeforeOff, '取消勾选 0 fetch');
  assert.equal(h.byAttr('data-pe-ad-review', 'true').length, 1, '取消选择不得篡改旧结果');
  assert.equal(h.text(h.byAttr('data-pe-ad-review', 'true')[0]), afterAdReviewText);
  const hintOff = h.byAttr('data-pe-ad-review-hint', 'true')[0];
  assert.ok(hintOff && h.text(hintOff).includes('模板选择已变更，重新生成后生效'));
});

test('E5a C③ 请求构造点：勾选时 /constraints 与 /rewrite 附 template=ad_review，取消后省略；预览/流式同源受控', async () => {
  const h = createHarness({
    noticePayload: (req: any) => ({
      ...defaultNoticePayload(),
      ...(req && req.template === 'ad_review' ? { adReview: sampleAdReview() } : {}),
    }),
    rewriteAdReview: (body: any) => (body && body.template === 'ad_review' ? sampleAdReview({ sourceFields: ['sourceText', 'text'] }) : undefined),
  });
  await openDrawer(h);
  setToggle(h, true);
  const before = h.fetchCalls.length;
  await generateNotice(h);
  const constraintsBodyOn = parseFetchBody(h.fetchCalls, (u) => u.includes('/prompt-enhancer/constraints'), before);
  assert.deepEqual(constraintsBodyOn.template, 'ad_review');
  assert.equal(constraintsBodyOn.text, '原文abc');

  const beforeRewrite = h.fetchCalls.length;
  await generateFull(h);
  const rewriteBodyOn = parseFetchBody(h.fetchCalls, (u) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(u), beforeRewrite);
  assert.equal(rewriteBodyOn.template, 'ad_review');
  assert.equal(h.byAttr('data-pe-ad-review', 'true').length, 1, 'rewrite 响应 adReview 应展示');

  setToggle(h, false);
  await switchTab(h, '追加约束');
  const beforeOff = h.fetchCalls.length;
  await generateNotice(h);
  const constraintsBodyOff = parseFetchBody(h.fetchCalls, (u) => u.includes('/prompt-enhancer/constraints'), beforeOff);
  assert.equal(Object.prototype.hasOwnProperty.call(constraintsBodyOff, 'template'), false, '取消勾选后省略 template 字段');
  const beforeRewriteOff = h.fetchCalls.length;
  await generateFull(h);
  const rewriteBodyOff = parseFetchBody(h.fetchCalls, (u) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(u), beforeRewriteOff);
  assert.equal(Object.prototype.hasOwnProperty.call(rewriteBodyOff, 'template'), false);

  assert.ok(
    SOURCE.includes("...(adReviewEnabled ? { template: 'ad_review' } : {})"),
    'preview/rewrite 请求体必须仅在勾选时展开 template',
  );
  assert.equal((SOURCE.match(/\.\.\.\(adReviewEnabled \? \{ template: 'ad_review' \} : \{\}\)/g) || []).length >= 2, true);
  assert.ok(SOURCE.includes("template: 'ad_review' }"), 'constraints 勾选分支必须带 template');
  assert.ok(SOURCE.includes('runStreamRewrite(controller, requestBody, operationState)'), '流式复用同一 requestBody');
  assert.ok(SOURCE.includes("body: JSON.stringify({ text: value, sessionId: WINDOW_SESSION_ID })"), '未勾选 constraints body 保持旧格式');
  assert.equal(h.storageWrites.some((key: string) => /adReview|ad_review|template/i.test(key)), false, '请求构造不写 adReview 选择态到 localStorage');
});

test('E5a C④ 响应含 adReview 渲染七要素；缺失/歧义显示数据缺口占位，不空白不填默认；无 adReview 不渲染', async () => {
  const h = createHarness({
    noticePayload: (req: any) => ({
      ...defaultNoticePayload(),
      ...(req && req.template === 'ad_review' ? { adReview: sampleAdReview() } : {}),
    }),
  });
  await openDrawer(h);
  setToggle(h, true);
  await generateNotice(h);
  const card = h.byAttr('data-pe-ad-review', 'true')[0];
  assert.ok(card, '含 adReview 时必须渲染 data-pe-ad-review 区域');
  const cardText = h.text(card);
  for (const label of ['站点：', '周期：', '币种：', '活动层级：', '库存标记：', '建议权限：', '数据缺口：', '数值支持性校验：']) {
    assert.ok(cardText.includes(label), `adReview 区域缺 ${label}`);
  }
  const rows = h.byAttr('data-pe-ad-review-field');
  assert.equal(rows.length, 6);
  const byField: Record<string, any> = {};
  for (const row of rows) byField[row.props['data-pe-ad-review-field']] = row;
  assert.equal(h.text(byField.site).includes('美国站'), true);
  assert.equal(byField.site.props['data-pe-ad-review-status'], 'explicit');
  assert.equal(h.text(byField.period).includes('数据缺口 / 未提供'), true);
  assert.equal(byField.period.props['data-pe-ad-review-status'], 'missing');
  assert.equal(h.text(byField.currency).includes('$'), true);
  assert.equal(h.text(byField.currency).includes('数据缺口（歧义）'), true);
  assert.equal(byField.currency.props['data-pe-ad-review-status'], 'ambiguous');
  assert.equal(h.text(byField.campaignLevel).includes('广告组'), true);
  assert.equal(h.text(byField.inventoryFlag).includes('数据缺口 / 未提供'), true);
  assert.equal(h.text(byField.recommendationPermission).includes('数据缺口 / 未提供'), true);
  assert.equal(cardText.includes('USD'), false, '缺失/歧义币种不得填默认 USD');
  assert.equal(cardText.includes('CNY'), false, '缺失/歧义币种不得填默认 CNY');
  const gapNodes = h.byAttr('data-pe-ad-review-gap');
  assert.ok(gapNodes.length >= 6, '缺口必须列出');
  assert.equal(gapNodes.some((node: any) => node.props['data-pe-ad-review-gap'] === 'currency' && node.props['data-pe-ad-review-gap-code'] === 'ambiguous'), true);
  const numeric = h.byAttr('data-pe-ad-review-numeric')[0];
  assert.ok(numeric);
  assert.equal(numeric.props['data-pe-ad-review-numeric'], 'true');

  const plain = createHarness();
  await openAndGenerate(plain);
  assert.equal(plain.byAttr('data-pe-ad-review', 'true').length, 0, '无 adReview 不渲染该区域');
  assert.equal(plain.text(plain.bodyNode()).includes('广告复盘要素'), false);
  assert.ok(toggleOf(plain), '普通用户仍可见 checkbox 但默认不启用');
});

test('E5a C⑤ checkbox 键盘可达/焦点可见/不破坏 live 播报与窄视口；切换提示不进入 live', async () => {
  const h = createHarness({
    noticePayload: (req: any) => ({
      ...defaultNoticePayload(),
      ...(req && req.template === 'ad_review' ? { adReview: sampleAdReview() } : {}),
    }),
  });
  await openDrawer(h);
  const toggle = toggleOf(h);
  assert.ok(toggle);
  h.focus(toggle);
  focusIs(h, toggle, 'checkbox 应获得焦点');
  const keyEvent = h.dispatchKey(toggle, ' ', {});
  assert.equal(keyEvent.defaultPrevented, false, '原生 checkbox 不拦截空格键');
  focusIs(h, toggle, '键盘操作不丢焦点');
  assert.ok(SOURCE.includes('.pe-ad-review-toggle input:focus-visible'), 'checkbox 必须有可见焦点样式');
  assert.ok(/\.pe-ad-review-card\s*\{[^}]*min-width:\s*0/.test(SOURCE), 'adReview 卡片窄视口不溢出');
  assert.ok(/\.pe-ad-review-toggle\s*\{[^}]*overflow-wrap:\s*anywhere/.test(SOURCE), '切换标签可换行');

  await generateNotice(h);
  const liveBefore = h.liveText();
  assert.ok(h.liveNode(), '既有 live 区域必须仍在');
  setToggle(h, true);
  const hint = h.byAttr('data-pe-ad-review-hint', 'true')[0];
  assert.ok(hint, '切换后提示存在');
  assert.equal(h.liveText().includes('模板选择已变更'), false, '切换提示不得进入 live token 播报');
  assert.equal(h.liveText(), liveBefore, '切换选择不触发 live 播报');

  h.window.innerWidth = 375;
  h.dispatchWindow('resize');
  await generateNotice(h);
  assert.ok(toggleOf(h), '窄视口下 checkbox 仍存在');
  assert.ok(h.byAttr('data-pe-ad-review', 'true')[0], '窄视口下 adReview 区域仍渲染');
  assert.equal(h.text(h.bodyNode()).includes('模板选择已变更'), false, '重生成匹配后提示消失');
});

test('E5a C⑥ 流式失败清空半成品：客户端错误路径清空 streamText 且不保留违规片段', () => {
  assert.ok(
    /setStreamCancel\(null\);\s*setStreamText\(''\);\s*streamTextRef\.current = '';\s*setRewriteError\(message\)/.test(SOURCE),
    '流式失败/数值阻断错误必须清空 streamText 与 ref 后再置错误',
  );
  assert.ok(SOURCE.includes('announceLive(\'generate-failed\', t(\'liveGenerateFailed\'))'));
  assert.equal(SOURCE.includes('setStreamText(\'1200 USD\')'), false);
  assert.equal((SOURCE.match(/template: 'ad_review'/g) || []).length >= 3, true, '仅显式 template 路由，无关键词自动启用');
  assert.equal(/ad_review.*localStorage|localStorage.*ad_review/i.test(SOURCE), false, 'ad_review 选择态不读写 localStorage');
});
