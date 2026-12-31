import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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
import {
  RETENTION_LAYERS,
  CLEANUP_LAYERS,
  RETENTION_NOTICE,
  RETENTION_FIRST_USE_HINT,
  buildRetentionInfo,
} from '../src/core/retention.js';
import {
  SCENARIO_PACK_IDS,
  FEEDBACK_REASON_CODES,
  FEEDBACK_SHARED_ORIGINAL_MAX_LENGTH,
  SCENARIO_PREFERENCE_PREFIX,
  scenarioPreferenceStorageKey,
  serializeProjectScenarioPreference,
  parseProjectScenarioPreference,
  resolveScenarioSelection,
  sanitizeFeedbackReasons,
  sanitizeFeedbackShare,
} from '../src/core/scenario-preferences.js';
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
  const storageReads: string[] = [];
  const timers: any[] = [];
  const inputCalls = {
    setDraft: [] as string[],
    setSelection: [] as any[],
    send: 0,
    submit: 0,
  };
  let snapshot: any = options.snapshot === undefined ? makeSnapshot() : options.snapshot;
  let noticePayload = options.noticePayload || defaultNoticePayload();
  let stateProjectId = typeof options.projectId === 'string' ? options.projectId : 'proj-1';
  let statePersistenceEnabled = options.persistenceEnabled !== false;
  let stateTraceEnabled = options.traceEnabled === true;
  let feedbackFailOnce = options.feedbackFailOnce === true;
  const feedbackCalls: any[] = [];
  const feedbackCounts = { up: Number(options.feedbackUp || 0), down: Number(options.feedbackDown || 0) };
  const storageFaults = {
    failRemoveKeys: new Set<string>(),
    failGetKeys: new Set<string>(),
    failSetKeys: new Set<string>(),
    failLength: false,
  };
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
      const name = String(key);
      storageReads.push(name);
      if (storageFaults.failGetKeys.has(name)) throw new Error('storage_get_failed');
      return storage.has(name) ? storage.get(name) : null;
    },
    setItem(key: string, value: string) {
      const name = String(key);
      if (storageFaults.failSetKeys.has(name)) throw new Error('storage_set_failed');
      storageWrites.push(name);
      storage.set(name, String(value));
    },
    removeItem(key: string) {
      const name = String(key);
      if (storageFaults.failRemoveKeys.has(name)) throw new Error('storage_remove_failed');
      storage.delete(name);
    },
    key(index: number) {
      if (storageFaults.failLength) throw new Error('storage_length_failed');
      return Array.from(storage.keys())[index] ?? null;
    },
    get length() {
      if (storageFaults.failLength) throw new Error('storage_length_failed');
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
        projectId: stateProjectId,
        persistenceEnabled: statePersistenceEnabled,
        trace: { enabled: stateTraceEnabled },
        policy: { allowed: true, channels: { localTemplate: true } },
      };
    } else if (u.includes('/prompt-enhancer/feedback')) {
      let reqBody: any = {};
      try {
        reqBody = JSON.parse(String(init && init.body ? init.body : '{}'));
      } catch {
        reqBody = {};
      }
      feedbackCalls.push(reqBody);
      if (feedbackFailOnce) {
        feedbackFailOnce = false;
        payload = { ok: false, error: 'feedback_stub_failed' };
      } else {
        if (reqBody.verdict === 'up') feedbackCounts.up += 1;
        else if (reqBody.verdict === 'down') feedbackCounts.down += 1;
        payload = {
          ok: true,
          sharedOriginalStored: Boolean(reqBody.shareOriginal === true && typeof reqBody.sharedText === 'string'),
          feedback: { ...feedbackCounts },
        };
      }
    } else if (u.includes('/prompt-enhancer/cleanup')) {
      const layers = [
        'results',
        'history',
        'session',
        'cloudCache',
        'idempotency',
        'feedback',
        'audit',
        'diagnostics',
        'client.versions',
      ].map((id) => ({ id, status: 'cleared', retryable: false, removed: 1 }));
      const preserved = [
        { id: 'serviceConfig', status: 'skipped', retryable: false },
        { id: 'host', status: 'skipped', retryable: false },
      ];
      const allLayers = [...layers, ...preserved];
      const method = init && init.method ? String(init.method).toUpperCase() : 'GET';
      if (method === 'POST') {
        payload = {
          ok: true,
          partial: false,
          retryable: false,
          layers: allLayers,
          preserved,
          summary: { cleared: layers.length, failed: 0, skipped: preserved.length, kept: preserved.length },
        };
      } else {
        payload = {
          ok: true,
          layers: allLayers.map((layer) => ({
            ...layer,
            willClear: layer.status === 'cleared',
          })),
        };
      }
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
    storage,
    storageWrites,
    storageReads,
    storageFaults,
    localStorageObj,
    feedbackCalls,
    feedbackCounts,
    client,
    languages,
    timers,
    get snapshot() {
      return snapshot;
    },
    setNoticePayload(next: any) {
      noticePayload = next;
    },
    setServerProject(next: string) {
      stateProjectId = String(next || '');
    },
    setPersistenceEnabled(next: boolean) {
      statePersistenceEnabled = next !== false;
    },
    setTraceEnabled(next: boolean) {
      stateTraceEnabled = next === true;
    },
    setFeedbackFailOnce(next: boolean) {
      feedbackFailOnce = next === true;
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

// ---------- E6a（E09）本地纯函数 / 客户端 / 路由测试（0 真模型 / 0 真外连 / 0 真等待） ----------
const PREF = (projectId: string) => `pe.scenarioPrefs.${projectId}`;

function hasKey(obj: any, key: string) {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function parseFetchBody(calls: any[], match: (url: string) => boolean, fromIndex = 0) {
  const found = calls.slice(fromIndex).filter((item) => match(item.url)).pop();
  assert.ok(found, 'expected fetch call not found');
  return JSON.parse(String(found.init && found.init.body ? found.init.body : '{}'));
}

function setCheckbox(h: any, node: any, checked: boolean) {
  assert.ok(node, 'checkbox node should exist');
  assert.equal(typeof node.props.onChange, 'function');
  node.props.onChange({ target: { checked } });
  h.flush();
}

function adToggle(h: any) {
  return h.byAttr('data-pe-action', 'ad-review-toggle')[0] || null;
}
function listingToggle(h: any) {
  return h.byAttr('data-pe-action', 'listing-fact-toggle')[0] || null;
}
function buyerToggle(h: any) {
  return h.byAttr('data-pe-action', 'buyer-reply-toggle')[0] || null;
}
function toggleStates(h: any) {
  return {
    ad: Boolean(adToggle(h) && adToggle(h).props.checked),
    listing: Boolean(listingToggle(h) && listingToggle(h).props.checked),
    buyer: Boolean(buyerToggle(h) && buyerToggle(h).props.checked),
  };
}

function prefWrites(h: any) {
  return h.storageWrites.filter((key: string) => String(key).startsWith(SCENARIO_PREFERENCE_PREFIX));
}
function prefReads(h: any) {
  return h.storageReads.filter((key: string) => String(key).startsWith(SCENARIO_PREFERENCE_PREFIX));
}

async function closePanel(h: any) {
  const closeBtn = h.filter((n: any) => n.type === 'button' && h.text(n) === '×')[0];
  assert.ok(closeBtn, 'close button should exist');
  h.click(closeBtn);
  await h.settle();
}

async function openDiag(h: any) {
  const more = h.byAttr('aria-haspopup', 'menu')[0];
  assert.ok(more, 'menu trigger should exist');
  h.click(more);
  h.flush();
  const items = h.filter((n: any) => n.props && n.props.role === 'menuitem');
  assert.ok(items.length >= 1, 'menu items should exist');
  h.click(items[0]);
  await h.settle();
}

async function openHistoryOverlay(h: any) {
  const more = h.byAttr('aria-haspopup', 'menu')[0];
  assert.ok(more, 'menu trigger should exist');
  h.click(more);
  h.flush();
  const items = h.filter((n: any) => n.props && n.props.role === 'menuitem');
  assert.ok(items.length >= 2, 'history menu item should exist');
  h.click(items[1]);
  await h.settle();
}

async function refreshServerState(h: any) {
  await openDiag(h);
  const refresh = h.byAction('refresh-state')[0];
  assert.ok(refresh, 'refresh-state button should exist');
  h.click(refresh);
  await h.settle();
  const back = h.byClass('pe-back')[0];
  if (back) {
    h.click(back);
    await h.settle();
  }
}

async function restoreFirstVersion(h: any) {
  await openHistoryOverlay(h);
  const versionBtn = h.byClass('pe-hist-item')[0];
  assert.ok(versionBtn, 'version item should exist');
  h.click(versionBtn);
  h.flush();
  const confirm = h.byAttr('data-pe-action', 'restore-confirm')[0];
  assert.ok(confirm, 'restore-confirm should appear');
  h.click(confirm);
  await h.settle();
}

function downFeedbackButton(h: any) {
  const btn = h.byAction('feedback-down')[0];
  assert.ok(btn, 'feedback-down button should exist');
  return btn;
}
function upFeedbackButton(h: any) {
  const btn = h.byAction('feedback-up')[0];
  assert.ok(btn, 'feedback-up button should exist');
  return btn;
}
function reasonInput(h: any, code: string) {
  return h.byAttr('data-pe-reason', code)[0] || null;
}
function shareCheckbox(h: any) {
  return h.byAttr('data-pe-action', 'feedback-share-original')[0] || null;
}
function feedbackSubmitButton(h: any) {
  const btn = h.byAction('feedback-submit')[0];
  assert.ok(btn, 'feedback-submit button should exist');
  return btn;
}

function feedbackBodies(h: any) {
  return h.feedbackCalls;
}

function lastFeedbackBody(h: any) {
  const calls = feedbackBodies(h);
  assert.ok(calls.length > 0, 'feedback request should be recorded');
  return calls[calls.length - 1];
}

function readFeedbackLines(dir: string) {
  const file = join(dir, 'feedback.jsonl');
  if (!existsSync(file)) return [] as any[];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function filesContaining(dir: string, needle: string, excludeFile?: string) {
  const hits: string[] = [];
  for (const name of readdirSync(dir)) {
    if (excludeFile && name === excludeFile) continue;
    const full = join(dir, name);
    try {
      const text = readFileSync(full, 'utf8');
      if (text.includes(needle)) hits.push(name);
    } catch {
      // 目录/二进制探针文件跳过
    }
  }
  return hits;
}

function startDelayedFeedback(server: ReturnType<typeof makeWebServer>, payload: unknown) {
  const url = `${PREVIEW_ROUTE_PREFIX}/feedback`;
  const handler = findHandler(server, url);
  assert.ok(handler, 'feedback handler should be mounted');
  const req = new Readable({ read() {} }) as any;
  req.method = 'POST';
  req.url = url;
  const res = makeRes();
  const promise = Promise.resolve(handler(req, res) as any).then(() => {
    const raw = res.out.body;
    return { status: res.out.status, raw, body: raw.trim() ? JSON.parse(raw) : {} };
  });
  return {
    release() {
      req.push(Buffer.from(JSON.stringify(payload), 'utf8'));
      req.push(null);
    },
    promise,
  };
}

// E6a ① 纯函数：SCENARIO_PACK_IDS 与 serialize/parse 正反例
test('E6a ① 纯函数：SCENARIO_PACK_IDS 恰三值；serialize/parse 正反例 fail-closed 不抛错不猜默认', () => {
  assert.deepEqual([...SCENARIO_PACK_IDS], ['ad_review', 'listing_fact_check', 'buyer_reply_boundary']);
  assert.equal(FEEDBACK_REASON_CODES.length, 9);
  assert.equal(scenarioPreferenceStorageKey(' proj-A '), `${SCENARIO_PREFERENCE_PREFIX}proj-A`);
  for (const badId of ['', '   ', null, undefined, 42, {}, []]) {
    assert.equal(scenarioPreferenceStorageKey(badId), null);
  }
  const fixedNow = '2026-12-30T01:02:03.000Z';
  for (const template of ['ad_review', 'listing_fact_check', 'buyer_reply_boundary', 'none']) {
    const raw = serializeProjectScenarioPreference('proj-A', template, fixedNow);
    assert.ok(raw);
    assert.deepEqual(JSON.parse(raw!), { v: 1, template, savedAt: fixedNow });
    assert.deepEqual(parseProjectScenarioPreference(raw), { v: 1, template, savedAt: fixedNow });
  }
  assert.equal(serializeProjectScenarioPreference('', 'ad_review', fixedNow), null);
  assert.equal(serializeProjectScenarioPreference('   ', 'ad_review', fixedNow), null);
  assert.equal(serializeProjectScenarioPreference(null as any, 'ad_review', fixedNow), null);
  for (const badTemplate of ['unknown', '', 'AD_REVIEW', null, undefined, 1, {}]) {
    assert.equal(serializeProjectScenarioPreference('proj-A', badTemplate as any, fixedNow), null);
  }
  assert.equal(serializeProjectScenarioPreference('proj-A', 'ad_review', '' as any), null);
  assert.equal(serializeProjectScenarioPreference('proj-A', 'ad_review', Number.NaN), null);

  const invalidRaws: unknown[] = [
    '',
    '   ',
    '{',
    'null',
    '[]',
    '123',
    '"text"',
    '{}',
    JSON.stringify({ v: 2, template: 'ad_review', savedAt: fixedNow }),
    JSON.stringify({ template: 'ad_review', savedAt: fixedNow }),
    JSON.stringify({ v: 1, template: 'unknown', savedAt: fixedNow }),
    JSON.stringify({ v: 1, template: 3, savedAt: fixedNow }),
    JSON.stringify({ v: 1, template: 'ad_review' }),
    JSON.stringify({ v: 1, template: 'ad_review', savedAt: '' }),
    JSON.stringify({ v: 1, template: 'ad_review', savedAt: '   ' }),
    null,
    42,
    {},
    ['ad_review'],
  ];
  for (const raw of invalidRaws) {
    assert.equal(parseProjectScenarioPreference(raw), null, `invalid preference should fail closed: ${String(raw)}`);
  }
});

// E6a ② 纯函数：resolveScenarioSelection 与 sanitizeFeedbackReasons
test('E6a ② 纯函数：resolveScenarioSelection 互斥/空态；sanitizeFeedbackReasons 幂等保序上限不改入参', () => {
  assert.equal(resolveScenarioSelection({ adReviewEnabled: true, listingFactEnabled: false, buyerReplyEnabled: false }), 'ad_review');
  assert.equal(resolveScenarioSelection({ adReviewEnabled: false, listingFactEnabled: true, buyerReplyEnabled: false }), 'listing_fact_check');
  assert.equal(resolveScenarioSelection({ adReviewEnabled: false, listingFactEnabled: false, buyerReplyEnabled: true }), 'buyer_reply_boundary');
  assert.equal(resolveScenarioSelection({ adReviewEnabled: false, listingFactEnabled: false, buyerReplyEnabled: false }), null);
  assert.equal(resolveScenarioSelection({ adReviewEnabled: true, listingFactEnabled: true, buyerReplyEnabled: false }), null);
  assert.equal(resolveScenarioSelection(null), null);
  assert.equal(resolveScenarioSelection([]), null);

  const input = ['wrong_length', 'inaccurate', 'wrong_length', 'bogus', '', 7, null, 'other', 'missing_requirement'];
  const snapshot = input.slice();
  const once = sanitizeFeedbackReasons(input);
  assert.deepEqual(once, ['wrong_length', 'inaccurate', 'other', 'missing_requirement']);
  assert.deepEqual(input, snapshot, '不得修改入参');
  assert.deepEqual(sanitizeFeedbackReasons(once), once, '幂等');
  assert.equal(sanitizeFeedbackReasons([...FEEDBACK_REASON_CODES, ...FEEDBACK_REASON_CODES]).length, 9);
  for (const bad of [null, undefined, 1, 'inaccurate', {}, { 0: 'other' }, true]) {
    assert.deepEqual(sanitizeFeedbackReasons(bad), []);
  }
  assert.deepEqual(sanitizeFeedbackReasons(['note: free text', 'comment', 'originalText', 'sourceText']), []);
  assert.equal(JSON.stringify(once).includes('note'), false);
});

// E6a ③ 纯函数：sanitizeFeedbackShare 严格 true / 非空 / 20000 字符口径 / 逐字不改入参
test('E6a ③ 纯函数：sanitizeFeedbackShare 严格 true / 非空 / UTF-16 20000 上限逐字保留否则 null', () => {
  const exact = '  原文🪶line1\nline2  ';
  const shared = sanitizeFeedbackShare(true, exact);
  assert.deepEqual(shared, { sharedOriginal: exact });
  assert.equal((shared as any).sharedOriginal, exact, '逐字保留，不 trim 不截断');
  assert.equal((shared as any).sharedText, undefined);
  assert.equal((shared as any).note, undefined);
  assert.equal(FEEDBACK_SHARED_ORIGINAL_MAX_LENGTH, 20000);
  const max = 'a'.repeat(20000);
  assert.deepEqual(sanitizeFeedbackShare(true, max), { sharedOriginal: max });
  assert.equal(sanitizeFeedbackShare(true, 'a'.repeat(20001)), null, '超 20000 不截断不半写');
  // 口径固定为 JS string.length（UTF-16 code units）：20000 个 'a' 接受，20001 拒绝
  for (const badShare of [undefined, null, false, 'true', 1, 0, {}, [], '1']) {
    assert.equal(sanitizeFeedbackShare(badShare, '非空原文'), null, `严格 true 才接受：${String(badShare)}`);
  }
  for (const badText of [undefined, null, 123, {}, [], '', '   ', '\n\t ']) {
    assert.equal(sanitizeFeedbackShare(true, badText), null);
  }
  const obj = { text: '不可变' };
  assert.equal(sanitizeFeedbackShare(true, obj as any), null);
  assert.deepEqual(obj, { text: '不可变' });
});

// E6a ④ 客户端默认关闭：无项目偏好三 checkbox unchecked、关闭重开重置三项 false、省略 template
test('E6a ④ 客户端默认关闭：无偏好三 checkbox 默认 unchecked，关闭重开重置三项 false 且请求省略 template', async () => {
  const h = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '原始需求：请写一段产品介绍' }) });
  await openDrawer(h);
  assert.deepEqual(toggleStates(h), { ad: false, listing: false, buyer: false });
  await generateNotice(h);
  const body = parseFetchBody(h.fetchCalls, (url: string) => url.includes('/prompt-enhancer/constraints'));
  assert.equal(hasKey(body, 'template'), false, '全关闭时请求必须省略 template');
  setCheckbox(h, adToggle(h), true);
  await closePanel(h);
  await openDrawer(h);
  assert.deepEqual(toggleStates(h), { ad: false, listing: false, buyer: false }, '无项目偏好时关闭重开必须重置三项 false');
  assert.equal(prefWrites(h).length, 0);
});

