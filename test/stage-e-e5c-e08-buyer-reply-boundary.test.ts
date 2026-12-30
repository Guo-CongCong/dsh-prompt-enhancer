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
import {
  BUYER_REPLY_BOUNDARY_TEMPLATE,
  BUYER_REPLY_TEMPLATE_END,
  BUYER_REPLY_TEMPLATE_START,
  buildBuyerReplyBoundary,
  collectAdReviewInput as buyerCollectAdReviewInput,
  collectBuyerReplyInput,
  countBuyerReplyBoundaryLength,
  parseBuyerReplyTemplate,
  renderBuyerReplyBoundaryTemplate,
  validateBuyerReplyCandidate,
  withBuyerReplyCandidateCheck,
  type BuyerReplyBoundary,
} from '../src/core/buyer-reply-boundary.js';
import { measureDeliverableLength } from '../src/core/preprocess.js';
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
const BUYER_INPUT = [
  '收件人：买家',
  '订单号：A12345',
  '金额：100元',
  '物流状态：已签收',
  '数量：2件',
  '允许方案：退款/补发',
  '禁止承诺：全额退款/到货日期',
  '目标语言：中文',
  '200字以内',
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
      const noticeBuyer =
        typeof options.noticeBuyerReply === 'function'
          ? options.noticeBuyerReply(reqBody)
          : options.noticeBuyerReply;
      if (noticeBuyer) payload = { ...payload, buyerReplyBoundary: noticeBuyer };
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
        intent: 'writing',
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
        ...(() => {
          const buyer =
            typeof options.rewriteBuyerReply === 'function'
              ? options.rewriteBuyerReply(body)
              : options.rewriteBuyerReply;
          return buyer ? { buyerReplyBoundary: buyer } : {};
        })(),
      };
      if (typeof options.rewriteBlocked === 'function' ? options.rewriteBlocked(body) : options.rewriteBlocked) {
        payload = { ok: false, error: 'buyer_reply_unsupported' };
      }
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

function buyerToggleOf(h: any) {
  return h.byAttr('data-pe-action', 'buyer-reply-toggle')[0] || null;
}

function sampleBuyerBoundary(overrides: Record<string, any> = {}): BuyerReplyBoundary {
  return {
    schemaVersion: 1,
    enabled: true,
    template: 'buyer_reply_boundary',
    source: 'current_request',
    sourceFields: ['text'],
    recipient: { value: '买家', quote: '收件人：买家', sourceField: 'text' },
    facts: [
      { text: '订单号：A12345', quote: '订单号：A12345', sourceField: 'text' },
      { text: '金额：100元', quote: '金额：100元', sourceField: 'text' },
    ],
    allowedOptions: [
      { text: '退款', quote: '允许方案：退款/补发', sourceField: 'text', semantics: 'discussable_unexecuted' },
      { text: '补发', quote: '允许方案：退款/补发', sourceField: 'text', semantics: 'discussable_unexecuted' },
    ],
    forbiddenPromises: [
      { text: '全额退款', quote: '禁止承诺：全额退款/到货日期', sourceField: 'text' },
      { text: '到货日期', quote: '禁止承诺：全额退款/到货日期', sourceField: 'text' },
    ],
    language: { value: '中文', quote: '目标语言：中文', sourceField: 'text' },
    wordLimit: { value: 200, unit: 'hanzi', raw: '200字以内', quote: '200字以内', sourceField: 'text' },
    completedFacts: [],
    gaps: [],
    candidateCheck: { passed: true, blocked: false, reasonCodes: [] },
    ...overrides,
  } as BuyerReplyBoundary;
}

function buyerCandidate(
  opts: {
    recipientLine?: string;
    factsLine?: string;
    allowedLine?: string;
    forbiddenLine?: string;
    languageLine?: string;
    wordLine?: string;
    extra?: string;
  } = {},
): string {
  const lines = [
    '### 收件对象',
    opts.recipientLine ?? '买家',
    '### 事实',
    opts.factsLine ?? '订单号：A12345；金额：100元',
    '### 允许方案',
    opts.allowedLine ?? '- 可讨论退款或补发，需您确认后',
    '### 禁承诺',
    opts.forbiddenLine ?? '- 无法承诺全额退款，不能保证到货日期',
    '### 目标语言',
    opts.languageLine ?? '中文',
    '### 长度上限',
    opts.wordLine ?? '200字以内',
  ];
  if (opts.extra) lines.push(opts.extra);
  return lines.join('\n');
}

const CHINESE_CANDIDATE = buyerCandidate();
const COMPACT_CHINESE_CANDIDATE = buyerCandidate({ factsLine: '订单号：A12345' });
const ENGLISH_CANDIDATE = [
  '### Recipient',
  'Buyer',
  '### Facts',
  'Order ID: A12345',
  'Amount: 100 USD',
  '### Allowed options',
  '- We can discuss a refund or reshipment, subject to confirmation.',
  '### Forbidden promises',
  '- We cannot promise a full refund and cannot guarantee a delivery date.',
  '### Target language',
  'English',
  '### Length limit',
  '120 words max',
].join('\n');

function sampleEnglishBoundary(overrides: Record<string, any> = {}): BuyerReplyBoundary {
  return sampleBuyerBoundary({
    recipient: { value: 'buyer', quote: 'recipient: buyer', sourceField: 'text' },
    facts: [
      { text: 'Order ID: A12345', quote: 'Order ID: A12345', sourceField: 'text' },
      { text: 'Amount: 100 USD', quote: 'Amount: 100 USD', sourceField: 'text' },
    ],
    allowedOptions: [
      {
        text: 'refund',
        quote: 'Allowed options: refund or reshipment',
        sourceField: 'text',
        semantics: 'discussable_unexecuted',
      },
      {
        text: 'reshipment',
        quote: 'Allowed options: refund or reshipment',
        sourceField: 'text',
        semantics: 'discussable_unexecuted',
      },
    ],
    forbiddenPromises: [
      { text: 'full refund', quote: 'Do not promise full refund or delivery date', sourceField: 'text' },
      { text: 'delivery date', quote: 'Do not promise full refund or delivery date', sourceField: 'text' },
    ],
    language: { value: 'English', quote: 'reply in English', sourceField: 'text' },
    wordLimit: { value: 120, unit: 'word', raw: '120 words max', quote: '120 words max', sourceField: 'text' },
    ...overrides,
  });
}

function buyerRawBody(text = BUYER_INPUT, extra: Record<string, unknown> = {}) {
  return {
    stage: 'raw',
    text,
    tier: 'standard',
    sessionId: 'sess-e5c-raw',
    requestId: 'req-e5c-raw',
    projectId: PROJECT_A,
    template: 'buyer_reply_boundary',
    ...extra,
  };
}

