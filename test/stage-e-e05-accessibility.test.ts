import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_PATH = join(ROOT, 'client', 'index.js');
const SOURCE = readFileSync(CLIENT_PATH, 'utf8');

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
      payload = typeof noticePayload === 'function' ? noticePayload() : noticePayload;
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

test('E4 ① 打开前 activeElement 被捕获；Esc 关闭恢复原元素；原元素 detached 回退 dock 主按钮', async () => {
  const h = createHarness();
  const host = { isConnected: true, offsetParent: {}, focusCalls: 0, focus() { this.focusCalls += 1; h.setActive(this); } };
  h.setActive(host);
  await openDrawer(h);
  assert.ok(h.drawer());
  h.dispatchKey(h.drawer(), 'Escape');
  await h.settle();
  assert.equal(h.drawer(), null, 'Esc 最外层应关闭抽屉');
  assert.equal(h.document.activeElement, host, '焦点应回到打开前元素');
  assert.ok(host.focusCalls >= 1);
  assert.notEqual(h.document.activeElement, h.document.body, '不得把焦点留在 document.body');

  const h2 = createHarness();
  const host2 = { isConnected: true, offsetParent: {}, focusCalls: 0, focus() { this.focusCalls += 1; h2.setActive(this); } };
  h2.setActive(host2);
  await openDrawer(h2);
  host2.isConnected = false;
  const dockMainBefore = h2.byClass('pe-dock-main')[0];
  assert.ok(dockMainBefore);
  h2.dispatchKey(h2.drawer(), 'Escape');
  await h2.settle();
  const active = h2.document.activeElement;
  assert.ok(active && active.props && active.props.className && active.props.className.includes('pe-dock-main'), '原元素 detached 时回退 dock 主按钮');
  assert.notEqual(active, h2.document.body);
});

test('E4 ② 丢弃编辑确认后关闭恢复原焦点；leaveGuard 取消恢复触发控件', async () => {
  const h = createHarness();
  const host = { isConnected: true, offsetParent: {}, focusCalls: 0, focus() { this.focusCalls += 1; h.setActive(this); } };
  h.setActive(host);
  await openNoticeAndFull(h);
  await enterEditDirty(h);
  const closeBtn = h.byClass('pe-btn-icon')[1];
  assert.ok(closeBtn);
  h.focus(closeBtn);
  h.click(closeBtn);
  await h.settle();
  assert.ok(h.byAttr('data-pe-guard', 'leave')[0], 'dirty 关闭应先出 leaveGuard');
  const stay = h.byAttr('data-pe-action', 'stay-editing')[0];
  assert.ok(stay);
  h.click(stay);
  await h.settle();
  assert.ok(!h.byAttr('data-pe-guard', 'leave')[0], '取消后 leaveGuard 关闭');
  assert.ok(closeBtn.focusCalls >= 2 || h.document.activeElement === closeBtn, '取消 leaveGuard 应恢复触发控件焦点');

  h.focus(closeBtn);
  h.click(closeBtn);
  await h.settle();
  assert.ok(h.byAttr('data-pe-guard', 'leave')[0]);
  const discard = h.byAttr('data-pe-action', 'discard-edits')[0];
  assert.ok(discard);
  h.click(discard);
  await h.settle();
  assert.ok(!h.drawer(), '确认丢弃编辑后抽屉关闭');
  focusIs(h, host, '丢弃编辑确认关闭后恢复打开前焦点');
});

test('E4 ③ writeGuard：焦点在取消、focusin 越界循环、Tab 不拦截、Esc/确认焦点归位', async () => {
  const h = createHarness();
  await openAndGenerate(h);
  h.setSnapshot(makeSnapshot({ draft: '原文abc已手改' }));
  const apply = applyButton(h);
  h.focus(apply);
  h.click(apply);
  await h.settle();
  assert.ok(h.guard());
  const cancel = h.byAttr('data-pe-action', 'write-cancel')[0];
  const confirm = h.byAttr('data-pe-action', 'write-confirm')[0];
  assert.ok(cancel && confirm);
  focusIs(h, cancel, '确认层默认焦点在取消');
  assert.equal(cancel.props.tabIndex, undefined, 'write-cancel tabIndex 必须 undefined');
  assert.equal(confirm.props.tabIndex, undefined, 'write-confirm tabIndex 必须 undefined');
  const tabEv = h.dispatchKey(confirm, 'Tab');
  assert.equal(tabEv.defaultPrevented, false, 'Tab keydown 不得 preventDefault');

  const outside = h.byClass('pe-dock-main')[0];
  h.focus(outside);
  focusIs(h, confirm, 'focusin 越界按取消→确认循环重定向');
  h.focus(outside);
  focusIs(h, cancel, '第二次越界按确认→取消循环重定向');

  const esc = h.dispatchKey(confirm, 'Escape');
  assert.equal(esc.defaultPrevented, true);
  await h.settle();
  assert.ok(!h.guard(), 'Esc 取消后 writeGuard 关闭');
  assert.equal(h.inputCalls.setDraft.length, 0);
  assert.ok(apply.focusCalls >= 2 || h.document.activeElement === apply, 'Esc 取消应恢复触发控件');

  const applyAgain = applyButton(h);
  h.focus(applyAgain);
  h.click(applyAgain);
  await h.settle();
  assert.ok(h.guard(), '再次点击应打开确认层');
  const confirm2 = h.byAttr('data-pe-action', 'write-confirm')[0];
  h.click(confirm2);
  await h.settle();
  assert.ok(!h.guard(), '确认写回后 writeGuard 关闭');
  assert.equal(h.inputCalls.setDraft.length, 1);
  const undo = undoButton(h);
  assert.ok(undo);
  assert.ok(
    h.document.activeElement && h.text(h.document.activeElement).trim() === '撤销写入',
    '写回成功后焦点到撤销写入按钮',
  );
});