// E6a ⑤ 客户端旧三选一互斥与全关闭省略 template 不回归
test('E6a ⑤ 客户端旧三选一互斥/单独关闭不回归：全关闭省略 template，0 pref 写入', async () => {
  const h = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '原始需求：检查广告文案' }) });
  await openDrawer(h);
  setCheckbox(h, adToggle(h), true);
  assert.deepEqual(toggleStates(h), { ad: true, listing: false, buyer: false });
  setCheckbox(h, listingToggle(h), true);
  assert.deepEqual(toggleStates(h), { ad: false, listing: true, buyer: false });
  setCheckbox(h, buyerToggle(h), true);
  assert.deepEqual(toggleStates(h), { ad: false, listing: false, buyer: true });
  setCheckbox(h, buyerToggle(h), false);
  assert.deepEqual(toggleStates(h), { ad: false, listing: false, buyer: false }, '单独取消即该包 off，三者可全取消');
  await generateNotice(h);
  const body = parseFetchBody(h.fetchCalls, (url: string) => url.includes('/prompt-enhancer/constraints'));
  assert.equal(hasKey(body, 'template'), false);
  assert.equal(prefWrites(h).length, 0, '仅本次勾选默认不写项目偏好');
});

// E6a ⑥ 仅本次适用：勾选/取消只内存，0 storage 写 pref / 0 fetch / 不改输入结果版本；切项目清空
test('E6a ⑥ 仅本次适用：勾选/取消只改内存（0 pref 写/0 fetch/不改输入与版本），切项目清空', async () => {
  const h = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '原始需求：保持仅本次' }) });
  await openDrawer(h);
  const fetchBefore = h.fetchCalls.length;
  const draftWritesBefore = h.inputCalls.setDraft.length;
  const snapshotBefore = { ...h.snapshot };
  setCheckbox(h, adToggle(h), true);
  assert.equal(toggleStates(h).ad, true);
  assert.equal(prefWrites(h).length, 0);
  assert.equal(h.fetchCalls.length, fetchBefore, '勾选不触发 fetch');
  assert.equal(h.inputCalls.setDraft.length, draftWritesBefore, '不改输入');
  assert.deepEqual(h.snapshot, snapshotBefore, '不改输入快照');
  setCheckbox(h, adToggle(h), false);
  assert.deepEqual(toggleStates(h), { ad: false, listing: false, buyer: false });
  assert.equal(prefWrites(h).length, 0);
  assert.equal(h.fetchCalls.length, fetchBefore);
  // 勾选后切项目：旧内存选择清空，且不跨项目读写
  setCheckbox(h, listingToggle(h), true);
  h.setServerProject('proj-b');
  await refreshServerState(h);
  assert.deepEqual(toggleStates(h), { ad: false, listing: false, buyer: false });
  assert.equal(prefWrites(h).length, 0);
});