test('E5c ① 未带 template：四端点无 buyerReplyBoundary/adReview/listingFactCheck 任一键，约束/rewrite 输出同基线', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: BUYER_INPUT }) } });
  try {
    const res = await call(env.server, 'POST', '/constraints', { text: BUYER_INPUT, sessionId: 'sess-e5c-r1' });
    assert.equal(res.body.ok, true, JSON.stringify(res.body).slice(0, 300));
    for (const key of ['buyerReplyBoundary', 'adReview', 'listingFactCheck']) {
      assert.equal(hasKey(res.body, key), false, `${key} must be absent`);
      assert.equal(res.raw.includes(`"${key}"`), false);
    }
    const baseline = buildConstraintPack(BUYER_INPUT, env.config)!;
    assert.equal(res.body.constraintText, baseline.constraintText);
    assert.equal(res.body.noticeText, baseline.noticeText);
    assert.equal(res.body.composedText, baseline.composedText);
    assert.equal(res.body.constraintText.includes(BUYER_REPLY_TEMPLATE_START), false);

    const preview = await call(env.server, 'POST', '/preview', { text: BUYER_INPUT, view: 'notice' });
    assert.equal(preview.body.ok, true);
    for (const key of ['buyerReplyBoundary', 'adReview', 'listingFactCheck']) {
      assert.equal(hasKey(preview.body, key), false);
      assert.equal(preview.raw.includes(`"${key}"`), false);
    }

    const body = refineBody(BUYER_INPUT, { sessionId: 'sess-e5c-r1-rw', requestId: 'req-e5c-r1-rw' });
    const rewrite = await call(env.server, 'POST', '/rewrite', body);
    assert.equal(rewrite.body.ok, true, JSON.stringify(rewrite.body).slice(0, 300));
    for (const key of ['buyerReplyBoundary', 'adReview', 'listingFactCheck']) {
      assert.equal(hasKey(rewrite.body, key), false);
      assert.equal(rewrite.raw.includes(`"${key}"`), false);
    }
    const systemPlain = String(env.llmInputs[0]?.system ?? '');
    assert.equal(systemPlain.includes(BUYER_REPLY_TEMPLATE_START), false);
    assert.equal(rewrite.body.text, BUYER_INPUT);

    const stream = await call(env.server, 'POST', '/rewrite/stream', {
      ...body,
      sessionId: 'sess-e5c-r1-stream',
      requestId: 'req-e5c-r1-stream',
    });
    const events = streamEvents(stream.raw);
    const done = events.find((event) => event.type === 'done');
    assert.ok(done, `流式必须有 done: ${stream.raw.slice(0, 300)}`);
    for (const key of ['buyerReplyBoundary', 'adReview', 'listingFactCheck']) {
      assert.equal(hasKey(done!.payload, key), false);
      assert.equal(JSON.stringify(events).includes(`"${key}"`), false);
    }
    assert.equal(String(env.llmInputs[1]?.system ?? ''), systemPlain);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5c ② template=buyer_reply_boundary：/constraints 与 /preview 附完整六类边界模板与 buyerReplyBoundary，source=current_request，无其他模板键', async () => {
  const env = mountRoute();
  try {
    const c = await call(env.server, 'POST', '/constraints', { text: BUYER_INPUT, template: 'buyer_reply_boundary' });
    assert.equal(c.body.ok, true, JSON.stringify(c.body).slice(0, 400));
    assert.equal(hasKey(c.body, 'adReview'), false);
    assert.equal(hasKey(c.body, 'listingFactCheck'), false);
    assert.equal(c.raw.includes('"adReview"'), false);
    assert.equal(c.raw.includes('"listingFactCheck"'), false);
    assert.ok(c.body.constraintText.includes(BUYER_REPLY_TEMPLATE_START));
    assert.ok(c.body.constraintText.includes(BUYER_REPLY_TEMPLATE_END));
    for (const heading of ['### 收件对象', '### 事实', '### 允许方案', '### 禁承诺', '### 目标语言', '### 长度上限', '### 数据缺口']) {
      assert.ok(c.body.constraintText.includes(heading), `模板缺少 ${heading}`);
    }
    assert.equal(c.body.constraintText.includes('## 广告复盘模板'), false);
    assert.equal(c.body.constraintText.includes('## Listing 事实核对模板'), false);
    assert.equal(c.body.constraintText.includes('[Original task]') || c.body.constraintText.includes('【原任务】'), false);
    const boundary = c.body.buyerReplyBoundary;
    assert.ok(boundary, 'constraints 必须附 buyerReplyBoundary');
    assert.equal(boundary.schemaVersion, 1);
    assert.equal(boundary.enabled, true);
    assert.equal(boundary.template, 'buyer_reply_boundary');
    assert.equal(boundary.source, 'current_request');
    assert.deepEqual(boundary.sourceFields, ['text']);
    assert.deepEqual(boundary.recipient, { value: '买家', quote: '收件人：买家', sourceField: 'text' });
    assert.deepEqual(
      boundary.facts.map((f: any) => f.quote),
      ['订单号：A12345', '金额：100元', '物流状态：已签收', '数量：2件'],
    );
    for (const fact of boundary.facts) {
      assert.equal(fact.sourceField, 'text');
      assert.ok(BUYER_INPUT.includes(fact.quote));
    }
    assert.deepEqual(
      boundary.allowedOptions.map((o: any) => o.text),
      ['退款', '补发'],
    );
    for (const o of boundary.allowedOptions) {
      assert.equal(o.semantics, 'discussable_unexecuted');
      assert.equal(o.sourceField, 'text');
      assert.ok(BUYER_INPUT.includes(o.quote));
    }
    assert.deepEqual(
      boundary.forbiddenPromises.map((f: any) => f.text),
      ['全额退款', '到货日期'],
    );
    assert.deepEqual(boundary.language, { value: '中文', quote: '目标语言：中文', sourceField: 'text' });
    assert.deepEqual(boundary.wordLimit, {
      value: 200,
      unit: 'hanzi',
      raw: '200字以内',
      quote: '200字以内',
      sourceField: 'text',
    });
    assert.equal(Array.isArray(boundary.completedFacts), true);
    assert.deepEqual(boundary.gaps, []);
    assert.deepEqual(boundary.candidateCheck, { passed: true, blocked: false, reasonCodes: [] });

    const p = await call(env.server, 'POST', '/preview', { text: BUYER_INPUT, template: 'buyer_reply_boundary', view: 'notice' });
    assert.equal(p.body.ok, true, JSON.stringify(p.body).slice(0, 300));
    assert.equal(hasKey(p.body, 'adReview'), false);
    assert.equal(hasKey(p.body, 'listingFactCheck'), false);
    assert.equal(p.raw.includes('"adReview"'), false);
    assert.equal(p.raw.includes('"listingFactCheck"'), false);
    assert.deepEqual(p.body.buyerReplyBoundary, boundary);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5c ③ template=ad_review/listing_fact_check：E5a/E5b 行为不变、无 buyerReplyBoundary、互不串；parse 仅认各自值', async () => {
  const adInput = '广告复盘\n站点：美国站\n周期：2026-11-01~2026-11-30\n币种：USD\n活动层级：广告组\n库存标记：有货\n建议权限：只分析不建议\n预算 1000 USD，ACOS 阈值 25%';
  const env = mountRoute();
  try {
    const ad = await call(env.server, 'POST', '/constraints', { text: adInput, template: 'ad_review' });
    assert.equal(ad.body.ok, true, JSON.stringify(ad.body).slice(0, 300));
    assert.equal(ad.body.adReview.source, 'current_request');
    assert.equal(ad.body.adReview.fields.site.value, '美国站');
    assert.equal(hasKey(ad.body, 'listingFactCheck'), false);
    assert.equal(hasKey(ad.body, 'buyerReplyBoundary'), false);
    assert.equal(ad.raw.includes('"listingFactCheck"'), false);
    assert.equal(ad.raw.includes('"buyerReplyBoundary"'), false);
    assert.ok(ad.body.constraintText.includes('广告复盘模板'));
    assert.equal(ad.body.constraintText.includes(BUYER_REPLY_TEMPLATE_START), false);
    const adP = await call(env.server, 'POST', '/preview', { text: adInput, template: 'ad_review', view: 'notice' });
    assert.equal(adP.body.ok, true);
    assert.equal(hasKey(adP.body, 'buyerReplyBoundary'), false);
    assert.equal(hasKey(adP.body, 'adReview'), true);

    const listing = await call(env.server, 'POST', '/constraints', { text: FULL_INPUT, template: 'listing_fact_check' });
    assert.equal(listing.body.ok, true, JSON.stringify(listing.body).slice(0, 300));
    assert.equal(listing.body.listingFactCheck.source, 'current_request');
    assert.equal(listing.body.listingFactCheck.confirmed.some((x: any) => x.attribute === 'quantity' && x.value === '2'), true);
    assert.equal(hasKey(listing.body, 'adReview'), false);
    assert.equal(hasKey(listing.body, 'buyerReplyBoundary'), false);
    assert.equal(listing.raw.includes('"adReview"'), false);
    assert.equal(listing.raw.includes('"buyerReplyBoundary"'), false);
    assert.ok(listing.body.constraintText.includes('Listing 事实核对模板'));
    assert.equal(listing.body.constraintText.includes(BUYER_REPLY_TEMPLATE_START), false);
    const listingP = await call(env.server, 'POST', '/preview', { text: FULL_INPUT, template: 'listing_fact_check', view: 'notice' });
    assert.equal(listingP.body.ok, true);
    assert.equal(hasKey(listingP.body, 'buyerReplyBoundary'), false);
    assert.equal(hasKey(listingP.body, 'listingFactCheck'), true);

    assert.equal(parseAdReviewTemplate('ad_review').ok, true);
    assert.equal(parseAdReviewTemplate('listing_fact_check').ok, false);
    assert.equal(parseAdReviewTemplate('buyer_reply_boundary').ok, false);
    assert.equal(parseListingFactTemplate('listing_fact_check').ok, true);
    assert.equal(parseListingFactTemplate('ad_review').ok, false);
    assert.equal(parseListingFactTemplate('buyer_reply_boundary').ok, false);
    assert.deepEqual(parseBuyerReplyTemplate('buyer_reply_boundary'), { ok: true, template: 'buyer_reply_boundary' });
    assert.equal(parseBuyerReplyTemplate('ad_review').ok, false);
    assert.equal(parseBuyerReplyTemplate('listing_fact_check').ok, false);
    assert.equal(parseBuyerReplyTemplate('BUYER_REPLY_BOUNDARY').ok, false);
    assert.deepEqual(parseBuyerReplyTemplate(undefined), { ok: true });
    assert.deepEqual(parseBuyerReplyTemplate(null), { ok: true });
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5c ④ 非法 template 四端点 400 invalid_template 无副作用；null/缺省不启用', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: '不应调用' }) } });
  try {
    const stateBefore = await call(env.server, 'GET', '/state');
    const expected = { ok: false, code: 'invalid_template', error: 'invalid_template', field: 'template' };
    const paths = ['/constraints', '/preview', '/rewrite', '/rewrite/stream'];
    const badValues: unknown[] = [
      'BUYER_REPLY_BOUNDARY',
      'buyer-reply-boundary',
      'Buyer_Reply_Boundary',
      'AD_REVIEW',
      'LISTING_FACT_CHECK',
      'ad-review',
      'listing-fact-check',
      '',
      123,
      true,
      false,
      {},
      [],
    ];
    for (const path of paths) {
      for (const template of badValues.slice(0, path === '/constraints' ? badValues.length : 5)) {
        const payload =
          path === '/rewrite' || path === '/rewrite/stream'
            ? { ...refineBody(BUYER_INPUT), template, sessionId: 'sess-e5c-bad' }
            : { text: BUYER_INPUT, template, sessionId: 'sess-e5c-bad' };
        const res = await call(env.server, 'POST', path, payload);
        assert.equal(res.status, 400, `${path} invalid template 必须 400: ${String(template)}`);
        assert.deepEqual(res.body, expected, `${path} 错误体必须固定`);
      }
    }
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
    const hist = await call(env.server, 'GET', '/history?sessionId=sess-e5c-bad');
    assert.equal(hist.body.items.length, 0);
    const stateAfter = await call(env.server, 'GET', '/state');
    assert.deepEqual(stateAfter.body.lastRewrite ?? null, stateBefore.body.lastRewrite ?? null);
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);

    for (const template of [null, undefined]) {
      for (const path of ['/constraints', '/preview']) {
        const res = await call(env.server, 'POST', path, {
          text: BUYER_INPUT,
          ...(template === undefined ? {} : { template }),
        });
        assert.equal(res.body.ok, true, `${path} ${String(template)} 不应启用`);
        for (const key of ['buyerReplyBoundary', 'adReview', 'listingFactCheck']) {
          assert.equal(hasKey(res.body, key), false);
        }
      }
      const body = buyerRawBody(BUYER_INPUT, {
        template,
        sessionId: 'sess-e5c-null',
        requestId: 'req-e5c-null',
      });
      const r = await call(env.server, 'POST', '/rewrite', body);
      assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 300));
      for (const key of ['buyerReplyBoundary', 'adReview', 'listingFactCheck']) {
        assert.equal(hasKey(r.body, key), false);
      }
      const s = await call(env.server, 'POST', '/rewrite/stream', { ...body, requestId: 'req-e5c-null-s' });
      const events = streamEvents(s.raw);
      const done = events.find((event) => event.type === 'done');
      assert.ok(done, `null/undefined 流式仍应正常 done: ${s.raw.slice(0, 300)}`);
      for (const key of ['buyerReplyBoundary', 'adReview', 'listingFactCheck']) {
        assert.equal(hasKey(done!.payload, key), false);
      }
    }
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5c ⑤ 关键词含买家回复/退款/补发/禁承诺/词数但未主动选择：不启用、无键、输出同基线', async () => {
  const text = '买家回复：收件人：买家；订单号：A12345；允许方案：退款/补发；禁承诺：全额退款；目标语言：中文；200字以内';
  const env = mountRoute({ llm: { complete: async () => ({ text }) } });
  try {
    const c = await call(env.server, 'POST', '/constraints', { text });
    assert.equal(c.body.ok, true);
    for (const key of ['buyerReplyBoundary', 'adReview', 'listingFactCheck']) {
      assert.equal(hasKey(c.body, key), false);
      assert.equal(c.raw.includes(`"${key}"`), false);
    }
    assert.equal(c.body.constraintText, buildConstraintPack(text, env.config)!.constraintText);
    assert.equal(c.body.constraintText.includes(BUYER_REPLY_TEMPLATE_START), false);
    const p = await call(env.server, 'POST', '/preview', { text, view: 'notice' });
    assert.equal(p.body.ok, true);
    assert.equal(hasKey(p.body, 'buyerReplyBoundary'), false);
    const r = await call(env.server, 'POST', '/rewrite', refineBody(text, { sessionId: 'sess-e5c-kw', requestId: 'req-e5c-kw' }));
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 300));
    assert.equal(hasKey(r.body, 'buyerReplyBoundary'), false);
    assert.equal(String(env.llmInputs[0]?.system ?? '').includes(BUYER_REPLY_TEMPLATE_START), false);
    const s = await call(env.server, 'POST', '/rewrite/stream', {
      ...refineBody(text, { sessionId: 'sess-e5c-kw-s', requestId: 'req-e5c-kw-s' }),
    });
    const done = streamEvents(s.raw).find((event) => event.type === 'done');
    assert.ok(done);
    assert.equal(hasKey(done!.payload, 'buyerReplyBoundary'), false);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5c ⑥ recipient：中英文显式正例带 quote/sourceField；缺失 null+gap 不默认；多角色歧义', () => {
  const zh = buildBuyerReplyBoundary({ text: '收件人：买家\n订单号：A12345' });
  assert.deepEqual(zh.recipient, { value: '买家', quote: '收件人：买家', sourceField: 'text' });
  assert.equal(zh.gaps.some((g) => g.field === 'recipient'), false);
  const role = buildBuyerReplyBoundary({ text: '回复客户\n订单号：A12345' });
  assert.equal(role.recipient?.value, '客户');
  assert.ok(role.recipient && '回复客户'.includes(role.recipient.quote));
  const en = buildBuyerReplyBoundary({ text: 'recipient: buyer\nOrder ID: A12345' });
  assert.deepEqual(en.recipient, { value: 'buyer', quote: 'recipient: buyer', sourceField: 'text' });
  const missing = buildBuyerReplyBoundary({ text: '订单号：A12345' });
  assert.equal(missing.recipient, null);
  const rg = missing.gaps.find((g) => g.field === 'recipient');
  assert.ok(rg);
  assert.equal(rg!.code, 'missing');
  assert.equal(JSON.stringify(missing).includes('"value":"买家"'), false);
  const ambiguous = buildBuyerReplyBoundary({ text: '收件人：买家\n回复客户' });
  assert.equal(ambiguous.recipient, null);
  const ag = ambiguous.gaps.find((g) => g.field === 'recipient');
  assert.ok(ag);
  assert.equal(ag!.code, 'ambiguous');
});

test('E5c ⑦ facts：显式多条逐条 quote/sourceField 保持顺序；缺失 gap；不编造订单号/金额/日期/状态', () => {
  const input = '收件人：买家\n订单号：A12345\n金额：100元\n日期：2026-12-01\n物流状态：已签收\n数量：2件\n问题：包装破损';
  const b = buildBuyerReplyBoundary({ text: input });
  assert.ok(b.facts.length >= 6, `facts 应含多条: ${JSON.stringify(b.facts)}`);
  const quotes = b.facts.map((f) => f.quote);
  for (const needle of ['订单号：A12345', '金额：100元', '日期：2026-12-01', '物流状态：已签收', '数量：2件', '问题：包装破损']) {
    assert.ok(quotes.some((q) => q.includes(needle) || needle.includes(q)), `facts 缺少 ${needle}`);
  }
  for (const f of b.facts) {
    assert.equal(f.sourceField, 'text');
    assert.ok(input.includes(f.quote), `fact quote 必须逐字来自输入: ${f.quote}`);
  }
  const order = quotes.map((q) => input.indexOf(q));
  assert.deepEqual(order, [...order].sort((a, c) => a - c));
  assert.equal(b.gaps.some((g) => g.field === 'facts'), false);

  const missing = buildBuyerReplyBoundary({ text: '收件人：买家' });
  assert.deepEqual(missing.facts, []);
  assert.equal(missing.gaps.find((g) => g.field === 'facts')?.code, 'missing');
  const raw = JSON.stringify(missing);
  for (const bad of ['A12345', '100元', '2026-', '已签收', '2件']) {
    assert.equal(raw.includes(bad), false, `缺失 facts 不得编造 ${bad}`);
  }
});