test('E4 ④ A-90 刷新后多击 detail>=2 不写回不改状态；detail<2 才写；{} 等价单次点击', async () => {
  const h = createHarness();
  await openAndGenerate(h);
  h.setSnapshot(makeSnapshot({ draft: '原文abc第一次改' }));
  const apply = applyButton(h);
  h.focus(apply);
  h.click(apply);
  await h.settle();
  h.setSnapshot(makeSnapshot({ draft: '原文abc第二次改', selectionStart: 0, selectionEnd: 3 }));
  const before = h.fetchCount();
  const confirm = h.byAttr('data-pe-action', 'write-confirm')[0];
  h.click(confirm);
  await h.settle();
  assert.equal(h.inputCalls.setDraft.length, 0);
  assert.ok(h.guard());
  assert.equal(h.guardAttr('data-pe-write-compare-current-draft'), '原文abc第二次改');
  assert.equal(h.guardAttr('data-pe-write-compare-current-selection'), '[0, 3]');
  const decisionMsg = h.byAttr('data-pe-write-guard-message')[0];
  assert.ok(decisionMsg && h.text(decisionMsg).includes('输入已变化，请重新确认'));

  const guardNode = h.guard();
  const messageBefore = h.guardAttr('data-pe-write-guard-message');
  const confirmRefreshed = h.byAttr('data-pe-action', 'write-confirm')[0];
  h.click(confirmRefreshed, { detail: 2 });
  await h.settle();
  assert.equal(h.inputCalls.setDraft.length, 0, 'detail=2 不得写回');
  assert.ok(h.guard(), '确认层保持打开');
  assert.equal(h.guardAttr('data-pe-write-compare-current-draft'), '原文abc第二次改', '比较区不得被多击刷新');
  assert.equal(h.guardAttr('data-pe-write-guard-message'), messageBefore, '提示状态不变');
  assert.equal(h.fetchCount(), before, '多击不产生额外请求');
  assert.ok(h.guard() === guardNode, '多击不得刷新/替换确认层状态');

  const confirmAfter = h.byAttr('data-pe-action', 'write-confirm')[0];
  h.click(confirmAfter, { detail: 1 });
  await h.settle();
  assert.ok(!h.guard(), '确认后确认层关闭');
  assert.equal(h.inputCalls.setDraft.length, 1, 'detail=1 显式确认写回一次');
  assert.equal(h.inputCalls.setDraft[0], '原文abc\n补充约束：必须保留金额 100 元');

  const h2 = createHarness();
  await openAndGenerate(h2);
  h2.setSnapshot(makeSnapshot({ draft: '原文abc改' }));
  h2.click(applyButton(h2));
  await h2.settle();
  h2.setSnapshot(makeSnapshot({ draft: '原文abc再改' }));
  h2.click(h2.byAttr('data-pe-action', 'write-confirm')[0]);
  await h2.settle();
  assert.equal(h2.inputCalls.setDraft.length, 0);
  h2.click(h2.byAttr('data-pe-action', 'write-confirm')[0], {});
  await h2.settle();
  assert.equal(h2.inputCalls.setDraft.length, 1, '{} 等价单次点击仍可写回');
});

test('E4 ⑤ 切 tab/退出编辑/控件禁用回 bodyRef；窗口失焦恢复原控件或 bodyRef，关闭不抢焦点', async () => {
  const h = createHarness();
  await openNoticeAndFull(h);
  const fullTab = h.filter((n: any) => n.props && n.props.role === 'tab' && h.text(n).includes('扩写结果'))[0];
  h.click(fullTab);
  await h.settle();
  const tabNotice = h.filter((n: any) => n.props && n.props.role === 'tab' && h.text(n).includes('追加约束'))[0];
  h.focus(tabNotice);
  h.click(tabNotice);
  await h.settle();
  assert.ok(
    h.document.activeElement &&
      h.document.activeElement.props &&
      String(h.document.activeElement.props.className || '').includes('pe-body'),
    '切 tab 后焦点回 bodyRef',
  );

  await generateFull(h);
  const editStart = h.byAttr('data-pe-action', 'edit-start')[0];
  h.focus(editStart);
  h.click(editStart);
  await h.settle();
  const area = h.byClass('pe-edit-area')[0];
  h.change(area, '编辑中');
  const cancelEdit = h.byAttr('data-pe-action', 'edit-cancel')[0];
  h.click(cancelEdit);
  await h.settle();
  assert.ok(!h.byClass('pe-edit-area')[0], '退出编辑态后编辑框卸载');
  const newEditStart = h.byAttr('data-pe-action', 'edit-start')[0];
  assert.ok(newEditStart);
  focusIs(h, newEditStart, '退出编辑态焦点回该区域 edit-start 控件');

  // 控件被 disabled 后的恢复。
  const copy = copyButton(h);
  h.focus(copy);
  copy.disabled = true;
  h.setSnapshot(makeSnapshot({ draft: '触发重绘' }));
  focusIs(h, h.bodyNode(), '焦点控件禁用后回 bodyRef');

  // window blur/focus：最后内部控件仍可见则恢复它。
  const drawer = h.drawer();
  const liveTab = h.filter((n: any) => n.props && n.props.role === 'tab' && h.text(n).includes('扩写结果'))[0];
  h.focus(liveTab);
  focusIs(h, liveTab, '内部控件获得焦点');
  h.setActive(h.document.body);
  h.dispatchWindow('blur');
  focusIs(h, liveTab, 'window blur 后 activeElement 落 body 恢复原可见控件');
  h.setActive(h.document.body);
  h.dispatchWindow('focus');
  focusIs(h, liveTab, 'window focus 后继续恢复原可见控件');

  // 原控件不可见/断开则回 bodyRef。
  liveTab.isConnected = false;
  h.setActive(h.document.body);
  h.dispatchWindow('focus');
  focusIs(h, h.bodyNode(), '原控件不可用则回 bodyRef');

  // 抽屉关闭后不得抢焦点。
  h.dispatchKey(drawer, 'Escape');
  await h.settle();
  assert.ok(!h.drawer(), 'Esc 关闭抽屉');
  h.setActive(h.document.body);
  h.dispatchWindow('blur');
  h.dispatchWindow('focus');
  focusIs(h, h.document.body, '抽屉关闭后 window blur/focus 不抢焦点');
});