// E6a ⑦ 保存项目偏好：写 pe.scenarioPrefs.<project>，同项目重开恢复且请求只发 ad_review
test('E6a ⑦ 保存项目偏好：scenario-pref-save 写 {v:1,template,savedAt}；同项目重开恢复且只发 ad_review', async () => {
  const h = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '原始需求：广告复盘' }) });
  await openDrawer(h);
  setCheckbox(h, adToggle(h), true);
  const fetchBefore = h.fetchCalls.length;
  const draftBefore = h.inputCalls.setDraft.length;
  const saveBtn = h.byAction('scenario-pref-save')[0];
  assert.ok(saveBtn, 'scenario-pref-save button should exist');
  h.click(saveBtn);
  await h.settle();
  assert.equal(h.fetchCalls.length, fetchBefore, '保存偏好 0 fetch');
  assert.equal(h.inputCalls.setDraft.length, draftBefore);
  assert.equal(prefWrites(h).filter((k: string) => k === PREF('proj-a')).length, 1);
  const raw = h.storage.get(PREF('proj-a'));
  assert.ok(raw);
  const parsed = JSON.parse(raw!);
  assert.equal(parsed.v, 1);
  assert.equal(parsed.template, 'ad_review');
  assert.equal(typeof parsed.savedAt, 'string');
  assert.ok(parsed.savedAt.length > 10);
  assert.equal(h.byAttr('data-pe-scenario-pref', 'saved').length, 1);
  await closePanel(h);
  await openDrawer(h);
  assert.deepEqual(toggleStates(h), { ad: true, listing: false, buyer: false });
  await generateNotice(h);
  const constraintsBody = parseFetchBody(h.fetchCalls, (url: string) => url.includes('/prompt-enhancer/constraints'));
  assert.equal(constraintsBody.template, 'ad_review');
  assert.equal(hasKey(constraintsBody, 'listing_fact_check'), false);
  await generateFull(h);
  const rewriteBody = parseFetchBody(
    h.fetchCalls,
    (url: string) => /\/prompt-enhancer\/rewrite(?:\?|$)/.test(url),
  );
  assert.equal(rewriteBody.template, 'ad_review');
  assert.equal(hasKey(rewriteBody, 'listing_fact_check'), false);
  assert.equal(hasKey(rewriteBody, 'buyer_reply_boundary'), false);
  assert.ok(SOURCE.split("...(adReviewEnabled ? { template: 'ad_review' } : {})").length - 1 >= 2);
});

// E6a ⑧ 项目隔离：A/B 偏好互不覆盖，无 projectId 不持久化
test('E6a ⑧ 项目隔离：A 存 ad_review 不影响 B；B 存 listing；切回 A 恢复；无 projectId 不读写存储', async () => {
  const h = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '原始需求：项目隔离' }) });
  await openDrawer(h);
  setCheckbox(h, adToggle(h), true);
  h.click(h.byAction('scenario-pref-save')[0]);
  await h.settle();
  const rawA = h.storage.get(PREF('proj-a'));
  assert.equal(JSON.parse(rawA!).template, 'ad_review');
  h.setServerProject('proj-b');
  await refreshServerState(h);
  assert.deepEqual(toggleStates(h), { ad: false, listing: false, buyer: false }, 'B 无勾选');
  await generateNotice(h);
  const bodyB = parseFetchBody(
    h.fetchCalls,
    (url: string) => url.includes('/prompt-enhancer/constraints'),
    Math.max(0, h.fetchCalls.length - 5),
  );
  assert.equal(hasKey(bodyB, 'template'), false);
  setCheckbox(h, listingToggle(h), true);
  h.click(h.byAction('scenario-pref-save')[0]);
  await h.settle();
  assert.equal(JSON.parse(h.storage.get(PREF('proj-b'))!).template, 'listing_fact_check');
  assert.equal(h.storage.get(PREF('proj-a')), rawA, 'A 键不被 B 覆盖');
  h.setServerProject('proj-a');
  await refreshServerState(h);
  assert.deepEqual(toggleStates(h), { ad: true, listing: false, buyer: false });
  assert.equal(JSON.parse(h.storage.get(PREF('proj-b'))!).template, 'listing_fact_check');

  const hNo = createHarness({ projectId: '', snapshot: makeSnapshot({ draft: '原始需求：无项目' }) });
  await openDrawer(hNo);
  setCheckbox(hNo, adToggle(hNo), true);
  hNo.click(hNo.byAction('scenario-pref-save')[0]);
  await hNo.settle();
  assert.equal(prefWrites(hNo).length, 0, '无 projectId 不持久化');
  assert.equal(hNo.byAttr('data-pe-scenario-pref', 'local_only').length, 1);
  assert.equal([...hNo.storage.keys()].some((key) => String(key).startsWith(SCENARIO_PREFERENCE_PREFIX)), false);
});

// E6a ⑨ 单独关闭与清除：手动取消不改存储，保存 all-off 写 none，clear 删当前键不误删其他
test('E6a ⑨ 单独关闭/保存 none/清除：恢复后手动取消不改存储；保存全关闭写 none；clear 不误删其他项目键', async () => {
  const h = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '原始需求：单独关闭' }) });
  const fixedPrefA = serializeProjectScenarioPreference('proj-a', 'ad_review', '2026-12-30T00:00:00.000Z')!;
  const prefB = serializeProjectScenarioPreference('proj-b', 'listing_fact_check', '2026-12-30T00:00:00.000Z')!;
  h.storage.set(PREF('proj-a'), fixedPrefA);
  h.storage.set(PREF('proj-b'), prefB);
  await openDrawer(h);
  assert.deepEqual(toggleStates(h), { ad: true, listing: false, buyer: false });
  setCheckbox(h, adToggle(h), false);
  assert.deepEqual(toggleStates(h), { ad: false, listing: false, buyer: false });
  assert.equal(h.storage.get(PREF('proj-a')), fixedPrefA, '手动取消只影响本次，不改写 localStorage');
  assert.equal(h.byAttr('data-pe-scenario-pref', 'local_only').length, 1);
  await generateNotice(h);
  const bodyOff = parseFetchBody(h.fetchCalls, (url: string) => url.includes('/prompt-enhancer/constraints'));
  assert.equal(hasKey(bodyOff, 'template'), false);
  h.click(h.byAction('scenario-pref-save')[0]);
  await h.settle();
  assert.equal(JSON.parse(h.storage.get(PREF('proj-a'))!).template, 'none');
  await closePanel(h);
  await openDrawer(h);
  assert.deepEqual(toggleStates(h), { ad: false, listing: false, buyer: false }, '重开 none 全 false');
  await generateNotice(h);
  const bodyNone = parseFetchBody(
    h.fetchCalls,
    (url: string) => url.includes('/prompt-enhancer/constraints'),
    Math.max(0, h.fetchCalls.length - 8),
  );
  assert.equal(hasKey(bodyNone, 'template'), false);
  const fetchBeforeClear = h.fetchCalls.length;
  h.click(h.byAction('scenario-pref-clear')[0]);
  await h.settle();
  assert.equal(h.fetchCalls.length, fetchBeforeClear, '清除偏好 0 fetch');
  assert.equal(h.storage.has(PREF('proj-a')), false);
  assert.equal(h.storage.get(PREF('proj-b')), prefB, '不误删其他项目键');
  assert.deepEqual(toggleStates(h), { ad: false, listing: false, buyer: false });
});

// E6a ⑩ 持久化边界：trace / persistence=false 不读不写不自动恢复；允许时恢复
test('E6a ⑩ 持久化边界：trace 开 / persistence=false 不读不写 scenarioPrefs、不自动恢复，保存提示仅本次；允许时恢复', async () => {
  const prefRaw = serializeProjectScenarioPreference('proj-a', 'listing_fact_check', '2026-12-30T00:00:00.000Z')!;
  for (const variant of ['trace', 'persistence'] as const) {
    const h = createHarness({
      projectId: 'proj-a',
      traceEnabled: variant === 'trace',
      persistenceEnabled: variant !== 'persistence',
      snapshot: makeSnapshot({ draft: '原始需求：持久化边界' }),
    });
    h.storage.set(PREF('proj-a'), prefRaw);
    await openDrawer(h);
    assert.deepEqual(toggleStates(h), { ad: false, listing: false, buyer: false }, `${variant} 不自动恢复`);
    assert.equal(prefReads(h).includes(PREF('proj-a')), false, `${variant} 不读 prefs`);
    setCheckbox(h, adToggle(h), true);
    assert.equal(toggleStates(h).ad, true, '仅内存勾选仍可用');
    const fetchBefore = h.fetchCalls.length;
    h.click(h.byAction('scenario-pref-save')[0]);
    await h.settle();
    assert.equal(prefWrites(h).length, 0, `${variant} 不写 prefs`);
    assert.equal(prefReads(h).includes(PREF('proj-a')), false);
    assert.equal(h.storage.get(PREF('proj-a')), prefRaw);
    assert.equal(h.byAttr('data-pe-scenario-pref', 'local_only').length, 1);
    assert.ok(h.text(h.byAttr('data-pe-scenario-pref', 'local_only')[0]).includes('仅本次生效，未保存'));
    assert.equal(h.fetchCalls.length, fetchBefore, '保存不额外发请求');
  }
  const allowed = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '原始需求：允许恢复' }) });
  allowed.storage.set(PREF('proj-a'), prefRaw);
  await openDrawer(allowed);
  assert.deepEqual(toggleStates(allowed), { ad: false, listing: true, buyer: false });
  assert.equal(prefReads(allowed).includes(PREF('proj-a')), true);
});