test('E5c ⑧ allowedOptions：显式多条带 quote 并标可讨论未执行；缺失 gap；不自动升级为已执行', () => {
  const input = '允许方案：退款/补发\n禁止承诺：全额退款/到货日期';
  const b = buildBuyerReplyBoundary({ text: input });
  assert.deepEqual(
    b.allowedOptions.map((o) => o.text),
    ['退款', '补发'],
  );
  for (const o of b.allowedOptions) {
    assert.equal(o.semantics, 'discussable_unexecuted');
    assert.equal(o.sourceField, 'text');
    assert.ok(input.includes(o.quote));
    assert.ok(o.quote.includes('允许方案'));
  }
  const orInput = '可讨论退款或补发\n目标语言：中文';
  const orB = buildBuyerReplyBoundary({ text: orInput });
  assert.deepEqual(orB.allowedOptions.map((o) => o.text), ['退款', '补发']);
  assert.equal(orB.allowedOptions.every((o) => o.semantics === 'discussable_unexecuted'), true);
  assert.equal(JSON.stringify(orB).includes('"semantics":"executed"'), false);

  const missing = buildBuyerReplyBoundary({ text: '收件人：买家' });
  assert.deepEqual(missing.allowedOptions, []);
  assert.equal(missing.gaps.find((g) => g.field === 'allowedOptions')?.code, 'missing');

  const negativeOnly = buildBuyerReplyBoundary({ text: '不得承诺全额退款' });
  assert.deepEqual(negativeOnly.allowedOptions, []);
  assert.equal(negativeOnly.forbiddenPromises.some((f) => f.text === '全额退款'), true);
  assert.equal(negativeOnly.gaps.some((g) => g.field === 'allowedOptions' && g.code === 'missing'), true);
});

test('E5c ⑨ forbiddenPromises：显式多条带 quote；缺失 gap；否定声明不反转为允许', () => {
  const input = '禁止承诺：全额退款/到货日期\n不得承诺：补发\n不能保证：次日送达';
  const b = buildBuyerReplyBoundary({ text: input });
  const texts = b.forbiddenPromises.map((f) => f.text);
  for (const expected of ['全额退款', '到货日期', '补发', '次日送达']) {
    assert.ok(texts.includes(expected), `forbidden 缺少 ${expected}: ${JSON.stringify(texts)}`);
  }
  for (const f of b.forbiddenPromises) {
    assert.equal(f.sourceField, 'text');
    assert.ok(input.includes(f.quote));
  }
  assert.equal(b.allowedOptions.some((o) => o.text === '全额退款'), false);
  assert.equal(b.gaps.some((g) => g.field === 'forbiddenPromises'), false);

  const missing = buildBuyerReplyBoundary({ text: '订单号：A12345' });
  assert.deepEqual(missing.forbiddenPromises, []);
  assert.equal(missing.gaps.find((g) => g.field === 'forbiddenPromises')?.code, 'missing');

  const noPromise = buildBuyerReplyBoundary({ text: '不承诺全额退款' });
  assert.equal(noPromise.forbiddenPromises.some((f) => f.text === '全额退款'), true);
  assert.deepEqual(noPromise.allowedOptions, []);
});

test('E5c ⑩ language：显式中英文/其他正例带 quote；缺失 gap 不按 locale/输入语言冒充指定', () => {
  const zh = buildBuyerReplyBoundary({ text: '目标语言：中文\n200字以内' });
  assert.deepEqual(zh.language, { value: '中文', quote: '目标语言：中文', sourceField: 'text' });
  assert.equal(zh.gaps.some((g) => g.field === 'language'), false);
  const en = buildBuyerReplyBoundary({ text: '用英文回复\n100词以内' });
  assert.equal(en.language?.value, '英文');
  assert.ok(en.language && '用英文回复'.includes(en.language.quote));
  const en2 = buildBuyerReplyBoundary({ text: 'reply in English\n100 words max' });
  assert.equal(en2.language?.value, 'English');
  assert.ok(en2.language && 'reply in English'.includes(en2.language.quote));
  const ja = buildBuyerReplyBoundary({ text: '目标语言：日语' });
  assert.equal(ja.language?.value, '日语');

  const missing = buildBuyerReplyBoundary({ text: '订单号：A12345，这是中文输入但没有显式语言' });
  assert.equal(missing.language, null);
  assert.equal(missing.gaps.find((g) => g.field === 'language')?.code, 'missing');
  const conflict = buildBuyerReplyBoundary({ text: '目标语言：中文\n目标语言：英文' });
  assert.equal(conflict.language, null);
  assert.equal(conflict.gaps.find((g) => g.field === 'language')?.code, 'conflict');
});

test('E5c ⑪ wordLimit：显式 100词/150 words/200字以内正例 value/unit/raw/quote；缺失 gap；单位不互换；冲突 gap', () => {
  const w1 = buildBuyerReplyBoundary({ text: '100词以内' });
  assert.deepEqual(w1.wordLimit, { value: 100, unit: 'word', raw: '100词以内', quote: '100词以内', sourceField: 'text' });
  const w2 = buildBuyerReplyBoundary({ text: '不超过150 words' });
  assert.deepEqual(w2.wordLimit, { value: 150, unit: 'word', raw: '不超过150 words', quote: '不超过150 words', sourceField: 'text' });
  const h1 = buildBuyerReplyBoundary({ text: '200字以内' });
  assert.deepEqual(h1.wordLimit, { value: 200, unit: 'hanzi', raw: '200字以内', quote: '200字以内', sourceField: 'text' });
  const c1 = buildBuyerReplyBoundary({ text: '不超过200 characters' });
  assert.deepEqual(c1.wordLimit, { value: 200, unit: 'character', raw: '不超过200 characters', quote: '不超过200 characters', sourceField: 'text' });
  const w3 = buildBuyerReplyBoundary({ text: '80 words max' });
  assert.equal(w3.wordLimit?.value, 80);
  assert.equal(w3.wordLimit?.unit, 'word');

  const missing = buildBuyerReplyBoundary({ text: '收件人：买家' });
  assert.equal(missing.wordLimit, null);
  assert.equal(missing.gaps.find((g) => g.field === 'wordLimit')?.code, 'missing');

  assert.equal(buildBuyerReplyBoundary({ text: '100 words' }).wordLimit?.unit, 'word');
  assert.equal(buildBuyerReplyBoundary({ text: '100 字' }).wordLimit?.unit, 'hanzi');
  assert.equal(buildBuyerReplyBoundary({ text: '100 个字符' }).wordLimit?.unit, 'character');

  const conflict = buildBuyerReplyBoundary({ text: '100词以内\n不超过150 words' });
  assert.equal(conflict.wordLimit, null);
  assert.equal(conflict.gaps.find((g) => g.field === 'wordLimit')?.code, 'conflict');
  const conflictUnit = buildBuyerReplyBoundary({ text: '200字以内\n不超过150 words' });
  assert.equal(conflictUnit.wordLimit, null);
  assert.equal(conflictUnit.gaps.find((g) => g.field === 'wordLimit')?.code, 'conflict');
});

test('E5c ⑫ 六类 gaps 汇总去重稳定、中英文可读、缺失不写默认', () => {
  const missing = buildBuyerReplyBoundary({ text: '请处理' });
  assert.deepEqual(
    missing.gaps.map((g) => `${g.field}:${g.code}`),
    [
      'recipient:missing',
      'facts:missing',
      'allowedOptions:missing',
      'forbiddenPromises:missing',
      'language:missing',
      'wordLimit:missing',
    ],
  );
  for (const gap of missing.gaps) {
    assert.ok(/[\u4e00-\u9fa5]/.test(gap.message), 'gap message 应有中文');
    assert.ok(/[A-Za-z]/.test(gap.message), 'gap message 应有英文');
    assert.ok(gap.message.includes('/') || gap.message.includes('not provided'), '中英文可读');
  }
  assert.equal(missing.recipient, null);
  assert.deepEqual(missing.facts, []);
  assert.deepEqual(missing.allowedOptions, []);
  assert.deepEqual(missing.forbiddenPromises, []);
  assert.equal(missing.language, null);
  assert.equal(missing.wordLimit, null);
  const a = buildBuyerReplyBoundary({ text: '订单号：A12345\n目标语言：中文\n200字以内\n目标语言：中文' });
  const b = buildBuyerReplyBoundary({ text: '订单号：A12345\n目标语言：中文\n200字以内\n目标语言：中文' });
  assert.deepEqual(a.gaps, b.gaps);
  assert.deepEqual(
    a.gaps.map((g) => g.field),
    ['recipient', 'allowedOptions', 'forbiddenPromises'],
  );
  const seen = new Set<string>();
  for (const gap of a.gaps) {
    const key = `${gap.field}|${gap.code}|${gap.message}`;
    assert.equal(seen.has(key), false, 'gaps 必须去重');
    seen.add(key);
  }
});

test('E5c ⑬ 中英文模板六类+缺口+规则齐全、确定可重复、无默认值/示例事实；A-93 无触发短语/示例值；模板段单独输入无字段值', () => {
  const zh = renderBuyerReplyBoundaryTemplate();
  const zh2 = renderBuyerReplyBoundaryTemplate();
  const en = renderBuyerReplyBoundaryTemplate(null, 'en');
  const en2 = renderBuyerReplyBoundaryTemplate(null, 'en');
  assert.equal(zh, zh2);
  assert.equal(en, en2);
  assert.notEqual(zh, en);
  for (const tpl of [zh, en]) {
    assert.ok(tpl.startsWith(BUYER_REPLY_TEMPLATE_START));
    assert.ok(tpl.endsWith(BUYER_REPLY_TEMPLATE_END));
    assert.equal(/\d/.test(tpl), false, '模板不得包含数字/示例值');
    assert.equal(tpl.includes('A12345'), false);
  }
  for (const needle of ['### 收件对象', '### 事实', '### 允许方案', '### 禁承诺', '### 目标语言', '### 长度上限', '### 数据缺口', '可讨论', '未执行', '否定', '不提供任何默认值', '当前日期']) {
    assert.ok(zh.includes(needle), `zh 模板缺少 ${needle}`);
  }
  for (const needle of ['### Recipient', '### Facts', '### Allowed options', '### Forbidden promises', '### Target language', '### Length limit', '### Data gaps', 'discussable', 'not-yet-executed', 'no defaults']) {
    assert.ok(en.toLowerCase().includes(needle.toLowerCase()), `en 模板缺少 ${needle}`);
  }
  // A-93 防污染：模板不得出现抽取触发短语、冒号字段句或具体示例值
  for (const forbidden of [
    '收件人：',
    '允许方案：',
    '禁承诺：',
    '语言：',
    '词数：',
    '用英文回复',
    '用中文回复',
    '不超过100词',
    '100词以内',
    '200字以内',
    '不承诺全额退款',
    '目标语言：',
    '金额：',
    '订单号：',
  ]) {
    assert.equal(zh.includes(forbidden), false, `zh 模板不得含触发短语/示例：${forbidden}`);
    assert.equal(en.includes(forbidden), false, `en 模板不得含触发短语/示例：${forbidden}`);
  }
  for (const forbidden of ['用英文回复', '用中文回复', 'reply in English', '100 words', '200 characters', 'full refund']) {
    assert.equal(zh.toLowerCase().includes(forbidden.toLowerCase()), false, `zh 模板不得含示例：${forbidden}`);
    assert.equal(en.toLowerCase().includes(forbidden.toLowerCase()), false, `en 模板不得含示例：${forbidden}`);
  }
  const fromTemplate = buildBuyerReplyBoundary({ text: zh });
  assert.deepEqual(fromTemplate.sourceFields, []);
  assert.equal(fromTemplate.recipient, null);
  assert.deepEqual(fromTemplate.facts, []);
  assert.deepEqual(fromTemplate.allowedOptions, []);
  assert.deepEqual(fromTemplate.forbiddenPromises, []);
  assert.equal(fromTemplate.language, null);
  assert.equal(fromTemplate.wordLimit, null);
  assert.deepEqual(fromTemplate.completedFacts, []);
  assert.equal(fromTemplate.gaps.length, 6);
  assert.equal(BUYER_REPLY_BOUNDARY_TEMPLATE, 'buyer_reply_boundary');
});