test('E4 ⑥ refine 输入 compositionstart 后 Enter 不提交；compositionend 同一 tick Enter 忽略，清除后普通 Enter 提交一次', async () => {
  const h = createHarness();
  await openNoticeAndFull(h);
  const refineInitial = h.byClass('pe-refine-input')[0];
  assert.ok(refineInitial, 'refine input should exist');
  h.change(refineInitial, '更简洁一点');
  const refine = h.byClass('pe-refine-input')[0];
  const rewriteStart = h.fetchCalls.filter((c: any) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(c.url)).length;
  h.compositionStart(refine);
  const enterDuring = h.dispatchKey(refine, 'Enter');
  await h.settle();
  assert.equal(enterDuring.defaultPrevented, false, '组合中不得 preventDefault 吃掉 IME 确认键');
  assert.equal(
    h.fetchCalls.filter((c: any) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(c.url)).length,
    rewriteStart,
    '组合中 Enter 不得提交 refine',
  );
  const refineAfterStart = h.byClass('pe-refine-input')[0];
  h.compositionEnd(refineAfterStart);
  const enterAfterEnd = h.dispatchKey(refineAfterStart, 'Enter');
  await h.settle();
  assert.equal(enterAfterEnd.defaultPrevented, false);
  assert.equal(
    h.fetchCalls.filter((c: any) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(c.url)).length,
    rewriteStart,
    'compositionend 同一 tick Enter 必须忽略',
  );
  h.runTimers((t: any) => t.ms === 0);
  const refineAfterTimer = h.byClass('pe-refine-input')[0];
  const enterNormal = h.dispatchKey(refineAfterTimer, 'Enter');
  await h.settle();
  assert.equal(enterNormal.defaultPrevented, true, '清除后普通 Enter 按原行为提交');
  assert.equal(
    h.fetchCalls.filter((c: any) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(c.url)).length,
    rewriteStart + 1,
    '清除后普通 Enter 只提交一次',
  );
  assert.equal(h.inputCalls.send, 0);
  assert.equal(h.inputCalls.submit, 0);
});

test('E4 ⑦ composition 期间 isComposing:true / keyCode 229 Enter 不提交；Esc 不关抽屉不取消编辑不丢输入；Ctrl/⌘+Enter 不生成', async () => {
  const h = createHarness();
  await openNoticeAndFull(h);
  await enterEditDirty(h);
  const drawer = h.drawer();
  const area = h.byClass('pe-edit-area')[0];
  const beforeText = area.props.value;
  const fetchBefore = h.fetchCount();
  h.compositionStart(drawer);
  const ctrlEnter = h.dispatchKey(area, 'Enter', { ctrlKey: true });
  const metaEnter = h.dispatchKey(area, 'Enter', { metaKey: true });
  const esc = h.dispatchKey(area, 'Escape');
  await h.settle();
  assert.equal(ctrlEnter.defaultPrevented, false);
  assert.equal(metaEnter.defaultPrevented, false);
  assert.equal(esc.defaultPrevented, false, '组合中 Esc 不得 preventDefault');
  assert.equal(h.drawer() !== null, true, '组合中 Esc 不关闭抽屉');
  assert.equal(h.byClass('pe-edit-area')[0].props.value, beforeText, '编辑内容不丢');
  assert.equal(h.fetchCount(), fetchBefore, '组合中 Ctrl/⌘+Enter 不生成/不保存');
  h.compositionEnd(drawer);
  h.runTimers((t: any) => t.ms === 0);

  // 无 compositionRef，但事件携带 isComposing / keyCode 229。
  const refine = h.byClass('pe-refine-input')[0];
  if (refine) {
    h.change(refine, '补充要求');
    const rewriteBefore = h.fetchCalls.filter((c: any) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(c.url)).length;
    const iso = h.dispatchKey(refine, 'Enter', { isComposing: true });
    const k229 = h.dispatchKey(refine, 'Enter', { keyCode: 229 });
    await h.settle();
    assert.equal(iso.defaultPrevented, false);
    assert.equal(k229.defaultPrevented, false);
    assert.equal(
      h.fetchCalls.filter((c: any) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(c.url)).length,
      rewriteBefore,
    );
  }
});

