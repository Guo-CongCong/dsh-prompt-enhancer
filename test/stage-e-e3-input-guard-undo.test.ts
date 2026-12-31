import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_PATH = join(ROOT, 'client', 'index.js');
const SOURCE = readFileSync(CLIENT_PATH, 'utf8');

function plain(value: any) {
  return JSON.parse(JSON.stringify(value));
}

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

let pureCache: Record<string, (...args: any[]) => any> | null = null;
function getPureHelpers(): Record<string, (...args: any[]) => any> {
  if (pureCache) return pureCache;
  let captured: any;
  const context = vm.createContext({
    window: {
      __ModuleLoader__: {
        load(definition: any) {
          captured = definition;
        },
      },
    },
    console,
    setTimeout,
    clearTimeout,
    TextDecoder,
    URL,
    URLSearchParams,
  });
  vm.runInContext(SOURCE, context, { filename: CLIENT_PATH });
  assert.ok(captured, 'client bundle 应通过 __ModuleLoader__.load 注册');
  const react = { createElement: (...args: any[]) => args };
  const client = captured.factory((name: string) => {
    if (name === 'react') return react;
    if (name === 'react-dom') return {};
    throw new Error(`unexpected client require: ${name}`);
  });
  pureCache = client.__test;
  assert.ok(pureCache, 'client 应导出 __test');
  return pureCache as Record<string, (...args: any[]) => any>;
}