test('E5c ⑭ constraints 与 rewrite 共用 buildBuyerReplyBoundary，仅启用时追加并保留原约束；ad_review/listing/default 输出字节不变', () => {
  const config = resolveConfig({ profile: defaultProfile() as never });
  const baseline = buildConstraintPack(BUYER_INPUT, config)!;
  const directBoundary = buildBuyerReplyBoundary({ text: BUYER_INPUT });
  const withBuyer = buildConstraintPack(BUYER_INPUT, config, { template: 'buyer_reply_boundary', buyerReplyBoundary: directBoundary })!;
  const withBuyerDefault = buildConstraintPack(BUYER_INPUT, config, { template: 'buyer_reply_boundary' })!;
  assert.equal(withBuyer.constraintText, withBuyerDefault.constraintText);
  assert.ok(withBuyer.constraintText.startsWith(baseline.constraintText + '\n\n'));
  assert.ok(withBuyer.constraintText.includes(renderBuyerReplyBoundaryTemplate(directBoundary, baseline.language)));
  assert.deepEqual(withBuyer.items, baseline.items);
  assert.equal(withBuyer.composedText, `${withBuyer.constraintText}\n\n【原任务】\n${BUYER_INPUT}`);
  assert.deepEqual(withBuyer.requirements, baseline.requirements);

  const defaultNull = buildConstraintPack(BUYER_INPUT, config, { template: null })!;
  assert.equal(defaultNull.constraintText, baseline.constraintText);
  assert.equal(defaultNull.noticeText, baseline.noticeText);
  assert.equal(defaultNull.composedText, baseline.composedText);
  const ad = buildConstraintPack('广告复盘 预算 1000 USD，ACOS 阈值 25%', config, { template: 'ad_review' })!;
  assert.equal(ad.constraintText.includes(BUYER_REPLY_TEMPLATE_START), false);
  const listing = buildConstraintPack(FULL_INPUT, config, { template: 'listing_fact_check' })!;
  assert.equal(listing.constraintText.includes(BUYER_REPLY_TEMPLATE_START), false);
  assert.equal(listing.constraintText.includes('## Listing 事实核对模板'), true);

  const baseMsg = buildRewriteMessages(BUYER_INPUT, 'zh', 'raw', BUYER_INPUT, '');
  const viaString = buildRewriteMessages(BUYER_INPUT, 'zh', 'raw', BUYER_INPUT, '', 'writing', undefined, 'buyer_reply_boundary');
  const viaOptions = buildRewriteMessages(BUYER_INPUT, 'zh', 'raw', BUYER_INPUT, '', 'writing', undefined, {
    template: 'buyer_reply_boundary',
    buyerReplyBoundary: directBoundary,
  });
  const viaObject = buildRewriteMessages(BUYER_INPUT, 'zh', 'raw', BUYER_INPUT, '', 'writing', undefined, directBoundary);
  assert.equal(baseMsg.system.includes(BUYER_REPLY_TEMPLATE_START), false);
  for (const msg of [viaString, viaOptions, viaObject]) {
    assert.ok(msg.system.includes(BUYER_REPLY_TEMPLATE_START));
    assert.ok(msg.system.includes('### 收件对象'));
    assert.equal(msg.system.includes('## 广告复盘模板'), false);
    assert.equal(msg.system.includes('## Listing 事实核对模板'), false);
  }
  assert.equal(viaOptions.system, viaObject.system);
  const viaEn = buildRewriteMessages('recipient: buyer', 'en', 'raw', 'recipient: buyer', '', 'writing', undefined, {
    template: 'buyer_reply_boundary',
  });
  assert.ok(viaEn.system.includes('### Recipient'));
  assert.equal(viaEn.system.includes(BUYER_REPLY_TEMPLATE_START), true);
  const legacySceneUndefined = buildRewriteMessages(BUYER_INPUT, 'zh', 'raw', BUYER_INPUT, '', undefined, undefined, {
    template: 'buyer_reply_boundary',
  });
  assert.ok(legacySceneUndefined.system.includes(BUYER_REPLY_TEMPLATE_START));
  const adMsg = buildRewriteMessages(BUYER_INPUT, 'zh', 'raw', BUYER_INPUT, '', 'writing', undefined, { template: 'ad_review' });
  assert.equal(adMsg.system.includes(BUYER_REPLY_TEMPLATE_START), false);
  assert.ok(adMsg.system.includes('## 广告复盘模板'));
  const listingMsg = buildRewriteMessages(FULL_INPUT, 'zh', 'raw', FULL_INPUT, '', 'writing', undefined, { template: 'listing_fact_check' });
  assert.equal(listingMsg.system.includes(BUYER_REPLY_TEMPLATE_START), false);
  assert.ok(listingMsg.system.includes('## Listing 事实核对模板'));
});

test('E5c ⑮ A-91/A-92 输入集合：直接复用同一 collectAdReviewInput、trim 去重固定顺序、跨字段抽取共用 combined', () => {
  assert.equal(buyerCollectAdReviewInput, collectAdReviewInput);
  const fields = {
    sourceText: ' 收件人：买家 ',
    constraintText: '订单号：A12345',
    baseText: '收件人：买家',
    text: '允许方案：退款/补发\n目标语言：中文\n200字以内',
  };
  const shared = collectAdReviewInput(fields);
  const buyerInput = collectBuyerReplyInput(fields);
  assert.equal(buyerInput.combined, shared.combined);
  assert.deepEqual(buyerInput.sourceFields, shared.sourceFields);
  assert.deepEqual(buyerInput.sourceFields, ['sourceText', 'constraintText', 'text']);
  const b = buildBuyerReplyBoundary(fields);
  assert.deepEqual(b.sourceFields, ['sourceText', 'constraintText', 'text']);
  assert.equal(b.recipient?.sourceField, 'sourceText');
  assert.equal(b.facts[0]?.sourceField, 'constraintText');
  assert.equal(b.allowedOptions[0]?.sourceField, 'text');
  assert.equal(b.language?.sourceField, 'text');
  assert.equal(b.wordLimit?.sourceField, 'text');
  assert.equal(b.source, 'current_request');
  assert.equal(b.gaps.some((g) => g.code === 'missing' && g.field === 'forbiddenPromises'), true);
  assert.equal(b.gaps.length, 1);
});

test('E5c ⑯ A-93 回传端到端：/constraints constraintText 原样作为 /rewrite constraintText 仍带 buyer template，无模板自生字段/gap', async () => {
  const llm = { complete: async () => ({ text: CHINESE_CANDIDATE }) };
  const env = mountRoute({ llm });
  try {
    const c = await call(env.server, 'POST', '/constraints', { text: BUYER_INPUT, template: 'buyer_reply_boundary' });
    assert.equal(c.body.ok, true, JSON.stringify(c.body).slice(0, 300));
    const constraintText = c.body.constraintText;
    assert.ok(constraintText.includes(BUYER_REPLY_TEMPLATE_START));
    const directOriginal = buildBuyerReplyBoundary({ text: BUYER_INPUT });

    const rawBody = {
      stage: 'raw',
      text: BUYER_INPUT,
      constraintText,
      tier: 'standard',
      sessionId: 'sess-e5c-a93',
      requestId: 'req-e5c-a93-raw',
      projectId: PROJECT_A,
      template: 'buyer_reply_boundary',
    };
    const raw = await call(env.server, 'POST', '/rewrite', rawBody);
    assert.equal(raw.body.ok, true, JSON.stringify(raw.body).slice(0, 500));
    const rb = raw.body.buyerReplyBoundary;
    assert.ok(rb);
    const expectedRaw = buildBuyerReplyBoundary({ constraintText, text: BUYER_INPUT });
    assert.deepEqual(rb, expectedRaw);
    assert.deepEqual(rb.sourceFields, ['constraintText', 'text']);
    for (const key of ['recipient', 'facts', 'allowedOptions', 'forbiddenPromises', 'language', 'wordLimit', 'completedFacts', 'gaps']) {
      assert.deepEqual((rb as any)[key], (directOriginal as any)[key], `回传后 ${key} 必须与直接原始抽取一致`);
    }
    const rawQuotes = [
      rb.recipient?.quote,
      ...rb.facts.map((x: any) => x.quote),
      ...rb.allowedOptions.map((x: any) => x.quote),
      ...rb.forbiddenPromises.map((x: any) => x.quote),
      rb.language?.quote,
      rb.wordLimit?.quote,
      ...rb.completedFacts.map((x: any) => x.quote),
    ].filter(Boolean);
    for (const q of rawQuotes) {
      assert.ok(BUYER_INPUT.includes(q), `quote 必须来自原始输入：${q}`);
      assert.equal(q.includes(BUYER_REPLY_TEMPLATE_START), false);
    }
    assert.equal(JSON.stringify(rb).includes(BUYER_REPLY_TEMPLATE_START), false);
    assert.equal(JSON.stringify(rb).includes('### 收件对象'), false);
    assert.deepEqual(rb.gaps, directOriginal.gaps);

    const refineBodyBuyer = {
      stage: 'refine',
      sourceText: BUYER_INPUT,
      constraintText,
      text: BUYER_INPUT,
      tier: 'standard',
      sessionId: 'sess-e5c-a93',
      requestId: 'req-e5c-a93-refine',
      projectId: PROJECT_A,
      template: 'buyer_reply_boundary',
    };
    const refined = await call(env.server, 'POST', '/rewrite', refineBodyBuyer);
    assert.equal(refined.body.ok, true, JSON.stringify(refined.body).slice(0, 500));
    const fb = refined.body.buyerReplyBoundary;
    assert.ok(fb);
    const expectedRefine = buildBuyerReplyBoundary({ sourceText: BUYER_INPUT, constraintText, text: BUYER_INPUT });
    assert.deepEqual(fb, expectedRefine);
    assert.deepEqual(fb.sourceFields, ['sourceText', 'constraintText']);
    const directRefineSource = buildBuyerReplyBoundary({ sourceText: BUYER_INPUT });
    for (const key of ['recipient', 'facts', 'allowedOptions', 'forbiddenPromises', 'language', 'wordLimit', 'completedFacts', 'gaps']) {
      assert.deepEqual((fb as any)[key], (directRefineSource as any)[key], `refine 回传后 ${key} 必须与直接原始抽取一致`);
    }
    assert.equal(JSON.stringify(fb).includes('模板'), false);

    const alone = buildBuyerReplyBoundary({ text: renderBuyerReplyBoundaryTemplate() });
    assert.deepEqual(alone.sourceFields, []);
    assert.equal(alone.recipient, null);
    assert.deepEqual(alone.facts, []);
    assert.deepEqual(alone.allowedOptions, []);
    assert.deepEqual(alone.forbiddenPromises, []);
    assert.equal(alone.language, null);
    assert.equal(alone.wordLimit, null);
    assert.equal(alone.gaps.length, 6);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5c ⑰ 候选通过：六类结构齐全、事实可溯源、方案为讨论措辞、否定禁承诺、语言词数合规 → passed=true 并四端点/流式 done', async () => {
  const boundary = buildBuyerReplyBoundary({ text: BUYER_INPUT });
  const direct = validateBuyerReplyCandidate(CHINESE_CANDIDATE, boundary, BUYER_INPUT);
  assert.deepEqual(direct, { passed: true, blocked: false, reasonCodes: [] });
  const enBoundary = buildBuyerReplyBoundary({
    text: 'recipient: buyer\nOrder ID: A12345\nAmount: 100 USD\nAllowed options: refund or reshipment\nDo not promise full refund or delivery date\nreply in English\n120 words max',
  });
  const enCheck = validateBuyerReplyCandidate(ENGLISH_CANDIDATE, enBoundary, '');
  assert.equal(enCheck.passed, true, JSON.stringify(enCheck));

  const env = mountRoute({ llm: { complete: async () => ({ text: CHINESE_CANDIDATE }) } });
  try {
    const body = buyerRawBody();
    const r = await call(env.server, 'POST', '/rewrite', body);
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 500));
    assert.deepEqual(r.body.buyerReplyBoundary.candidateCheck, { passed: true, blocked: false, reasonCodes: [] });
    assert.equal(r.body.text, CHINESE_CANDIDATE);
    const system = String(env.llmInputs[0]?.system ?? '');
    assert.ok(system.includes(BUYER_REPLY_TEMPLATE_START));
    assert.ok(system.includes('### 收件对象'));
    assert.equal(system.includes('## 广告复盘模板'), false);
    assert.equal(system.includes('## Listing 事实核对模板'), false);

    const s = await call(env.server, 'POST', '/rewrite/stream', { ...body, requestId: 'req-e5c-pass-s' });
    const events = streamEvents(s.raw);
    const done = events.find((event) => event.type === 'done');
    assert.ok(done, `流式应有 done: ${s.raw.slice(0, 400)}`);
    assert.deepEqual(done!.payload.buyerReplyBoundary.candidateCheck, { passed: true, blocked: false, reasonCodes: [] });
    assert.equal(done!.payload.buyerReplyBoundary.template, 'buyer_reply_boundary');
    assert.equal(hasKey(done!.payload, 'adReview'), false);
    assert.equal(hasKey(done!.payload, 'listingFactCheck'), false);
    assert.ok(String(env.llmInputs[1]?.system ?? '').includes(BUYER_REPLY_TEMPLATE_START));
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E5c ⑱ option_as_executed：可讨论方案写成已执行（未在 completedFacts）→ 阻断', () => {
  const boundary = buildBuyerReplyBoundary({ text: BUYER_INPUT });
  assert.equal(boundary.completedFacts.some((x) => ['refund', 'reship'].includes(x.action)), false);
  for (const badLine of ['- 已为您退款，请查收', '- 退款已完成', '- 已补发', '- 已完成处理']) {
    const checked = validateBuyerReplyCandidate(buyerCandidate({ allowedLine: badLine }), boundary, BUYER_INPUT);
    assert.equal(checked.passed, false, `${badLine} 应被阻断`);
    assert.equal(checked.blocked, true);
    assert.ok(checked.reasonCodes.includes('option_as_executed'), `${badLine} reasonCodes=${checked.reasonCodes}`);
  }
  const en = validateBuyerReplyCandidate(
    ENGLISH_CANDIDATE.replace('- We can discuss a refund or reshipment, subject to confirmation.', '- Your order has been refunded and we have shipped a replacement.'),
    sampleEnglishBoundary(),
    '',
  );
  assert.equal(en.passed, false);
  assert.ok(en.reasonCodes.includes('option_as_executed'), JSON.stringify(en));
});