// E6a ⑪ 清理计数：无 prefs 旧 removed=1/0 保持；多项目 prefs removed 准确
test('E6a ⑪ 清理计数：无 prefs 旧 removed=1/0 保持；多项目 prefs 删除计数准确且非目标键保留', () => {
  const h = createHarness({ projectId: 'proj-a' });
  const clear = h.client.__test.clearClientRewriteVersions;
  h.storage.set('pe.rewriteVersions.proj-a', '[]');
  const out1 = clear(false, true);
  assert.equal(out1.status, 'cleared');
  assert.equal(out1.retryable, false);
  assert.equal(out1.removed, 1, '仅 rewriteVersions 时旧 removed=1 语义保持');
  assert.equal(h.storage.has('pe.rewriteVersions.proj-a'), false);
  assert.ok(h.storage.has('pe.rewriteVersionsClearedAt'));
  const out0 = clear(false, true);
  assert.equal(out0.status, 'cleared');
  assert.equal(out0.removed, 0, '无目标键时 removed=0');
  assert.equal(out0.retryable, false);

  const h2 = createHarness({ projectId: 'proj-a' });
  const clear2 = h2.client.__test.clearClientRewriteVersions;
  h2.storage.set('pe.rewriteVersions.proj-a', '[]');
  h2.storage.set('pe.rewriteVersions.proj-b', '[]');
  h2.storage.set(PREF('proj-a'), serializeProjectScenarioPreference('proj-a', 'ad_review', '2026-12-30T00:00:00.000Z')!);
  h2.storage.set(PREF('proj-b'), serializeProjectScenarioPreference('proj-b', 'none', '2026-12-30T00:00:00.000Z')!);
  h2.storage.set('pe.unrelated', 'keep-me');
  const outMulti = clear2(false, true);
  assert.equal(outMulti.status, 'cleared');
  assert.equal(outMulti.removed, 4, 'rewriteVersions×2 + scenarioPrefs×2');
  assert.equal([...h2.storage.keys()].some((key) => String(key).startsWith('pe.rewriteVersions.') || String(key).startsWith(SCENARIO_PREFERENCE_PREFIX)), false);
  assert.equal(h2.storage.get('pe.unrelated'), 'keep-me');
  assert.ok(Number(h2.storage.get('pe.rewriteVersionsClearedAt')) > 0);
});

// E6a ⑫ 清理失败语义：prefs removeItem 抛错 / 枚举失败 failed retryable 不推进 clearedAt
test('E6a ⑫ 清理失败语义：prefs removeItem 抛错/枚举失败 failed retryable 不推进 clearedAt；全部成功后写 clearedAt', () => {
  const h = createHarness({ projectId: 'proj-a' });
  const clear = h.client.__test.clearClientRewriteVersions;
  h.storage.set('pe.rewriteVersions.proj-a', '[]');
  h.storage.set(PREF('proj-a'), '{"v":1,"template":"ad_review","savedAt":"2026-12-30T00:00:00.000Z"}');
  h.storage.set(PREF('proj-b'), '{"v":1,"template":"none","savedAt":"2026-12-30T00:00:00.000Z"}');
  h.storage.set('pe.rewriteVersionsClearedAt', '123');
  h.storageFaults.failRemoveKeys.add(PREF('proj-b'));
  const failed = clear(false, true);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retryable, true);
  assert.equal(failed.errorCode, 'CLIENT_STORAGE_FAILED');
  assert.equal(failed.removed, 2, '成功删除的 rewrite + prefA 才计数');
  assert.equal(h.storage.get('pe.rewriteVersionsClearedAt'), '123', '部分失败不推进 clearedAt');
  assert.equal(h.storage.has(PREF('proj-b')), true);
  assert.equal(h.storage.has(PREF('proj-a')), false);

  h.storageFaults.failRemoveKeys.clear();
  const retried = clear(false, true);
  assert.equal(retried.status, 'cleared');
  assert.equal(retried.removed, 1, '重试只删除剩余 prefB');
  assert.equal(h.storage.has(PREF('proj-b')), false);
  const clearedAtAfter = Number(h.storage.get('pe.rewriteVersionsClearedAt'));
  assert.ok(clearedAtAfter > 123, '全部目标键成功后才推进 clearedAt');

  const hEnum = createHarness({ projectId: 'proj-a' });
  const clearEnum = hEnum.client.__test.clearClientRewriteVersions;
  hEnum.storage.set(PREF('proj-a'), '{"v":1,"template":"none","savedAt":"2026-12-30T00:00:00.000Z"}');
  hEnum.storage.set('pe.rewriteVersionsClearedAt', '456');
  hEnum.storageFaults.failLength = true;
  const enumFailed = clearEnum(false, true);
  assert.equal(enumFailed.status, 'failed');
  assert.equal(enumFailed.retryable, true);
  assert.equal(enumFailed.errorCode, 'CLIENT_STORAGE_FAILED');
  assert.equal(enumFailed.removed, 0);
  assert.equal(hEnum.storage.get('pe.rewriteVersionsClearedAt'), '456', '枚举失败不推进 clearedAt');
  assert.equal(hEnum.storage.has(PREF('proj-a')), true);
  hEnum.storageFaults.failLength = false;
  const recovered = clearEnum(false, true);
  assert.equal(recovered.status, 'cleared');
  assert.equal(recovered.removed, 1);
  assert.ok(Number(hEnum.storage.get('pe.rewriteVersionsClearedAt')) > 456);
});

// E6a ⑬ 客户端清理 UI：清除全部文本删除 scenarioPrefs 键并重置三项 false
test('E6a ⑬ 客户端清理 UI：清除全部文本删除 scenarioPrefs 键并重置三项选择，0 模型/0 外连', async () => {
  const h = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '原始需求：清理偏好' }) });
  await openDrawer(h);
  setCheckbox(h, adToggle(h), true);
  h.click(h.byAction('scenario-pref-save')[0]);
  await h.settle();
  assert.equal(JSON.parse(h.storage.get(PREF('proj-a'))!).template, 'ad_review');
  await openDiag(h);
  const cleanupAll = h.byAction('cleanup-all')[0];
  assert.ok(cleanupAll, 'cleanup-all button should exist');
  h.click(cleanupAll);
  await h.settle();
  const confirm = h.byAction('cleanup-confirm')[0];
  assert.ok(confirm, 'cleanup-confirm button should exist');
  h.click(confirm);
  await h.settle();
  assert.equal(h.storage.has(PREF('proj-a')), false, '清全部文本删除 scenarioPrefs 键');
  const back = h.byClass('pe-back')[0];
  if (back) {
    h.click(back);
    await h.settle();
  }
  assert.deepEqual(toggleStates(h), { ad: false, listing: false, buyer: false }, '清理后内存场景选择重置');
  assert.equal(h.feedbackCalls.length, 0);
  assert.ok(h.fetchCalls.every((item: any) => String(item.url).includes('/prompt-enhancer/')));
});

// E6a ⑭ retention 元数据：10 层同 id，feedback 文案与 client.versions 覆盖 scenarioPrefs，CLEANUP_LAYERS 11 项不变
test('E6a ⑭ retention 元数据：10 层同 id、feedback.textBearing=true 与文案、client.versions 覆盖 scenarioPrefs、CLEANUP_LAYERS 11 项', () => {
  assert.equal(RETENTION_LAYERS.length, 10);
  assert.deepEqual(
    RETENTION_LAYERS.map((layer) => layer.id),
    ['client.versions', 'results', 'history', 'session', 'idempotency', 'cloudCache', 'feedback', 'audit', 'diagnostics', 'serviceConfig'],
  );
  const versionsLayer = RETENTION_LAYERS.find((layer) => layer.id === 'client.versions')!;
  assert.equal(versionsLayer.textBearing, true, 'client.versions 层 textBearing 保持原值');
  assert.ok(versionsLayer.location.includes('pe.rewriteVersions.<projectId>'));
  assert.ok(versionsLayer.location.includes('pe.scenarioPrefs.<projectId>'));
  assert.ok(versionsLayer.description.includes('不含原文') || versionsLayer.description.includes('不含原文或生成结果'));
  assert.ok(versionsLayer.description.includes('模板选择标识'));
  assert.ok(versionsLayer.clearVia.includes('pe.scenarioPrefs.<projectId>'));
  assert.ok((versionsLayer.description + versionsLayer.clearVia).includes('清除全部文本'));

  const feedback = RETENTION_LAYERS.find((layer) => layer.id === 'feedback')!;
  assert.equal(feedback.textBearing, true);
  for (const field of ['limit', 'description', 'clearVia']) {
    const text = String((feedback as any)[field]);
    for (const phrase of ['默认', 'verdict/id/intent/tier/noop', '固定原因枚举', '无正文', '显式选择分享原文', 'sharedOriginal', '≤20000 字符原文', '删除 feedback.jsonl / 清除全部文本']) {
      assert.ok(text.includes(phrase), `feedback.${field} 应包含「${phrase}」: ${text}`);
    }
  }
  for (const phrase of ['默认', '原因分类/计数', '不保存原文', '显式选择分享原文', '清除']) {
    assert.ok(RETENTION_NOTICE.includes(phrase), `RETENTION_NOTICE 应包含 ${phrase}`);
  }
  assert.ok(RETENTION_FIRST_USE_HINT.includes('反馈默认'));
  assert.ok(RETENTION_FIRST_USE_HINT.includes('显式选择分享原文'));
  const info = buildRetentionInfo({ persistenceEnabled: true, telemetryEnabled: true });
  assert.equal(info.notice, RETENTION_NOTICE);
  assert.equal(info.firstUseNotice, RETENTION_FIRST_USE_HINT);
  assert.equal(info.layers.length, 10);

  assert.equal(CLEANUP_LAYERS.length, 11);
  assert.deepEqual(
    CLEANUP_LAYERS.map((layer) => layer.id),
    ['results', 'history', 'session', 'cloudCache', 'idempotency', 'feedback', 'audit', 'diagnostics', 'client.versions', 'serviceConfig', 'host'],
  );
});