function createHarness(options: any = {}) {
  const fetchCalls: any[] = [];
  const clipboard: string[] = [];
  const storage = new Map<string, string>();
  const storageWrites: string[] = [];
  const timers: any[] = [];
  let timerSeq = 0;
  const inputCalls = {
    setDraft: [] as string[],
    setSelection: [] as any[],
    send: 0,
    submit: 0,
  };
  let snapshot: any =
    options.snapshot === undefined ? makeSnapshot() : options.snapshot;
  const noticePayload = options.noticePayload || defaultNoticePayload();
  const rt: any = {
    hooks: [],
    hookIndex: 0,
    dirty: false,
    first: true,
    pendingEffects: [],
    focusedNode: null,
    tree: null,
  };
  let currentRt: any = null;

  function depsEqual(a: any, b: any) {
    if (!a || !b) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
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
      if (!prev || !depsEqual(prev.deps, deps)) {
        r.hooks[idx] = { kind: 'callback', fn, deps: deps ? deps.slice() : null };
      }
      return r.hooks[idx].fn;
    },
    useEffect(fn: any, deps?: any) {
      scheduleEffect(fn, deps);
    },
    useLayoutEffect(fn: any, deps?: any) {
      scheduleEffect(fn, deps);
    },
  };

  function makeHost(type: string, props: any) {
    const node: any = {
      type,
      props,
      children: [],
      parent: null,
      focusCalls: 0,
      scrollTop: 0,
      scrollHeight: 100,
      clientHeight: 100,
      clientWidth: 100,
      style: {},
    };
    node.focus = () => {
      node.focusCalls += 1;
      rt.focusedNode = node;
    };
    node.blur = () => {};
    node.scrollIntoView = () => {};
    node.setSelectionRange = () => {};
    node.getBoundingClientRect = () => ({ top: 0, bottom: 20, left: 0, right: 100, width: 100, height: 20 });
    node.querySelector = () => null;
    node.querySelectorAll = () => [];
    node.addEventListener = () => {};
    node.removeEventListener = () => {};
    node.appendChild = () => {};
    node.removeChild = () => {};
    node.remove = () => {};
    node.contains = () => false;
    node.click = () => {
      if (typeof node.props.onClick === 'function') node.props.onClick({});
    };
    return node;
  }

  function materialize(raw: any): any {
    if (raw === null || raw === undefined || raw === false || raw === true) return null;
    if (typeof raw === 'string' || typeof raw === 'number') return String(raw);
    if (Array.isArray(raw)) return raw.map(materialize).filter((x: any) => x !== null && x !== undefined);
    if (raw && raw.__el) {
      const props = raw.props || {};
      if (typeof raw.type === 'function') return materialize(raw.type(props));
      const node = makeHost(String(raw.type), props);
      const kids = materialize(props.children);
      node.children = Array.isArray(kids) ? kids : kids == null ? [] : [kids];
      for (const child of node.children) {
        if (child && typeof child === 'object') child.parent = node;
      }
      if (props.ref && typeof props.ref === 'object') props.ref.current = node;
      else if (typeof props.ref === 'function') props.ref(node);
      return node;
    }
    return raw;
  }

  function renderOnce() {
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
      const cleanup = eff.fn();
      if (slot) slot.cleanup = typeof cleanup === 'function' ? cleanup : null;
    }
  }

  function flush() {
    let guard = 0;
    while ((rt.first || rt.dirty) && guard < 80) {
      rt.first = false;
      renderOnce();
      guard += 1;
    }
    if (guard >= 80) throw new Error('fake react render loop did not settle');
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
  const documentObj: any = {
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener() {},
    removeEventListener() {},
    createElement() {
      return makeHost('div', {});
    },
    body: {
      style: {},
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
    },
    documentElement: { style: {}, clientWidth: 1280, clientHeight: 800 },
    activeElement: null,
  };
  const windowObj: any = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    localStorage: localStorageObj,
    document: documentObj,
    __ModuleLoader__: {
      load(definition: any) {
        captured = definition;
      },
    },
  };
  let captured: any;
  const fetchImpl = async (url: any, init?: any) => {
    const u = String(url);
    fetchCalls.push({ url: u, init: init || null });
    let payload: any = { ok: true };
    if (u.includes('/prompt-enhancer/state')) {
      payload = {
        ok: true,
        projectId: 'proj-1',
        persistenceEnabled: options.persistenceEnabled !== false,
        trace: { enabled: false },
        policy: { allowed: true, channels: { localTemplate: true } },
      };
    } else if (u.includes('/prompt-enhancer/constraints')) {
      payload = typeof noticePayload === 'function' ? noticePayload() : noticePayload;
    } else if (u.includes('/draft/version')) {
      payload = { ok: true };
    } else if (u.includes('/results/')) {
      payload = { ok: true };
    } else if (u.includes('/providers/health')) {
      payload = { ok: true, items: [] };
    } else if (u.includes('/providers')) {
      payload = { ok: true, items: [], activeId: null };
    } else if (u.includes('/retention')) {
      payload = { ok: true, layers: [] };
    } else if (u.includes('/history')) {
      payload = { ok: true, items: [] };
    } else if (u.includes('/results')) {
      payload = { ok: true, items: [], matched: 0, total: 0 };
    }
    return {
      ok: true,
      status: 200,
      json: async () => payload,
    };
  };
  const timerStub = (fn: any, ms?: number) => {
    timers.push({ fn, ms });
    timerSeq += 1;
    return timerSeq;
  };
  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    navigator: {
      clipboard: {
        writeText: async (value: string) => {
          clipboard.push(String(value));
        },
      },
    },
    localStorage: localStorageObj,
    fetch: fetchImpl,
    setTimeout: timerStub,
    clearTimeout: () => {},
    setInterval: () => {
      timerSeq += 1;
      return timerSeq;
    },
    clearInterval: () => {},
    console,
    AbortController,
    TextDecoder,
    URL,
    URLSearchParams,
  });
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
  if (options.setSelection === false) delete inputActions.setSelection;
  const props: any = {
    useInput(selector: any) {
      return selector(snapshot);
    },
    inputActions,
  };

  const harness: any = {
    rt,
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
      return harness
        .byAttr('data-pe-action', action)
        .filter((node: any) => typeof node.props.onClick === 'function' || node.type === 'button');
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
    click(node: any) {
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
      };
      if (typeof node.props.onClick === 'function') return node.props.onClick(event);
      return undefined;
    },
    dispatchKey(node: any, key: string) {
      assert.ok(node, 'key target should exist');
      const event: any = {
        key,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.propagationStopped = true;
        },
      };
      let cur = node;
      while (cur && !event.propagationStopped) {
        if (cur.props && typeof cur.props.onKeyDown === 'function') cur.props.onKeyDown(event);
        cur = cur.parent;
      }
      flush();
      return event;
    },
    guard() {
      return harness.byAttr('data-pe-write-guard', 'true')[0] || null;
    },
    guardAttr(name: string) {
      const node = harness.byAttr(name)[0];
      return node ? textOf(node) : null;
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

async function openAndGenerate(h: any) {
  const main = h.byClass('pe-dock-main')[0];
  assert.ok(main, 'dock main trigger should exist');
  h.click(main);
  await h.settle();
  const gen = h.filter(
    (node: any) =>
      node.props &&
      node.props['data-pe-action'] === 'generate-notice' &&
      !node.props.disabled &&
      typeof node.props.onClick === 'function',
  )[0];
  assert.ok(gen, 'generate-notice button should exist');
  h.click(gen);
  await h.settle();
}

function applyButton(h: any) {
  const node = h.filter(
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
  return h.filter(
    (item: any) =>
      item.type === 'button' &&
      typeof item.props.onClick === 'function' &&
      /^复制/.test(h.text(item)),
  )[0] || null;
}

// 1) 普通默认基线：完整一致直接写回一次，不弹确认层。
test('E3 ① 基线完整且版本/hash/选区一致：直接 setDraft 一次且不弹确认层', async () => {
  const h = createHarness();
  await h.settle();
  await openAndGenerate(h);
  const apply = applyButton(h);
  h.click(apply);
  await h.settle();
  assert.equal(h.guard(), null);
  assert.deepEqual(h.inputCalls.setDraft, ['原文abc\n补充约束：必须保留金额 100 元']);
  assert.equal(h.inputCalls.send, 0);
  assert.equal(h.inputCalls.submit, 0);
  assert.ok(undoButton(h), '写回后应出现撤销按钮');
  assert.ok(h.fetchCalls.some((c: any) => c.url.includes('/draft/version')), 'D05 应公告草稿版本');
  assert.ok(h.fetchCalls.some((c: any) => c.url.includes('/results/nt-1/applied')), '应 best-effort 标记 applied');
});

// 2) 文本变化弹确认层并展示比较。
test('E3 ② 文本变化：弹确认层并展示待写回/原草案/当前草案比较', async () => {
  const h = createHarness();
  await h.settle();
  await openAndGenerate(h);
  h.setSnapshot(makeSnapshot({ draft: '原文abc已手改' }));
  h.click(applyButton(h));
  await h.settle();
  const guard = h.guard();
  assert.ok(guard);
  assert.equal(guard.props['data-pe-write-guard-reason'], 'draft_changed');
  assert.equal(h.guardAttr('data-pe-write-compare-target'), '原文abc\n补充约束：必须保留金额 100 元');
  assert.equal(h.guardAttr('data-pe-write-compare-base-draft'), '原文abc');
  assert.equal(h.guardAttr('data-pe-write-compare-current-draft'), '原文abc已手改');
  assert.equal(h.guardAttr('data-pe-write-compare-base-selection'), '[1, 2]');
  assert.equal(h.guardAttr('data-pe-write-compare-current-selection'), '[1, 2]');
  assert.deepEqual(h.inputCalls.setDraft, []);
});

// 3) 版本/hash 变化弹确认层。
test('E3 ③ 版本变化弹确认层；hash 篡改在门禁中判 draft_changed', async () => {
  const h = createHarness();
  await h.settle();
  await openAndGenerate(h);
  h.setSnapshot(makeSnapshot({ draftVersionId: 'v2' }));
  h.click(applyButton(h));
  await h.settle();
  const guard = h.guard();
  assert.ok(guard);
  assert.equal(guard.props['data-pe-write-guard-reason'], 'version_changed');
  assert.equal(h.guardAttr('data-pe-write-compare-base-version'), 'v1');
  assert.equal(h.guardAttr('data-pe-write-compare-current-version'), 'v2');
  assert.deepEqual(h.inputCalls.setDraft, []);

  const H = getPureHelpers();
  const current = H.normalizeClientInputSnapshot(makeSnapshot());
  const baseline = H.createClientInputBaseline('notice', 'nt-1', current);
  const tampered = { ...baseline, baseDraftHash: 'deadbeef' };
  assert.deepEqual(plain(H.compareClientInputToBaseline(tampered, current)), { direct: false, reason: 'draft_changed' });
});

// 4) 选区变化弹确认层。
test('E3 ④ 选区变化：弹确认层并保留原/当前范围展示', async () => {
  const h = createHarness();
  await h.settle();
  await openAndGenerate(h);
  h.setSnapshot(makeSnapshot({ selectionStart: 2, selectionEnd: 3 }));
  h.click(applyButton(h));
  await h.settle();
  const guard = h.guard();
  assert.ok(guard);
  assert.equal(guard.props['data-pe-write-guard-reason'], 'selection_changed');
  assert.equal(h.guardAttr('data-pe-write-compare-base-selection'), '[1, 2]');
  assert.equal(h.guardAttr('data-pe-write-compare-current-selection'), '[2, 3]');
  assert.deepEqual(h.inputCalls.setDraft, []);
});

// 5) 基线缺失降级为保守确认，确认前不 setDraft。
test('E3 ⑤ 基线缺失：保守确认，确认前绝不 setDraft，确认后写回', async () => {
  const h = createHarness();
  await h.settle();
  const main = h.byClass('pe-dock-main')[0];
  h.click(main);
  await h.settle();
  // 让宿主暂时不提供任何原始快照：面板 text 仍保留，候选响应无法建立基线。
  h.setSnapshot(null);
  const gen = h.filter(
    (node: any) =>
      node.props &&
      node.props['data-pe-action'] === 'generate-notice' &&
      !node.props.disabled &&
      typeof node.props.onClick === 'function',
  )[0];
  assert.ok(gen);
  h.click(gen);
  await h.settle();
  h.setSnapshot(makeSnapshot());
  h.click(applyButton(h));
  await h.settle();
  const guard = h.guard();
  assert.ok(guard);
  assert.equal(guard.props['data-pe-write-guard-reason'], 'baseline_missing');
  assert.equal(h.guardAttr('data-pe-write-compare-base-draft'), '未提供/未验证');
  assert.equal(h.guardAttr('data-pe-write-compare-base-selection'), '未提供/未验证');
  assert.deepEqual(h.inputCalls.setDraft, [], '确认前不得写回');
  const confirm = h.byAttr('data-pe-action', 'write-confirm')[0];
  assert.ok(confirm);
  h.click(confirm);
  await h.settle();
  assert.equal(h.guard(), null);
  assert.deepEqual(h.inputCalls.setDraft, ['原文abc\n补充约束：必须保留金额 100 元']);
});

// 6) 选区缺失/非法/越界降级，反向选区规范化、空选区合法。
test('E3 ⑥ 选区规范化：缺失/非法/越界保守降级，反向交换、空选区合法', async () => {
  const H = getPureHelpers();
  assert.deepEqual(plain(H.normalizeClientInputSelection({ draft: 'abcd', selectionStart: 'x', selectionEnd: 2 })), {
    selection: null,
    selectionVerified: false,
  });
  assert.deepEqual(plain(H.normalizeClientInputSelection({ draft: 'abcd', selectionStart: 1 })), {
    selection: null,
    selectionVerified: false,
  });
  assert.deepEqual(plain(H.normalizeClientInputSelection({ draft: 'abcd', selection: { start: Number.NaN, end: 2 } })), {
    selection: null,
    selectionVerified: false,
  });
  assert.deepEqual(plain(H.normalizeClientInputSelection({ draft: 'abcd', selectionStart: 1e20, selectionEnd: 2 })), {
    selection: null,
    selectionVerified: false,
  });
  assert.deepEqual(plain(H.normalizeClientInputSelection({ draft: 'abcd', selectionStart: 3, selectionEnd: 1 })), {
    selection: { start: 1, end: 3 },
    selectionVerified: true,
  });
  assert.deepEqual(plain(H.normalizeClientInputSelection({ draft: 'abcd', selectionStart: 2, selectionEnd: 2 })), {
    selection: { start: 2, end: 2 },
    selectionVerified: true,
  });
  assert.deepEqual(plain(H.normalizeClientInputSelection({ draft: 'abcd', selectionStart: -4, selectionEnd: 99 })), {
    selection: { start: 0, end: 4 },
    selectionVerified: true,
  });

  // 运行时：当前选区字段缺失 -> 保守确认，当前范围如实显示未提供/未验证。
  const h = createHarness();
  await h.settle();
  await openAndGenerate(h);
  h.setSnapshot({ draft: '原文abc', draftVersionId: 'v1' });
  h.click(applyButton(h));
  await h.settle();
  const guard = h.guard();
  assert.ok(guard);
  assert.equal(guard.props['data-pe-write-guard-reason'], 'selection_unavailable');
  assert.equal(h.guardAttr('data-pe-write-compare-base-selection'), '[1, 2]');
  assert.equal(h.guardAttr('data-pe-write-compare-current-selection'), '未提供/未验证');
  assert.deepEqual(h.inputCalls.setDraft, []);
});

// 7) 取消后输入/undo/版本/ledger/applied 全部不变、0 fetch。
test('E3 ⑦ 取消确认：不改输入/undo/版本/ledger/applied，0 fetch', async () => {
  const h = createHarness();
  await h.settle();
  await openAndGenerate(h);
  h.setSnapshot(makeSnapshot({ draft: '原文abc手改' }));
  h.click(applyButton(h));
  await h.settle();
  assert.ok(h.guard());
  const fetchBefore = h.fetchCount();
  const writesBefore = h.storageWrites.length;
  const cancel = h.byAttr('data-pe-action', 'write-cancel')[0];
  assert.ok(cancel);
  h.click(cancel);
  await h.settle();
  assert.equal(h.guard(), null);
  assert.deepEqual(h.inputCalls.setDraft, []);
  assert.equal(undoButton(h), null);
  assert.equal(h.fetchCount(), fetchBefore, '取消不得发任何请求');
  assert.equal(h.storageWrites.length, writesBefore, '取消不得写存储');
});

// 8) 确认层展示全部比较字段；不可用字段显示未提供/未验证。
test('E3 ⑧ 确认层完整展示六项比较；不可用字段显示未提供/未验证', async () => {
  const h = createHarness();
  await h.settle();
  await openAndGenerate(h);
  h.setSnapshot(makeSnapshot({ draft: '原文abcX', draftVersionId: 'v9', selectionStart: 0, selectionEnd: 4 }));
  h.click(applyButton(h));
  await h.settle();
  assert.ok(h.guard());
  const compare = h.byAttr('data-pe-write-compare', 'true')[0];
  assert.ok(compare);
  assert.equal(h.guardAttr('data-pe-write-compare-target'), '原文abc\n补充约束：必须保留金额 100 元');
  assert.equal(h.guardAttr('data-pe-write-compare-base-draft'), '原文abc');
  assert.equal(h.guardAttr('data-pe-write-compare-current-draft'), '原文abcX');
  assert.equal(h.guardAttr('data-pe-write-compare-base-selection'), '[1, 2]');
  assert.equal(h.guardAttr('data-pe-write-compare-current-selection'), '[0, 4]');
  assert.equal(h.guardAttr('data-pe-write-compare-base-version'), 'v1');
  assert.equal(h.guardAttr('data-pe-write-compare-current-version'), 'v9');
  assert.ok(h.guardAttr('data-pe-write-compare-base-hash'));
  assert.ok(h.guardAttr('data-pe-write-compare-current-hash'));

  // 无版本、无选区时明确显示未提供/未验证。
  const h2 = createHarness({ snapshot: { draft: '原文abc' } });
  await h2.settle();
  await openAndGenerate(h2);
  h2.setSnapshot({ draft: '原文abc手改' });
  h2.click(applyButton(h2));
  await h2.settle();
  assert.ok(h2.guard());
  assert.equal(h2.guardAttr('data-pe-write-compare-base-version'), '未提供/未验证');
  assert.equal(h2.guardAttr('data-pe-write-compare-current-version'), '未提供/未验证');
  assert.equal(h2.guardAttr('data-pe-write-compare-base-selection'), '未提供/未验证');
  assert.equal(h2.guardAttr('data-pe-write-compare-current-selection'), '未提供/未验证');
});

// 9) 默认焦点取消、Esc 取消、Tab 可达、Enter 不自动确认。
test('E3 ⑨ 键盘可达：默认焦点取消、Esc 取消、Tab 不拦截、Enter 不自动确认', async () => {
  const h = createHarness();
  await h.settle();
  await openAndGenerate(h);
  h.setSnapshot(makeSnapshot({ draft: '原文abc手改' }));
  h.click(applyButton(h));
  await h.settle();
  assert.ok(h.guard());
  assert.equal(h.rt.focusedNode && h.rt.focusedNode.props['data-pe-action'], 'write-cancel', '默认焦点应在取消');
  const cancel = h.byAttr('data-pe-action', 'write-cancel')[0];
  const confirm = h.byAttr('data-pe-action', 'write-confirm')[0];
  assert.ok(cancel && confirm);
  assert.equal(cancel.props.type, 'button');
  assert.equal(confirm.props.type, 'button');
  assert.equal(cancel.props.tabIndex, undefined);
  assert.equal(confirm.props.tabIndex, undefined);
  const tabEv = h.dispatchKey(confirm, 'Tab');
  assert.equal(tabEv.defaultPrevented, false, 'Tab 不得被拦截');
  const enterEv = h.dispatchKey(confirm, 'Enter');
  assert.equal(enterEv.defaultPrevented, true);
  assert.equal(confirm.props.onClick ? h.inputCalls.setDraft.length : -1, 0, 'Enter 不得自动确认');
  assert.ok(h.guard(), 'Esc/Enter 后确认层仍在，直到显式取消');
  const escEv = h.dispatchKey(confirm, 'Escape');
  assert.equal(escEv.defaultPrevented, true);
  assert.equal(h.guard(), null, 'Esc 应取消确认层');
  assert.deepEqual(h.inputCalls.setDraft, []);
});

// 10) A-89 确认瞬间二次复核：打开后改 draft 或选区，首次确认不写回、刷新比较、保持打开，第二次才写回。
test('E3 ⑩ A-89 二次复核：确认前输入变化 -> 不写回/刷新比较/保持打开/提示重新确认，二次确认才写', async () => {
  const h = createHarness();
  await h.settle();
  await openAndGenerate(h);
  h.setSnapshot(makeSnapshot({ draft: '原文abc第一次改' }));
  h.click(applyButton(h));
  await h.settle();
  assert.ok(h.guard());
  assert.equal(h.guardAttr('data-pe-write-compare-current-draft'), '原文abc第一次改');

  // 打开确认层后再次改 draft 与选区，再点确认。
  h.setSnapshot(makeSnapshot({ draft: '原文abc第二次改', selectionStart: 0, selectionEnd: 3 }));
  const fetchBefore = h.fetchCount();
  h.click(h.byAttr('data-pe-action', 'write-confirm')[0]);
  await h.settle();
  assert.ok(h.guard(), '确认层必须保持打开');
  assert.deepEqual(h.inputCalls.setDraft, [], 'A-89：不得 setDraft');
  assert.equal(h.fetchCount(), fetchBefore, 'A-89：不得推进版本/ledger/标记 applied');
  assert.equal(h.guardAttr('data-pe-write-compare-current-draft'), '原文abc第二次改');
  assert.equal(h.guardAttr('data-pe-write-compare-current-selection'), '[0, 3]');
  const message = h.byAttr('data-pe-write-guard-message', 'true')[0];
  assert.ok(message);
  assert.ok(h.text(message).includes('输入已变化，请重新确认'));
  assert.equal(undoButton(h), null);

  // 仅选区变化也必须触发二次复核：不写回、刷新选区展示、确认层保持打开。
  h.setSnapshot(makeSnapshot({ draft: '原文abc第二次改', selectionStart: 1, selectionEnd: 1 }));
  const fetchBefore2 = h.fetchCount();
  h.click(h.byAttr('data-pe-action', 'write-confirm')[0]);
  await h.settle();
  assert.ok(h.guard(), '选区变化后确认层仍保持打开');
  assert.deepEqual(h.inputCalls.setDraft, []);
  assert.equal(h.fetchCount(), fetchBefore2);
  assert.equal(h.guardAttr('data-pe-write-compare-current-selection'), '[1, 1]');

  // 第二次显式确认（基于刷新后的比较且快照未再变化）才写回。
  h.click(h.byAttr('data-pe-action', 'write-confirm')[0]);
  await h.settle();
  assert.equal(h.guard(), null);
  assert.deepEqual(h.inputCalls.setDraft, ['原文abc\n补充约束：必须保留金额 100 元']);
  assert.ok(h.fetchCalls.some((c: any) => c.url.includes('/draft/version')));
  assert.ok(undoButton(h), '写回后应存 undo');
});

// 11) 重复点击确认/并发确认只写一次 setDraft、不重复存 undo。
test('E3 ⑪ 重复/并发确认：只执行一次 setDraft，不重复存 undo', async () => {
  const h = createHarness();
  await h.settle();
  await openAndGenerate(h);
  h.setSnapshot(makeSnapshot({ draft: '原文abc手改' }));
  h.click(applyButton(h));
  await h.settle();
  assert.ok(h.guard());
  const confirm = h.byAttr('data-pe-action', 'write-confirm')[0];
  assert.ok(confirm);
  // 同一 tick 并发重复点击（未给渲染间隙）。
  confirm.props.onClick({});
  confirm.props.onClick({});
  h.flush();
  await h.settle();
  assert.equal(h.inputCalls.setDraft.length, 1);
  assert.equal(h.inputCalls.setDraft[0], '原文abc\n补充约束：必须保留金额 100 元');
  assert.equal(h.byText('撤销写入').length, 1, '只应存一份 undo 按钮');
  assert.equal(h.guard(), null);
});

// 12a) 写回后受控输入异步更新，undo 快照仍指向写回前原文；撤销匹配恢复文本/选区/版本公告。
test('E3 ⑫ 受控输入异步更新后撤销：恢复原文与选区，版本公告与 applied=false', async () => {
  const h = createHarness();
  await h.settle();
  await openAndGenerate(h);
  h.click(applyButton(h));
  await h.settle();
  assert.equal(h.guard(), null);
  assert.deepEqual(h.inputCalls.setDraft, ['原文abc\n补充约束：必须保留金额 100 元']);
  // 宿主受控输入异步更新（版本/选区都变了）。
  h.setSnapshot(
    makeSnapshot({ draft: '原文abc\n补充约束：必须保留金额 100 元', draftVersionId: 'server-v2', selectionStart: 0, selectionEnd: 0 }),
  );
  const fetchBefore = h.fetchCount();
  const undo = undoButton(h);
  assert.ok(undo);
  h.click(undo);
  await h.settle();
  assert.equal(h.inputCalls.setDraft.length, 2);
  const countAfterFirstUndo = h.inputCalls.setDraft.length;
  // 重复点击撤销只执行一次：第二次为空操作。
  undo.props.onClick({});
  await h.settle();
  assert.equal(h.inputCalls.setDraft.length, countAfterFirstUndo);
  assert.equal(h.inputCalls.setDraft[1], '原文abc');
  assert.deepEqual(h.inputCalls.setSelection, [{ start: 1, end: 2 }]);
  const urls = h.fetchUrlsSince(fetchBefore);
  assert.ok(urls.some((u: string) => u.includes('/draft/version')));
  assert.ok(urls.some((u: string) => u.includes('/results/nt-1/applied')));
  const appliedCall = h.fetchCalls.slice(fetchBefore).find((c: any) => c.url.includes('/applied'));
  assert.ok(appliedCall && String(appliedCall.init.body).includes('"applied":false'));
  assert.equal(undoButton(h), null, '撤销后清理 undo');
  assert.equal(h.inputCalls.send, 0);
  assert.equal(h.inputCalls.submit, 0);
});

// 12b) setSelection 缺失时只恢复文本并如实标“选区未恢复”。
test('E3 ⑫b 宿主无 setSelection：撤销只恢复文本并明确标“选区未恢复”', async () => {
  const h = createHarness({ setSelection: false });
  await h.settle();
  await openAndGenerate(h);
  h.click(applyButton(h));
  await h.settle();
  h.setSnapshot(
    makeSnapshot({ draft: '原文abc\n补充约束：必须保留金额 100 元', draftVersionId: 'server-v2' }),
  );
  h.click(undoButton(h));
  await h.settle();
  assert.equal(h.inputCalls.setDraft.length, 2);
  assert.equal(h.inputCalls.setDraft[1], '原文abc');
  assert.deepEqual(h.inputCalls.setSelection, []);
  const toast = h.byClass('pe-toast-text')[0];
  assert.ok(toast && h.text(toast).includes('选区未恢复'));
});

// 13) 撤销前手改则拒绝覆盖当前输入并清理/提示失效 undo。
test('E3 ⑬ 撤销前手改：拒绝覆盖当前输入，清理并提示撤销失效，0 网络写标记', async () => {
  const h = createHarness();
  await h.settle();
  await openAndGenerate(h);
  h.click(applyButton(h));
  await h.settle();
  h.setSnapshot(makeSnapshot({ draft: '用户手动改写的新内容', draftVersionId: 'server-v3' }));
  const fetchBefore = h.fetchCount();
  h.click(undoButton(h));
  await h.settle();
  assert.equal(h.inputCalls.setDraft.length, 1, '不得再 setDraft 覆盖手改');
  assert.equal(h.fetchCount(), fetchBefore, '拒绝撤销不改版本/ledger、不发 applied');
  assert.equal(undoButton(h), null, '失效 undo 应清理');
  const toast = h.byClass('pe-toast-text')[0];
  assert.ok(toast && h.text(toast).includes('输入已变化，撤销已失效'));
});

// 14) 写回、复制、撤销分离：copy 不 setDraft/不改 draft/undo/版本/ledger。
test('E3 ⑭ 写回/复制/撤销分离：复制只写剪贴板，不改输入/undo/版本/ledger', async () => {
  const h = createHarness();
  await h.settle();
  await openAndGenerate(h);
  const fetchBefore = h.fetchCount();
  const writesBefore = h.storageWrites.length;
  const copy = copyButton(h);
  assert.ok(copy, '复制按钮应存在');
  h.click(copy);
  await h.settle();
  assert.deepEqual(h.clipboard, ['原文abc\n补充约束：必须保留金额 100 元']);
  assert.deepEqual(h.inputCalls.setDraft, []);
  assert.equal(h.guard(), null, '复制不得打开写回确认层');
  assert.equal(undoButton(h), null);
  assert.equal(h.fetchCount(), fetchBefore, '复制不得触达版本/ledger/网络');
  assert.equal(h.storageWrites.length, writesBefore);
  assert.equal(h.inputCalls.send, 0);
  assert.equal(h.inputCalls.submit, 0);
});

// 15) 全程 send/submit 0、0 真实模型/外连/等待。
test('E3 ⑮ 全程 send/submit 计数 0，0 真实模型/0 真实外连/0 真实等待', async () => {
  const h = createHarness();
  await h.settle();
  await openAndGenerate(h);
  h.click(applyButton(h));
  await h.settle();
  h.setSnapshot(makeSnapshot({ draft: '原文abc\n补充约束：必须保留金额 100 元', selectionStart: 0, selectionEnd: 0 }));
  h.click(undoButton(h));
  await h.settle();
  assert.equal(h.inputCalls.send, 0);
  assert.equal(h.inputCalls.submit, 0);
  assert.ok(h.timers.every((t: any) => typeof t.fn === 'function'), '只注册假定时器，不真实等待');
  assert.ok(h.fetchCalls.every((c: any) => c.url.startsWith('/prompt-enhancer/')), '所有请求均为本地 stub 路径');
  assert.ok(!h.fetchCalls.some((c: any) => /^https?:/.test(c.url)), '0 真实外连');

  // 持久化关闭时：写回仍成功，但不发 /results/:id/applied 同步。
  const h2 = createHarness({ persistenceEnabled: false });
  await h2.settle();
  await openAndGenerate(h2);
  h2.click(applyButton(h2));
  await h2.settle();
  assert.deepEqual(h2.inputCalls.setDraft, ['原文abc\n补充约束：必须保留金额 100 元']);
  assert.ok(!h2.fetchCalls.some((c: any) => c.url.includes('/results/nt-1/applied')));
  assert.equal(h2.inputCalls.send, 0);
  assert.equal(h2.inputCalls.submit, 0);
});

// 16) 源码静态：基线记录点覆盖 notice/full/rewrite/history，内存快照不写 localStorage/results。
test('E3 ⑯ 基线记录点在 notice/full/rewrite/history 生效且不持久化、不发送', () => {
  assert.match(SOURCE, /recordInputBaseline\('notice', typeof payload\.id === 'string' \? payload\.id : ''\)/);
  assert.match(SOURCE, /useEffect\(\(\) => \{\s*if \(!full\) return;\s*recordInputBaseline\('full'/);
  assert.match(SOURCE, /recordInputBaseline\('rewrite', typeof payload\.id === 'string' \? payload\.id : ''\)/);
  assert.match(SOURCE, /recordInputBaseline\(\s*'history',/);
  assert.match(SOURCE, /inputBaselinesRef = React\.useRef\(new Map\(\)\)/);
  assert.match(SOURCE, /function clearInputBaselines\(\) \{\s*inputBaselinesRef\.current\.clear\(\);/);
  // 写回与撤销不得触发 send/submit。
  const applyBlock = SOURCE.slice(SOURCE.indexOf('function applyText('), SOURCE.indexOf('function applyFull('));
  assert.ok(!/\.send\(|\.submit\(/.test(applyBlock));
  const revertBlock = SOURCE.slice(SOURCE.indexOf('function revert()'), SOURCE.indexOf('function sendFeedback('));
  assert.ok(!/\.send\(|\.submit\(/.test(revertBlock));
  assert.ok(!/localStorage/.test(applyBlock), '写回门禁不写 localStorage');
  assert.ok(!/localStorage/.test(revertBlock), '撤销不写 localStorage');
});

// 17) 纯函数：undo 快照保持首次写回前原文语义并深拷贝 ledger；门禁原因完整。
test('E3 ⑰ undo 快照与门禁原因纯函数：首次原文语义/ledger 克隆/各原因码', () => {
  const H = getPureHelpers();
  const snap1 = H.normalizeClientInputSnapshot(makeSnapshot({ draft: '原文abc', selectionStart: 1, selectionEnd: 2 }));
  const ledger = { schemaVersion: 1, turns: [{ turnId: 'turn-1', items: [{ id: 'c1', text: '必须保留 100 元' }] }], conflicts: [] };
  const u1 = H.buildClientUndoSnapshot('约束稿', 'nt-1', snap1, null, ledger, 'dv-0');
  assert.equal(u1.text, '原文abc');
  assert.equal(u1.value, '约束稿');
  assert.deepEqual(plain(u1.previousSelection), { start: 1, end: 2 });
  assert.equal(u1.selectionVerified, true);
  assert.notEqual(u1.previousLedgerSnapshot, ledger, 'ledger 必须克隆');
  assert.deepEqual(plain(u1.previousLedgerSnapshot), plain(ledger));

  // 第二轮：写回前仍是本轮已写入的约束稿 -> 一次撤销回到最初原文，不新增多级栈。
  const snap2 = H.normalizeClientInputSnapshot(
    makeSnapshot({ draft: '约束稿', draftVersionId: 'server-v2', selectionStart: 0, selectionEnd: 0 }),
  );
  const u2 = H.buildClientUndoSnapshot('扩写稿', 'rw-1', snap2, u1, ledger, 'dv-x');
  assert.equal(u2.text, '原文abc');
  assert.deepEqual(plain(u2.previousSelection), { start: 1, end: 2 });
  assert.equal(u2.selectionVerified, true);
  assert.equal(u2.previousDraftVersionId, 'v1');

  const baseSnap = H.normalizeClientInputSnapshot(makeSnapshot());
  const baseline = H.createClientInputBaseline('notice', 'nt-1', baseSnap);
  assert.deepEqual(plain(H.compareClientInputToBaseline(baseline, baseSnap)), { direct: true, reason: 'match' });
  assert.equal(H.compareClientInputToBaseline(null, baseSnap).reason, 'baseline_missing');
  assert.equal(
    H.compareClientInputToBaseline(baseline, H.normalizeClientInputSnapshot(makeSnapshot({ selectionStart: 2, selectionEnd: 3 }))).reason,
    'selection_changed',
  );
  assert.equal(
    H.compareClientInputToBaseline(baseline, H.normalizeClientInputSnapshot(makeSnapshot({ draftVersionId: 'v2' }))).reason,
    'version_changed',
  );
  assert.equal(
    H.compareClientInputToBaseline(baseline, H.normalizeClientInputSnapshot({ draft: '原文abc', draftVersionId: 'v1' })).reason,
    'selection_unavailable',
  );
  assert.equal(
    H.compareClientInputToBaseline(baseline, H.normalizeClientInputSnapshot(makeSnapshot({ draft: '原文abcX' }))).reason,
    'draft_changed',
  );

  // A-89 复核快照相等性：draft/version/hash/selection 任一变即不等。
  const a = H.normalizeClientInputSnapshot(makeSnapshot());
  const b = H.normalizeClientInputSnapshot(makeSnapshot({ selectionStart: 2, selectionEnd: 3 }));
  const c = H.normalizeClientInputSnapshot(makeSnapshot({ draftVersionId: 'v2' }));
  const d = H.normalizeClientInputSnapshot(makeSnapshot({ draft: '原文abcX' }));
  assert.equal(H.clientInputSnapshotsEqual(a, a), true);
  assert.equal(H.clientInputSnapshotsEqual(a, b), false);
  assert.equal(H.clientInputSnapshotsEqual(a, c), false);
  assert.equal(H.clientInputSnapshotsEqual(a, d), false);
});

// 18) 源码静态：写回确认层、A-89 二次复核与撤销防覆盖关键路径。
test('E3 ⑱ 源码关键路径：写回门禁/确认层二次复核/撤销防覆盖/恢复 ledger', () => {
  assert.match(SOURCE, /data-pe-write-guard': 'true'/);
  assert.match(SOURCE, /data-pe-write-compare': 'true'/);
  assert.match(SOURCE, /'data-pe-action': 'write-confirm'/);
  assert.match(SOURCE, /'data-pe-action': 'write-cancel'/);
  assert.match(SOURCE, /if \(!clientInputSnapshotsEqual\(current, guard\.shownSnapshot\)\)/);
  assert.match(SOURCE, /shownSnapshot: \{\s*\.\.\.current,/);
  assert.match(SOURCE, /message: t\('writeGuardChanged'\)/);
  assert.match(SOURCE, /if \(current\.draft !== snapshot\.value\)/);
  assert.match(SOURCE, /flash\(t\('undoUnavailable'\)\)/);
  assert.match(SOURCE, /snapshot\.previousLedgerSnapshot/);
  assert.match(SOURCE, /writeLockRef\.current = true/);
  assert.match(SOURCE, /revertLockRef\.current = true/);
  // 确认按钮 Enter 必须被拦住，不自动确认。
  const confirmSlice = SOURCE.slice(SOURCE.indexOf("'data-pe-action': 'write-confirm'"));
  assert.match(confirmSlice.slice(0, 900), /if \(event\.key === 'Enter'\) \{\s*event\.preventDefault\(\);\s*event\.stopPropagation\(\);/);
});

// 19) 源码静态：确认层 CSS 可滚动，写回入口全部传 candidateKind。
test('E3 ⑲ 确认层可滚动且所有写回入口统一走门禁 candidateKind', () => {
  assert.match(SOURCE, /\.pe-write-compare\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(SOURCE, /applyText\(notice\.composedText, notice\.id, 'notice'\)/);
  assert.match(SOURCE, /applyText\(resolveRewriteText\(\), rewrite\.id, 'rewrite'\)/);
  assert.match(SOURCE, /applyText\(full\.enhancedText, typeof full\.id === 'string' \? full\.id : '', 'full'\)/);
  assert.match(SOURCE, /function confirmWriteGuard\(\)/);
  assert.match(SOURCE, /writeLockRef\.current/);
  assert.match(SOURCE, /function cancelWriteGuard\(\)/);
  assert.match(SOURCE, /if \(writeGuardRef\.current\) \{\s*cancelWriteGuard\(\);\s*return;/);
});