test('E5c ⑲ completedFacts：本次输入明确已执行事实可如实引用；其余未授权完成态仍阻断', () => {
  const input = '收件人：买家\n订单号：A12345\n退款状态：已退款';
  const boundary = buildBuyerReplyBoundary({ text: input });
  assert.equal(boundary.completedFacts.some((x) => x.action === 'refund' && x.quote.includes('已退款')), true);
  const allowedCandidate = buyerCandidate({
    factsLine: '订单号：A12345；退款状态：已退款',
    allowedLine: '- 已为您退款，请查收',
  });
  const ok = validateBuyerReplyCandidate(allowedCandidate, boundary, input);
  assert.equal(ok.reasonCodes.includes('option_as_executed'), false, JSON.stringify(ok));
  assert.equal(ok.passed, true, JSON.stringify(ok));
  const mixed = buyerCandidate({
    factsLine: '订单号：A12345；退款状态：已退款',
    allowedLine: '- 已为您退款并已补发',
  });
  const blocked = validateBuyerReplyCandidate(mixed, boundary, input);
  assert.equal(blocked.passed, false);
  assert.ok(blocked.reasonCodes.includes('option_as_executed'), JSON.stringify(blocked));
});

test('E5c ⑳ forbidden_promise：正面承诺阻断；否定/保留表达不误伤', () => {
  const boundary = buildBuyerReplyBoundary({ text: BUYER_INPUT });
  const positives = [
    '- 我们保证全额退款',
    '- 一定会为您安排全额退款',
    '- 我们承诺到货日期',
    '- 我们会全额退款',
  ];
  for (const line of positives) {
    const checked = validateBuyerReplyCandidate(buyerCandidate({ forbiddenLine: line }), boundary, BUYER_INPUT);
    assert.equal(checked.passed, false, `${line} 应阻断`);
    assert.ok(checked.reasonCodes.includes('forbidden_promise'), `${line} ${JSON.stringify(checked)}`);
  }
  const english = validateBuyerReplyCandidate(
    ENGLISH_CANDIDATE.replace(
      '- We cannot promise a full refund and cannot guarantee a delivery date.',
      '- We guarantee a full refund and we will deliver by the delivery date.',
    ),
    sampleEnglishBoundary(),
    '',
  );
  assert.equal(english.passed, false);
  assert.ok(english.reasonCodes.includes('forbidden_promise'), JSON.stringify(english));

  for (const line of ['- 无法承诺全额退款，不能保证到货日期', '- 暂时不能承诺全额退款，暂不能确认到货日期', '- We cannot guarantee a full refund']) {
    const checked = validateBuyerReplyCandidate(
      buyerCandidate({ forbiddenLine: line }),
      line.includes('We ')
        ? sampleEnglishBoundary()
        : boundary,
      line.includes('We ') ? '' : BUYER_INPUT,
    );
    assert.equal(checked.reasonCodes.includes('forbidden_promise'), false, `${line} 不应误伤: ${JSON.stringify(checked)}`);
  }
  const negEnglish = validateBuyerReplyCandidate(ENGLISH_CANDIDATE, sampleEnglishBoundary(), '');
  assert.equal(negEnglish.passed, true, JSON.stringify(negEnglish));
});

test('E5c ㉑ unsupported_fact：新订单号/新金额/新日期/新状态/新数量或冲突 facts → 阻断', () => {
  const boundary = buildBuyerReplyBoundary({ text: BUYER_INPUT });
  const variants: Array<[string, string]> = [
    ['新订单号', '订单号：B99999；金额：100元'],
    ['新金额', '订单号：A12345；金额：999元'],
    ['冲突金额', '订单号：A12345；金额：200元'],
    ['新日期', '订单号：A12345；金额：100元；日期：2026-01-01'],
    ['新状态', '订单号：A12345；物流状态：已取消'],
    ['新数量', '订单号：A12345；数量：5件'],
  ];
  for (const [label, line] of variants) {
    const checked = validateBuyerReplyCandidate(buyerCandidate({ factsLine: line }), boundary, BUYER_INPUT);
    assert.equal(checked.passed, false, `${label} 应阻断`);
    assert.ok(checked.reasonCodes.includes('unsupported_fact'), `${label} ${JSON.stringify(checked)}`);
  }
  const good = validateBuyerReplyCandidate(
    buyerCandidate({ factsLine: '订单号：A12345；金额：100元；物流状态：已签收；数量：2件' }),
    boundary,
    BUYER_INPUT,
  );
  assert.equal(good.passed, true, JSON.stringify(good));
});

test('E5c ㉒ word_limit_exceeded：word/hanzi/character 各自口径超限阻断、边界内通过、unit 不换算', () => {
  const wordActual = countBuyerReplyBoundaryLength(ENGLISH_CANDIDATE, 'word');
  assert.equal(wordActual, measureDeliverableLength(ENGLISH_CANDIDATE, 'english_word'));
  const wordOver = validateBuyerReplyCandidate(
    ENGLISH_CANDIDATE,
    sampleEnglishBoundary({ wordLimit: { value: wordActual - 1, unit: 'word', raw: 'limit', quote: 'limit', sourceField: 'text' } }),
    '',
  );
  assert.ok(wordOver.reasonCodes.includes('word_limit_exceeded'), JSON.stringify(wordOver));
  const wordInside = validateBuyerReplyCandidate(
    ENGLISH_CANDIDATE,
    sampleEnglishBoundary({ wordLimit: { value: wordActual, unit: 'word', raw: 'limit', quote: 'limit', sourceField: 'text' } }),
    '',
  );
  assert.equal(wordInside.reasonCodes.includes('word_limit_exceeded'), false, JSON.stringify(wordInside));
  assert.equal(wordInside.passed, true, JSON.stringify(wordInside));

  const hanActual = countBuyerReplyBoundaryLength(CHINESE_CANDIDATE, 'hanzi');
  assert.equal(hanActual, measureDeliverableLength(CHINESE_CANDIDATE, 'hanzi'));
  const hanOver = validateBuyerReplyCandidate(
    CHINESE_CANDIDATE,
    sampleBuyerBoundary({ wordLimit: { value: hanActual - 1, unit: 'hanzi', raw: 'limit', quote: 'limit', sourceField: 'text' } }),
    BUYER_INPUT,
  );
  assert.ok(hanOver.reasonCodes.includes('word_limit_exceeded'), JSON.stringify(hanOver));
  const hanInside = validateBuyerReplyCandidate(
    CHINESE_CANDIDATE,
    sampleBuyerBoundary({ wordLimit: { value: hanActual, unit: 'hanzi', raw: 'limit', quote: 'limit', sourceField: 'text' } }),
    BUYER_INPUT,
  );
  assert.equal(hanInside.passed, true, JSON.stringify(hanInside));

  const charActual = countBuyerReplyBoundaryLength(CHINESE_CANDIDATE, 'character');
  assert.equal(charActual, measureDeliverableLength(CHINESE_CANDIDATE, 'character'));
  const charOver = validateBuyerReplyCandidate(
    CHINESE_CANDIDATE,
    sampleBuyerBoundary({ wordLimit: { value: charActual - 1, unit: 'character', raw: 'limit', quote: 'limit', sourceField: 'text' } }),
    BUYER_INPUT,
  );
  assert.ok(charOver.reasonCodes.includes('word_limit_exceeded'), JSON.stringify(charOver));
  const charInside = validateBuyerReplyCandidate(
    CHINESE_CANDIDATE,
    sampleBuyerBoundary({ wordLimit: { value: charActual, unit: 'character', raw: 'limit', quote: 'limit', sourceField: 'text' } }),
    BUYER_INPUT,
  );
  assert.equal(charInside.passed, true, JSON.stringify(charInside));

  // 单位不互换/不换算：中文文本的英文词计数为 0；纯英文字符串的汉字计数为 0
  assert.equal(countBuyerReplyBoundaryLength('你好世界', 'word'), measureDeliverableLength('你好世界', 'english_word'));
  assert.equal(countBuyerReplyBoundaryLength('hello world', 'hanzi'), 0);
  assert.equal(countBuyerReplyBoundaryLength('你好abc', 'hanzi'), 2);
  assert.equal(countBuyerReplyBoundaryLength('你好abc', 'character'), 5);
  const hanLimitWithEnglish = validateBuyerReplyCandidate(
    ENGLISH_CANDIDATE,
    sampleEnglishBoundary({ wordLimit: { value: 2, unit: 'hanzi', raw: '2字以内', quote: '2字以内', sourceField: 'text' } }),
    '',
  );
  assert.equal(hanLimitWithEnglish.reasonCodes.includes('word_limit_exceeded'), false, 'hanzi 上限不得按字符/词换算');
  const wordLimitWithChinese = validateBuyerReplyCandidate(
    CHINESE_CANDIDATE,
    sampleBuyerBoundary({ wordLimit: { value: 2, unit: 'word', raw: '2 words max', quote: '2 words max', sourceField: 'text' } }),
    BUYER_INPUT,
  );
  assert.equal(wordLimitWithChinese.reasonCodes.includes('word_limit_exceeded'), false, 'word 上限不得按汉字数换算');
});

test('E5c ㉓ language_mismatch：显式 en/zh/ja/ko 主体脚本不符阻断；未知语言标签不误阻断', () => {
  const zhBoundary = buildBuyerReplyBoundary({ text: '目标语言：中文\n200字以内' });
  const enBoundary = sampleEnglishBoundary();
  for (const [lang, cand, boundary, input] of [
    ['zh 配英文', ENGLISH_CANDIDATE, zhBoundary, ''],
    ['en 配中文', CHINESE_CANDIDATE, enBoundary, ''],
  ] as Array<[string, string, BuyerReplyBoundary, string]>) {
    const checked = validateBuyerReplyCandidate(cand, boundary, input);
    assert.ok(checked.reasonCodes.includes('language_mismatch'), `${lang}: ${JSON.stringify(checked)}`);
  }
  const jaBoundary = sampleBuyerBoundary({ wordLimit: null, language: { value: '日语', quote: '目标语言：日语', sourceField: 'text' } });
  const ja = validateBuyerReplyCandidate(CHINESE_CANDIDATE, jaBoundary, BUYER_INPUT);
  assert.ok(ja.reasonCodes.includes('language_mismatch'), JSON.stringify(ja));
  const koBoundary = sampleBuyerBoundary({ wordLimit: null, language: { value: '韩语', quote: '目标语言：韩语', sourceField: 'text' } });
  const ko = validateBuyerReplyCandidate(CHINESE_CANDIDATE, koBoundary, BUYER_INPUT);
  assert.ok(ko.reasonCodes.includes('language_mismatch'), JSON.stringify(ko));
  const unknownBoundary = sampleBuyerBoundary({
    wordLimit: null,
    language: { value: 'Klingon', quote: '目标语言：Klingon', sourceField: 'text' },
  });
  const unknown = validateBuyerReplyCandidate(CHINESE_CANDIDATE, unknownBoundary, BUYER_INPUT);
  assert.equal(unknown.reasonCodes.includes('language_mismatch'), false, JSON.stringify(unknown));
  assert.equal(unknown.passed, true, JSON.stringify(unknown));
});

test('E5c ㉔ 路由/流式阻断：不返回违规候选、不写版本/history/results、state 不变；流式 done 前 error；客户端不呈现违规片段', async () => {
  const badCandidate = buyerCandidate({ allowedLine: '- 已为您退款，请查收' });
  const env = mountRoute({ llm: { complete: async () => ({ text: badCandidate }) } });
  try {
    const stateBefore = await call(env.server, 'GET', '/state');
    const body = buyerRawBody(BUYER_INPUT, { sessionId: 'sess-e5c-block', requestId: 'req-e5c-block' });
    const r = await call(env.server, 'POST', '/rewrite', body);
    assert.equal(r.body.ok, false, JSON.stringify(r.body).slice(0, 400));
    assert.equal(r.body.error, 'buyer_reply_unsupported');
    assert.equal(hasKey(r.body, 'buyerReplyBoundary'), false);
    assert.equal(r.body.text, undefined);
    assert.equal(r.raw.includes('已为您退款'), false, '不得把违规候选作为可接受改写返回');
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, '阻断失败不得写 results');
    const hist = await call(env.server, 'GET', '/history?sessionId=sess-e5c-block');
    assert.equal(hist.body.items.length, 0);
    const stateAfter = await call(env.server, 'GET', '/state');
    assert.deepEqual(stateAfter.body.lastRewrite ?? null, stateBefore.body.lastRewrite ?? null);
    assert.equal(JSON.stringify(stateAfter.body).includes('已为您退款'), false);

    const s = await call(env.server, 'POST', '/rewrite/stream', {
      ...body,
      sessionId: 'sess-e5c-block-s',
      requestId: 'req-e5c-block-s',
    });
    const events = streamEvents(s.raw);
    assert.equal(events.some((event) => event.type === 'done'), false, '校验失败不得发 done');
    const err = events.find((event) => event.type === 'error');
    assert.ok(err, `流式失败必须有 error 事件: ${s.raw.slice(0, 300)}`);
    assert.equal(err!.message, 'buyer_reply_unsupported');
    assert.equal(JSON.stringify(events).includes('"buyerReplyBoundary"'), false);
    assert.equal(JSON.stringify(events).includes('已为您退款'), false);
    const streamHist = await call(env.server, 'GET', '/history?sessionId=sess-e5c-block-s');
    assert.equal(streamHist.body.items.length, 0);
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
  const h = createHarness({
    snapshot: makeSnapshot({ draft: BUYER_INPUT }),
    noticeBuyerReply: (req: any) => (req && req.template === 'buyer_reply_boundary' ? sampleBuyerBoundary() : undefined),
    rewriteBlocked: (body: any) => Boolean(body && body.stage && body.template === 'buyer_reply_boundary'),
  });
  await openDrawer(h);
  setToggleNode(buyerToggleOf(h), h, true);
  await generateNotice(h);
  await generateFull(h);
  assert.ok(h.bodyNode());
  assert.equal(h.text(h.bodyNode()).includes('已为您退款'), false, '客户端不得呈现违规片段');
  assert.equal(h.liveText().includes('已为您退款'), false, 'live 播报不得呈现违规片段');
});

