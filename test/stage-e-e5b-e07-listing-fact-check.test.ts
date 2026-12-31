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
  parseAdReviewTemplate,
  renderAdReviewTemplate,
} from '../src/core/ad-review.js';
import {
  buildListingFactCheck,
  LISTING_FACT_CHECK_TEMPLATE,
  parseListingFactTemplate,
  renderListingFactCheckTemplate,
  validateListingFactCandidate,
  withListingFactCandidateCheck,
  type ListingFactCheck,
} from '../src/core/listing-fact-check.js';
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
  '件数：2件',
  '尺寸：10×20×5cm',
  '材质：100%棉',
  '颜色：红/黑',
  '禁用词：最好',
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
      const noticeListing =
        typeof options.noticeListingFact === 'function'
          ? options.noticeListingFact(reqBody)
          : options.noticeListingFact;
      if (noticeListing) payload = { ...payload, listingFactCheck: noticeListing };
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
        ...(() => {
          const listing =
            typeof options.rewriteListingFact === 'function'
              ? options.rewriteListingFact(body)
              : options.rewriteListingFact;
          return listing ? { listingFactCheck: listing } : {};
        })(),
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

function zhAttr(attr: string): string {
  return attr === 'quantity' ? '件数' : attr === 'dimensions' ? '尺寸' : attr === 'material' ? '材质' : '颜色';
}
function enAttr(attr: string): string {
  return attr === 'quantity' ? 'Quantity' : attr === 'dimensions' ? 'Dimensions' : attr === 'material' ? 'Material' : 'Color';
}
function confirmedFor(fc: ListingFactCheck, attr: string) {
  return fc.confirmed.filter((item) => item.attribute === attr);
}
function buildListingCandidate(fc: ListingFactCheck, lang: 'zh' | 'en' = 'zh'): string {
  const zh = lang === 'zh';
  const lines: string[] = [];
  lines.push(zh ? '### 已确认属性' : '### Confirmed attributes');
  if (fc.confirmed.length === 0) lines.push(zh ? '- 无' : '- None');
  for (const c of fc.confirmed) {
    const unit = c.unit ? ` ${c.unit}` : '';
    lines.push(
      zh
        ? `- ${zhAttr(c.attribute)}：${c.value}${unit}｜原文："${c.quote}"｜字段：${c.sourceField}`
        : `- ${enAttr(c.attribute)}: ${c.value}${unit} | quote: "${c.quote}" | sourceField: ${c.sourceField}`,
    );
  }
  lines.push('');
  lines.push(zh ? '### 未知属性 / 数据缺口' : '### Unknown attributes / data gaps');
  if (fc.unknown.length === 0) lines.push(zh ? '- 无' : '- None');
  for (const u of fc.unknown) {
    lines.push(zh ? `- ${zhAttr(u.attribute)}：缺失（数据缺口）` : `- ${enAttr(u.attribute)}: missing (data gap)`);
  }
  lines.push('');
  lines.push(zh ? '### 禁用表达' : '### Forbidden expressions');
  if (fc.forbiddenExpressions.length === 0) lines.push(zh ? '- 无' : '- None');
  for (const f of fc.forbiddenExpressions.slice(0, 2)) lines.push(`- ${f.text}`);
  lines.push('');
  lines.push(zh ? '### 卖点追溯' : '### Selling points');
  if (fc.confirmed.length === 0) lines.push(zh ? '- 无' : '- None');
  for (const c of fc.confirmed) {
    const unit = c.unit ? ` ${c.unit}` : '';
    lines.push(
      zh
        ? `- ${zhAttr(c.attribute)} ${c.value}${unit} [依据: ${c.quote}, ${c.sourceField}]`
        : `- ${enAttr(c.attribute)} ${c.value}${unit} [Evidence: ${c.quote}, ${c.sourceField}]`,
    );
  }
  return lines.join('\n');
}
function sampleListingFact(overrides: Record<string, any> = {}) {
  return {
    schemaVersion: 1,
    enabled: true,
    template: 'listing_fact_check',
    source: 'current_request',
    sourceFields: ['text'],
    confirmed: [
      { attribute: 'quantity', value: '2', unit: '件', quote: '2件', sourceField: 'text' },
    ],
    unknown: [
      { attribute: 'dimensions', reason: 'ambiguous_unit', detail: '尺寸存在缺单位或无法绑定单位的数值' },
      { attribute: 'material', reason: 'missing', detail: '未提供材质标注' },
      { attribute: 'color', reason: 'conflict', detail: '存在多个无法消解的颜色标注' },
    ],
    forbiddenExpressions: [
      { text: '最好', reason: 'user_declared', source: 'input', quote: '禁用词：最好' },
      { text: 'best seller', reason: 'absolute_ranking_claim', source: 'policy_rule' },
    ],
    candidateCheck: { passed: true, blocked: false, reasonCodes: [] },
    ...overrides,
  };
}
function listingToggleOf(h: any) {
  return h.byAttr('data-pe-action', 'listing-fact-toggle')[0] || null;
}
function adReviewToggleOf(h: any) {
  return h.byAttr('data-pe-action', 'ad-review-toggle')[0] || null;
}
function setToggleNode(node: any, h: any, checked: boolean) {
  assert.ok(node, 'toggle checkbox should exist');
  assert.equal(typeof node.props.onChange, 'function');
  node.props.onChange({ target: { checked } });
  h.flush();
}
function parseFetchBody(calls: any[], match: (url: string) => boolean, fromIndex = 0) {
  const found = calls.slice(fromIndex).filter((item) => match(item.url)).pop();
  assert.ok(found, 'expected fetch call not found');
  return JSON.parse(String(found.init && found.init.body ? found.init.body : '{}'));
}
async function switchTab(h: any, label: string) {
  const tab = h.filter((n: any) => n.props && n.props.role === 'tab' && h.text(n).includes(label))[0];
  assert.ok(tab, `tab ${label} should exist`);
  h.click(tab);
  await h.settle();
}