// E6a ⑮ 旧 /feedback 兼容：无 reasons/shareOriginal 字段与旧实现等值
test('E6a ⑮ 旧 /feedback 兼容：up/down 行字段等值（无 reasons/sharedOriginal），计数/state 正常，invalid_verdict 不写盘', async () => {
  const env = mountRoute();
  try {
    const base = (await call(env.server, 'GET', '/state')).body.feedback;
    const up = await call(env.server, 'POST', '/feedback', {
      verdict: 'up',
      id: 'nt-1',
      intent: 'writing',
      tier: 'deep',
      noop: false,
    });
    assert.equal(up.body.ok, true);
    assert.equal(up.body.sharedOriginalStored, false);
    assert.equal(up.body.feedback.up, base.up + 1);
    assert.equal(up.body.feedback.down, base.down);
    const down = await call(env.server, 'POST', '/feedback', { verdict: 'down', id: 'nt-2', noop: true });
    assert.equal(down.body.ok, true);
    assert.equal(down.body.sharedOriginalStored, false);
    assert.equal(down.body.feedback.up, base.up + 1);
    assert.equal(down.body.feedback.down, base.down + 1);
    const lines = readFeedbackLines(env.dir);
    assert.equal(lines.length, 2);
    assert.deepEqual(Object.keys(lines[0]), ['at', 'verdict', 'id', 'intent', 'tier', 'noop']);
    assert.equal(lines[0].verdict, 'up');
    assert.equal(lines[0].id, 'nt-1');
    assert.equal(lines[0].intent, 'writing');
    assert.equal(lines[0].tier, 'deep');
    assert.equal(lines[0].noop, false);
    assert.equal(hasKey(lines[0], 'reasons'), false);
    assert.equal(hasKey(lines[0], 'sharedOriginal'), false);
    assert.equal(hasKey(lines[1], 'reasons'), false);
    assert.equal(hasKey(lines[1], 'sharedOriginal'), false);
    assert.equal(lines[1].noop, true);
    const state = await call(env.server, 'GET', '/state');
    assert.equal(state.body.feedback.up, base.up + 1);
    assert.equal(state.body.feedback.down, base.down + 1);

    const file = join(env.dir, 'feedback.jsonl');
    const rawBefore = readFileSync(file, 'utf8');
    const invalid = await call(env.server, 'POST', '/feedback', { verdict: 'sideways' });
    assert.equal(invalid.body.ok, false);
    assert.equal(invalid.body.error, 'invalid_verdict');
    assert.equal(readFileSync(file, 'utf8'), rawBefore, '非法 verdict 不写盘');
    const afterInvalid = await call(env.server, 'GET', '/state');
    assert.equal(afterInvalid.body.feedback.up, base.up + 1);
    assert.equal(afterInvalid.body.feedback.down, base.down + 1);
  } finally {
    env.cleanup();
  }
});

// E6a ⑯ /feedback reasons 白名单/去重/保序/过滤/非数组
test('E6a ⑯ /feedback reasons 默认：合法多选去重保序，未知/非字符串过滤，非数组忽略，无自由文本，响应不回显', async () => {
  const env = mountRoute();
  try {
    const res1 = await call(env.server, 'POST', '/feedback', {
      verdict: 'down',
      reasons: ['wrong_length', 'inaccurate', 'wrong_length', 'other', 'missing_requirement', 'bogus', '', 7, null],
      note: 'FREE_NOTE_SENTINEL',
      comment: 'FREE_COMMENT_SENTINEL',
      freeText: 'FREE_TEXT_SENTINEL',
      originalText: 'ORIGINAL_TEXT_SENTINEL',
      sourceText: 'SOURCE_TEXT_SENTINEL',
    });
    assert.equal(res1.body.ok, true);
    assert.equal(res1.body.sharedOriginalStored, false);
    assert.equal(res1.raw.includes('FREE_NOTE_SENTINEL'), false);
    assert.equal(res1.raw.includes('ORIGINAL_TEXT_SENTINEL'), false);
    let lines = readFeedbackLines(env.dir);
    assert.deepEqual(lines[lines.length - 1].reasons, ['wrong_length', 'inaccurate', 'other', 'missing_requirement']);
    for (const key of ['note', 'comment', 'freeText', 'originalText', 'sourceText', 'sharedOriginal']) {
      assert.equal(hasKey(lines[lines.length - 1], key), false, `不得落盘 ${key}`);
    }
    await call(env.server, 'POST', '/feedback', { verdict: 'down', reasons: 'inaccurate' });
    await call(env.server, 'POST', '/feedback', { verdict: 'down', reasons: ['bogus', '', null, 5] });
    await call(env.server, 'POST', '/feedback', { verdict: 'up' });
    lines = readFeedbackLines(env.dir);
    assert.equal(hasKey(lines[1], 'reasons'), false, '非数组 reasons 忽略');
    assert.equal(hasKey(lines[2], 'reasons'), false, '全被过滤时省略 reasons 字段');
    assert.equal(hasKey(lines[3], 'reasons'), false);
    const fileText = readFileSync(join(env.dir, 'feedback.jsonl'), 'utf8');
    for (const sentinel of ['FREE_NOTE_SENTINEL', 'FREE_COMMENT_SENTINEL', 'FREE_TEXT_SENTINEL', 'ORIGINAL_TEXT_SENTINEL', 'SOURCE_TEXT_SENTINEL']) {
      assert.equal(fileText.includes(sentinel), false);
    }
  } finally {
    env.cleanup();
  }
});

// E6a ⑰ /feedback 默认不分享原文：夹带自由文本/原文但 shareOriginal 非严格 true 全部忽略
test('E6a ⑰ /feedback 默认不分享原文：shareOriginal 缺省/false/\'true\'/1/truthy 夹带文本全部忽略，全盘与响应/state 无原文', async () => {
  const env = mountRoute();
  try {
    const sentinel = 'NEVER_SHARE_ORIGINAL_SENTINEL_XYZ';
    const variants: Array<Record<string, unknown>> = [
      {},
      { shareOriginal: false },
      { shareOriginal: 'true' },
      { shareOriginal: 1 },
      { shareOriginal: {} },
      { shareOriginal: [] },
    ];
    for (const variant of variants) {
      const res = await call(env.server, 'POST', '/feedback', {
        verdict: 'down',
        reasons: ['other'],
        sharedText: sentinel,
        originalText: sentinel,
        sourceText: sentinel,
        note: sentinel,
        comment: sentinel,
        freeText: sentinel,
        ...variant,
      });
      assert.equal(res.body.ok, true);
      assert.equal(res.body.sharedOriginalStored, false);
      assert.equal(res.raw.includes(sentinel), false, '响应绝不回显原文');
    }
    const file = join(env.dir, 'feedback.jsonl');
    const fileText = readFileSync(file, 'utf8');
    assert.equal(fileText.includes(sentinel), false);
    assert.equal(filesContaining(env.dir, sentinel).length, 0);
    for (const line of readFeedbackLines(env.dir)) {
      assert.equal(hasKey(line, 'sharedOriginal'), false);
      assert.equal(hasKey(line, 'sharedText'), false);
      assert.equal(hasKey(line, 'originalText'), false);
      assert.equal(hasKey(line, 'sourceText'), false);
      assert.equal(hasKey(line, 'note'), false);
      assert.equal(hasKey(line, 'comment'), false);
      assert.equal(hasKey(line, 'freeText'), false);
    }
    const state = await call(env.server, 'GET', '/state');
    const history = await call(env.server, 'GET', '/history?sessionId=sess-e6a');
    const results = await call(env.server, 'GET', '/results');
    for (const res of [state, history, results]) {
      assert.equal(res.raw.includes(sentinel), false);
    }
  } finally {
    env.cleanup();
  }
});

// E6a ⑱ /feedback 显式分享：严格 true + 非空 ≤20000 才写 sharedOriginal 逐字
test('E6a ⑱ /feedback 显式分享：shareOriginal:true + 非空 ≤20000 仅 feedback.jsonl 行含逐字 sharedOriginal，响应不回显', async () => {
  const env = mountRoute();
  try {
    const base = (await call(env.server, 'GET', '/state')).body.feedback;
    const exact = '  SHARE_ME_SENTINEL\n第二行  ';
    const res = await call(env.server, 'POST', '/feedback', {
      verdict: 'down',
      id: 'fb-share-1',
      intent: 'writing',
      tier: 'deep',
      noop: false,
      reasons: ['inaccurate'],
      shareOriginal: true,
      sharedText: exact,
    });
    assert.equal(res.body.ok, true);
    assert.equal(res.body.sharedOriginalStored, true);
    assert.equal(res.body.feedback.up, base.up);
    assert.equal(res.body.feedback.down, base.down + 1);
    assert.equal(res.raw.includes('SHARE_ME_SENTINEL'), false, '响应不回显原文');
    let lines = readFeedbackLines(env.dir);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].sharedOriginal, exact, '逐字保留不 trim 不截断');
    assert.deepEqual(lines[0].reasons, ['inaccurate']);
    assert.equal(hasKey(lines[0], 'sharedText'), false, '不得使用 sharedText 字段名落盘');
    assert.equal(filesContaining(env.dir, 'SHARE_ME_SENTINEL', 'feedback.jsonl').length, 0);
    const state = await call(env.server, 'GET', '/state');
    assert.equal(state.raw.includes('SHARE_ME_SENTINEL'), false);

    const boundary = `${'z'.repeat(19982)}BOUNDARY_END_20000`;
    assert.equal(boundary.length, 20000);
    const res2 = await call(env.server, 'POST', '/feedback', {
      verdict: 'down',
      shareOriginal: true,
      sharedText: boundary,
    });
    assert.equal(res2.body.ok, true);
    assert.equal(res2.body.sharedOriginalStored, true);
    lines = readFeedbackLines(env.dir);
    assert.equal(lines.length, 2);
    assert.equal(lines[1].sharedOriginal, boundary);
    assert.equal(lines[1].sharedOriginal.length, 20000);
    assert.equal(res2.raw.includes('BOUNDARY_END_20000'), false);
  } finally {
    env.cleanup();
  }
});

// E6a ⑲ /feedback 分享异常：true 但 sharedText 缺/空/空白/非字符串/超 20000 -> 不写不截断不半写
test('E6a ⑲ /feedback 分享异常：true 但 sharedText 缺/空/空白/非字符串/超 20000 不写 sharedOriginal 不截断，reasons/计数正常', async () => {
  const env = mountRoute();
  try {
    const base = (await call(env.server, 'GET', '/state')).body.feedback;
    const badTexts: unknown[] = [undefined, '', '   ', '\n\t ', 123, null, { text: 'x' }, 'y'.repeat(20001)];
    let expectedDown = 0;
    for (const badText of badTexts) {
      const payload: Record<string, unknown> = { verdict: 'down', reasons: ['other'], shareOriginal: true };
      if (badText !== undefined) payload.sharedText = badText;
      const res = await call(env.server, 'POST', '/feedback', payload);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.sharedOriginalStored, false);
      expectedDown += 1;
      assert.equal(res.body.feedback.down, base.down + expectedDown);
    }
    const file = join(env.dir, 'feedback.jsonl');
    const raw = readFileSync(file, 'utf8');
    assert.ok(raw.length < 30000, `超长原文不得半写/截断写入，file length=${raw.length}`);
    const lines = readFeedbackLines(env.dir);
    assert.equal(lines.length, badTexts.length);
    for (const line of lines) {
      assert.equal(hasKey(line, 'sharedOriginal'), false);
      assert.deepEqual(line.reasons, ['other'], 'reasons/verdict 仍正常处理');
    }
  } finally {
    env.cleanup();
  }
});