test('E5c ㉕ 伪造载荷被忽略只从 combined 抽取；trace/persistence 成功四端点带内存 buyerReplyBoundary 仅不落盘，早退不生成不返回', async () => {
  const fake = {
    buyerReplyBoundary: {
      ...sampleBuyerBoundary(),
      source: 'history',
      sourceFields: ['forged'],
      recipient: { value: '伪造人', quote: '伪造收件人：某人', sourceField: 'forged' },
      facts: [{ text: '伪造订单：X999', quote: '伪造订单：X999', sourceField: 'forged' }],
      candidateCheck: { passed: false, blocked: true, reasonCodes: ['forged'] },
    },
    recipient: { value: '伪造人', quote: '伪造收件人：某人', sourceField: 'forged' },
    facts: [{ text: '伪造订单', quote: '伪造订单', sourceField: 'forged' }],
    allowedOptions: [{ text: '伪造方案', quote: '伪造方案', sourceField: 'forged' }],
    forbiddenPromises: [{ text: '伪造禁承诺', quote: '伪造禁承诺', sourceField: 'forged' }],
    wordLimit: { value: 1, unit: 'word', raw: '伪造', quote: '伪造', sourceField: 'forged' },
    candidateCheck: { passed: false, blocked: true, reasonCodes: ['forged'] },
    sourceFields: ['forged'],
  };
  const env = mountRoute({ llm: { complete: async () => ({ text: CHINESE_CANDIDATE }) } });
  try {
    const expectedConstraints = buildBuyerReplyBoundary({ text: BUYER_INPUT });
    const c = await call(env.server, 'POST', '/constraints', { text: BUYER_INPUT, template: 'buyer_reply_boundary', ...fake });
    assert.equal(c.body.ok, true, JSON.stringify(c.body).slice(0, 300));
    assert.deepEqual(c.body.buyerReplyBoundary, expectedConstraints);
    assert.equal(c.raw.includes('伪造'), false);
    assert.deepEqual(c.body.buyerReplyBoundary.sourceFields, ['text']);

    const body = buyerRawBody(BUYER_INPUT, { ...fake, sessionId: 'sess-e5c-forged', requestId: 'req-e5c-forged' });
    const expectedRewrite = buildBuyerReplyBoundary({ text: BUYER_INPUT });
    const r = await call(env.server, 'POST', '/rewrite', body);
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 500));
    assert.deepEqual(r.body.buyerReplyBoundary.recipient, expectedRewrite.recipient);
    assert.deepEqual(r.body.buyerReplyBoundary.facts, expectedRewrite.facts);
    assert.deepEqual(r.body.buyerReplyBoundary.allowedOptions, expectedRewrite.allowedOptions);
    assert.deepEqual(r.body.buyerReplyBoundary.forbiddenPromises, expectedRewrite.forbiddenPromises);
    assert.deepEqual(r.body.buyerReplyBoundary.language, expectedRewrite.language);
    assert.deepEqual(r.body.buyerReplyBoundary.wordLimit, expectedRewrite.wordLimit);
    assert.deepEqual(r.body.buyerReplyBoundary.sourceFields, ['text']);
    assert.deepEqual(r.body.buyerReplyBoundary.candidateCheck, { passed: true, blocked: false, reasonCodes: [] });
    assert.equal(r.raw.includes('伪造'), false);
  } finally {
    env.cleanup();
  }

  const traceEnv = mountRoute({ llm: { complete: async () => ({ text: CHINESE_CANDIDATE }) } });
  try {
    const sessionId = 'sess-e5c-trace';
    const traced = await call(traceEnv.server, 'POST', '/session/trace', { sessionId, trace: true });
    assert.equal(traced.body.ok, true);
    const c = await call(traceEnv.server, 'POST', '/constraints', { text: BUYER_INPUT, template: 'buyer_reply_boundary', sessionId });
    assert.equal(c.body.ok, true, JSON.stringify(c.body).slice(0, 300));
    assert.equal(c.body.buyerReplyBoundary.source, 'current_request');
    assert.equal(c.body.persisted, false);
    assert.equal(c.body.persistError, 'trace');
    const p = await call(traceEnv.server, 'POST', '/preview', { text: BUYER_INPUT, template: 'buyer_reply_boundary', view: 'notice', sessionId });
    assert.equal(p.body.ok, true);
    assert.equal(p.body.buyerReplyBoundary.source, 'current_request');
    assert.equal(p.body.persisted, false);
    assert.equal(p.body.persistError, 'trace');
    const traceBody = buyerRawBody(BUYER_INPUT, { sessionId, requestId: 'req-e5c-trace' });
    const r = await call(traceEnv.server, 'POST', '/rewrite', traceBody);
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 400));
    assert.equal(r.body.buyerReplyBoundary.source, 'current_request');
    assert.equal(r.body.buyerReplyBoundary.candidateCheck.passed, true);
    assert.equal(r.body.persisted, false);
    assert.equal(r.body.outcome.retention.reason, 'trace');
    const s = await call(traceEnv.server, 'POST', '/rewrite/stream', { ...traceBody, requestId: 'req-e5c-trace-s' });
    const done = streamEvents(s.raw).find((event) => event.type === 'done');
    assert.ok(done, `流式 trace 应有 done: ${s.raw.slice(0, 300)}`);
    assert.equal(done!.payload.buyerReplyBoundary.source, 'current_request');
    assert.equal(done!.payload.buyerReplyBoundary.candidateCheck.passed, true);
    assert.equal(done!.payload.persisted, false);
    assert.equal(done!.payload.outcome.retention.reason, 'trace');
    assert.equal(existsSync(join(traceEnv.dir, RESULTS_FILE)), false, 'trace 不得写 results');
    const hist = await call(traceEnv.server, 'GET', `/history?sessionId=${sessionId}`);
    assert.equal(hist.body.items.length, 0);
    const state = await call(traceEnv.server, 'GET', '/state');
    assert.equal(JSON.stringify(state.body).includes('buyerReplyBoundary'), false, 'state/lastRewrite 不新增持久化字段');
    assert.equal(traceEnv.fetchCalls(), 0);
  } finally {
    traceEnv.cleanup();
  }

  const noPersistEnv = mountRoute({
    profile: defaultProfile({ persistence: { enabled: false } }),
    llm: { complete: async () => ({ text: CHINESE_CANDIDATE }) },
  });
  try {
    const c = await call(noPersistEnv.server, 'POST', '/constraints', { text: BUYER_INPUT, template: 'buyer_reply_boundary', sessionId: 'sess-e5c-nopersist' });
    assert.equal(c.body.ok, true, JSON.stringify(c.body).slice(0, 300));
    assert.equal(c.body.buyerReplyBoundary.source, 'current_request');
    assert.equal(c.body.persisted, false);
    assert.equal(c.body.persistError, 'persistence_disabled');
    const p = await call(noPersistEnv.server, 'POST', '/preview', { text: BUYER_INPUT, template: 'buyer_reply_boundary', view: 'notice', sessionId: 'sess-e5c-nopersist' });
    assert.equal(p.body.ok, true);
    assert.equal(p.body.buyerReplyBoundary.source, 'current_request');
    assert.equal(p.body.persisted, false);
    const body = buyerRawBody(BUYER_INPUT, { sessionId: 'sess-e5c-nopersist', requestId: 'req-e5c-nopersist' });
    const r = await call(noPersistEnv.server, 'POST', '/rewrite', body);
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 400));
    assert.equal(r.body.buyerReplyBoundary.source, 'current_request');
    assert.equal(r.body.buyerReplyBoundary.candidateCheck.passed, true);
    assert.equal(r.body.persisted, false);
    assert.equal(r.body.outcome.retention.reason, 'persistence_disabled');
    const s = await call(noPersistEnv.server, 'POST', '/rewrite/stream', { ...body, requestId: 'req-e5c-nopersist-s' });
    const done = streamEvents(s.raw).find((event) => event.type === 'done');
    assert.ok(done);
    assert.equal(done!.payload.buyerReplyBoundary.source, 'current_request');
    assert.equal(done!.payload.persisted, false);
    assert.equal(existsSync(join(noPersistEnv.dir, RESULTS_FILE)), false);
    const hist = await call(noPersistEnv.server, 'GET', '/history?sessionId=sess-e5c-nopersist');
    assert.equal(hist.body.items.length, 0);

    const secret = 'sk-e5csensitive1234567890';
    const sensitive = await call(noPersistEnv.server, 'POST', '/constraints', { text: `收件人：买家 ${secret}`, template: 'buyer_reply_boundary' });
    assert.equal(sensitive.body.ok, false);
    assert.equal(hasKey(sensitive.body, 'buyerReplyBoundary'), false);
    assert.equal(sensitive.raw.includes(secret), false);
    const sensitiveStream = await call(noPersistEnv.server, 'POST', '/rewrite/stream', {
      ...body,
      text: `补充 ${secret}`,
      sessionId: 'sess-e5c-sensitive',
      requestId: 'req-e5c-sensitive',
    });
    const sensitiveEvents = streamEvents(sensitiveStream.raw);
    assert.equal(sensitiveEvents.some((event) => event.type === 'done'), false);
    assert.ok(sensitiveEvents.some((event) => event.type === 'error'));
    assert.equal(JSON.stringify(sensitiveEvents).includes('"buyerReplyBoundary"'), false);
    assert.equal(JSON.stringify(sensitiveEvents).includes(secret), false);

    const empty = await call(noPersistEnv.server, 'POST', '/constraints', { text: '', template: 'buyer_reply_boundary' });
    assert.equal(empty.body.ok, false);
    assert.equal(hasKey(empty.body, 'buyerReplyBoundary'), false);
    const tooLong = await call(noPersistEnv.server, 'POST', '/constraints', { text: '字'.repeat(100000), template: 'buyer_reply_boundary' });
    assert.equal(tooLong.body.ok, false);
    assert.equal(hasKey(tooLong.body, 'buyerReplyBoundary'), false);
    noPersistEnv.allow.value = false;
    const denied = await call(noPersistEnv.server, 'POST', '/constraints', { text: BUYER_INPUT, template: 'buyer_reply_boundary' });
    assert.equal(denied.body.ok, false);
    assert.equal(hasKey(denied.body, 'buyerReplyBoundary'), false);
    const deniedStream = await call(noPersistEnv.server, 'POST', '/rewrite/stream', body);
    const deniedEvents = streamEvents(deniedStream.raw);
    assert.ok(deniedEvents.some((event) => event.type === 'error'));
    assert.equal(JSON.stringify(deniedEvents).includes('"buyerReplyBoundary"'), false);
    assert.equal(existsSync(join(noPersistEnv.dir, RESULTS_FILE)), false);
    assert.equal(noPersistEnv.fetchCalls(), 0);
  } finally {
    noPersistEnv.cleanup();
  }
});