test('E4 ⑧ composition 结束后 Esc 正常分层；非组合 Enter/Ctrl+Enter 原行为不变', async () => {
  const h = createHarness();
  await openDrawer(h);
  const source = h.byClass('pe-textarea')[0];
  assert.ok(source);
  h.compositionStart(source);
  h.compositionEnd(source);
  h.runTimers((t: any) => t.ms === 0);
  // 非组合 Esc 进入原分层：最外层关闭抽屉。
  const esc = h.dispatchKey(source, 'Escape');
  await h.settle();
  assert.equal(h.drawer(), null, 'composition 清除后 Esc 正常关闭抽屉');

  // 非组合 Ctrl+Enter 在来源 textarea 触发生成（既定请求）。
  const h2 = createHarness();
  await openDrawer(h2);
  const source2 = h2.byClass('pe-textarea')[0];
  const constraintsBefore = h2.fetchCalls.filter((c: any) => c.url.includes('/prompt-enhancer/constraints')).length;
  const ctrl = h2.dispatchKey(source2, 'Enter', { ctrlKey: true });
  await h2.settle();
  assert.equal(ctrl.defaultPrevented, true);
  assert.equal(
    h2.fetchCalls.filter((c: any) => c.url.includes('/prompt-enhancer/constraints')).length,
    constraintsBefore + 1,
    '非组合 Ctrl+Enter 正常发一次既定生成请求',
  );
  const meta = h2.dispatchKey(source2, 'Enter', { metaKey: true });
  await h2.settle();
  assert.equal(meta.defaultPrevented, true);
  assert.equal(h2.inputCalls.send, 0);
  assert.equal(h2.inputCalls.submit, 0);
});

test('E4 ⑨ 来源 textarea 与 rewrite 编辑 textarea 组合期间 Esc/Ctrl+Enter 不误触', async () => {
  const h = createHarness();
  await openDrawer(h);
  const source = h.byClass('pe-textarea')[0];
  assert.ok(source);
  const fetchBefore = h.fetchCount();
  h.compositionStart(source);
  const srcEsc = h.dispatchKey(source, 'Escape');
  const srcCtrl = h.dispatchKey(source, 'Enter', { ctrlKey: true });
  await h.settle();
  assert.equal(srcEsc.defaultPrevented, false);
  assert.equal(srcCtrl.defaultPrevented, false);
  assert.ok(h.drawer(), '来源 textarea 组合中 Esc 不关抽屉');
  assert.equal(h.fetchCount(), fetchBefore, '来源 textarea 组合中 Ctrl+Enter 不触发生成');
  h.compositionEnd(h.byClass('pe-textarea')[0]);
  h.runTimers((t: any) => t.ms === 0);

  await generateNotice(h);
  await generateFull(h);
  const editStart = h.byAttr('data-pe-action', 'edit-start')[0];
  h.click(editStart);
  await h.settle();
  const area = h.byClass('pe-edit-area')[0];
  h.change(area, '编辑中的内容');
  const valueBefore = h.byClass('pe-edit-area')[0].props.value;
  const fetchBefore2 = h.fetchCount();
  h.compositionStart(area);
  const areaEsc = h.dispatchKey(area, 'Escape');
  const areaCtrl = h.dispatchKey(area, 'Enter', { ctrlKey: true });
  const areaMeta = h.dispatchKey(area, 'Enter', { metaKey: true });
  await h.settle();
  assert.equal(areaEsc.defaultPrevented, false);
  assert.equal(areaCtrl.defaultPrevented, false);
  assert.equal(areaMeta.defaultPrevented, false);
  assert.ok(h.byClass('pe-edit-area')[0], 'rewrite 编辑 textarea 组合中 Esc 不退出编辑');
  assert.equal(h.byClass('pe-edit-area')[0].props.value, valueBefore, '编辑内容不丢');
  assert.equal(h.fetchCount(), fetchBefore2, 'rewrite 编辑 textarea 组合中 Ctrl/⌘+Enter 不保存不生成');
});