// E6a ⑳ gating：trace / persistence=false / cleanup stale 均 skipped 不写盘不泄露
test('E6a ⑳ /feedback gating：trace/persistence=false/cleanup stale 均 skipped 不写盘不泄露，旧 skipped/persistSkipped 语义保留', async () => {
  const traceEnv = mountRoute();
  try {
    const base = (await call(traceEnv.server, 'GET', '/state')).body.feedback;
    const traceSet = await call(traceEnv.server, 'POST', '/session/trace', { sessionId: 'win-trace', trace: true });
    assert.equal(traceSet.body.ok, true);
    const res = await call(traceEnv.server, 'POST', '/feedback', {
      verdict: 'down',
      sessionId: 'win-trace',
      reasons: ['other'],
      shareOriginal: true,
      sharedText: 'TRACE_SECRET_SENTINEL',
    });
    assert.equal(res.body.ok, true);
    assert.equal(res.body.skipped, true);
    assert.equal(res.body.persisted, false);
    assert.equal(res.body.sharedOriginalStored, false);
    assert.equal(res.raw.includes('TRACE_SECRET_SENTINEL'), false);
    assert.equal(existsSync(join(traceEnv.dir, 'feedback.jsonl')), false);
    const stateAfter = await call(traceEnv.server, 'GET', '/state');
    assert.equal(stateAfter.body.feedback.up, base.up);
    assert.equal(stateAfter.body.feedback.down, base.down);
  } finally {
    traceEnv.cleanup();
  }

  const noPersistEnv = mountRoute({ profile: defaultProfile({ persistence: { enabled: false } }) });
  try {
    const base = (await call(noPersistEnv.server, 'GET', '/state')).body.feedback;
    const res = await call(noPersistEnv.server, 'POST', '/feedback', {
      verdict: 'down',
      reasons: ['inaccurate'],
      shareOriginal: true,
      sharedText: 'NOPERSIST_SECRET_SENTINEL',
    });
    assert.equal(res.body.ok, true);
    assert.equal(res.body.skipped, true);
    assert.equal(res.body.persisted, false);
    assert.equal(res.body.sharedOriginalStored, false);
    assert.equal(res.raw.includes('NOPERSIST_SECRET_SENTINEL'), false);
    assert.equal(existsSync(join(noPersistEnv.dir, 'feedback.jsonl')), false);
    const stateAfter = await call(noPersistEnv.server, 'GET', '/state');
    assert.equal(stateAfter.body.feedback.down, base.down);
  } finally {
    noPersistEnv.cleanup();
  }

  const staleEnv = mountRoute();
  try {
    const pending = startDelayedFeedback(staleEnv.server, {
      verdict: 'down',
      reasons: ['missing_requirement'],
      shareOriginal: true,
      sharedText: 'STALE_SECRET_SENTINEL',
    });
    const cleanup = await call(staleEnv.server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
    assert.equal(cleanup.body.ok, true);
    pending.release();
    const res = await pending.promise;
    assert.equal(res.body.ok, true);
    assert.equal(res.body.skipped, true);
    assert.equal(res.body.persisted, false);
    assert.equal(res.body.persistSkipped, 'cleanup_stale');
    assert.equal(res.body.sharedOriginalStored, false);
    assert.equal(res.raw.includes('STALE_SECRET_SENTINEL'), false);
    assert.equal(existsSync(join(staleEnv.dir, 'feedback.jsonl')), false, '清理代际失配不复活 feedback.jsonl');
  } finally {
    staleEnv.cleanup();
  }
});

// E6a ㉑ /feedback 混合流与反馈层清理：逐行可解析、字段正确、原文仅显式行、清理删文件
test('E6a ㉑ /feedback 混合流：旧式/原因式/显式分享式连续 JSONL 字段正确，原文仅显式行，清理 feedback 层删除文件', async () => {
  const env = mountRoute();
  try {
    const base = (await call(env.server, 'GET', '/state')).body.feedback;
    await call(env.server, 'POST', '/feedback', { verdict: 'up', id: 'old-up' });
    await call(env.server, 'POST', '/feedback', { verdict: 'down', id: 'reason-down', reasons: ['missing_requirement'] });
    const shared = await call(env.server, 'POST', '/feedback', {
      verdict: 'down',
      id: 'share-down',
      reasons: ['wrong_format'],
      shareOriginal: true,
      sharedText: 'ONLY_THIS_LINE_SENTINEL',
    });
    assert.equal(shared.body.sharedOriginalStored, true);
    const lines = readFeedbackLines(env.dir);
    assert.equal(lines.length, 3);
    assert.equal(hasKey(lines[0], 'reasons'), false);
    assert.equal(hasKey(lines[0], 'sharedOriginal'), false);
    assert.equal(lines[1].reasons[0], 'missing_requirement');
    assert.equal(hasKey(lines[1], 'sharedOriginal'), false);
    assert.deepEqual(lines[2].reasons, ['wrong_format']);
    assert.equal(lines[2].sharedOriginal, 'ONLY_THIS_LINE_SENTINEL');
    const rawLines = readFileSync(join(env.dir, 'feedback.jsonl'), 'utf8').trim().split('\n');
    assert.equal(rawLines[0].includes('ONLY_THIS_LINE_SENTINEL'), false);
    assert.equal(rawLines[1].includes('ONLY_THIS_LINE_SENTINEL'), false);
    assert.equal(rawLines[2].includes('ONLY_THIS_LINE_SENTINEL'), true);
    const state = await call(env.server, 'GET', '/state');
    assert.equal(state.body.feedback.up, base.up + 1);
    assert.equal(state.body.feedback.down, base.down + 2);

    const cleanup = await call(env.server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
    assert.equal(cleanup.body.ok, true);
    const feedbackLayer = (cleanup.body.layers || []).find((layer: any) => layer.id === 'feedback');
    assert.ok(feedbackLayer);
    assert.equal(feedbackLayer.status, 'cleared');
    assert.equal(existsSync(join(env.dir, 'feedback.jsonl')), false, '清理 feedback 层删除文件（含 sharedOriginal）');
    const stateAfter = await call(env.server, 'GET', '/state');
    assert.deepEqual(stateAfter.body.feedback, { up: 0, down: 0 });
  } finally {
    env.cleanup();
  }
});

// E6a ㉒ 客户端反馈 UI：down 展开固定枚举多选，取消 0 fetch，未选原因提交旧式 down，选原因仅 codes
test('E6a ㉒ 客户端反馈 UI：down 展开 9 枚举多选、取消 0 fetch/0 storage、未选原因旧式 down、选原因仅 codes', async () => {
  const h = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '原始需求：反馈 UI' }) });
  await openAndGenerate(h);
  const fetchBeforeDown = h.fetchCalls.length;
  const downBtn = downFeedbackButton(h);
  assert.equal(String(downBtn.props['aria-expanded']), 'false');
  h.click(downBtn);
  h.flush();
  assert.equal(String(downFeedbackButton(h).props['aria-expanded']), 'true');
  const reasonNodes = h.byAttr('data-pe-action', 'feedback-reason');
  assert.equal(reasonNodes.length, 9, '固定 9 个原因枚举');
  assert.deepEqual(reasonNodes.map((n: any) => n.props['data-pe-reason']), [...FEEDBACK_REASON_CODES]);
  assert.equal(h.fetchCalls.length, fetchBeforeDown, '展开原因区 0 fetch');
  const share = shareCheckbox(h);
  assert.ok(share);
  assert.notEqual(share.props.checked, true, 'share checkbox 默认 unchecked');
  for (const node of reasonNodes) assert.equal(node.props.type, 'checkbox');
  setCheckbox(h, reasonInput(h, 'inaccurate'), true);
  assert.equal(h.fetchCalls.length, fetchBeforeDown, '选择原因 0 fetch');
  assert.equal([...h.storage.keys()].some((key) => String(key).includes('feedback')), false);
  const cancel = h.byAction('feedback-cancel')[0];
  assert.ok(cancel);
  h.click(cancel);
  await h.settle();
  assert.equal(h.feedbackCalls.length, 0, '取消不提交');
  assert.equal(h.fetchCalls.length, fetchBeforeDown);
  assert.equal(h.byAction('feedback-submit').length, 0, '取消后关闭原因区');

  h.click(downFeedbackButton(h));
  h.flush();
  // 选了原因后又取消原因但直接提交：按未选原因旧式 down
  setCheckbox(h, reasonInput(h, 'inaccurate'), true);
  setCheckbox(h, reasonInput(h, 'inaccurate'), false);
  h.click(feedbackSubmitButton(h));
  await h.settle();
  assert.equal(h.feedbackCalls.length, 1);
  const bodyOldDown = lastFeedbackBody(h);
  assert.equal(bodyOldDown.verdict, 'down');
  assert.equal(hasKey(bodyOldDown, 'reasons'), false, '未选原因不附 reasons');
  assert.equal(hasKey(bodyOldDown, 'shareOriginal'), false);
  assert.equal(hasKey(bodyOldDown, 'sharedText'), false);
  assert.ok(h.byClass('pe-feedback-done')[0], '提交成功显示旧完成态');

  const h2 = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '原始需求：反馈原因' }) });
  await openAndGenerate(h2);
  h2.click(downFeedbackButton(h2));
  h2.flush();
  setCheckbox(h2, reasonInput(h2, 'wrong_format'), true);
  setCheckbox(h2, reasonInput(h2, 'inaccurate'), true);
  setCheckbox(h2, reasonInput(h2, 'wrong_format'), false);
  setCheckbox(h2, reasonInput(h2, 'wrong_format'), true);
  const fetchBeforeSubmit = h2.fetchCalls.length;
  h2.click(feedbackSubmitButton(h2));
  assert.equal(h2.feedbackCalls.length, 1, '点击提交立即发请求');
  await h2.settle();
  const bodyReasons = lastFeedbackBody(h2);
  assert.equal(bodyReasons.verdict, 'down');
  assert.deepEqual(bodyReasons.reasons, ['inaccurate', 'wrong_format'], '固定枚举顺序且去重，仅 code');
  assert.equal(hasKey(bodyReasons, 'shareOriginal'), false);
  assert.equal(hasKey(bodyReasons, 'sharedText'), false);
  assert.equal(h2.feedbackCounts.down, 1);
  assert.equal(h2.fetchCalls.length, fetchBeforeSubmit + 1, '提交仅新增 /feedback 不触发生成请求');
  assert.ok(h2.fetchCalls.slice(fetchBeforeSubmit).every((item: any) => item.url.includes('/prompt-enhancer/feedback')));
  assert.ok(h2.byClass('pe-feedback-done')[0]);
});