test('E5b ① 未带 template：四端点无 listingFactCheck/adReview 键，约束与改写输出同基线', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: FULL_INPUT }) } });
  try {
    const res = await call(env.server, 'POST', '/constraints', { text: FULL_INPUT, sessionId: 'sess-e5b-r1' });
    assert.equal(res.body.ok, true, JSON.stringify(res.body).slice(0, 300));
    assert.equal(hasKey(res.body, 'listingFactCheck'), false);
    assert.equal(hasKey(res.body, 'adReview'), false);
    assert.equal(res.raw.includes('"listingFactCheck"'), false);
    const baseline = buildConstraintPack(FULL_INPUT, env.config)!;
    assert.equal(res.body.constraintText, baseline.constraintText);
    assert.equal(res.body.noticeText, baseline.noticeText);
    assert.equal(res.body.composedText, baseline.composedText);
    assert.equal(res.body.constraintText.includes('Listing 事实核对模板'), false);

    const preview = await call(env.server, 'POST', '/preview', { text: FULL_INPUT, view: 'notice' });
    assert.equal(preview.body.ok, true);
    assert.equal(hasKey(preview.body, 'listingFactCheck'), false);
    assert.equal(hasKey(preview.body, 'adReview'), false);
    assert.equal(preview.raw.includes('"listingFactCheck"'), false);

    const body = refineBody(FULL_INPUT, { sessionId: 'sess-e5b-r1-rw', requestId: 'req-e5b-r1-rw' });
    const rewrite = await call(env.server, 'POST', '/rewrite', body);
    assert.equal(rewrite.body.ok, true, JSON.stringify(rewrite.body).slice(0, 300));
    assert.equal(hasKey(rewrite.body, 'listingFactCheck'), false);
    assert.equal(hasKey(rewrite.body, 'adReview'), false);
    const systemPlain = String(env.llmInputs[0]?.system ?? '');
    assert.equal(systemPlain.includes('## Listing 事实核对模板'), false);

    const stream = await call(env.server, 'POST', '/rewrite/stream', {
      ...body,
      sessionId: 'sess-e5b-r1-stream',
      requestId: 'req-e5b-r1-stream',
    });
    const events = streamEvents(stream.raw);
    const done = events.find((event) => event.type === 'done');
    assert.ok(done, `流式必须有 done: ${stream.raw.slice(0, 300)}`);
    assert.equal(hasKey(done!.payload, 'listingFactCheck'), false);
    assert.equal(hasKey(done!.payload, 'adReview'), false);
    assert.equal(JSON.stringify(events).includes('"listingFactCheck"'), false);
    assert.equal(String(env.llmInputs[1]?.system ?? ''), systemPlain);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5b ② template=listing_fact_check：/constraints 与 /preview 附完整三态模板，source=current_request，无 adReview', async () => {
  const env = mountRoute();
  try {
    const c = await call(env.server, 'POST', '/constraints', {
      text: FULL_INPUT,
      template: 'listing_fact_check',
      sessionId: 'sess-e5b-r2',
    });
    assert.equal(c.body.ok, true, JSON.stringify(c.body).slice(0, 300));
    const fc = c.body.listingFactCheck;
    assert.equal(fc.schemaVersion, 1);
    assert.equal(fc.enabled, true);
    assert.equal(fc.template, 'listing_fact_check');
    assert.equal(fc.source, 'current_request');
    assert.deepEqual(fc.sourceFields, ['text']);
    assert.deepEqual(fc.confirmed.map((x: any) => x.attribute), ['quantity', 'dimensions', 'dimensions', 'dimensions', 'material', 'color']);
    assert.equal(fc.unknown.length, 0);
    assert.ok(fc.forbiddenExpressions.some((x: any) => x.source === 'input' && x.text === '最好'));
    assert.ok(fc.forbiddenExpressions.some((x: any) => x.source === 'policy_rule'));
    assert.equal(fc.candidateCheck.passed, true);
    assert.equal(c.body.constraintText.includes('## Listing 事实核对模板'), true);
    for (const piece of ['已确认属性', '未知属性', '禁用表达', '卖点硬规则', '卖点追溯示范']) {
      assert.ok(c.body.constraintText.includes(piece), `约束包缺模板段 ${piece}`);
    }
    assert.ok(c.body.noticeText.includes('## Listing 事实核对模板'));
    assert.equal(hasKey(c.body, 'adReview'), false);
    assert.equal(c.raw.includes('"adReview"'), false);
    assert.equal(c.body.constraintText.includes('广告复盘模板'), false);

    const p = await call(env.server, 'POST', '/preview', { text: FULL_INPUT, template: 'listing_fact_check', view: 'notice' });
    assert.equal(p.body.ok, true, JSON.stringify(p.body).slice(0, 300));
    assert.deepEqual(p.body.listingFactCheck, fc);
    assert.equal(hasKey(p.body, 'adReview'), false);

    const again = await call(env.server, 'POST', '/constraints', { text: FULL_INPUT, template: 'listing_fact_check' });
    assert.deepEqual(again.body.listingFactCheck, fc, '同输入抽取必须稳定');
    assert.equal(again.body.constraintText, c.body.constraintText);
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5b ③ template=ad_review：E5a 行为不变且无 listingFactCheck，两模板互斥；parseAdReviewTemplate 仍只认 ad_review', async () => {
  const adInput = '广告复盘\n站点：美国站\n周期：2026-11-01~2026-11-30\n币种：USD\n活动层级：广告组\n库存标记：有货\n建议权限：只分析不建议\n预算 1000 USD，ACOS 阈值 25%';
  const env = mountRoute({ llm: { complete: async () => ({ text: '站点：美国站，预算 1000 USD，阈值 25%。' }) } });
  try {
    const c = await call(env.server, 'POST', '/constraints', { text: adInput, template: 'ad_review' });
    assert.equal(c.body.ok, true, JSON.stringify(c.body).slice(0, 300));
    assert.equal(c.body.adReview.source, 'current_request');
    assert.equal(c.body.adReview.fields.site.value, '美国站');
    assert.equal(hasKey(c.body, 'listingFactCheck'), false);
    assert.equal(c.raw.includes('"listingFactCheck"'), false);
    assert.ok(c.body.constraintText.includes('广告复盘模板'));
    assert.equal(c.body.constraintText.includes('Listing 事实核对模板'), false);

    const p = await call(env.server, 'POST', '/preview', { text: adInput, template: 'ad_review', view: 'notice' });
    assert.equal(p.body.ok, true);
    assert.equal(hasKey(p.body, 'listingFactCheck'), false);
    assert.equal(hasKey(p.body, 'adReview'), true);

    const r = await call(env.server, 'POST', '/rewrite', refineBody(adInput, { template: 'ad_review', sessionId: 'sess-e5b-r3', requestId: 'req-e5b-r3' }));
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 400));
    assert.equal(r.body.adReview.source, 'current_request');
    assert.equal(hasKey(r.body, 'listingFactCheck'), false);
    assert.equal(r.raw.includes('"listingFactCheck"'), false);

    const s = await call(env.server, 'POST', '/rewrite/stream', {
      ...refineBody(adInput, { template: 'ad_review' }),
      sessionId: 'sess-e5b-r3-s',
      requestId: 'req-e5b-r3-s',
    });
    const done = streamEvents(s.raw).find((event) => event.type === 'done');
    assert.ok(done, `流式应有 done: ${s.raw.slice(0, 300)}`);
    assert.equal(hasKey(done!.payload, 'listingFactCheck'), false);
    assert.equal(JSON.stringify(streamEvents(s.raw)).includes('"listingFactCheck"'), false);

    assert.equal(parseAdReviewTemplate('ad_review').ok, true);
    assert.equal(parseAdReviewTemplate('listing_fact_check').ok, false);
    assert.equal(parseListingFactTemplate('listing_fact_check').ok, true);
    assert.equal(parseListingFactTemplate('ad_review').ok, false);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5b ④ 非法 template 四端点均 400 invalid_template，无副作用；null/缺省不启用', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: '不应调用' }) } });
  try {
    const stateBefore = await call(env.server, 'GET', '/state');
    const expected = { ok: false, code: 'invalid_template', error: 'invalid_template', field: 'template' };
    const paths = ['/constraints', '/preview', '/rewrite', '/rewrite/stream'];
    const badValues: unknown[] = ['LISTING_FACT_CHECK', 'listing-fact-check', 'AD_REVIEW', 'ad-review', '', 123, true, {}, []];
    for (const path of paths) {
      for (const template of badValues.slice(0, path === '/constraints' ? badValues.length : 3)) {
        const payload =
          path === '/rewrite' || path === '/rewrite/stream'
            ? { ...refineBody(FULL_INPUT), template, sessionId: 'sess-e5b-bad' }
            : { text: FULL_INPUT, template, sessionId: 'sess-e5b-bad' };
        const res = await call(env.server, 'POST', path, payload);
        assert.equal(res.status, 400, `${path} invalid template 必须 400: ${String(template)}`);
        assert.deepEqual(res.body, expected, `${path} 错误体必须固定`);
      }
    }
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
    const hist = await call(env.server, 'GET', '/history?sessionId=sess-e5b-bad');
    assert.equal(hist.body.items.length, 0);
    const stateAfter = await call(env.server, 'GET', '/state');
    assert.deepEqual(stateAfter.body.lastRewrite, stateBefore.body.lastRewrite);
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
    for (const template of [null, undefined]) {
      const res = await call(env.server, 'POST', '/constraints', { text: FULL_INPUT, ...(template === undefined ? {} : { template }) });
      assert.equal(res.body.ok, true);
      assert.equal(hasKey(res.body, 'listingFactCheck'), false);
      assert.equal(hasKey(res.body, 'adReview'), false);
    }
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5b ⑤ 关键词含 Listing/材质/尺寸/颜色/禁用表达但未主动选择：不启用、无键、输出同基线', async () => {
  const text = 'Listing 优化：材质：棉，尺寸：10×20×5cm，颜色：红，禁用表达：最好';
  const env = mountRoute({ llm: { complete: async () => ({ text }) } });
  try {
    const c = await call(env.server, 'POST', '/constraints', { text });
    assert.equal(c.body.ok, true);
    assert.equal(hasKey(c.body, 'listingFactCheck'), false);
    assert.equal(c.body.constraintText, buildConstraintPack(text, env.config)!.constraintText);
    assert.equal(c.body.constraintText.includes('Listing 事实核对模板'), false);
    const p = await call(env.server, 'POST', '/preview', { text });
    assert.equal(p.body.ok, true);
    assert.equal(hasKey(p.body, 'listingFactCheck'), false);
    const r = await call(env.server, 'POST', '/rewrite', refineBody(text));
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 300));
    assert.equal(hasKey(r.body, 'listingFactCheck'), false);
    assert.equal(String(env.llmInputs[0]?.system ?? '').includes('## Listing 事实核对模板'), false);
    const s = await call(env.server, 'POST', '/rewrite/stream', { ...refineBody(text), sessionId: 'sess-e5b-r5-s', requestId: 'req-e5b-r5-s' });
    const done = streamEvents(s.raw).find((event) => event.type === 'done');
    assert.ok(done);
    assert.equal(hasKey(done!.payload, 'listingFactCheck'), false);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5b ⑥ 四类属性全显式：件数/尺寸/材质/颜色全部 confirmed，绑定准确，quote 为 combined 子串', () => {
  const fc = buildListingFactCheck({ text: FULL_INPUT });
  assert.deepEqual(fc.sourceFields, ['text']);
  assert.equal(fc.unknown.length, 0);
  const qty = confirmedFor(fc, 'quantity');
  assert.equal(qty.length, 1);
  assert.deepEqual({ value: qty[0].value, unit: qty[0].unit, quote: qty[0].quote, sourceField: qty[0].sourceField }, { value: '2', unit: '件', quote: '2件', sourceField: 'text' });
  const dims = confirmedFor(fc, 'dimensions');
  assert.equal(dims.length, 3);
  assert.deepEqual(dims.map((d) => `${d.value}${d.unit}`), ['10cm', '20cm', '5cm']);
  assert.deepEqual(dims.map((d) => d.dimension), ['length', 'width', 'height']);
  assert.ok(dims.every((d) => d.quote === '10×20×5cm' && d.sourceField === 'text' && d.group));
  const mat = confirmedFor(fc, 'material');
  assert.equal(mat.length, 1);
  assert.equal(mat[0].value, '100%棉');
  assert.equal(mat[0].unit, null);
  assert.equal(mat[0].quote, '材质：100%棉');
  const col = confirmedFor(fc, 'color');
  assert.equal(col.length, 1);
  assert.equal(col[0].value, '红、黑');
  assert.deepEqual(col[0].values, ['红', '黑']);
  assert.equal(col[0].quote, '颜色：红/黑');
  for (const item of fc.confirmed) {
    assert.ok(FULL_INPUT.includes(item.quote), `quote 必须是原文逐字子串: ${item.quote}`);
    assert.equal(item.sourceField, 'text');
  }
  assert.equal(fc.confirmed.some((item) => item.attribute === 'quantity' && item.unit === null), false);
});

test('E5b ⑦ 件数单位：2件≠2套、全角数字/量词、缺单位/量词不明→ambiguous_unit、2件/5件→conflict', () => {
  assert.equal(confirmedFor(buildListingFactCheck('件数：2件'), 'quantity')[0]?.unit, '件');
  assert.equal(confirmedFor(buildListingFactCheck('件数：2套'), 'quantity')[0]?.unit, '套');
  assert.notEqual(
    confirmedFor(buildListingFactCheck('件数：2件'), 'quantity')[0]?.unit,
    confirmedFor(buildListingFactCheck('件数：2套'), 'quantity')[0]?.unit,
  );
  for (const [text, unit] of [['2个', '个'], ['２件', '件'], ['2 pcs', 'pcs'], ['3 boxes', 'boxes'], ['2 pairs', 'pairs']] as const) {
    const item = confirmedFor(buildListingFactCheck(text), 'quantity')[0];
    assert.ok(item, `应识别数量 ${text}`);
    assert.equal(item.unit, unit);
    assert.equal(item.quote, text);
  }
  const full = buildListingFactCheck('件数：２件');
  assert.equal(confirmedFor(full, 'quantity')[0].value, '2', '全角数字归一只用于识别');
  assert.equal(confirmedFor(full, 'quantity')[0].quote, '２件', 'quote 保留原样全角');
  assert.equal(confirmedFor(buildListingFactCheck('2 set'), 'quantity')[0].unit, 'set');
  assert.equal(confirmedFor(buildListingFactCheck('2 set'), 'quantity')[0].unit === '件', false, '不默认件');
  for (const text of ['件数：2', '数量：2', '件数：2多']) {
    const fc = buildListingFactCheck(text);
    assert.equal(confirmedFor(fc, 'quantity').length, 0, `${text} 不得确认`);
    const gap = fc.unknown.find((u) => u.attribute === 'quantity');
    assert.equal(gap?.reason, 'ambiguous_unit', `${text} 应标 ambiguous_unit`);
  }
  const conflict = buildListingFactCheck('件数：2件 5件');
  assert.equal(confirmedFor(conflict, 'quantity').length, 0);
  assert.equal(conflict.unknown.find((u) => u.attribute === 'quantity')?.reason, 'conflict');
  const good = buildListingFactCheck('件数：2件');
  const wrongUnitCandidate = buildListingCandidate(good).replace('2 件', '2 套');
  const checked = validateListingFactCandidate(wrongUnitCandidate, good, '件数：2件');
  assert.equal(checked.passed, false);
  assert.ok(checked.reasonCodes.includes('unit_mismatch') || checked.reasonCodes.includes('unsupported_attribute'));
});