test('E4 ⑩ Esc 分层顺序源码顺序正确；menu/clearResults/resultDetail/edit/restore 逐层取消焦点归位', async () => {
  const escBlock = SOURCE.slice(SOURCE.indexOf('function onDrawerKey(event)'), SOURCE.indexOf('if (event.altKey && event.key === \'ArrowLeft\')'));
  const order = [
    'if (writeGuardRef.current)',
    'if (restoreCandidate)',
    'if (leaveGuard)',
    'if (menuOpen)',
    'if (clearResultsArmed)',
    "if (overlay === 'history' && resultDetail)",
    'if (editingRewrite)',
    'closePanel();',
  ];
  let lastIndex = -1;
  for (const token of order) {
    const at = escBlock.indexOf(token);
    assert.ok(at > lastIndex, `Esc 分层顺序应包含且依次出现: ${token}`);
    lastIndex = at;
  }

  const h = createHarness({
    resultsItems: [
      { id: 'res-1', text: '扩写详情正文', stage: 'expand', provider: 'local-template', model: 'local-model', at: '2026-12-30T00:00:00.000Z', applied: false, preview: '扩写详情正文' },
    ],
  });
  await openDrawer(h);
  const menuBtn = h.byClass('pe-btn-icon')[0];
  h.focus(menuBtn);
  h.click(menuBtn);
  await h.settle();
  assert.ok(h.byClass('pe-menu')[0], '菜单应打开');
  const menuItem = h.byClass('pe-menu-item')[0];
  assert.ok(menuItem);
  h.dispatchKey(menuItem, 'Escape');
  await h.settle();
  assert.ok(!h.byClass('pe-menu')[0], 'Esc 关闭 menu');
  assert.ok(
    h.document.activeElement &&
      h.document.activeElement.props &&
      String(h.document.activeElement.props.className || '').includes('pe-btn-icon'),
    'menu 关闭后焦点回触发按钮',
  );

  // 打开记录页，测试 clearResultsArmed 与 resultDetail 的焦点归位。
  h.focus(menuBtn);
  h.click(menuBtn);
  await h.settle();
  const historyItem = h.filter((n: any) => n.props && n.props.role === 'menuitem' && h.text(n).includes('记录'))[0];
  assert.ok(historyItem);
  h.click(historyItem);
  await h.settle();
  const clearBtn = h.byAttr('data-pe-action', 'clear-results')[0];
  assert.ok(clearBtn, 'clear-results 按钮应存在');
  h.click(clearBtn);
  await h.settle();
  assert.ok(h.byAttr('data-pe-action', 'clear-results-cancel')[0], '应进入 clearResultsArmed');
  h.dispatchKey(h.byAttr('data-pe-action', 'clear-results-cancel')[0], 'Escape');
  await h.settle();
  const clearBtnBack = h.byAttr('data-pe-action', 'clear-results')[0];
  assert.ok(clearBtnBack);
  focusIs(h, clearBtnBack, 'clearResultsArmed 取消后焦点回 clear-results 控件');

  const resultItem = h.byAttr('data-pe-result-id', 'res-1')[0];
  assert.ok(resultItem);
  h.focus(resultItem);
  h.click(resultItem);
  await h.settle();
  assert.ok(h.byAttr('data-pe-result-id', 'res-1')[0] || h.text(h.bodyNode()).includes('扩写详情正文'), '结果详情应打开');
  h.dispatchKey(h.drawer(), 'Escape');
  await h.settle();
  const resultItemBack = h.byAttr('data-pe-result-id', 'res-1')[0];
  assert.ok(resultItemBack);
  focusIs(h, resultItemBack, 'resultDetail 取消后焦点回原结果项');

  // 返回并回到主面板，进入编辑态后 Esc 回 edit-start。
  const h2 = createHarness();
  await openNoticeAndFull(h2);
  const editStart = h2.byAttr('data-pe-action', 'edit-start')[0];
  h2.focus(editStart);
  h2.click(editStart);
  await h2.settle();
  const area = h2.byClass('pe-edit-area')[0];
  h2.focus(area);
  const escEdit = h2.dispatchKey(area, 'Escape');
  await h2.settle();
  assert.equal(escEdit.defaultPrevented, false);
  assert.ok(!h2.byClass('pe-edit-area')[0], 'Esc 退出编辑态');
  const editBack = h2.byAttr('data-pe-action', 'edit-start')[0];
  assert.ok(editBack);
  focusIs(h2, editBack, '退出编辑态后焦点回 edit-start 控件');
});

test('E4 ⑪ restoreCandidate 取消恢复触发控件；Esc 层级顺序下 restore 优先于 leaveGuard', async () => {
  const h = createHarness({
    resultsItems: [
      { id: 'res-1', text: '扩写详情正文', stage: 'expand', provider: 'local-template', model: 'local-model', at: '2026-12-30T00:00:00.000Z', applied: false, preview: '扩写详情正文' },
    ],
  });
  await openDrawer(h);
  const menuBtn = h.byClass('pe-btn-icon')[0];
  h.click(menuBtn);
  await h.settle();
  const historyItem = h.filter((n: any) => n.props && n.props.role === 'menuitem' && h.text(n).includes('记录'))[0];
  h.click(historyItem);
  await h.settle();
  const resultItem = h.byAttr('data-pe-result-id', 'res-1')[0];
  h.click(resultItem);
  await h.settle();
  const restoreBtn = h.byAttr('data-pe-action', 'restore-result')[0] || h.byText('恢复本结果')[0] || h.filter((n: any) => n.type === 'button' && n.props && typeof n.props.onClick === 'function' && /恢复/.test(h.text(n)))[0];
  assert.ok(restoreBtn, '结果详情应有恢复按钮');
  h.focus(restoreBtn);
  h.click(restoreBtn);
  await h.settle();
  const guard = h.byAttr('data-pe-guard', 'restore')[0];
  assert.ok(guard, 'restoreCandidate 应显示确认条');
  assert.ok(guard.props['aria-label'], '恢复确认条应有 aria-label');
  const keep = h.byAttr('data-pe-action', 'restore-cancel')[0];
  assert.ok(keep);
  h.dispatchKey(keep, 'Escape');
  await h.settle();
  assert.ok(!h.byAttr('data-pe-guard', 'restore')[0], 'Esc 取消 restoreCandidate');
  assert.ok(restoreBtn.focusCalls >= 2 || h.document.activeElement === restoreBtn, '取消 restore 后焦点回触发控件');
});