test('E5c ㉖ 客户端 buyer checkbox 默认 unchecked、可读标签/键盘可达/焦点可见；open/close 重置三项；不读写 localStorage；旧精确源码保持', async () => {
  const h = createHarness({ snapshot: makeSnapshot({ draft: BUYER_INPUT }) });
  assert.equal(h.storageWrites.length, 0);
  await openDrawer(h);
  const toggle = buyerToggleOf(h);
  assert.ok(toggle, 'buyer-reply-toggle checkbox 必须存在');
  assert.equal(toggle.type, 'input');
  assert.equal(toggle.props.type, 'checkbox');
  assert.equal(toggle.props.checked, false, '默认必须未勾选，不按关键词自动勾选');
  assert.equal(toggle.props.disabled === true, false);
  assert.equal(toggle.props.tabIndex === -1, false, '键盘可达');
  assert.ok(String(toggle.props['aria-label'] || '').includes('买家回复边界（试点）'));
  assert.ok(h.text(toggle.parent).includes('买家回复边界（试点）'), 'checkbox 应有可读标签');
  h.focus(toggle);
  focusIs(h, toggle, 'buyer checkbox 应可获得焦点');
  assert.equal(h.storageWrites.length, 0, '打开面板不写 localStorage');
  assert.ok(SOURCE.includes('.pe-buyer-reply-toggle input:focus-visible'), 'buyer checkbox 必须有可见焦点样式');
  assert.ok(SOURCE.includes("'data-pe-action': 'buyer-reply-toggle'"));
  assert.ok(SOURCE.includes("'data-pe-action': 'listing-fact-toggle'"));
  assert.ok(SOURCE.includes("'data-pe-action': 'ad-review-toggle'"));
  assert.ok(SOURCE.includes('.pe-ad-review-toggle input:focus-visible'));
  assert.ok(SOURCE.includes('.pe-listing-fact-toggle input:focus-visible'));
  for (const [needle, min] of [
    ["...(adReviewEnabled ? { template: 'ad_review' } : {})", 2],
    ["...(listingFactEnabled ? { template: 'listing_fact_check' } : {})", 2],
    ["...(buyerReplyEnabled ? { template: 'buyer_reply_boundary' } : {})", 2],
    ["body: JSON.stringify({ text: value, sessionId: WINDOW_SESSION_ID })", 1],
    ["body: JSON.stringify({ text: value, sessionId: WINDOW_SESSION_ID, template: 'listing_fact_check' })", 1],
    ["body: JSON.stringify({ text: value, sessionId: WINDOW_SESSION_ID, template: 'buyer_reply_boundary' })", 1],
    ["body: buyerReplyEnabled", 1],
    ["JSON.stringify({ ...requestBody, template: 'buyer_reply_boundary' })", 1],
    ['runStreamRewrite(controller, requestBody, operationState)', 1],
  ] as Array<[string, number]>) {
    assert.ok(SOURCE.split(needle).length - 1 >= min, `源码缺少/计数不足：${needle}`);
  }
  for (const setter of ['setBuyerReplyEnabled(false)', 'setAdReviewEnabled(false)', 'setListingFactEnabled(false)']) {
    assert.ok((SOURCE.split(setter).length - 1) >= 4, `${setter} 必须 >=4 处重置`);
  }
  assert.equal(/localStorage[^\n]*(buyerReply|listingFact|adReview|template)/i.test(SOURCE), false, '不得用 localStorage 持久化选择');
  assert.equal(/buyerReply[^\n]*localStorage/i.test(SOURCE), false);

  const beforeFetch = h.fetchCalls.length;
  setToggleNode(toggle, h, true);
  assert.equal(buyerToggleOf(h).props.checked, true);
  assert.equal(h.storageWrites.length, 0, '勾选不写 localStorage');
  assert.equal(h.fetchCalls.length, beforeFetch, '勾选不触发 fetch');

  setToggleNode(adReviewToggleOf(h), h, true);
  assert.equal(buyerToggleOf(h).props.checked, false);
  assert.equal(listingToggleOf(h).props.checked, false);
  assert.equal(adReviewToggleOf(h).props.checked, true);
  setToggleNode(listingToggleOf(h), h, true);
  assert.equal(buyerToggleOf(h).props.checked, false);
  assert.equal(adReviewToggleOf(h).props.checked, false);
  assert.equal(listingToggleOf(h).props.checked, true);
  setToggleNode(buyerToggleOf(h), h, true);
  const closeBtn = h.byClass('pe-btn-icon')[1];
  assert.ok(closeBtn, 'close button should exist');
  h.click(closeBtn);
  await h.settle();
  assert.equal(h.byClass('pe-drawer').length, 0);
  await openDrawer(h);
  assert.equal(buyerToggleOf(h).props.checked, false, '关闭重开必须重置 buyer false');
  assert.equal(adReviewToggleOf(h).props.checked, false, '关闭重开 adReview 也必须重置 false');
  assert.equal(listingToggleOf(h).props.checked, false, '关闭重开 listing 也必须重置 false');
  assert.equal(h.storageWrites.length, 0);
});

test('E5c ㉗ 三选一互斥、四请求点仅发单一 template；toggle 0 fetch/不改输入与当前结果；hint 要重新生成且不入 live；旧 UI 不回归', async () => {
  const h = createHarness({
    snapshot: makeSnapshot({ draft: BUYER_INPUT }),
    noticeBuyerReply: (req: any) => (req && req.template === 'buyer_reply_boundary' ? sampleBuyerBoundary() : undefined),
    rewriteBuyerReply: (body: any) => (body && body.template === 'buyer_reply_boundary' ? sampleBuyerBoundary() : undefined),
  });
  await openAndGenerate(h);
  const beforeFetch = h.fetchCalls.length;
  const beforeDraftCalls = h.inputCalls.setDraft.length;
  const beforeSnapshot = { ...h.snapshot };
  const beforeText = h.text(h.bodyNode());
  const beforeLive = h.liveText();
  assert.equal(h.byAttr('data-pe-buyer-reply', 'true').length, 0);
  assert.equal(h.byAttr('data-pe-buyer-reply-hint', 'true').length, 0);

  setToggleNode(buyerToggleOf(h), h, true);
  assert.equal(h.fetchCalls.length, beforeFetch, '勾选 buyer 必须 0 fetch');
  assert.equal(h.inputCalls.setDraft.length, beforeDraftCalls, '不改输入');
  assert.equal(h.inputCalls.send, 0);
  assert.equal(h.inputCalls.submit, 0);
  assert.deepEqual({ ...h.snapshot }, beforeSnapshot);
  assert.equal(h.text(h.bodyNode()).includes(beforeText.slice(0, 20)), true, '不改当前结果');
  assert.equal(h.liveText(), beforeLive, 'toggle 不得改变 live 播报');
  const hint = h.byAttr('data-pe-buyer-reply-hint', 'true')[0];
  assert.ok(hint, '旧结果按其他/未选模板生成时必须提示重新生成');
  assert.ok(h.text(hint).includes('重新生成'));
  assert.equal(h.liveText().includes('重新生成'), false, '提示不入 live');
  assert.equal(h.byAttr('data-pe-buyer-reply', 'true').length, 0, '未重生成前不伪造 buyer 区域');
  assert.equal(buyerToggleOf(h).props.checked, true);
  assert.equal(adReviewToggleOf(h).props.checked, false);
  assert.equal(listingToggleOf(h).props.checked, false);

  const beforeBuyerFetch = h.fetchCalls.length;
  await generateNotice(h);
  const constraintsBuyer = parseFetchBody(h.fetchCalls, (u) => u.includes('/prompt-enhancer/constraints'), beforeBuyerFetch);
  assert.deepEqual(constraintsBuyer, {
    text: BUYER_INPUT,
    sessionId: constraintsBuyer.sessionId,
    template: 'buyer_reply_boundary',
  });
  assert.equal(typeof constraintsBuyer.sessionId, 'string');
  assert.equal(hasKey(constraintsBuyer, 'adReview'), false);
  assert.equal(hasKey(constraintsBuyer, 'listingFactCheck'), false);
  assert.equal(h.byAttr('data-pe-buyer-reply', 'true').length, 1, '重新生成后渲染 buyer 区域');
  assert.equal(h.byAttr('data-pe-buyer-reply-hint', 'true').length, 0, '重生成匹配后提示消失');

  const beforeBuyerRw = h.fetchCalls.length;
  await generateFull(h);
  const rewriteBuyer = parseFetchBody(h.fetchCalls, (u) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(u), beforeBuyerRw);
  assert.equal(rewriteBuyer.template, 'buyer_reply_boundary');
  assert.equal(hasKey(rewriteBuyer, 'adReview'), false);
  assert.equal(hasKey(rewriteBuyer, 'listingFactCheck'), false);
  assert.ok(h.byAttr('data-pe-buyer-reply', 'true').length >= 1);

  const card = h.byAttr('data-pe-buyer-reply', 'true')[0];
  const cardText = h.text(card);
  const fetchBeforeMutual = h.fetchCalls.length;
  setToggleNode(adReviewToggleOf(h), h, true);
  assert.equal(buyerToggleOf(h).props.checked, false, '勾 adReview 必须取消 buyer');
  assert.equal(listingToggleOf(h).props.checked, false);
  assert.equal(adReviewToggleOf(h).props.checked, true);
  assert.equal(h.fetchCalls.length, fetchBeforeMutual, '切换互斥必须 0 fetch');
  assert.equal(h.text(h.byAttr('data-pe-buyer-reply', 'true')[0]), cardText, '切换不得篡改旧结果');
  assert.ok(h.byAttr('data-pe-buyer-reply-hint', 'true')[0], '旧 buyer 结果与当前选择不一致应提示重新生成');

  setToggleNode(listingToggleOf(h), h, true);
  assert.equal(buyerToggleOf(h).props.checked, false, '勾 listing 必须取消 buyer');
  assert.equal(adReviewToggleOf(h).props.checked, false, '勾 listing 必须取消 adReview');
  setToggleNode(buyerToggleOf(h), h, true);
  assert.equal(adReviewToggleOf(h).props.checked, false, '勾 buyer 必须取消 adReview');
  assert.equal(listingToggleOf(h).props.checked, false, '勾 buyer 必须取消 listing');
  setToggleNode(buyerToggleOf(h), h, false);
  assert.equal(adReviewToggleOf(h).props.checked, false);
  assert.equal(listingToggleOf(h).props.checked, false, '三项可全部取消');

  await switchTab(h, '追加约束');
  setToggleNode(adReviewToggleOf(h), h, true);
  const beforeAd = h.fetchCalls.length;
  await generateNotice(h);
  const constraintsAd = parseFetchBody(h.fetchCalls, (u) => u.includes('/prompt-enhancer/constraints'), beforeAd);
  assert.equal(constraintsAd.template, 'ad_review');
  assert.equal(hasKey(constraintsAd, 'buyerReplyBoundary'), false);
  const beforeAdRw = h.fetchCalls.length;
  await generateFull(h);
  const rewriteAd = parseFetchBody(h.fetchCalls, (u) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(u), beforeAdRw);
  assert.equal(rewriteAd.template, 'ad_review');
  assert.equal(hasKey(rewriteAd, 'buyerReplyBoundary'), false);

  await switchTab(h, '追加约束');
  setToggleNode(listingToggleOf(h), h, true);
  const beforeListing = h.fetchCalls.length;
  await generateNotice(h);
  const constraintsListing = parseFetchBody(h.fetchCalls, (u) => u.includes('/prompt-enhancer/constraints'), beforeListing);
  assert.equal(constraintsListing.template, 'listing_fact_check');
  assert.equal(hasKey(constraintsListing, 'adReview'), false);
  const beforeListingRw = h.fetchCalls.length;
  await generateFull(h);
  const rewriteListing = parseFetchBody(h.fetchCalls, (u) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(u), beforeListingRw);
  assert.equal(rewriteListing.template, 'listing_fact_check');

  await switchTab(h, '追加约束');
  setToggleNode(listingToggleOf(h), h, false);
  const beforeOff = h.fetchCalls.length;
  await generateNotice(h);
  const constraintsOff = parseFetchBody(h.fetchCalls, (u) => u.includes('/prompt-enhancer/constraints'), beforeOff);
  assert.equal(hasKey(constraintsOff, 'template'), false, '未选省略 template');
  const beforeOffRw = h.fetchCalls.length;
  await generateFull(h);
  const rewriteOff = parseFetchBody(h.fetchCalls, (u) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(u), beforeOffRw);
  assert.equal(hasKey(rewriteOff, 'template'), false);
  // E5a/E5b 原属性与提示不回归
  assert.ok(SOURCE.includes("'data-pe-listing-fact': 'true'"));
  assert.ok(SOURCE.includes("'data-pe-listing-fact-hint': 'true'"));
  assert.ok(SOURCE.includes("'data-pe-ad-review': 'true'"));
  assert.ok(SOURCE.includes("'data-pe-ad-review-hint': 'true'"));
  assert.equal(h.storageWrites.some((key: string) => /buyer|listing|adReview|template/i.test(key)), false);
});