test('E5b ⑧ 尺寸单位：链式/共享尾单位/长宽高正例，缺单位不部分确认，不换算不合并不同单位', () => {
  const chain = buildListingFactCheck('尺寸：10×20×5cm');
  assert.deepEqual(confirmedFor(chain, 'dimensions').map((d) => `${d.value}${d.unit}`), ['10cm', '20cm', '5cm']);
  assert.ok(confirmedFor(chain, 'dimensions').every((d) => d.quote === '10×20×5cm'));

  const spaced = buildListingFactCheck('尺寸：10cm x 20cm');
  assert.deepEqual(confirmedFor(spaced, 'dimensions').map((d) => `${d.value}${d.unit}`), ['10cm', '20cm']);
  assert.equal(spaced.unknown.some((u) => u.attribute === 'dimensions'), false);

  const shared = buildListingFactCheck('10x20cm');
  assert.deepEqual(confirmedFor(shared, 'dimensions').map((d) => `${d.value}${d.unit}`), ['10cm', '20cm']);
  assert.ok(confirmedFor(shared, 'dimensions').every((d) => d.quote === '10x20cm'));

  const axis = buildListingFactCheck('长10cm 宽20cm 高5cm');
  assert.deepEqual(confirmedFor(axis, 'dimensions').map((d) => `${d.dimension}:${d.value}${d.unit}`), ['length:10cm', 'width:20cm', 'height:5cm']);
  assert.ok(confirmedFor(axis, 'dimensions').every((d) => d.quote.length > 0 && '长10cm 宽20cm 高5cm'.includes(d.quote)));

  for (const text of ['尺寸：10cm x 20', '尺寸：10×20×5', '尺寸：10', '长10cm 宽20 高5cm']) {
    const fc = buildListingFactCheck(text);
    assert.equal(confirmedFor(fc, 'dimensions').length, 0, `${text} 缺单位不得部分确认`);
    assert.equal(fc.unknown.find((u) => u.attribute === 'dimensions')?.reason, 'ambiguous_unit', text);
  }
  const mixed = buildListingFactCheck('尺寸：10cm×20mm');
  assert.deepEqual(confirmedFor(mixed, 'dimensions').map((d) => `${d.value}${d.unit}`), ['10cm', '20mm']);
  const inch = buildListingFactCheck('尺寸：10cm x 20in');
  assert.deepEqual(confirmedFor(inch, 'dimensions').map((d) => `${d.value}${d.unit}`), ['10cm', '20in']);
  assert.equal(confirmedFor(inch, 'dimensions').some((d) => d.value === '50.8' || (d.value === '20' && d.unit === 'cm')), false, '不得自动换算');
  const conflict = buildListingFactCheck('长10cm 宽20cm 长30cm');
  assert.equal(confirmedFor(conflict, 'dimensions').length, 0);
  assert.equal(conflict.unknown.find((u) => u.attribute === 'dimensions')?.reason, 'conflict');
});

test('E5b ⑨ 材质显式中英文/多材质并列/缺失不推断/冲突', () => {
  assert.equal(confirmedFor(buildListingFactCheck('材质：棉'), 'material')[0]?.value, '棉');
  assert.equal(confirmedFor(buildListingFactCheck('材质：不锈钢'), 'material')[0]?.value, '不锈钢');
  assert.equal(confirmedFor(buildListingFactCheck('material: ABS'), 'material')[0]?.value, 'ABS');
  assert.equal(confirmedFor(buildListingFactCheck('木材质'), 'material')[0]?.value, '木');
  const multi = confirmedFor(buildListingFactCheck('材质：棉/木'), 'material');
  assert.equal(multi.length, 1);
  assert.equal(multi[0].value, '棉、木');
  assert.deepEqual(multi[0].values, ['棉', '木']);
  assert.equal(multi[0].quote, '材质：棉/木');
  const enMulti = confirmedFor(buildListingFactCheck('made of wood and metal'), 'material');
  assert.equal(enMulti.length, 1);
  assert.deepEqual(enMulti[0].values, ['wood', 'metal']);
  assert.equal(enMulti[0].quote, 'made of wood and metal');
  const missing = buildListingFactCheck('颜色：红\n件数：2件');
  assert.equal(confirmedFor(missing, 'material').length, 0, '缺失不得从品类/颜色推断');
  assert.equal(missing.unknown.find((u) => u.attribute === 'material')?.reason, 'missing');
  const conflict = buildListingFactCheck('材质：棉 材质：木');
  assert.equal(confirmedFor(conflict, 'material').length, 0);
  assert.equal(conflict.unknown.find((u) => u.attribute === 'material')?.reason, 'conflict');
  const repeated = buildListingFactCheck('材质：棉\n材质：棉');
  assert.equal(confirmedFor(repeated, 'material')[0]?.value, '棉');
  assert.equal(confirmedFor(repeated, 'material').length, 1);
  for (const text of ['材质：棉', 'material: ABS', 'made of wood and metal']) {
    const fc = buildListingFactCheck(text);
    for (const item of confirmedFor(fc, 'material')) assert.ok(text.includes(item.quote));
  }
});

test('E5b ⑩ 颜色显式单色/多色/缺失不推断/冲突', () => {
  assert.equal(confirmedFor(buildListingFactCheck('颜色：红'), 'color')[0]?.value, '红');
  assert.equal(confirmedFor(buildListingFactCheck('color: blue'), 'color')[0]?.value, 'blue');
  assert.equal(confirmedFor(buildListingFactCheck('红色'), 'color')[0]?.value, '红色');
  const multi = confirmedFor(buildListingFactCheck('颜色：红/黑'), 'color');
  assert.equal(multi.length, 1);
  assert.equal(multi[0].value, '红、黑');
  assert.deepEqual(multi[0].values, ['红', '黑']);
  assert.equal(multi[0].quote, '颜色：红/黑');
  const missing = buildListingFactCheck('材质：棉\n尺寸：10cm');
  assert.equal(confirmedFor(missing, 'color').length, 0, '缺失不得从图片/品类推断');
  assert.equal(missing.unknown.find((u) => u.attribute === 'color')?.reason, 'missing');
  const conflict = buildListingFactCheck('颜色：红 颜色：黑');
  assert.equal(confirmedFor(conflict, 'color').length, 0);
  assert.equal(conflict.unknown.find((u) => u.attribute === 'color')?.reason, 'conflict');
  const repeated = buildListingFactCheck('颜色：红\n颜色：红');
  assert.equal(confirmedFor(repeated, 'color').length, 1);
  for (const text of ['颜色：红', 'color: blue', '颜色：红/黑']) {
    const fc = buildListingFactCheck(text);
    for (const item of confirmedFor(fc, 'color')) assert.ok(text.includes(item.quote));
  }
});

test('E5b ⑪ 三态划分：confirmed/unknown/forbiddenExpressions 互斥齐备，同一属性不兼入 confirmed 与 unknown', () => {
  const full = buildListingFactCheck({ text: FULL_INPUT });
  for (const attr of ['quantity', 'dimensions', 'material', 'color']) {
    const inConfirmed = full.confirmed.some((c) => c.attribute === attr);
    const inUnknown = full.unknown.some((u) => u.attribute === attr);
    assert.equal(inConfirmed, true, `${attr} 已确认`);
    assert.equal(inUnknown, false, `${attr} 不得同时 unknown`);
  }
  assert.ok(full.forbiddenExpressions.length > 0);
  const partial = buildListingFactCheck('件数：2\n颜色：红');
  assert.deepEqual(partial.confirmed.map((c) => c.attribute), ['color']);
  assert.deepEqual(partial.unknown.map((u) => `${u.attribute}:${u.reason}`), [
    'quantity:ambiguous_unit',
    'dimensions:missing',
    'material:missing',
  ]);
  for (const attr of ['quantity', 'dimensions', 'material', 'color']) {
    assert.ok(partial.confirmed.some((c) => c.attribute === attr) !== partial.unknown.some((u) => u.attribute === attr), `${attr} 必须且只能属于一态`);
  }
  assert.ok(partial.forbiddenExpressions.every((f) => typeof f.text === 'string' && f.text.length > 0 && typeof f.reason === 'string'));
  const conflict = buildListingFactCheck('件数：2件 5件\n材质：棉 材质：木\n颜色：红 颜色：黑\n尺寸：10cm x 20');
  assert.equal(conflict.confirmed.length, 0);
  assert.deepEqual(conflict.unknown.map((u) => `${u.attribute}:${u.reason}`), [
    'quantity:conflict',
    'dimensions:ambiguous_unit',
    'material:conflict',
    'color:conflict',
  ]);
  assert.deepEqual(conflict.unknown.map((u) => u.attribute).sort(), ['color', 'dimensions', 'material', 'quantity']);
});

test('E5b ⑫ 禁用表达来源 a：输入显式禁用声明逐条提取并带原文 quote', () => {
  const text = '材质：棉\n禁用表达：“最好”/“第一”\n不要写“顶级”\n不得使用绝对无敌';
  const fc = buildListingFactCheck(text);
  const inputForbidden = fc.forbiddenExpressions.filter((f) => f.source === 'input');
  assert.deepEqual(inputForbidden.map((f) => f.text), ['最好', '第一', '顶级', '绝对无敌']);
  for (const f of inputForbidden) {
    assert.equal(f.reason, 'user_declared');
    assert.ok(f.quote && text.includes(f.quote), `quote 必须是原文子串: ${f.text} -> ${f.quote}`);
  }
  assert.ok(inputForbidden.find((f) => f.text === '最好')!.quote!.includes('禁用表达'));
  assert.ok(inputForbidden.find((f) => f.text === '顶级')!.quote!.includes('不要写'));
  const labeled = buildListingFactCheck('禁用词：best/No.1');
  assert.deepEqual(labeled.forbiddenExpressions.filter((f) => f.source === 'input').map((f) => f.text), ['best', 'No.1']);
  const en = buildListingFactCheck('banned expressions: "cheap", "fake"');
  assert.deepEqual(en.forbiddenExpressions.filter((f) => f.source === 'input').map((f) => f.text), ['cheap', 'fake']);
});

test('E5b ⑬ 禁用表达来源 b：通用绝对化/无依据保证/未证实认证安全断言命中，类别中立，100%棉/100% cotton 不误伤', () => {
  const fc = buildListingFactCheck('材质：100%棉');
  const policyTexts = fc.forbiddenExpressions.filter((f) => f.source === 'policy_rule').map((f) => f.text);
  for (const rule of ['best seller', '#1', 'No.1', 'top 1', '100% guarantee', 'risk-free', 'perfect', 'never fails', '永久', '绝对', '零风险', '疗效保证', 'FDA approved']) {
    assert.ok(policyTexts.includes(rule), `通用禁用规则缺 ${rule}`);
  }
  assert.equal(policyTexts.includes('best-selling'), false);
  assert.equal(policyTexts.includes('guaranteed'), false);
  for (const categoryNeutral of ['帐篷：颜色：橙', '不锈钢杯：材质：不锈钢', '玩具：颜色：蓝']) {
    const other = buildListingFactCheck(categoryNeutral);
    assert.deepEqual(
      other.forbiddenExpressions.filter((f) => f.source === 'policy_rule').map((f) => f.text),
      policyTexts,
      '通用规则不得依赖具体品类或平台',
    );
  }
  const cotton = buildListingFactCheck('材质：100% cotton\n件数：2件');
  const cottonCandidate = buildListingCandidate(cotton, 'en');
  assert.equal(validateListingFactCandidate(cottonCandidate, cotton, '材质：100% cotton\n件数：2件').passed, true, '100% cotton 已确认材质含量不得误伤');
  const zhCotton = buildListingFactCheck('材质：100%棉\n件数：2件');
  assert.equal(validateListingFactCandidate(buildListingCandidate(zhCotton, 'zh'), zhCotton, '材质：100%棉\n件数：2件').passed, true, '100%棉 不得误伤');
  for (const phrase of ['best seller', 'best-selling', '#1', 'No.1', 'top 1', '100% guarantee', 'guaranteed', 'risk-free', 'perfect', 'never fails', '永久', '绝对', '零风险', '疗效保证', 'FDA approved']) {
    const base = buildListingFactCheck('件数：2件');
    const candidate = buildListingCandidate(base).replace('- 件数 2 件', `- 件数 2 件 ${phrase}`);
    const checked = validateListingFactCandidate(candidate, base, '件数：2件');
    assert.equal(checked.passed, false, `候选出现通用禁用表达 ${phrase} 必须失败`);
    assert.ok(checked.reasonCodes.includes('forbidden_expression'), phrase);
  }
  const absolute = buildListingFactCheck('件数：2件');
  assert.equal(validateListingFactCandidate(buildListingCandidate(absolute).replace('- 件数 2 件', '- 件数 2 件 绝对化描述'), absolute, '件数：2件').passed, true, '“绝对化”非“绝对”不误伤');
});