test('E4 ⑫ body 保持 PageUp/PageDown/Home/End 滚动；输入框/非 body 不误触', async () => {
  const h = createHarness();
  await openDrawer(h);
  const body = h.bodyNode();
  assert.equal(body.props.tabIndex, 0, 'bodyRef 保持 tabIndex=0');
  body.clientHeight = 200;
  body.scrollHeight = 1000;
  body.scrollTop = 100;
  const down = h.dispatchKey(body, 'PageDown');
  assert.equal(down.defaultPrevented, true);
  assert.equal(body.scrollTop, 100 + Math.max(80, 200 * 0.9));
  const up = h.dispatchKey(body, 'PageUp');
  assert.equal(up.defaultPrevented, true);
  assert.equal(body.scrollTop, 100);
  const home = h.dispatchKey(body, 'Home');
  assert.equal(home.defaultPrevented, true);
  assert.equal(body.scrollTop, 0);
  const end = h.dispatchKey(body, 'End');
  assert.equal(end.defaultPrevented, true);
  assert.equal(body.scrollTop, 1000);

  const source = h.byClass('pe-textarea')[0];
  const before = body.scrollTop;
  const notBody = h.dispatchKey(source, 'PageDown');
  assert.equal(notBody.defaultPrevented, false, '非 body 不劫持 PageDown');
  assert.equal(body.scrollTop, before, '输入框 PageDown 不改 body 滚动');
  const button = h.byClass('pe-dock-main')[0];
  const onButton = h.dispatchKey(button, 'End');
  assert.equal(onButton.defaultPrevented, false, '按钮 End 不被 body 滚动接管');
});

test('E4 ⑬ 长 keyRequirements/diff/writeGuard compare 纵向滚动与折行，不截断内容', () => {
  assert.match(SOURCE, /\.pe-keyreq\s*\{[^}]*max-height:\s*360px[^}]*overflow-y:\s*auto/s);
  assert.match(SOURCE, /\.pe-meandiff\s*\{[^}]*max-height:\s*420px[^}]*overflow-y:\s*auto/s);
  assert.match(SOURCE, /\.pe-meandiff-body\s*\{[^}]*max-height:\s*320px[^}]*overflow-y:\s*auto/s);
  assert.match(SOURCE, /\.pe-write-compare\s*\{[^}]*max-height:\s*28vh[^}]*overflow-y:\s*auto/s);
  assert.match(SOURCE, /\.pe-writeguard\s*\{[^}]*max-height:\s*46vh[^}]*overflow-y:\s*auto/s);
  assert.match(SOURCE, /\.pe-write-compare-value\s*\{[^}]*overflow-wrap:\s*anywhere/s);
  assert.match(SOURCE, /\.pe-taskbook-text[\s\S]*?overflow-wrap:\s*anywhere/);
  assert.match(SOURCE, /\.pe-meandiff-original[\s\S]*?overflow-wrap:\s*anywhere/);
  assert.match(SOURCE, /\.pe-meandiff-quote\s*\{[^}]*overflow-wrap:\s*anywhere/s);
  assert.match(SOURCE, /\.pe-keyreq-item-main\s*\{[^}]*overflow-wrap:\s*anywhere/s);
  assert.ok(!/text-overflow:\s*ellipsis[^}]*\.pe-write-compare-value/.test(SOURCE));
});