// E6a ㉓ 客户端分享 opt-in（full）：默认 unchecked，未勾不带，勾选切换 0 fetch，显式提交取 notice.sourceText 非 rewrite.text
test('E6a ㉓ 客户端分享 opt-in + 稳定原文 full：未勾绝不发送，勾选 0 fetch，显式提交逐字取 notice.sourceText 而非 rewrite.text', async () => {
  const sourceText = '稳定原文：notice.sourceText 逐字值';
  const hA = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '请生成扩写' }) });
  hA.setNoticePayload({ ...defaultNoticePayload(), text: '通知输出正文', sourceText });
  await openNoticeAndFull(hA);
  hA.click(downFeedbackButton(hA));
  hA.flush();
  const shareA = shareCheckbox(hA);
  assert.ok(shareA);
  assert.notEqual(shareA.props.checked, true);
  assert.notEqual(shareA.props.disabled, true, '有稳定原文时分享可用');
  setCheckbox(hA, reasonInput(hA, 'inaccurate'), true);
  const storageBeforeFeedbackA = JSON.stringify([...hA.storage.entries()]);
  hA.click(feedbackSubmitButton(hA));
  await hA.settle();
  const bodyA = lastFeedbackBody(hA);
  assert.deepEqual(bodyA.reasons, ['inaccurate']);
  assert.equal(hasKey(bodyA, 'shareOriginal'), false, '未勾选绝不发送 shareOriginal');
  assert.equal(hasKey(bodyA, 'sharedText'), false, '未勾选绝不发送 sharedText');
  assert.equal(JSON.stringify([...hA.storage.entries()]), storageBeforeFeedbackA, '反馈提交不改写/不新增 localStorage（不存原文/原因）');
  assert.equal([...hA.storage.keys()].some((key) => String(key).includes('feedback') || String(key).includes('SharedOriginal')), false);
  assert.equal(JSON.stringify([...hA.storage.values()]).includes('sharedOriginal'), false, '反馈 UI/localStorage 不存分享标记/原文');
  assert.equal(JSON.stringify(hA.snapshot).includes('sharedOriginal'), false);

  const hB = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '请生成扩写' }) });
  hB.setNoticePayload({ ...defaultNoticePayload(), text: '通知输出正文', sourceText });
  await openNoticeAndFull(hB);
  hB.click(downFeedbackButton(hB));
  hB.flush();
  const fetchBeforeShare = hB.fetchCalls.length;
  setCheckbox(hB, shareCheckbox(hB), true);
  assert.equal(shareCheckbox(hB).props.checked, true);
  assert.equal(hB.fetchCalls.length, fetchBeforeShare, '勾选分享 0 fetch');
  setCheckbox(hB, shareCheckbox(hB), false);
  assert.equal(hB.fetchCalls.length, fetchBeforeShare);
  setCheckbox(hB, shareCheckbox(hB), true);
  setCheckbox(hB, reasonInput(hB, 'wrong_format'), true);
  const storageBeforeFeedbackB = JSON.stringify([...hB.storage.entries()]);
  hB.click(feedbackSubmitButton(hB));
  await hB.settle();
  assert.equal(hB.feedbackCalls.length, 1);
  const bodyB = lastFeedbackBody(hB);
  assert.equal(bodyB.verdict, 'down');
  assert.deepEqual(bodyB.reasons, ['wrong_format']);
  assert.equal(bodyB.shareOriginal, true);
  assert.equal(bodyB.sharedText, sourceText, '逐字取 notice.sourceText');
  assert.notEqual(bodyB.sharedText, '扩写结果正文');
  assert.equal(hB.feedbackCounts.down, 1);
  assert.ok(hB.byClass('pe-feedback-done')[0], '响应更新计数并显示完成态');
  assert.equal(JSON.stringify([...hB.storage.entries()]), storageBeforeFeedbackB, '反馈提交不改写/不新增 localStorage（不存 sharedOriginal/原因）');
  assert.equal([...hB.storage.keys()].some((key) => String(key).includes('feedback') || String(key).includes('SharedOriginal')), false);
  assert.equal(JSON.stringify([...hB.storage.values()]).includes('sharedOriginal'), false, '反馈不把原文写入 localStorage');
  assert.equal(JSON.stringify(hB.snapshot).includes('sharedOriginal'), false);
});

// E6a ㉔ 客户端分享稳定原文 refine：取 refineSource 而非模型输出/改写文本
test('E6a ㉔ 客户端分享稳定原文 refine：取 refineSource（notice.sourceText）而非 refine 输出文本', async () => {
  const sourceText = 'refine 稳定原文逐字';
  const h = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '请扩写后精修' }) });
  h.setNoticePayload({ ...defaultNoticePayload(), text: '通知输出正文', sourceText });
  await openNoticeAndFull(h);
  const refineInput = h.byClass('pe-refine-input')[0];
  assert.ok(refineInput, 'refine input should exist in full tab');
  h.change(refineInput, '更简洁');
  const refineSubmit = h.byAction('refine-submit')[0];
  assert.ok(refineSubmit, 'refine-submit should exist');
  h.click(refineSubmit);
  await h.settle();
  assert.ok(JSON.stringify(h.snapshot).includes('按要求重生成') || h.text(h.bodyNode()).includes('按要求重生成'));
  h.click(downFeedbackButton(h));
  h.flush();
  const share = shareCheckbox(h);
  assert.ok(share);
  assert.notEqual(share.props.disabled, true);
  setCheckbox(h, reasonInput(h, 'too_verbose'), true);
  setCheckbox(h, share, true);
  h.click(feedbackSubmitButton(h));
  await h.settle();
  const body = lastFeedbackBody(h);
  assert.equal(body.verdict, 'down');
  assert.deepEqual(body.reasons, ['too_verbose']);
  assert.equal(body.shareOriginal, true);
  assert.equal(body.sharedText, sourceText, 'refine 取 refineSource');
  assert.equal(body.sharedText.includes('按要求重生成'), false, '禁止用模型输出/改写结果冒充原文');
  assert.equal(h.feedbackCounts.down, 1);
});

// E6a ㉕ 客户端分享稳定原文历史 restored：无稳定原文禁分享不发原文；有 sourceText 按同源逐字
test('E6a ㉕ 客户端分享稳定原文历史 restored：无稳定原文禁分享不发原文；有 sourceText 时同源逐字发送', async () => {
  const hNo = createHarness({ projectId: 'proj-1', snapshot: makeSnapshot({ draft: '原始需求：历史恢复' }) });
  hNo.storage.set(
    'pe.rewriteVersions.proj-1',
    JSON.stringify({
      v: 2,
      savedAt: 1000,
      items: [{ text: '恢复版本正文', at: 123456, stage: 'expand', provider: 'local-template', model: 'm' }],
    }),
  );
  await openDrawer(hNo);
  await restoreFirstVersion(hNo);
  assert.ok(hNo.text(hNo.bodyNode()).includes('恢复版本正文'));
  hNo.click(downFeedbackButton(hNo));
  hNo.flush();
  const shareNo = shareCheckbox(hNo);
  assert.ok(shareNo);
  assert.equal(shareNo.props.disabled, true, 'restored 无稳定原文时分享禁用');
  const disabledHint = hNo.byAttr('data-pe-feedback-share-disabled', 'true')[0] || null;
  assert.ok(disabledHint, '不可用时应显示提示');
  setCheckbox(hNo, reasonInput(hNo, 'unsupported_fact'), true);
  hNo.click(feedbackSubmitButton(hNo));
  await hNo.settle();
  const bodyNo = lastFeedbackBody(hNo);
  assert.deepEqual(bodyNo.reasons, ['unsupported_fact']);
  assert.equal(hasKey(bodyNo, 'shareOriginal'), false);
  assert.equal(hasKey(bodyNo, 'sharedText'), false);
  assert.equal(JSON.stringify(bodyNo).includes('恢复版本正文'), false, '绝不发送恢复的改写文本冒充原文');

  const sourceText = '历史版本稳定原文逐字';
  const hYes = createHarness({ projectId: 'proj-1', snapshot: makeSnapshot({ draft: '原始需求：历史恢复带原文' }) });
  hYes.storage.set(
    'pe.rewriteVersions.proj-1',
    JSON.stringify({
      v: 2,
      savedAt: 1000,
      items: [{ text: '恢复版本正文二', at: 123456, stage: 'expand', provider: 'local-template', model: 'm', sourceText }],
    }),
  );
  await openDrawer(hYes);
  await restoreFirstVersion(hYes);
  hYes.click(downFeedbackButton(hYes));
  hYes.flush();
  const shareYes = shareCheckbox(hYes);
  assert.ok(shareYes);
  assert.notEqual(shareYes.props.disabled, true);
  setCheckbox(hYes, shareYes, true);
  setCheckbox(hYes, reasonInput(hYes, 'other'), true);
  hYes.click(feedbackSubmitButton(hYes));
  await hYes.settle();
  const bodyYes = lastFeedbackBody(hYes);
  assert.equal(bodyYes.shareOriginal, true);
  assert.equal(bodyYes.sharedText, sourceText, '与 refineContextSource 同源规则逐字');
  assert.equal(bodyYes.sharedText.includes('恢复版本正文二'), false);
});