test('E5b ⑭ 中英文模板：三态区+四类绑定区+卖点硬规则齐全、无默认值/示例数值、确定可重复', () => {
  const fc = buildListingFactCheck({ text: FULL_INPUT });
  const zh1 = renderListingFactCheckTemplate(fc, 'zh');
  const zh2 = renderListingFactCheckTemplate(fc, 'zh');
  const en1 = renderListingFactCheckTemplate(fc, 'en');
  const en2 = renderListingFactCheckTemplate(fc, 'en');
  assert.equal(zh1, zh2);
  assert.equal(en1, en2);
  assert.notEqual(zh1, en1);
  for (const label of ['已确认属性', '未知属性 / 数据缺口', '禁用表达', '卖点硬规则', '卖点追溯示范', '[依据: 2件, text]', '[依据: 10×20×5cm, text]', '[依据: 材质：100%棉, text]', '[依据: 颜色：红/黑, text]']) {
    assert.ok(zh1.includes(label), `中文模板缺 ${label}`);
  }
  for (const label of ['Confirmed attributes', 'Unknown attributes / data gaps', 'Forbidden expressions', 'Selling point hard rules', 'Traceable selling point drafts', '[Evidence: 2件, text]']) {
    assert.ok(en1.includes(label), `英文模板缺 ${label}`);
  }
  for (const rule of ['每条卖点必须绑定已确认属性', '原文 quote 与 sourceField', '不得把未知/歧义/冲突项写成事实或卖点', '不得新增原文没有的属性值、单位、换算、舍入', '不得出现上方“禁用表达”']) {
    assert.ok(zh1.includes(rule), `中文卖点硬规则缺 ${rule}`);
  }
  for (const rule of ['Every selling point must bind a confirmed attribute', 'original quote and sourceField', 'Do not turn unknown/ambiguous/conflicting items into facts or selling points', 'do not add attribute values, units, conversions, rounding', 'None of the forbidden expressions']) {
    assert.ok(en1.includes(rule), `英文卖点硬规则缺 ${rule}`);
  }
  const empty = buildListingFactCheck('没有属性信息');
  const zhEmpty = renderListingFactCheckTemplate(empty, 'zh');
  const enEmpty = renderListingFactCheckTemplate(empty, 'en');
  assert.equal(zhEmpty.includes('未确认任何属性，不得生成属性声明或卖点'), true);
  assert.equal(enEmpty.includes('no confirmed attributes; do not assert attributes or selling points'), true);
  assert.equal(zhEmpty.includes('10×20'), false);
  assert.equal(enEmpty.includes('10x20'), false);
  assert.equal(/默认单位\s*[:：]?\s*(?:cm|mm|件|套)/.test(zhEmpty), false);
  const missing = buildListingFactCheck('件数：2件');
  const zhMissing = renderListingFactCheckTemplate(missing, 'zh');
  const sellingSection = zhMissing.slice(zhMissing.indexOf('### 卖点追溯示范'));
  assert.ok(sellingSection.includes('2 件'), '只对 confirmed 生成卖点草稿');
  assert.equal(sellingSection.includes('材质'), false, 'unknown 材质不得生成卖点');
  assert.equal(sellingSection.includes('颜色'), false, 'unknown 颜色不得生成卖点');
  for (const item of missing.confirmed) assert.ok(sellingSection.includes(`[依据: ${item.quote}, ${item.sourceField}]`));
  assert.ok(zhMissing.includes('材质：缺失（未提供材质标注）'));
  assert.ok(zhMissing.includes('颜色：缺失（未提供颜色标注）'));
  const missingCombined = collectAdReviewInput({ text: '件数：2件' }).combined;
  assert.equal(validateListingFactCandidate(zhMissing, missing, missingCombined).passed, true, '缺属性模板自身应通过校验（数据缺口区不是事实声明）');
  assert.equal(validateListingFactCandidate(renderListingFactCheckTemplate(missing, 'en'), missing, missingCombined).passed, true, '英文缺属性模板自身应通过校验');
});

test('E5b ⑮ constraints/rewrite 共用模板：opts 仅启用时追加并保留原约束；ad_review/缺省字节不变；模板可追溯', () => {
  const fc = buildListingFactCheck({ text: FULL_INPUT });
  const config = resolveConfig({ profile: defaultProfile() as never });
  const plain = buildConstraintPack(FULL_INPUT, config)!;
  const viaOpts = buildConstraintPack(FULL_INPUT, config, { template: 'listing_fact_check', listingFactCheck: fc })!;
  assert.equal(plain.constraintText.includes('Listing 事实核对模板'), false);
  assert.equal(viaOpts.constraintText.includes('Listing 事实核对模板'), true);
  assert.equal(viaOpts.constraintText.includes('2件'), true);
  assert.equal(viaOpts.constraintText.includes('text'), true);
  assert.equal(viaOpts.noticeText.includes('Listing 事实核对模板'), true);
  assert.equal(viaOpts.noticeText.includes('卖点硬规则'), true);
  const fallback = buildConstraintPack(FULL_INPUT, config, { template: 'listing_fact_check' })!;
  assert.equal(fallback.constraintText, viaOpts.constraintText, '同输入模板回退构造一致');
  const ad = buildConstraintPack(FULL_INPUT, config, { template: 'ad_review' })!;
  assert.ok(ad.constraintText.includes('广告复盘模板'));
  assert.equal(ad.constraintText.includes('Listing 事实核对模板'), false);
  assert.equal(buildConstraintPack(FULL_INPUT, config)!.constraintText, plain.constraintText);
  assert.ok(viaOpts.constraintText.includes('Listing 事实核对模板（硬约束，优先于通用分析骨架）'));
  assert.ok(viaOpts.constraintText.includes('[依据: 2件, text]'));
  assert.equal(viaOpts.constraintText.includes('件数/数量：2 件｜原文："2件"｜字段：text'), true);
  for (const item of fc.confirmed) assert.ok(viaOpts.constraintText.includes(item.quote));

  const plainP = buildRewriteMessages('原文abc', 'zh', 'raw');
  const listingP = buildRewriteMessages('原文abc', 'zh', 'raw', '原文abc', '', undefined, undefined, {
    template: 'listing_fact_check',
    listingFactCheck: fc,
  });
  assert.equal(plainP.system.includes('## Listing 事实核对模板'), false);
  assert.ok(listingP.system.includes('## Listing 事实核对模板'));
  assert.ok(listingP.system.includes('每条卖点必须绑定已确认属性'));
  assert.ok(listingP.system.includes('[依据: 2件, text]'));
  assert.equal(listingP.system.includes('## 广告复盘模板'), false);
  const listingStr = buildRewriteMessages('原文abc', 'zh', 'raw', '原文abc', '', undefined, undefined, 'listing_fact_check');
  assert.ok(listingStr.system.includes('## Listing 事实核对模板'));
  assert.ok(listingStr.system.includes('卖点硬规则'));
  assert.equal(listingStr.system.includes('## 广告复盘模板'), false);
  const adP = buildRewriteMessages('原文abc', 'zh', 'raw', '原文abc', '', undefined, undefined, {
    template: 'ad_review',
  });
  assert.ok(adP.system.includes('## 广告复盘模板'));
  assert.equal(adP.system.includes('## Listing 事实核对模板'), false);
  const nullP = buildRewriteMessages('原文abc', 'zh', 'raw', undefined, undefined, undefined, undefined, null);
  assert.equal(nullP.system, plainP.system);
});

test('E5b ⑯ A-91 输入集合：/rewrite 与 /rewrite/stream 四字段共集/跨字段 sourceField/禁用词/跨请求不泄漏；/constraints 与 /preview 仅 text', async () => {
  const fields = {
    sourceText: '件数：2件',
    constraintText: '尺寸：10×20×5cm',
    baseText: '材质：棉',
    text: '颜色：红\n禁用词：最好',
  };
  const fc = buildListingFactCheck(fields);
  assert.deepEqual(fc.sourceFields, ['sourceText', 'constraintText', 'baseText', 'text']);
  assert.equal(confirmedFor(fc, 'quantity')[0].sourceField, 'sourceText');
  assert.equal(confirmedFor(fc, 'dimensions')[0].sourceField, 'constraintText');
  assert.equal(confirmedFor(fc, 'material')[0].sourceField, 'baseText');
  assert.equal(confirmedFor(fc, 'color')[0].sourceField, 'text');
  assert.ok(fc.forbiddenExpressions.some((f) => f.source === 'input' && f.text === '最好' && f.quote && fields.text.includes(f.quote)));
  const candidate = buildListingCandidate(fc);
  assert.equal(validateListingFactCandidate(candidate, fc, Object.values(fields).join('\n')).passed, true, JSON.stringify(validateListingFactCandidate(candidate, fc, Object.values(fields).join('\n'))));
  const env = mountRoute({ llm: { complete: async () => ({ text: candidate }) } });
  try {
    const refinePayload = {
      ...refineBody(fields.sourceText, { template: 'listing_fact_check', sessionId: 'sess-e5b-r16', requestId: 'req-e5b-r16' }),
      constraintText: fields.constraintText,
      baseText: fields.baseText,
      text: fields.text,
    };
    const r = await call(env.server, 'POST', '/rewrite', refinePayload);
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 500));
    assert.deepEqual(r.body.listingFactCheck.sourceFields, ['sourceText', 'constraintText', 'baseText', 'text']);
    assert.equal(confirmedFor(r.body.listingFactCheck, 'quantity')[0].sourceField, 'sourceText');
    assert.equal(confirmedFor(r.body.listingFactCheck, 'dimensions')[0].sourceField, 'constraintText');
    assert.equal(confirmedFor(r.body.listingFactCheck, 'material')[0].sourceField, 'baseText');
    assert.equal(confirmedFor(r.body.listingFactCheck, 'color')[0].sourceField, 'text');
    assert.equal(r.body.listingFactCheck.candidateCheck.passed, true);
    assert.equal(hasKey(r.body, 'adReview'), false);
    const system = String(env.llmInputs[0]?.system ?? '');
    assert.ok(system.includes('## Listing 事实核对模板'));
    assert.ok(system.includes('卖点硬规则'));
    assert.equal(system.includes('## 广告复盘模板'), false);

    const expandPayload = { ...refinePayload, stage: 'expand', requestId: 'req-e5b-r16-expand' };
    const ex = await call(env.server, 'POST', '/rewrite', expandPayload);
    assert.equal(ex.body.ok, true, JSON.stringify(ex.body).slice(0, 500));
    assert.deepEqual(ex.body.listingFactCheck.sourceFields, ['sourceText', 'constraintText', 'baseText', 'text']);
    assert.equal(confirmedFor(ex.body.listingFactCheck, 'color')[0].sourceField, 'text');

    const s = await call(env.server, 'POST', '/rewrite/stream', { ...refinePayload, requestId: 'req-e5b-r16-s' });
    const done = streamEvents(s.raw).find((event) => event.type === 'done');
    assert.ok(done, `流式应有 done: ${s.raw.slice(0, 400)}`);
    assert.deepEqual(done!.payload.listingFactCheck.sourceFields, ['sourceText', 'constraintText', 'baseText', 'text']);
    assert.equal(done!.payload.listingFactCheck.candidateCheck.passed, true);
    assert.equal(hasKey(done!.payload, 'adReview'), false);
    assert.ok(String(env.llmInputs[2]?.system ?? '').includes('## Listing 事实核对模板'));

    const cOnly = await call(env.server, 'POST', '/constraints', {
      text: '颜色：蓝',
      sourceText: '件数：9件',
      constraintText: '尺寸：99cm',
      baseText: '材质：木',
      template: 'listing_fact_check',
    });
    assert.equal(cOnly.body.ok, true, JSON.stringify(cOnly.body).slice(0, 300));
    assert.deepEqual(cOnly.body.listingFactCheck.sourceFields, ['text']);
    assert.deepEqual(cOnly.body.listingFactCheck.confirmed.map((x: any) => `${x.attribute}:${x.value}`), ['color:蓝']);
    assert.equal(cOnly.raw.includes('9件'), false);
    assert.equal(cOnly.raw.includes('99cm'), false);
    assert.equal(cOnly.raw.includes('材质：木'), false);

    const pOnly = await call(env.server, 'POST', '/preview', {
      text: '颜色：蓝',
      sourceText: '件数：9件',
      baseText: '材质：木',
      template: 'listing_fact_check',
    });
    assert.equal(pOnly.body.ok, true);
    assert.deepEqual(pOnly.body.listingFactCheck.sourceFields, ['text']);
    assert.deepEqual(pOnly.body.listingFactCheck.confirmed.map((x: any) => `${x.attribute}:${x.value}`), ['color:蓝']);
    assert.equal(pOnly.raw.includes('9件'), false);
  } finally {
    env.cleanup();
  }

  const staleFields = { sourceText: '原始描述', constraintText: '约束说明', baseText: '', text: '颜色：蓝' };
  const staleFc = buildListingFactCheck(staleFields);
  const staleEnv = mountRoute({ llm: { complete: async () => ({ text: buildListingCandidate(staleFc) }) } });
  try {
    const staleBody = {
      stage: 'refine',
      ...staleFields,
      tier: 'standard',
      template: 'listing_fact_check',
      sessionId: 'sess-e5b-r16-stale',
      requestId: 'req-e5b-r16-stale',
      projectId: PROJECT_A,
    };
    const stale = await call(staleEnv.server, 'POST', '/rewrite', staleBody);
    assert.equal(stale.body.ok, true, JSON.stringify(stale.body).slice(0, 500));
    assert.deepEqual(stale.body.listingFactCheck.sourceFields, ['sourceText', 'constraintText', 'text']);
    assert.deepEqual(stale.body.listingFactCheck.confirmed.map((x: any) => `${x.attribute}:${x.value}`), ['color:蓝']);
    assert.equal(stale.raw.includes('2件'), false, '跨请求旧属性值不泄漏');
    assert.equal(stale.raw.includes('10×20×5cm'), false);
  } finally {
    staleEnv.cleanup();
  }
});