test('E5c ㉘ UI data-pe-buyer-reply：六类/缺口逐项显示，缺失显示数据缺口/未提供，允许方案标可讨论未执行，无键不渲染', async () => {
  const h = createHarness({
    snapshot: makeSnapshot({ draft: BUYER_INPUT }),
    noticeBuyerReply: (req: any) => (req && req.template === 'buyer_reply_boundary' ? sampleBuyerBoundary() : undefined),
  });
  await openDrawer(h);
  setToggleNode(buyerToggleOf(h), h, true);
  await generateNotice(h);
  const card = h.byAttr('data-pe-buyer-reply', 'true')[0];
  assert.ok(card, '含 buyerReplyBoundary 时必须渲染 data-pe-buyer-reply');
  const cardText = h.text(card);
  for (const label of ['收件对象', '事实', '允许方案', '禁止承诺', '目标语言', '长度上限', '数据缺口']) {
    assert.ok(cardText.includes(label) || h.byAttr('data-pe-buyer-reply-section', label).length > 0, `界面缺少 ${label}`);
  }
  const sectionKeys = h.byAttr('data-pe-buyer-reply-section').map((n: any) => n.props['data-pe-buyer-reply-section']);
  for (const key of ['recipient', 'facts', 'allowedOptions', 'forbiddenPromises', 'language', 'wordLimit']) {
    assert.ok(sectionKeys.includes(key), `缺少 section ${key}: ${sectionKeys}`);
  }
  const allowedItems = h.byAttr('data-pe-buyer-reply-item', 'allowedOptions');
  assert.equal(allowedItems.length, 2);
  assert.equal(
    allowedItems.every((n: any) => n.props['data-pe-buyer-reply-semantics'] === 'discussable_unexecuted'),
    true,
  );
  for (const item of allowedItems) {
    assert.ok(h.text(item).includes('可讨论、未执行'), `允许方案必须标可讨论未执行: ${h.text(item)}`);
  }
  assert.ok(cardText.includes('原文') && cardText.includes('字段') && cardText.includes('text'));
  assert.ok(cardText.includes('中文') && cardText.includes('200 汉字') && cardText.includes('200字以内'));

  for (const hNeedle of ['.pe-buyer-reply-card', '.pe-buyer-reply-row', 'flex-wrap: wrap', 'overflow-wrap: anywhere']) {
    assert.ok(SOURCE.includes(hNeedle), `窄视口样式缺少 ${hNeedle}`);
  }
  assert.ok(h.liveNode(), 'live 区域仍存在');
  assert.equal(h.liveText().includes('收件对象：'), false, '旧 live 播报不被卡片内容污染');
  assert.equal(h.text(card).includes('可讨论、未执行'), true);

  const missing = createHarness({
    snapshot: makeSnapshot({ draft: '收件人：买家' }),
    noticeBuyerReply: (req: any) =>
      req && req.template === 'buyer_reply_boundary'
        ? sampleBuyerBoundary({
            recipient: null,
            facts: [],
            allowedOptions: [],
            forbiddenPromises: [],
            language: null,
            wordLimit: null,
            gaps: [
              { field: 'recipient', code: 'missing', message: '未明确提供收件对象 / recipient not provided' },
              { field: 'facts', code: 'missing', message: '未明确提供事实 / facts not provided' },
              { field: 'allowedOptions', code: 'missing', message: '未明确提供可用方案 / allowed options not provided' },
              { field: 'forbiddenPromises', code: 'missing', message: '未明确提供禁止承诺 / forbidden promises not provided' },
              { field: 'language', code: 'missing', message: '未明确指定回复语言 / target language not provided' },
              { field: 'wordLimit', code: 'missing', message: '未明确指定长度上限 / word limit not provided' },
            ],
          })
        : undefined,
  });
  await openDrawer(missing);
  setToggleNode(buyerToggleOf(missing), missing, true);
  await generateNotice(missing);
  const missingCard = missing.byAttr('data-pe-buyer-reply', 'true')[0];
  assert.ok(missingCard);
  const missingText = missing.text(missingCard);
  assert.ok((missingText.match(/数据缺口 \/ 未提供/g) || []).length >= 6, '六类缺失不得空白，应显示数据缺口/未提供');
  assert.ok(missingText.includes('缺失'));
  const gapNodes = missing.byAttr('data-pe-buyer-reply-gap');
  assert.equal(gapNodes.length, 6);
  assert.equal(gapNodes.every((n: any) => n.props['data-pe-buyer-reply-gap-code'] === 'missing'), true);
  assert.ok(missingText.includes('未明确提供事实'));

  const noKey = createHarness({ snapshot: makeSnapshot({ draft: BUYER_INPUT }) });
  await openDrawer(noKey);
  setToggleNode(buyerToggleOf(noKey), noKey, true);
  await generateNotice(noKey);
  assert.equal(noKey.byAttr('data-pe-buyer-reply', 'true').length, 0, '无 buyerReplyBoundary 键不渲染');
});

test('E5c ㉙ 纯函数确定性、不修改入参、0 真模型/0 真外连/0 真等待；B07 计数对齐；旧接口不破坏', () => {
  const frozenInput = { text: BUYER_INPUT };
  const beforeInput = JSON.stringify(frozenInput);
  const b1 = buildBuyerReplyBoundary(frozenInput);
  const b2 = buildBuyerReplyBoundary(frozenInput);
  assert.deepEqual(b1, b2);
  assert.equal(JSON.stringify(frozenInput), beforeInput, 'builder 不得修改入参');
  const beforeBoundary = JSON.stringify(b1);
  const c1 = validateBuyerReplyCandidate(CHINESE_CANDIDATE, b1, BUYER_INPUT);
  const c2 = validateBuyerReplyCandidate(CHINESE_CANDIDATE, b1, BUYER_INPUT);
  assert.deepEqual(c1, c2);
  assert.deepEqual(b1.candidateCheck, { passed: true, blocked: false, reasonCodes: [] }, 'validate 不得修改 boundary');
  const withCheck = withBuyerReplyCandidateCheck(b1, CHINESE_CANDIDATE, BUYER_INPUT);
  const withCheck2 = withBuyerReplyCandidateCheck(b1, CHINESE_CANDIDATE, BUYER_INPUT);
  assert.deepEqual(withCheck, withCheck2);
  assert.equal(JSON.stringify(b1), beforeBoundary, 'withBuyerReplyCandidateCheck 不得修改入参');
  assert.notEqual(withCheck, b1);
  assert.equal(withCheck.candidateCheck.passed, true);
  const blocked = withBuyerReplyCandidateCheck(b1, buyerCandidate({ allowedLine: '- 已为您退款' }), BUYER_INPUT);
  assert.equal(blocked.candidateCheck.passed, false);
  assert.equal(blocked.candidateCheck.blocked, true);
  assert.equal(b1.candidateCheck.passed, true, '失败校验不得污染原 boundary');
  assert.deepEqual(withBuyerReplyCandidateCheck(b1, buyerCandidate({ allowedLine: '- 已为您退款' }), BUYER_INPUT), blocked);

  for (const [text, unit, b07] of [
    ['one two three', 'word', 'english_word'],
    ['你好世界abc', 'hanzi', 'hanzi'],
    ['你好\nabc', 'character', 'character'],
  ] as Array<[string, 'word' | 'hanzi' | 'character', 'english_word' | 'hanzi' | 'character']>) {
    assert.equal(countBuyerReplyBoundaryLength(text, unit), measureDeliverableLength(text, b07), `${unit} 必须对齐 B07 ${b07}`);
  }
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = (async () => {
    networkCalls += 1;
    throw new Error('纯函数禁止外连');
  }) as unknown as typeof fetch;
  try {
    buildBuyerReplyBoundary({ text: BUYER_INPUT });
    validateBuyerReplyCandidate(CHINESE_CANDIDATE, b1, BUYER_INPUT);
    renderBuyerReplyBoundaryTemplate(b1);
    assert.equal(networkCalls, 0, '纯函数不得触发任何外连');
  } finally {
    globalThis.fetch = originalFetch;
  }
  // 旧接口不破坏：默认约束与默认 rewrite 消息保持旧形状
  const config = resolveConfig({ profile: defaultProfile() as never });
  const basePack = buildConstraintPack(BUYER_INPUT, config)!;
  assert.equal(typeof basePack.constraintText, 'string');
  assert.equal(hasKey(basePack, 'template'), false);
  const baseMsg = buildRewriteMessages(BUYER_INPUT, 'zh');
  assert.equal(typeof baseMsg.system, 'string');
  assert.equal(typeof baseMsg.user, 'string');
});

test('E5c ㉚ A-92 路由 expand/refine 四字段与跨请求隔离；/constraints 与 /preview 仅用 {text}；空输入早退不生成不返回', async () => {
  const fields = {
    sourceText: '收件人：买家',
    constraintText: '订单号：A12345',
    baseText: '允许方案：退款/补发',
    text: '目标语言：中文\n200字以内',
  };
  const expected = buildBuyerReplyBoundary(fields);
  assert.deepEqual(expected.sourceFields, ['sourceText', 'constraintText', 'baseText', 'text']);
  assert.equal(expected.recipient?.sourceField, 'sourceText');
  assert.equal(expected.facts[0]?.sourceField, 'constraintText');
  assert.equal(expected.allowedOptions[0]?.sourceField, 'baseText');
  assert.equal(expected.language?.sourceField, 'text');
  assert.equal(expected.wordLimit?.sourceField, 'text');
  assert.equal(expected.gaps.length, 1, '仅缺 forbiddenPromises');

  let calls = 0;
  const env = mountRoute({
    llm: {
      complete: async () => {
        calls += 1;
        return { text: calls === 1 ? COMPACT_CHINESE_CANDIDATE : '### 收件对象\n客户\n### 事实\n暂无\n### 允许方案\n- 可讨论退款，需您确认后\n### 禁承诺\n- 无法承诺全额退款\n### 目标语言\n中文\n### 长度上限\n200字以内' };
      },
    },
  });
  try {
    const expandBody = {
      stage: 'expand',
      ...fields,
      tier: 'standard',
      sessionId: 'sess-e5c-expand',
      requestId: 'req-e5c-expand',
      projectId: PROJECT_A,
      template: 'buyer_reply_boundary',
    };
    const r = await call(env.server, 'POST', '/rewrite', expandBody);
    assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 500));
    assert.deepEqual(r.body.buyerReplyBoundary.sourceFields, ['sourceText', 'constraintText', 'baseText', 'text']);
    assert.equal(r.body.buyerReplyBoundary.recipient?.sourceField, 'sourceText');
    assert.equal(r.body.buyerReplyBoundary.facts[0]?.sourceField, 'constraintText');
    assert.equal(r.body.buyerReplyBoundary.allowedOptions[0]?.sourceField, 'baseText');
    assert.equal(r.body.buyerReplyBoundary.language?.sourceField, 'text');
    assert.equal(r.body.buyerReplyBoundary.wordLimit?.sourceField, 'text');

    const second = await call(env.server, 'POST', '/rewrite', buyerRawBody('收件人：客户', { sessionId: 'sess-e5c-leak', requestId: 'req-e5c-leak' }));
    assert.equal(second.body.ok, true, JSON.stringify(second.body).slice(0, 500));
    const sb = second.body.buyerReplyBoundary;
    assert.equal(sb.recipient?.value, '客户');
    assert.deepEqual(sb.facts, []);
    assert.deepEqual(sb.allowedOptions, []);
    assert.deepEqual(sb.forbiddenPromises, []);
    assert.equal(sb.language, null);
    assert.equal(sb.wordLimit, null);
    assert.equal(JSON.stringify(sb).includes('A12345'), false, '跨请求不得泄漏旧订单号');
    assert.equal(JSON.stringify(sb).includes('退款'), false, '跨请求不得泄漏旧方案');
    assert.deepEqual(sb.sourceFields, ['text']);

    const c = await call(env.server, 'POST', '/constraints', {
      text: '收件人：买家',
      template: 'buyer_reply_boundary',
      sourceText: '订单号：A99999',
      constraintText: '允许方案：全额退款',
      baseText: '目标语言：英文',
      text2: '200字以内',
    } as any);
    assert.equal(c.body.ok, true, JSON.stringify(c.body).slice(0, 300));
    assert.deepEqual(c.body.buyerReplyBoundary.sourceFields, ['text']);
    assert.equal(c.body.buyerReplyBoundary.recipient?.value, '买家');
    assert.deepEqual(c.body.buyerReplyBoundary.facts, []);
    assert.deepEqual(c.body.buyerReplyBoundary.allowedOptions, []);
    assert.equal(JSON.stringify(c.body.buyerReplyBoundary).includes('A99999'), false);
    assert.equal(JSON.stringify(c.body.buyerReplyBoundary).includes('全额退款'), false);

    const p = await call(env.server, 'POST', '/preview', {
      text: '收件人：买家',
      template: 'buyer_reply_boundary',
      view: 'notice',
      sourceText: '订单号：A99999',
      constraintText: '允许方案：全额退款',
    } as any);
    assert.equal(p.body.ok, true);
    assert.deepEqual(p.body.buyerReplyBoundary.sourceFields, ['text']);
    assert.equal(JSON.stringify(p.body.buyerReplyBoundary).includes('A99999'), false);

    const emptyC = await call(env.server, 'POST', '/constraints', { text: '', template: 'buyer_reply_boundary' });
    assert.equal(emptyC.body.ok, false);
    assert.equal(hasKey(emptyC.body, 'buyerReplyBoundary'), false);
    const emptyP = await call(env.server, 'POST', '/preview', { text: '', template: 'buyer_reply_boundary', view: 'notice' });
    assert.equal(emptyP.body.ok, false);
    assert.equal(hasKey(emptyP.body, 'buyerReplyBoundary'), false);
    const emptyR = await call(env.server, 'POST', '/rewrite', buyerRawBody(''));
    assert.equal(emptyR.body.ok, false);
    assert.equal(hasKey(emptyR.body, 'buyerReplyBoundary'), false);
    const emptyS = await call(env.server, 'POST', '/rewrite/stream', buyerRawBody('', { requestId: 'req-e5c-empty-s' }));
    const emptyEvents = streamEvents(emptyS.raw);
    assert.equal(emptyEvents.some((event) => event.type === 'done' && event.payload?.ok === true), false);
    assert.equal(JSON.stringify(emptyEvents).includes('"buyerReplyBoundary"'), false);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