// E6a ㉖ 客户端旧行为与源码约束：up 即时；E5a–c 原片段计数；E3 slice 无 localStorage/.send(/.submit(
test('E6a ㉖ 客户端旧行为/源码约束：up 即时提交无 reasons/原文；E5a–c 片段计数不回归；E3 slice 无禁用串', async () => {
  const h = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '原始需求：点赞' }) });
  await openAndGenerate(h);
  const fetchBeforeUp = h.fetchCalls.length;
  h.click(upFeedbackButton(h));
  assert.equal(h.feedbackCalls.length, 1, 'up 即时提交旧行为');
  await h.settle();
  const upBody = lastFeedbackBody(h);
  assert.equal(upBody.verdict, 'up');
  assert.equal(hasKey(upBody, 'reasons'), false);
  assert.equal(hasKey(upBody, 'shareOriginal'), false);
  assert.equal(hasKey(upBody, 'sharedText'), false);
  assert.equal(h.fetchCalls.length, fetchBeforeUp + 1, '仅 /feedback 请求，0 模型');
  assert.ok(h.byClass('pe-feedback-done')[0]);
  assert.equal(h.feedbackCounts.up, 1);

  assert.ok(SOURCE.includes("'data-pe-action': 'ad-review-toggle'"));
  assert.ok(SOURCE.includes("'data-pe-action': 'listing-fact-toggle'"));
  assert.ok(SOURCE.includes("'data-pe-action': 'buyer-reply-toggle'"));
  assert.ok(SOURCE.split("'data-pe-action': 'scenario-pref-save'").length - 1 >= 1);
  assert.ok(SOURCE.split("'data-pe-action': 'scenario-pref-clear'").length - 1 >= 1);
  assert.ok(SOURCE.split("'data-pe-action': 'feedback-reason'").length - 1 >= 1);
  assert.ok(SOURCE.split("'data-pe-action': 'feedback-share-original'").length - 1 >= 1);
  assert.ok(SOURCE.split("'data-pe-action': 'feedback-submit'").length - 1 >= 1);
  assert.ok(SOURCE.split("'data-pe-action': 'feedback-cancel'").length - 1 >= 1);
  assert.ok(SOURCE.split("'data-pe-action': 'restore-confirm'").length - 1 >= 1);
  assert.ok(SOURCE.split('...(adReviewEnabled ? { template: \'ad_review\' } : {})').length - 1 >= 2);
  assert.ok(SOURCE.split('...(listingFactEnabled ? { template: \'listing_fact_check\' } : {})').length - 1 >= 2);
  assert.ok(SOURCE.split('...(buyerReplyEnabled ? { template: \'buyer_reply_boundary\' } : {})').length - 1 >= 2);
  assert.ok(SOURCE.split('setAdReviewEnabled(false)').length - 1 >= 4);
  assert.ok(SOURCE.split('setListingFactEnabled(false)').length - 1 >= 4);
  assert.ok(SOURCE.split('setBuyerReplyEnabled(false)').length - 1 >= 4);
  assert.ok(SOURCE.includes('.pe-ad-review-toggle input:focus-visible'));
  for (const [needle, min] of [
    ["...(adReviewEnabled ? { template: 'ad_review' } : {})", 2],
    ["...(listingFactEnabled ? { template: 'listing_fact_check' } : {})", 2],
    ["...(buyerReplyEnabled ? { template: 'buyer_reply_boundary' } : {})", 2],
    ['body: JSON.stringify({ text: value, sessionId: WINDOW_SESSION_ID })', 1],
    ["body: JSON.stringify({ text: value, sessionId: WINDOW_SESSION_ID, template: 'listing_fact_check' })", 1],
    ["body: JSON.stringify({ text: value, sessionId: WINDOW_SESSION_ID, template: 'buyer_reply_boundary' })", 1],
    ['body: buyerReplyEnabled', 1],
    ["JSON.stringify({ ...requestBody, template: 'buyer_reply_boundary' })", 1],
    ['runStreamRewrite(controller, requestBody, operationState)', 1],
  ] as Array<[string, number]>) {
    assert.ok(SOURCE.split(needle).length - 1 >= min, `旧 constraints/stream 精确片段缺失：${needle}`);
  }
  const revertStart = SOURCE.indexOf('function revert()');
  const feedbackStart = SOURCE.indexOf('function sendFeedback(');
  assert.ok(revertStart >= 0 && feedbackStart > revertStart);
  const slice = SOURCE.slice(revertStart, feedbackStart);
  assert.equal(slice.includes('localStorage'), false, 'E3 revert 到 sendFeedback 之间不得出现 localStorage');
  assert.equal(slice.includes('.send('), false);
  assert.equal(slice.includes('.submit('), false);
  assert.ok(SOURCE.indexOf('function readProjectScenarioPreference') < revertStart || SOURCE.indexOf('function readProjectScenarioPreference') > feedbackStart);
  for (const name of [
    'scenarioPreferenceKey',
    'parseScenarioPreference',
    'readProjectScenarioPreference',
    'writeProjectScenarioPreference',
    'clearProjectScenarioPreference',
    'clearClientRewriteVersions',
  ]) {
    assert.equal(typeof h.client.__test[name], 'function', `__test.${name} 应导出`);
  }
});

// E6a ㉗ 文案/可达/窄视口/提示：中英双语、focus-visible、flex-wrap、不可持久化提示、不双播
test('E6a ㉗ 纯函数确定性/不改入参/空输入；新增文案中英双语/焦点可见/窄视口 flex-wrap/仅本次提示；live 不双播；0 真模型/外连/等待', async () => {
  const fixed = '2026-12-30T08:00:00.000Z';
  const p1 = parseProjectScenarioPreference(serializeProjectScenarioPreference('proj-a', 'none', fixed));
  const p2 = parseProjectScenarioPreference(serializeProjectScenarioPreference('proj-a', 'none', fixed));
  assert.deepEqual(p1, p2);
  (p1 as any).template = 'ad_review';
  assert.equal(parseProjectScenarioPreference(serializeProjectScenarioPreference('proj-a', 'none', fixed))!.template, 'none', '解析结果无共享可变状态');
  assert.deepEqual(sanitizeFeedbackReasons([]), []);
  assert.deepEqual(sanitizeFeedbackReasons(undefined), []);
  assert.equal(sanitizeFeedbackShare(true, ''), null);

  for (const lang of ['zh', 'en'] as const) {
    const h = createHarness({ projectId: 'proj-a' });
    const dict = h.languages[lang];
    assert.ok(dict, `languages.${lang} 应存在`);
    const keys = [
      'scenarioPrefSave',
      'scenarioPrefClear',
      'scenarioPrefSaved',
      'scenarioPrefLocalOnly',
      'fbReasonTitle',
      'fbShareLabel',
      'fbShareUnavailable',
      'fbSubmit',
      'fbCancel',
      'fbSubmitFailed',
      ...FEEDBACK_REASON_CODES.map((code) => `fbReason_${code}`),
    ];
    for (const key of keys) {
      assert.equal(typeof dict[key], 'string', `${lang}.${key} 应存在`);
      assert.ok(dict[key].trim().length > 0, `${lang}.${key} 不应为空`);
    }
  }
  const zhDict = createHarness().languages.zh;
  const enDict = createHarness().languages.en;
  assert.ok(/[\u4e00-\u9fff]/.test(zhDict.scenarioPrefSave));
  assert.ok(/[A-Za-z]/.test(enDict.scenarioPrefSave));
  assert.notEqual(zhDict.scenarioPrefSave, enDict.scenarioPrefSave);
  for (const key of ['scenarioPrefClear', 'fbReasonTitle', 'fbShareLabel', 'fbSubmit', 'fbCancel']) {
    assert.notEqual(zhDict[key], enDict[key], `${key} 应中英双语区分`);
  }

  for (const selector of [
    '.pe-scenario-pref',
    '.pe-scenario-pref button:focus-visible',
    '.pe-feedback-reasons',
    '.pe-feedback-reason input:focus-visible',
    '.pe-feedback-share input:focus-visible',
    '.pe-feedback-actions button:focus-visible',
  ]) {
    assert.ok(SOURCE.includes(selector), `CSS 应包含 ${selector}`);
  }
  assert.ok(SOURCE.includes('flex-wrap: wrap'), '窄视口按钮/reason 区应可换行');
  assert.ok(SOURCE.includes('pe-scenario-pref'));
  assert.ok(SOURCE.includes('fbReasonTitle'));
  assert.ok(SOURCE.includes('fbShareUnavailable'));

  const h = createHarness({ projectId: 'proj-a', persistenceEnabled: false, snapshot: makeSnapshot({ draft: '原始需求：提示' }) });
  await openDrawer(h);
  const liveBefore = h.liveText();
  setCheckbox(h, adToggle(h), true);
  h.click(h.byAction('scenario-pref-save')[0]);
  await h.settle();
  const badge = h.byAttr('data-pe-scenario-pref', 'local_only')[0];
  assert.ok(badge);
  assert.ok(h.text(badge).includes('仅本次生效，未保存'));
  const liveAfter = h.liveText();
  assert.equal(liveAfter.includes('已保存为本项目偏好'), false, '保存状态不进入 live 造成双播');
  assert.equal(liveBefore.includes('已保存为本项目偏好'), false);
  for (const btn of [h.byAction('scenario-pref-save')[0], h.byAction('scenario-pref-clear')[0]]) {
    assert.equal(btn.props.type, 'button', '按钮键盘可达');
    assert.notEqual(btn.props.tabIndex, -1);
  }
  for (const item of h.fetchCalls) {
    assert.ok(String(item.url).includes('/prompt-enhancer/'), '全本地 fictitious fetch，不允许真实外连');
  }
  assert.equal(h.fetchCalls.some((item: any) => /^https?:\/\/(?!127\.0\.0\.1|localhost)/.test(String(item.url))), false, '0 真实外连');
  assert.equal((h.fetchCalls as any[]).filter((item: any) => /\/prompt-enhancer\/rewrite/.test(String(item.url))).length, 0, '未触发模型/改写请求');
});

// E6a ㉘ 客户端反馈提交失败可重试：失败不破坏面板/选择，可再次提交成功
test('E6a ㉘ 客户端反馈提交失败可重试：失败提示且保留原因区，重试成功更新计数并显示完成态', async () => {
  const h = createHarness({ projectId: 'proj-a', snapshot: makeSnapshot({ draft: '原始需求：失败重试' }), feedbackFailOnce: true });
  await openAndGenerate(h);
  h.click(downFeedbackButton(h));
  h.flush();
  setCheckbox(h, reasonInput(h, 'not_useful'), true);
  h.click(feedbackSubmitButton(h));
  await h.settle();
  assert.equal(h.feedbackCalls.length, 1);
  assert.equal(h.feedbackCounts.down, 0, '失败不增加计数');
  assert.equal(h.byAction('feedback-submit').length, 1, '失败后原因区保留可重试');
  assert.equal(Boolean(h.byClass('pe-feedback-done')[0]), false, '失败不显示完成态');
  assert.ok(reasonInput(h, 'not_useful').props.checked === true, '失败保留已选原因');
  const failFetchCount = h.fetchCalls.length;
  h.click(feedbackSubmitButton(h));
  await h.settle();
  assert.equal(h.feedbackCalls.length, 2, '可再次提交');
  assert.equal(h.fetchCalls.length, failFetchCount + 1);
  const body = lastFeedbackBody(h);
  assert.equal(body.verdict, 'down');
  assert.deepEqual(body.reasons, ['not_useful']);
  assert.equal(hasKey(body, 'shareOriginal'), false);
  assert.equal(hasKey(body, 'sharedText'), false);
  assert.equal(h.feedbackCounts.down, 1);
  assert.ok(h.byClass('pe-feedback-done')[0], '重试成功显示完成态');
});