test('E5b ⑰ 候选校验通过：结构齐全、卖点逐条 confirmed quote/sourceField、属性一致、无禁用表达；withListingFactCandidateCheck 不改入参', () => {
  const fc = buildListingFactCheck({ text: FULL_INPUT });
  for (const lang of ['zh', 'en'] as const) {
    const candidate = buildListingCandidate(fc, lang);
    const checked = validateListingFactCandidate(candidate, fc, FULL_INPUT);
    assert.equal(checked.passed, true, `${lang} ${JSON.stringify(checked)}`);
    assert.equal(checked.blocked, false);
    assert.deepEqual(checked.reasonCodes, []);
    const wrapped = withListingFactCandidateCheck(fc, candidate, FULL_INPUT);
    assert.deepEqual(wrapped.candidateCheck, { passed: true, blocked: false, reasonCodes: [] });
    assert.notEqual(wrapped, fc);
    assert.deepEqual(fc.candidateCheck, { passed: true, blocked: false, reasonCodes: [] });
  }
  const bad = buildListingCandidate(fc).replace('### 未知属性 / 数据缺口', '其他段落');
  const wrappedBad = withListingFactCandidateCheck(fc, bad, FULL_INPUT);
  assert.equal(wrappedBad.candidateCheck.passed, false);
  assert.equal(wrappedBad.candidateCheck.blocked, true);
  assert.ok(wrappedBad.candidateCheck.reasonCodes.includes('missing_structure'));
  assert.equal(fc.candidateCheck.passed, true, '校验封装不得修改入参');
});

test('E5b ⑱ 候选校验失败：缺结构/卖点无追溯依据/引用 unknown/伪造 quote 或 sourceField 判失败', () => {
  const fc = buildListingFactCheck({ text: FULL_INPUT });
  const good = buildListingCandidate(fc);
  const cases: Array<[string, string, string]> = [
    ['缺结构', good.replace('### 禁用表达', '其他段落'), 'missing_structure'],
    ['卖点无追溯', good.replace('- 件数 2 件 [依据: 2件, text]', '- 件数 2 件'), 'untraceable_claim'],
    ['伪造 quote', good.replace('[依据: 2件, text]', '[依据: 3件, text]'), 'untraceable_claim'],
    ['伪造 sourceField', good.replace('[依据: 2件, text]', '[依据: 2件, sourceText]'), 'untraceable_claim'],
    ['引用 unknown 属性', `${good}\n- 材质：木 [依据: 材质：木, text]`, 'untraceable_claim'],
  ];
  for (const [name, candidate, code] of cases) {
    const checked = validateListingFactCandidate(candidate, fc, FULL_INPUT);
    assert.equal(checked.passed, false, `${name} 必须失败`);
    assert.ok(checked.reasonCodes.includes(code), `${name} 缺 reason ${code}: ${JSON.stringify(checked.reasonCodes)}`);
  }
  const unknownFact = buildListingFactCheck('件数：2件');
  const candidateWithUnknown = buildListingCandidate(unknownFact).replace(
    '- 件数 2 件 [依据: 2件, text]',
    '- 颜色：红 [依据: 颜色：红, text]',
  );
  const checked = validateListingFactCandidate(candidateWithUnknown, unknownFact, '件数：2件');
  assert.equal(checked.passed, false);
  assert.ok(checked.reasonCodes.includes('untraceable_claim'));
});

test('E5b ⑲ 候选校验失败：未支持/未确认属性值、缺单位、自动换算、舍入、新属性声明判失败', () => {
  const fc = buildListingFactCheck({ text: FULL_INPUT });
  const good = buildListingCandidate(fc);
  const cases: Array<[string, string]> = [
    ['件数换单位', good.replace('2 件', '2 套')],
    ['件数新增值', good.replace(/- 件数：2 件/, '- 件数：5 件').replace('- 件数 2 件', '- 件数 5 件')],
    ['尺寸换算', good
      .replace('- 尺寸：10 cm', '- 尺寸：100 mm')
      .replace('- 尺寸：20 cm', '- 尺寸：200 mm')
      .replace('- 尺寸：5 cm', '- 尺寸：50 mm')],
    ['尺寸缺单位', good.replace('- 尺寸：10 cm', '- 尺寸：10').replace('- 尺寸 10 cm', '- 尺寸 10')],
    ['尺寸舍入', good.replace('- 尺寸：10 cm', '- 尺寸：10.0 cm')],
    ['材质换值', good.replace(/100%棉/g, '木')],
    ['颜色新增', good.replace(/红、黑/g, '蓝、黑').replace(/红\/黑/g, '蓝\/黑')],
    ['新增属性声明', `${good}\n- 材质：木`],
  ];
  for (const [name, candidate] of cases) {
    const checked = validateListingFactCandidate(candidate, fc, FULL_INPUT);
    assert.equal(checked.passed, false, `${name} 必须失败`);
    assert.ok(
      checked.reasonCodes.includes('unsupported_attribute') || checked.reasonCodes.includes('unit_mismatch'),
      `${name} reason: ${JSON.stringify(checked.reasonCodes)}`,
    );
  }
  const missingColor = buildListingFactCheck('件数：2件\n材质：棉');
  const bad = buildListingCandidate(missingColor).replace(
    '- 件数 2 件 [依据: 2件, text]',
    '- 颜色：红 [依据: 颜色：红, text]',
  );
  const checkedMissing = validateListingFactCandidate(bad, missingColor, '件数：2件\n材质：棉');
  assert.equal(checkedMissing.passed, false, '未确认颜色不得声明');
  assert.ok(checkedMissing.reasonCodes.includes('unsupported_attribute'));
});

test('E5b ⑳ 候选校验失败：用户禁用词/通用禁用表达命中；100%棉/100% cotton 已确认材质不误伤', () => {
  const fc = buildListingFactCheck({ text: FULL_INPUT });
  const good = buildListingCandidate(fc);
  const userForbidden = validateListingFactCandidate(good.replace('- 件数 2 件', '- 最好的件数 2 件'), fc, FULL_INPUT);
  assert.equal(userForbidden.passed, false);
  assert.ok(userForbidden.reasonCodes.includes('forbidden_expression'));
  const policyForbidden = validateListingFactCandidate(good.replace('- 件数 2 件', '- best seller 件数 2 件'), fc, FULL_INPUT);
  assert.equal(policyForbidden.passed, false);
  assert.ok(policyForbidden.reasonCodes.includes('forbidden_expression'));
  const guarantee = validateListingFactCandidate(good.replace('- 件数 2 件', '- 件数 2 件 100% guarantee'), fc, FULL_INPUT);
  assert.equal(guarantee.passed, false);
  assert.ok(guarantee.reasonCodes.includes('forbidden_expression'));
  for (const phrase of ['risk-free', 'perfect', 'never fails', '永久', '绝对', '零风险', '疗效保证', 'FDA approved', '#1', 'No.1', 'top 1']) {
    const checked = validateListingFactCandidate(good.replace('- 件数 2 件', `- 件数 2 件 ${phrase}`), fc, FULL_INPUT);
    assert.equal(checked.passed, false, `${phrase} 必须命中`);
    assert.ok(checked.reasonCodes.includes('forbidden_expression'));
  }
  const cotton = buildListingFactCheck({ text: '材质：100%棉\n件数：2件' });
  assert.equal(validateListingFactCandidate(buildListingCandidate(cotton), cotton, '材质：100%棉\n件数：2件').passed, true);
  const cottonEn = buildListingFactCheck({ text: '材质：100% cotton\n件数：2件' });
  assert.equal(validateListingFactCandidate(buildListingCandidate(cottonEn, 'en'), cottonEn, '材质：100% cotton\n件数：2件').passed, true);
  assert.equal(fc.forbiddenExpressions.some((f) => f.source === 'policy_rule' && f.text.includes('100%') && f.text !== '100% guarantee'), false);
});

function listingCandidateForBody(body: Record<string, any>): string {
  const fc = buildListingFactCheck({
    sourceText: body.sourceText,
    constraintText: body.constraintText,
    baseText: body.baseText,
    text: body.text,
  });
  return buildListingCandidate(fc);
}