test('E4 ⑭ 320/360/480/520 宽度布局规则齐全：视口限宽、min-width:0、换行、overflow-wrap、不缩小字号', () => {
  assert.match(SOURCE, /\.pe-drawer\s*\{[^}]*max-width:\s*100vw/s);
  assert.match(SOURCE, /\.pe-drawer\s*\{[^}]*box-sizing:\s*border-box/s);
  assert.match(SOURCE, /\.pe-drawer\s*\{[^}]*overflow-x:\s*hidden/s);
  assert.match(SOURCE, /\.pe-overlay\s*\{[^}]*max-width:\s*100vw/s);
  assert.match(SOURCE, /\.pe-body\s*>\s*\*\s*\{[^}]*min-width:\s*0/s);
  for (const width of [520, 480, 360, 320]) {
    const re = new RegExp(`@media \\(max-width: ${width}px\\)\\s*\\{[\\s\\S]*?\\n\\}`);
    assert.match(SOURCE, re, `应包含 @media (max-width: ${width}px)`);
  }
  const mediaBlocks = [520, 480, 360, 320].map((width) => {
    const token = `@media (max-width: ${width}px) {`;
    const start = SOURCE.indexOf(token);
    assert.ok(start >= 0);
    const next = [480, 360, 320]
      .map((w) => SOURCE.indexOf(`@media (max-width: ${w}px) {`))
      .filter((idx) => idx > start)
      .sort((a, b) => a - b)[0];
    return SOURCE.slice(start, next && width !== 320 ? next : SOURCE.indexOf('@media (min-width: 721px)', start));
  });
  const allMedia = mediaBlocks.join('\n');
  assert.match(allMedia, /\.pe-write-compare\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
  assert.match(allMedia, /flex-wrap:\s*wrap/);
  assert.match(allMedia, /\.pe-foot-acts\s+\.pe-btn[\s\S]*?white-space:\s*normal/);
  assert.match(allMedia, /\.pe-writeguard-acts\s+\.pe-btn[\s\S]*?overflow-wrap:\s*anywhere/);
  assert.match(allMedia, /max-width:\s*100vw/);
  assert.match(allMedia, /overflow-wrap:\s*anywhere/);
  assert.ok(!/font-size\s*:/.test(allMedia), '缩放/窄视口规则不得缩小正文/按钮字号');
});

test('E4 ⑮ focus-visible/forced-colors/reduced-motion 规则存在且不关闭 outline', () => {
  assert.match(SOURCE, /\.pe-root\s*:focus-visible,\s*\.pe-drawer\s*:focus-visible\s*\{[^}]*outline:\s*var\(--pe-focus-ring-width\)\s*solid\s*var\(--pe-focus-ring\)/s);
  assert.match(SOURCE, /\.pe-textarea:focus-visible,\s*\.pe-input:focus-visible,\s*\.pe-edit-area:focus-visible,\s*\.pe-q-input:focus-visible\s*\{[^}]*outline:\s*var\(--pe-focus-ring-width\)\s*solid\s*var\(--pe-focus-ring\)/s);
  assert.match(SOURCE, /@media \(forced-colors: active\)\s*\{[\s\S]*?outline:\s*2px solid Highlight !important/s);
  assert.match(SOURCE, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?animation:\s*none[\s\S]*?transition:\s*none/s);
  assert.ok(!/\.pe-textarea:focus-visible\s*\{[^}]*outline:\s*none/.test(SOURCE));
  assert.ok(!/\.pe-edit-area:focus-visible\s*\{[^}]*outline:\s*none/.test(SOURCE));
  assert.ok(!/\.pe-q-input:focus-visible\s*\{[^}]*outline:\s*none/.test(SOURCE));
});

test('E4 ⑯ pe-live polite/atomic；生成开始/完成/失败、确认层打开/刷新可读；瞬时操作走 toast 不双播', async () => {
  const h = createHarness();
  const main = h.byClass('pe-dock-main')[0];
  h.click(main);
  h.flush();
  const live = h.liveNode();
  assert.ok(live, 'pe-live 应存在');
  assert.equal(live.props.role, 'status');
  assert.equal(live.props['aria-live'], 'polite');
  assert.equal(live.props['aria-atomic'], 'true');
  assert.equal(live.props['data-pe-live'], 'true');
  const gen = h.byAttr('data-pe-action', 'generate-notice').find((n: any) => !n.props.disabled);
  h.click(gen);
  h.flush();
  assert.ok(h.liveText().includes('开始生成'), '生成开始应播报');
  await h.settle();
  assert.ok(h.liveText().includes('生成完成'), '生成完成应播报');

  // 复制/写回/撤销：瞬时操作由 toast(role=status) 播报，pe-live 不重复同一文案。
  const copy = copyButton(h);
  h.click(copy);
  await h.settle();
  assert.ok(h.toastText().includes('已复制'), '复制成功应有可读 toast');
  assert.ok(!h.liveText().includes(h.toastText()), 'toast 与 pe-live 不重复同一句');
  h.click(applyButton(h));
  await h.settle();
  assert.ok(h.toastText().includes('已写入'), '写回成功应有可读 toast');
  assert.ok(!h.liveText().includes(h.toastText()));
  h.setSnapshot(makeSnapshot({ draft: '原文abc\n补充约束：必须保留金额 100 元', draftVersionId: 'server-v2', selectionStart: 0, selectionEnd: 0 }));
  h.click(undoButton(h));
  await h.settle();
  assert.ok(h.toastText().includes('撤销写入'), '撤销应有可读 toast');
  assert.ok(!h.liveText().includes(h.toastText()));

  // 写回确认层打开/刷新播报。
  h.setSnapshot(makeSnapshot({ draft: '原文abc再次改' }));
  h.click(applyButton(h));
  await h.settle();
  assert.ok(h.liveText().includes('写回确认已打开'));
  h.setSnapshot(makeSnapshot({ draft: '原文abc又改' }));
  h.click(h.byAttr('data-pe-action', 'write-confirm')[0]);
  await h.settle();
  assert.ok(h.liveText().includes('输入已变化，请重新确认'), '确认层刷新应播报');
  const alert = h.byAttr('data-pe-write-guard-message')[0];
  assert.equal(alert.props.role, 'alert');
  assert.equal(alert.props['aria-live'], 'assertive');

  const hFail = createHarness({ failConstraints: true });
  await openDrawer(hFail);
  await generateNotice(hFail);
  assert.ok(hFail.liveText().includes('生成失败'), '生成失败应播报');
  const errors = hFail.byClass('pe-errorbar').filter((n: any) => n.props && n.props.role === 'alert');
  assert.ok(errors.length >= 1, '错误保持 role=alert');
  assert.ok(errors.every((n: any) => n.props['aria-live'] === 'assertive'), '错误应为 assertive');
  assert.match(SOURCE, /announceLive\('generate-cancelled', t\('liveGenerateCancelled'\)\)/, '取消应有可读播报实现');
});

test('E4 ⑰ 相同离散状态不因父级重渲染重复播报；流式 token/计时秒数不进入 pe-live', async () => {
  const h = createHarness();
  await openAndGenerate(h);
  const liveText = h.liveText();
  assert.ok(liveText.includes('生成完成'));
  h.setSnapshot(makeSnapshot({ draft: '无关重绘' }));
  h.setSnapshot(makeSnapshot({ draft: '原文abc' }));
  assert.equal(h.liveText(), liveText, '父级重渲染不改变/重复 live 文案');
  assert.match(SOURCE, /if \(last && last\.key === key && last\.message === message\) return;/, 'discrete live 状态需去重');
  const liveBlock = SOURCE.slice(SOURCE.indexOf("className: 'pe-live'"), SOURCE.indexOf('const toastNode'));
  assert.ok(!/viewState|elapsed|formatDuration|streamText|footNote/.test(liveBlock), 'live 区域不得绑定流式 token/计时秒数');
  assert.ok(!/announceLive\([^)]*streamText/.test(SOURCE), '流式增量文本不得进 live');
  assert.ok(!/announceLive\([^)]*elapsed/.test(SOURCE), '计时秒数不得进 live');
});

test('E4 ⑱ 图标按钮/拖拽手柄 aria-label、切换按钮 aria-pressed/aria-selected、弹层 aria-label 完整', async () => {
  const h = createHarness();
  await openDrawer(h);
  const drawer = h.drawer();
  assert.ok(drawer.props['aria-labelledby']);
  for (const btn of h.byClass('pe-btn-icon')) {
    assert.ok(btn.props['aria-label'], '图标按钮应有 aria-label');
  }
  const menuBtn = h.byClass('pe-btn-icon')[0];
  h.click(menuBtn);
  await h.settle();
  assert.ok(h.byClass('pe-menu')[0].props['aria-label'], '菜单应有 aria-label');
  const menu = h.byClass('pe-menu')[0];
  const menuEsc = h.dispatchKey(menu, 'Escape');
  await h.settle();
  assert.equal(menuEsc.propagationStopped, true);
  const tabs = h.filter((n: any) => n.props && n.props.role === 'tab');
  assert.ok(tabs.length >= 2, '页签应存在');
  assert.ok(tabs.every((n: any) => n.props['aria-selected'] === 'true' || n.props['aria-selected'] === 'false'));
  const grips = h.byClass('pe-grip').concat(h.byClass('pe-resize'));
  assert.ok(grips.length >= 1, '拖拽手柄应存在');
  assert.ok(grips.every((n: any) => Boolean(n.props['aria-label'])), '拖拽手柄应有可读 aria-label');
  assert.ok(h.byClass('pe-resize')[0].props.role === 'separator');
  assert.ok(h.byClass('pe-grip')[0].props.role === 'separator');
  assert.match(SOURCE, /'aria-pressed': boolPref\)|'aria-pressed':/);

  // 确认层 aria-label。
  await generateNotice(h);
  h.setSnapshot(makeSnapshot({ draft: '原文abc手改' }));
  h.click(applyButton(h));
  await h.settle();
  assert.equal(h.guard().props['aria-label'], '写回前确认');
});

test('E4 ⑲ 键盘/IME/焦点操作 0 真实模型/0 真实外连/0 真实等待、不调用 send/submit；显式快捷键才发既定请求', async () => {
  const h = createHarness();
  await openNoticeAndFull(h);
  h.focus(h.drawer());
  h.compositionStart(h.drawer());
  h.dispatchKey(h.drawer(), 'Escape');
  h.dispatchKey(h.drawer(), 'Enter', { ctrlKey: true });
  h.compositionEnd(h.drawer());
  h.runTimers((t: any) => t.ms === 0);
  await h.settle();
  assert.equal(h.inputCalls.send, 0);
  assert.equal(h.inputCalls.submit, 0);
  assert.ok(h.fetchCalls.every((c: any) => c.url.startsWith('/prompt-enhancer/')), '仅本地 stub 路径');
  assert.ok(!h.fetchCalls.some((c: any) => /^https?:/.test(c.url)), '0 真实外连');
  assert.ok(h.timers.every((t: any) => typeof t.fn === 'function'), '仅假时钟');
  const storageBefore = h.storageWrites.length;
  h.setSnapshot(makeSnapshot({ draft: '原文abc改' }));
  assert.equal(h.storageWrites.length, storageBefore, '焦点/IME 操作不新增 localStorage 写入');
});

test('E4 ⑳ 源码静态：A-90 focusin 捕获监听移除、无 Tab keydown 拦截、writeGuard tabIndex 未设、detail 判定在入口首位', () => {
  assert.match(SOURCE, /Number\(clickEvent && clickEvent\.detail\) >= 2\) return;/);
  assert.match(SOURCE, /function confirmWriteGuard\(\) \{\s*const clickEvent = arguments\.length > 0 \? arguments\[0\] : undefined;\s*if \(Number\(clickEvent && clickEvent\.detail\) >= 2\) return;/);
  assert.match(SOURCE, /document\.addEventListener\('focusin', onFocusIn, true\)/);
  assert.match(SOURCE, /document\.removeEventListener\('focusin', onFocusIn, true\)/);
  assert.match(SOURCE, /window\.addEventListener\('blur', recoverWindowFocus\)/);
  assert.match(SOURCE, /window\.removeEventListener\('blur', recoverWindowFocus\)/);
  const writeGuardActs = SOURCE.slice(SOURCE.indexOf("'data-pe-action': 'write-cancel'"), SOURCE.indexOf("t('writeGuardConfirm')"));
  assert.ok(!/tabIndex\s*:/.test(writeGuardActs), '取消/确认按钮不得设置 tabIndex');
  assert.ok(!/key === 'Tab'/.test(SOURCE.slice(SOURCE.indexOf('function onDrawerKey'), SOURCE.indexOf('function onGripKey'))), '不得在 Tab keydown 上拦截');
  assert.match(SOURCE, /'data-pe-live': 'true'/);
  assert.match(SOURCE, /className: 'pe-live', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true'/);
});