test('E5b ㉑ /rewrite 与 /rewrite/stream 启用 listing：prompt 注入模板/硬规则，成功返回 candidateCheck.passed=true，无 adReview', async () => {
  const body = refineBody(FULL_INPUT, {
    template: 'listing_fact_check',
    sessionId: 'sess-e5b-r21',
    requestId: 'req-e5b-r21',
  });
  const candidate = listingCandidateForBody(body);
  const env = mountRoute({ llm: { complete: async () => ({ text: candidate }) } });
  try {
    const r = await call(env.server, 'POST', '/rewrite', body);
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 500));
    assert.equal(r.body.listingFactCheck.template, 'listing_fact_check');
    assert.equal(r.body.listingFactCheck.source, 'current_request');
    assert.deepEqual(r.body.listingFactCheck.sourceFields, ['sourceText', 'constraintText', 'text']);
    assert.deepEqual(r.body.listingFactCheck.candidateCheck, { passed: true, blocked: false, reasonCodes: [] });
    assert.equal(hasKey(r.body, 'adReview'), false);
    assert.equal(r.raw.includes('"adReview"'), false);
    const system = String(env.llmInputs[0]?.system ?? '');
    assert.ok(system.includes('## Listing 事实核对模板'));
    assert.ok(system.includes('### 卖点硬规则'));
    assert.ok(system.includes('每条卖点必须绑定已确认属性'));
    assert.ok(system.includes('[依据: 2件, sourceText]'));
    assert.equal(system.includes('## 广告复盘模板'), false);

    const s = await call(env.server, 'POST', '/rewrite/stream', { ...body, requestId: 'req-e5b-r21-s' });
    const events = streamEvents(s.raw);
    const done = events.find((event) => event.type === 'done');
    assert.ok(done, `流式应有 done: ${s.raw.slice(0, 400)}`);
    assert.equal(done!.payload.listingFactCheck.candidateCheck.passed, true);
    assert.equal(done!.payload.listingFactCheck.candidateCheck.blocked, false);
    assert.equal(done!.payload.listingFactCheck.template, 'listing_fact_check');
    assert.equal(hasKey(done!.payload, 'adReview'), false);
    assert.equal(JSON.stringify(events).includes('"adReview"'), false);
    assert.ok(String(env.llmInputs[1]?.system ?? '').includes('## Listing 事实核对模板'));
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5b ㉒ 候选校验失败阻断：/rewrite 与 /rewrite/stream 不返回违规候选、不写 results/history、state 不变，流式 done 前失败', async () => {
  const body = refineBody(FULL_INPUT, {
    template: 'listing_fact_check',
    sessionId: 'sess-e5b-r22',
    requestId: 'req-e5b-r22',
  });
  const good = listingCandidateForBody(body);
  const bad = good.replace('- 件数 2 件 [依据: 2件, sourceText]', '- 件数 2 套 [依据: 2件, sourceText]');
  assert.notEqual(bad, good);
  const env = mountRoute({ llm: { complete: async () => ({ text: bad }) } });
  try {
    const stateBefore = await call(env.server, 'GET', '/state');
    const r = await call(env.server, 'POST', '/rewrite', body);
    assert.equal(r.body.ok, false, JSON.stringify(r.body).slice(0, 400));
    assert.equal(r.body.error, 'listing_fact_unsupported');
    assert.equal(hasKey(r.body, 'listingFactCheck'), false);
    assert.equal(hasKey(r.body, 'adReview'), false);
    assert.equal(r.body.text, undefined);
    assert.equal(r.raw.includes('2 套'), false, '不得把违规候选作为可接受改写返回');
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, '阻断失败不得写 results');
    const hist = await call(env.server, 'GET', '/history?sessionId=sess-e5b-r22');
    assert.equal(hist.body.items.length, 0);
    const stateAfter = await call(env.server, 'GET', '/state');
    assert.equal(JSON.stringify(stateAfter.body.lastRewrite ?? {}).includes('2 套'), false);
    assert.deepEqual(stateAfter.body.lastRewrite ?? null, stateBefore.body.lastRewrite ?? null);

    const s = await call(env.server, 'POST', '/rewrite/stream', { ...body, sessionId: 'sess-e5b-r22-s', requestId: 'req-e5b-r22-s' });
    const events = streamEvents(s.raw);
    assert.equal(events.some((event) => event.type === 'done'), false, '校验失败不得发 done');
    const err = events.find((event) => event.type === 'error');
    assert.ok(err, `流式失败必须有 error 事件: ${s.raw.slice(0, 300)}`);
    assert.equal(err!.message, 'listing_fact_unsupported');
    assert.equal(JSON.stringify(events).includes('"listingFactCheck"'), false);
    assert.equal(events.some((event) => event.type === 'done' && JSON.stringify(event).includes('2 套')), false);
    const streamHist = await call(env.server, 'GET', '/history?sessionId=sess-e5b-r22-s');
    assert.equal(streamHist.body.items.length, 0);
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, '流式失败不得写 results');
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5b ㉓ 伪造载荷（listingFactCheck/属性/单位/候选校验）被忽略，只从本次 combined 抽取', async () => {
  const fake = {
    listingFactCheck: {
      schemaVersion: 1,
      enabled: true,
      template: 'listing_fact_check',
      source: 'history',
      sourceFields: ['forged'],
      confirmed: [{ attribute: 'material', value: '金', unit: 'kg', quote: '伪造材质：金', sourceField: 'forged' }],
      unknown: [],
      forbiddenExpressions: [{ text: '伪造禁用词', reason: 'user_declared', source: 'input' }],
      candidateCheck: { passed: false, blocked: true, reasonCodes: ['forged'] },
    },
    confirmed: [{ attribute: 'color', value: '紫', unit: null, quote: '伪造颜色：紫', sourceField: 'forged' }],
    material: '银',
    forbiddenExpressions: [{ text: '伪造', reason: 'forged', source: 'input' }],
    candidateCheck: { passed: false, blocked: true, reasonCodes: ['forged'] },
    sourceFields: ['forged'],
  };
  const env = mountRoute({ llm: { complete: async () => ({ text: listingCandidateForBody(refineBody(FULL_INPUT)) }) } });
  try {
    const expectedConstraints = buildListingFactCheck({ text: FULL_INPUT });
    const c = await call(env.server, 'POST', '/constraints', { text: FULL_INPUT, template: 'listing_fact_check', ...fake });
    assert.equal(c.body.ok, true, JSON.stringify(c.body).slice(0, 300));
    assert.deepEqual(c.body.listingFactCheck, expectedConstraints, '伪造 listingFactCheck/属性/校验必须被忽略');
    assert.equal(c.raw.includes('伪造'), false);
    assert.equal(c.raw.includes('"material":"银"'), false);
    assert.deepEqual(c.body.listingFactCheck.sourceFields, ['text']);

    const body = refineBody(FULL_INPUT, { template: 'listing_fact_check', ...fake });
    const expectedRewrite = buildListingFactCheck({
      sourceText: body.sourceText,
      constraintText: body.constraintText,
      baseText: (body as any).baseText,
      text: body.text,
    });
    const r = await call(env.server, 'POST', '/rewrite', body);
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 500));
    assert.deepEqual(r.body.listingFactCheck.confirmed, expectedRewrite.confirmed);
    assert.deepEqual(r.body.listingFactCheck.unknown, expectedRewrite.unknown);
    assert.deepEqual(r.body.listingFactCheck.forbiddenExpressions, expectedRewrite.forbiddenExpressions);
    assert.deepEqual(r.body.listingFactCheck.sourceFields, expectedRewrite.sourceFields);
    assert.deepEqual(r.body.listingFactCheck.candidateCheck, { passed: true, blocked: false, reasonCodes: [] });
    assert.equal(r.raw.includes('伪造'), false);
    assert.equal(r.raw.includes('"material":"银"'), false);
  } finally {
    env.cleanup();
  }
});

test('E5b ㉔ trace/persistence 关闭：成功四端点仍带内存 listingFactCheck 仅不落盘；早退不生成/不返回', async () => {
  const body = refineBody(FULL_INPUT, { template: 'listing_fact_check' });
  const candidate = listingCandidateForBody(body);
  const traceEnv = mountRoute({ llm: { complete: async () => ({ text: candidate }) } });
  try {
    const sessionId = 'sess-e5b-trace';
    const traced = await call(traceEnv.server, 'POST', '/session/trace', { sessionId, trace: true });
    assert.equal(traced.body.ok, true);
    const c = await call(traceEnv.server, 'POST', '/constraints', { text: FULL_INPUT, template: 'listing_fact_check', sessionId });
    assert.equal(c.body.ok, true, JSON.stringify(c.body).slice(0, 300));
    assert.equal(c.body.listingFactCheck.source, 'current_request');
    assert.equal(c.body.persisted, false);
    assert.equal(c.body.persistError, 'trace');
    const p = await call(traceEnv.server, 'POST', '/preview', { text: FULL_INPUT, template: 'listing_fact_check', view: 'notice', sessionId });
    assert.equal(p.body.ok, true);
    assert.equal(p.body.listingFactCheck.source, 'current_request');
    assert.equal(p.body.persisted, false);
    assert.equal(p.body.persistError, 'trace');
    const traceBody = { ...body, sessionId, requestId: 'req-e5b-trace' };
    const r = await call(traceEnv.server, 'POST', '/rewrite', traceBody);
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 400));
    assert.equal(r.body.listingFactCheck.source, 'current_request');
    assert.equal(r.body.listingFactCheck.candidateCheck.passed, true);
    assert.equal(r.body.persisted, false);
    assert.equal(r.body.outcome.retention.reason, 'trace');
    const s = await call(traceEnv.server, 'POST', '/rewrite/stream', { ...traceBody, requestId: 'req-e5b-trace-s' });
    const done = streamEvents(s.raw).find((event) => event.type === 'done');
    assert.ok(done, `流式 trace 应有 done: ${s.raw.slice(0, 300)}`);
    assert.equal(done!.payload.listingFactCheck.source, 'current_request');
    assert.equal(done!.payload.listingFactCheck.candidateCheck.passed, true);
    assert.equal(done!.payload.persisted, false);
    assert.equal(done!.payload.outcome.retention.reason, 'trace');
    assert.equal(existsSync(join(traceEnv.dir, RESULTS_FILE)), false, 'trace 不得写 results');
    const hist = await call(traceEnv.server, 'GET', `/history?sessionId=${sessionId}`);
    assert.equal(hist.body.items.length, 0);
    const state = await call(traceEnv.server, 'GET', '/state');
    assert.equal(JSON.stringify(state.body).includes('listingFactCheck'), false, 'state/lastRewrite 不新增 listingFactCheck 持久化字段');
    assert.equal(traceEnv.fetchCalls(), 0);
  } finally {
    traceEnv.cleanup();
  }

  const noPersistEnv = mountRoute({
    profile: defaultProfile({ persistence: { enabled: false } }),
    llm: { complete: async () => ({ text: candidate }) },
  });
  try {
    const c = await call(noPersistEnv.server, 'POST', '/constraints', { text: FULL_INPUT, template: 'listing_fact_check', sessionId: 'sess-e5b-nopersist' });
    assert.equal(c.body.ok, true, JSON.stringify(c.body).slice(0, 300));
    assert.equal(c.body.listingFactCheck.source, 'current_request');
    assert.equal(c.body.persisted, false);
    assert.equal(c.body.persistError, 'persistence_disabled');
    const p = await call(noPersistEnv.server, 'POST', '/preview', { text: FULL_INPUT, template: 'listing_fact_check', view: 'notice', sessionId: 'sess-e5b-nopersist' });
    assert.equal(p.body.ok, true);
    assert.equal(p.body.listingFactCheck.source, 'current_request');
    assert.equal(p.body.persisted, false);
    const r = await call(noPersistEnv.server, 'POST', '/rewrite', {
      ...body,
      sessionId: 'sess-e5b-nopersist',
      requestId: 'req-e5b-nopersist',
    });
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 400));
    assert.equal(r.body.listingFactCheck.source, 'current_request');
    assert.equal(r.body.listingFactCheck.candidateCheck.passed, true);
    assert.equal(r.body.persisted, false);
    assert.equal(r.body.outcome.retention.reason, 'persistence_disabled');
    const s = await call(noPersistEnv.server, 'POST', '/rewrite/stream', {
      ...body,
      sessionId: 'sess-e5b-nopersist',
      requestId: 'req-e5b-nopersist-s',
    });
    const done = streamEvents(s.raw).find((event) => event.type === 'done');
    assert.ok(done);
    assert.equal(done!.payload.listingFactCheck.source, 'current_request');
    assert.equal(done!.payload.persisted, false);
    assert.equal(existsSync(join(noPersistEnv.dir, RESULTS_FILE)), false);
    const hist = await call(noPersistEnv.server, 'GET', '/history?sessionId=sess-e5b-nopersist');
    assert.equal(hist.body.items.length, 0);

    const secret = 'sk-e5bsensitive1234567890';
    const sensitive = await call(noPersistEnv.server, 'POST', '/constraints', { text: `件数：2件 ${secret}`, template: 'listing_fact_check' });
    assert.equal(sensitive.body.ok, false);
    assert.equal(hasKey(sensitive.body, 'listingFactCheck'), false);
    assert.equal(sensitive.raw.includes(secret), false);
    const sensitiveStream = await call(noPersistEnv.server, 'POST', '/rewrite/stream', {
      ...body,
      text: `补充 ${secret}`,
      sessionId: 'sess-e5b-sensitive',
      requestId: 'req-e5b-sensitive',
    });
    const sensitiveEvents = streamEvents(sensitiveStream.raw);
    assert.equal(sensitiveEvents.some((event) => event.type === 'done'), false);
    assert.ok(sensitiveEvents.some((event) => event.type === 'error'));
    assert.equal(JSON.stringify(sensitiveEvents).includes('"listingFactCheck"'), false);
    assert.equal(JSON.stringify(sensitiveEvents).includes(secret), false);

    const empty = await call(noPersistEnv.server, 'POST', '/constraints', { text: '', template: 'listing_fact_check' });
    assert.equal(empty.body.ok, false);
    assert.equal(hasKey(empty.body, 'listingFactCheck'), false);
    const tooLong = await call(noPersistEnv.server, 'POST', '/constraints', { text: '字'.repeat(100000), template: 'listing_fact_check' });
    assert.equal(tooLong.body.ok, false);
    assert.equal(hasKey(tooLong.body, 'listingFactCheck'), false);

    noPersistEnv.allow.value = false;
    const denied = await call(noPersistEnv.server, 'POST', '/constraints', { text: FULL_INPUT, template: 'listing_fact_check' });
    assert.equal(denied.body.ok, false);
    assert.equal(hasKey(denied.body, 'listingFactCheck'), false);
    const deniedStream = await call(noPersistEnv.server, 'POST', '/rewrite/stream', body);
    const deniedEvents = streamEvents(deniedStream.raw);
    assert.ok(deniedEvents.some((event) => event.type === 'error'));
    assert.equal(JSON.stringify(deniedEvents).includes('"listingFactCheck"'), false);
    assert.equal(existsSync(join(noPersistEnv.dir, RESULTS_FILE)), false);
    assert.equal(noPersistEnv.fetchCalls(), 0);
  } finally {
    noPersistEnv.cleanup();
  }
});

test('E5b ㉕ 客户端 toggle 默认 unchecked、可读标签/键盘可达/焦点可见；open/close 重置两项；不读写 localStorage', async () => {
  const h = createHarness({ snapshot: makeSnapshot({ draft: 'Listing 材质：棉 尺寸：10cm 颜色：红 禁用表达：最好' }) });
  assert.equal(h.storageWrites.length, 0);
  await openDrawer(h);
  const toggle = listingToggleOf(h);
  assert.ok(toggle, 'listing-fact-toggle checkbox 必须存在');
  assert.equal(toggle.type, 'input');
  assert.equal(toggle.props.type, 'checkbox');
  assert.equal(toggle.props.checked, false, '默认必须未勾选，不按关键词自动勾选');
  assert.equal(toggle.props.disabled === true, false);
  assert.equal(toggle.props.tabIndex === -1, false, '键盘可达');
  assert.ok(String(toggle.props['aria-label'] || '').includes('Listing 事实核对（试点）'));
  assert.ok(h.text(toggle.parent).includes('Listing 事实核对（试点）'), 'checkbox 应有可读标签');
  h.focus(toggle);
  focusIs(h, toggle, 'listing checkbox 应可获得焦点');
  assert.equal(h.storageWrites.length, 0, '打开面板不写 localStorage');
  assert.equal(h.fetchCalls.filter((c: any) => String(c.url).includes('localStorage')).length, 0);
  assert.ok(SOURCE.includes('.pe-listing-fact-toggle input:focus-visible'), 'checkbox 必须有可见焦点样式');

  const beforeFetch = h.fetchCalls.length;
  setToggleNode(toggle, h, true);
  assert.equal(listingToggleOf(h).props.checked, true);
  assert.equal(h.storageWrites.length, 0, '勾选不写 localStorage');
  assert.equal(h.fetchCalls.length, beforeFetch, '勾选不触发 fetch');
  // 另一项也打开后关闭重开，应重置两项
  setToggleNode(adReviewToggleOf(h), h, true);
  assert.equal(listingToggleOf(h).props.checked, false);
  assert.equal(adReviewToggleOf(h).props.checked, true);
  const closeBtn = h.byClass('pe-btn-icon')[1];
  assert.ok(closeBtn, 'close button should exist');
  h.click(closeBtn);
  await h.settle();
  assert.equal(h.byClass('pe-drawer').length, 0);
  await openDrawer(h);
  assert.equal(listingToggleOf(h).props.checked, false, '关闭重开必须重置 false');
  assert.equal(adReviewToggleOf(h).props.checked, false, '关闭重开 adReview 也必须重置 false');
  assert.ok((SOURCE.match(/setListingFactEnabled\(false\)/g) || []).length >= 4, '项目/会话切换、openPanel、close、history 均重置');
  assert.ok((SOURCE.match(/setAdReviewEnabled\(false\)/g) || []).length >= 4);
  assert.equal(h.storageWrites.length, 0);
});

test('E5b ㉖ 客户端互斥与 0 fetch：勾 listing 取消 adReview，勾 adReview 取消 listing；旧结果不篡改并提示重新生成', async () => {
  const h = createHarness({
    noticeListingFact: (req: any) => (req && req.template === 'listing_fact_check' ? sampleListingFact() : undefined),
  });
  await openAndGenerate(h);
  const beforeFetch = h.fetchCalls.length;
  const beforeDraftCalls = h.inputCalls.setDraft.length;
  const beforeSnapshot = { ...h.snapshot };
  const beforeText = h.text(h.bodyNode());
  assert.equal(h.byAttr('data-pe-listing-fact', 'true').length, 0);
  assert.equal(h.byAttr('data-pe-listing-fact-hint', 'true').length, 0);

  setToggleNode(listingToggleOf(h), h, true);
  assert.equal(h.fetchCalls.length, beforeFetch, '勾选 listing 必须 0 fetch');
  assert.equal(h.inputCalls.setDraft.length, beforeDraftCalls, '不改输入');
  assert.equal(h.inputCalls.send, 0);
  assert.equal(h.inputCalls.submit, 0);
  assert.deepEqual({ ...h.snapshot }, beforeSnapshot);
  assert.equal(h.text(h.bodyNode()).includes(beforeText.slice(0, 20)), true, '不改当前结果');
  const hint = h.byAttr('data-pe-listing-fact-hint', 'true')[0];
  assert.ok(hint, '旧结果按未选模板生成时必须提示重新生成');
  assert.ok(h.text(hint).includes('重新生成'));
  assert.equal(h.byAttr('data-pe-listing-fact', 'true').length, 0, '未重生成前不伪造 listingFactCheck 区域');
  assert.equal(listingToggleOf(h).props.checked, true);
  assert.equal(adReviewToggleOf(h).props.checked, false);

  await generateNotice(h);
  assert.ok(h.fetchCalls.length > beforeFetch, '重新生成才触发请求');
  assert.equal(h.byAttr('data-pe-listing-fact', 'true').length, 1, '重新生成后渲染 listing 三态区域');
  assert.equal(h.byAttr('data-pe-listing-fact-hint', 'true').length, 0, '重生成匹配后提示消失');
  const listingText = h.text(h.byAttr('data-pe-listing-fact', 'true')[0]);

  const fetchBeforeMutual = h.fetchCalls.length;
  setToggleNode(adReviewToggleOf(h), h, true);
  assert.equal(listingToggleOf(h).props.checked, false, '勾 adReview 必须自动取消 listing');
  assert.equal(adReviewToggleOf(h).props.checked, true);
  assert.equal(h.fetchCalls.length, fetchBeforeMutual, '切换互斥 0 fetch');
  assert.equal(h.text(h.byAttr('data-pe-listing-fact', 'true')[0]), listingText, '切换不得篡改旧结果');
  assert.ok(h.byAttr('data-pe-listing-fact-hint', 'true')[0], '旧 listing 结果与当前选择不一致时应提示重新生成');

  setToggleNode(listingToggleOf(h), h, true);
  assert.equal(adReviewToggleOf(h).props.checked, false, '勾 listing 必须自动取消 adReview');
  assert.equal(listingToggleOf(h).props.checked, true);
  setToggleNode(listingToggleOf(h), h, false);
  assert.equal(listingToggleOf(h).props.checked, false);
  assert.equal(adReviewToggleOf(h).props.checked, false, '两者可都取消');
  assert.equal(h.byAttr('data-pe-listing-fact', 'true').length, 1, '取消选择不得删除旧结果');
  assert.equal(h.text(h.byAttr('data-pe-listing-fact', 'true')[0]), listingText);
});

test('E5b ㉗ 四请求构造点：未选省略 template，listing 仅发 listing_fact_check，adReview 仅发 ad_review；E5a 属性/源码约束不回归', async () => {
  const h = createHarness({
    noticeListingFact: (req: any) => (req && req.template === 'listing_fact_check' ? sampleListingFact() : undefined),
    rewriteListingFact: (body: any) => (body && body.template === 'listing_fact_check' ? sampleListingFact() : undefined),
  });
  await openDrawer(h);
  setToggleNode(listingToggleOf(h), h, true);
  const beforeListing = h.fetchCalls.length;
  await generateNotice(h);
  const constraintsListing = parseFetchBody(h.fetchCalls, (u) => u.includes('/prompt-enhancer/constraints'), beforeListing);
  assert.deepEqual(constraintsListing.template, 'listing_fact_check');
  assert.equal(hasKey(constraintsListing, 'adReview'), false);
  const beforeListingRw = h.fetchCalls.length;
  await generateFull(h);
  const rewriteListing = parseFetchBody(h.fetchCalls, (u) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(u), beforeListingRw);
  assert.deepEqual(rewriteListing.template, 'listing_fact_check');
  assert.equal(h.byAttr('data-pe-listing-fact', 'true').length, 1);

  setToggleNode(adReviewToggleOf(h), h, true);
  await switchTab(h, '追加约束');
  const beforeAd = h.fetchCalls.length;
  await generateNotice(h);
  const constraintsAd = parseFetchBody(h.fetchCalls, (u) => u.includes('/prompt-enhancer/constraints'), beforeAd);
  assert.deepEqual(constraintsAd.template, 'ad_review');
  assert.equal(hasKey(constraintsAd, 'listingFactCheck'), false);
  const beforeAdRw = h.fetchCalls.length;
  await generateFull(h);
  const rewriteAd = parseFetchBody(h.fetchCalls, (u) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(u), beforeAdRw);
  assert.deepEqual(rewriteAd.template, 'ad_review');

  setToggleNode(adReviewToggleOf(h), h, false);
  await switchTab(h, '追加约束');
  const beforeOff = h.fetchCalls.length;
  await generateNotice(h);
  const constraintsOff = parseFetchBody(h.fetchCalls, (u) => u.includes('/prompt-enhancer/constraints'), beforeOff);
  assert.equal(hasKey(constraintsOff, 'template'), false, '未选省略 template');
  const beforeOffRw = h.fetchCalls.length;
  await generateFull(h);
  const rewriteOff = parseFetchBody(h.fetchCalls, (u) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(u), beforeOffRw);
  assert.equal(hasKey(rewriteOff, 'template'), false);

  for (const needle of [
    "...(adReviewEnabled ? { template: 'ad_review' } : {})",
    "...(listingFactEnabled ? { template: 'listing_fact_check' } : {})",
    "body: JSON.stringify({ text: value, sessionId: WINDOW_SESSION_ID })",
    'runStreamRewrite(controller, requestBody, operationState)',
    '.pe-ad-review-toggle input:focus-visible',
  ]) {
    assert.ok(SOURCE.includes(needle), `客户端源码缺少既有/新增契约：${needle}`);
  }
  assert.equal((SOURCE.match(/\.\.\.\(adReviewEnabled \? \{ template: 'ad_review' \} : \{\}\)/g) || []).length >= 2, true);
  assert.equal((SOURCE.match(/\.\.\.\(listingFactEnabled \? \{ template: 'listing_fact_check' \} : \{\}\)/g) || []).length >= 2, true, 'preview 与 rewrite 同源展开');
  assert.ok(SOURCE.includes("template: 'listing_fact_check' }"), 'constraints 勾选分支带 listing template');
  assert.ok(SOURCE.includes("body: JSON.stringify({ text: value, sessionId: WINDOW_SESSION_ID, template: 'listing_fact_check' })"));
  assert.ok(SOURCE.includes("'data-pe-action': 'listing-fact-toggle'"));
  assert.ok(SOURCE.includes("'data-pe-action': 'ad-review-toggle'"));
  assert.equal(h.storageWrites.some((key: string) => /listingFact|listing_fact|adReview|ad_review|template/i.test(key)), false);
});

test('E5b ㉘ 客户端渲染 data-pe-listing-fact 三态区：confirmed 值+单位+quote+sourceField，unknown 缺口/禁用逐条，无键不渲染', async () => {
  const h = createHarness({
    noticeListingFact: (req: any) => (req && req.template === 'listing_fact_check' ? sampleListingFact() : undefined),
  });
  await openDrawer(h);
  setToggleNode(listingToggleOf(h), h, true);
  await generateNotice(h);
  const card = h.byAttr('data-pe-listing-fact', 'true')[0];
  assert.ok(card, '含 listingFactCheck 时必须渲染 data-pe-listing-fact 区域');
  const cardText = h.text(card);
  assert.ok(cardText.includes('已确认属性'));
  assert.ok(cardText.includes('未知属性'));
  assert.ok(cardText.includes('禁用表达'));
  assert.ok(cardText.includes('卖点追溯'));
  assert.ok(cardText.includes('2 件'));
  assert.ok(cardText.includes('2件'));
  assert.ok(cardText.includes('text'));
  const confirmedItems = h.byAttr('data-pe-listing-fact-item', 'confirmed');
  assert.equal(confirmedItems.length, 1);
  assert.equal(confirmedItems[0].props['data-pe-listing-fact-attribute'], 'quantity');
  const confirmedText = h.text(confirmedItems[0]);
  assert.ok(confirmedText.includes('2 件') && confirmedText.includes('2件') && confirmedText.includes('text'));

  const unknownItems = h.byAttr('data-pe-listing-fact-item', 'unknown');
  assert.equal(unknownItems.length, 3);
  const unknowns = unknownItems.map((n: any) => ({ attr: n.props['data-pe-listing-fact-attribute'], reason: n.props['data-pe-listing-fact-reason'], text: h.text(n) }));
  assert.deepEqual(unknowns.map((u: any) => `${u.attr}:${u.reason}`), ['dimensions:ambiguous_unit', 'material:missing', 'color:conflict']);
  for (const u of unknowns) {
    assert.ok(u.text.trim().length > 0, 'unknown 不得空白');
    assert.ok(u.text.includes('：'), 'unknown 显示属性名与原因');
  }
  assert.equal(unknowns.some((u: any) => u.text.includes('歧义')), true);
  assert.equal(unknowns.some((u: any) => u.text.includes('缺失')), true);
  assert.equal(unknowns.some((u: any) => u.text.includes('冲突')), true);
  assert.equal(cardText.includes('默认单位'), false);

  const forbiddenItems = h.byAttr('data-pe-listing-fact-item', 'forbidden');
  assert.equal(forbiddenItems.length, 2);
  const forbiddenSources = forbiddenItems.map((n: any) => n.props['data-pe-listing-fact-forbidden-source']);
  assert.deepEqual(forbiddenSources, ['input', 'policy_rule']);
  assert.ok(h.text(forbiddenItems[0]).includes('最好') && h.text(forbiddenItems[1]).includes('best seller'));
  const traceItems = h.byAttr('data-pe-listing-fact-item', 'trace');
  assert.equal(traceItems.length, 1);
  assert.ok(h.text(traceItems[0]).includes('[依据: 2件, text]'));

  const plain = createHarness();
  await openAndGenerate(plain);
  assert.equal(plain.byAttr('data-pe-listing-fact', 'true').length, 0, '无 listingFactCheck 不渲染该区域');
  assert.equal(plain.text(plain.bodyNode()).includes('已确认属性'), false);
  assert.ok(listingToggleOf(plain), '普通用户仍可见 checkbox 但默认不启用');
});

test('E5b ㉙ 客户端键盘/焦点/窄视口/live 不破坏；流式阻断清空违规片段', async () => {
  const h = createHarness({
    noticeListingFact: (req: any) => (req && req.template === 'listing_fact_check' ? sampleListingFact() : undefined),
  });
  await openDrawer(h);
  const toggle = listingToggleOf(h);
  assert.ok(toggle);
  h.focus(toggle);
  focusIs(h, toggle, 'checkbox 应获得焦点');
  const keyEvent = h.dispatchKey(toggle, ' ', {});
  assert.equal(keyEvent.defaultPrevented, false, '原生 checkbox 不拦截空格键');
  focusIs(h, toggle, '键盘操作不丢焦点');
  assert.ok(SOURCE.includes('.pe-listing-fact-toggle input:focus-visible'));
  assert.ok(/\.pe-listing-fact-card\s*\{[^}]*min-width:\s*0/.test(SOURCE), 'listing 卡片窄视口不溢出');
  assert.ok(/\.pe-listing-fact-toggle\s*\{[^}]*overflow-wrap:\s*anywhere/.test(SOURCE), 'listing 切换标签可换行');
  assert.ok(/\.pe-listing-fact-val\s*\{[^}]*overflow-wrap:\s*anywhere/.test(SOURCE), 'listing 值区窄视口可换行');

  await generateNotice(h);
  const liveBefore = h.liveText();
  assert.ok(h.liveNode(), '既有 live 区域必须仍在');
  setToggleNode(toggle, h, true);
  assert.ok(h.byAttr('data-pe-listing-fact-hint', 'true')[0], '切换后提示存在');
  assert.equal(h.liveText().includes('重新生成'), false, '切换提示不得进入 live token 播报');
  assert.equal(h.liveText(), liveBefore, '切换选择不触发 live 播报');
  focusIs(h, toggle, '勾选后焦点保持');

  h.window.innerWidth = 375;
  h.dispatchWindow('resize');
  await generateNotice(h);
  assert.ok(listingToggleOf(h), '窄视口下 checkbox 仍存在');
  assert.ok(h.byAttr('data-pe-listing-fact', 'true')[0], '窄视口下 listing 区域仍渲染');
  assert.equal(h.text(h.bodyNode()).includes('重新生成后生效'), false, '重生成匹配后提示消失');
  assert.ok(h.liveNode(), '既有 live 区域未被破坏');

  assert.ok(/setStreamCancel\(null\);\s*setStreamText\(''\);\s*streamTextRef\.current = '';\s*setRewriteError\(message\)/.test(SOURCE));
  assert.ok(SOURCE.includes('announceLive(\'generate-failed\', t(\'liveGenerateFailed\'))'));
  assert.equal(SOURCE.includes("setStreamText('1200 USD')"), false);
});

test('E5b ㉚ 纯函数确定性与 0 真实模型/0 真实外连/0 真实等待', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('E5b 禁止真实外连');
  }) as unknown as typeof fetch;
  try {
    const text = '件数：２件\n尺寸：10×20×5cm\n材质：100%棉\n颜色：红/黑\n禁用词：最好/最好';
    const a = buildListingFactCheck({ text });
    const b = buildListingFactCheck({ text });
    assert.deepEqual(a, b, '同输入同输出');
    assert.equal(renderListingFactCheckTemplate(a, 'zh'), renderListingFactCheckTemplate(b, 'zh'));
    assert.equal(renderListingFactCheckTemplate(a, 'en'), renderListingFactCheckTemplate(b, 'en'));
    assert.deepEqual(a.confirmed.map((c) => c.attribute), ['quantity', 'dimensions', 'dimensions', 'dimensions', 'material', 'color']);
    assert.equal(confirmedFor(a, 'quantity')[0].quote, '２件', '全角原文 quote 保留');
    const inputForbidden = a.forbiddenExpressions.filter((f) => f.source === 'input');
    assert.deepEqual(inputForbidden.map((f) => f.text), ['最好'], '输入禁用词规范化去重，稳定顺序');
    assert.equal(new Set(a.forbiddenExpressions.map((f) => `${f.source}:${f.text}`)).size >= inputForbidden.length + 10, true);
    assert.equal(validateListingFactCandidate(buildListingCandidate(a), a, text).passed, true);
    assert.equal(parseListingFactTemplate(undefined).ok, true);
    assert.equal(parseListingFactTemplate(null).ok, true);
    assert.equal(parseListingFactTemplate('listing_fact_check').ok, true);
    assert.equal(parseListingFactTemplate('listing_fact_check ').ok, false);
    assert.equal(fetchCalls, 0);
    const body = refineBody(FULL_INPUT, { template: 'listing_fact_check', sessionId: 'sess-e5b-r30', requestId: 'req-e5b-r30' });
    const env = mountRoute({ llm: { complete: async () => ({ text: listingCandidateForBody(body) }) } });
    try {
      const r = await call(env.server, 'POST', '/rewrite', body);
      assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 400));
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
