/**
 * dsh-prompt-enhancer — 可见入口（Client 半）。
 *
 * 消费主包 host 半的五个端点：
 *   GET  /prompt-enhancer/state
 *   POST /prompt-enhancer/constraints  { text }
 *   POST /prompt-enhancer/rewrite      { text, stage?: 'raw' | 'expand', sourceText?, constraintText?, tier? }
 *   GET  /prompt-enhancer/history
 *   POST /prompt-enhancer/feedback  { verdict: 'up' | 'down', id?, intent?, tier?, noop? }
 *
 * 交互原则：
 * - 第一段只补边界/约束/规范，第二段基于第一段的组合文本扩写；
 * - 所有生成只由按钮或 Ctrl/⌘+Enter 触发，打开面板/切页签/改文本都不发请求；
 * - 不自动发送，写入聊天框后可撤销；
 * - 任何失败都不影响输入框与发送。
 *
 * 边界：client bundle 不得导入 host 侧实现（node:fs 等），只能走 HTTP。
 */
window.__ModuleLoader__.load({
  id: 'dsh-prompt-enhancer',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'prompt-enhancer';
    const API = '/prompt-enhancer';
    // C06：每个窗口一个内存态会话标识；不写 localStorage，窗口关闭由 pagehide + keepalive 通知清理。
    const WINDOW_SESSION_ID = `pe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    // D05：客户端草稿版本与请求标识（纯内存、单调递增，不做持久化）
    let CLIENT_DRAFT_VERSION_SEQ = 0;
    let CLIENT_REQUEST_SEQ = 0;
    function nextDraftVersionId() {
      CLIENT_DRAFT_VERSION_SEQ += 1;
      const nonce = Math.random().toString(36).slice(2, 8) || 'dv';
      return `dv-${CLIENT_DRAFT_VERSION_SEQ}-${nonce}`;
    }
    function nextClientRequestId() {
      CLIENT_REQUEST_SEQ += 1;
      const nonce = Math.random().toString(36).slice(2, 6) || 'rq';
      return `rq-${Date.now().toString(36)}-${CLIENT_REQUEST_SEQ}-${nonce}`;
    }
    function draftVersionSeqOf(value) {
      const match = /^dv-([1-9]\d*)-[A-Za-z0-9_-]{1,32}$/.exec(typeof value === 'string' ? value : '');
      return match ? Number(match[1]) : 0;
    }
    /** D05：仅当响应/流式终态回显的 sessionId、draftVersionId、requestId 与活跃请求三元组完全一致才接受。 */
    function rewriteResponseMatches(active, payload) {
      if (!active || !payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
      const activeSession = typeof active.sessionId === 'string' ? active.sessionId : '';
      const activeVersion = typeof active.draftVersionId === 'string' ? active.draftVersionId : '';
      const activeRequest = typeof active.requestId === 'string' ? active.requestId : '';
      if (!activeSession || !activeVersion || !activeRequest) return false;
      return (
        payload.sessionId === activeSession &&
        payload.draftVersionId === activeVersion &&
        payload.requestId === activeRequest
      );
    }
    function makeDraftVersionAnnouncement(draftVersionId, draftHash) {
      return { sessionId: WINDOW_SESSION_ID, draftVersionId, draftHash };
    }
    // D04：约束台账只在请求/响应与组件独立内存表内流转，不写入版本对象或磁盘存储。
    let CLIENT_TURN_SEQ = 0;
    let CLIENT_VERSION_KEY_SEQ = 0;
    function nextConstraintTurnId() {
      CLIENT_TURN_SEQ += 1;
      const nonce = Math.random().toString(36).slice(2, 6) || 'turn';
      return `turn-${Date.now().toString(36)}-${CLIENT_TURN_SEQ}-${nonce}`;
    }
    function nextRewriteVersionClientId() {
      CLIENT_VERSION_KEY_SEQ += 1;
      const nonce = Math.random().toString(36).slice(2, 6) || 'ver';
      return `ver-${Date.now().toString(36)}-${CLIENT_VERSION_KEY_SEQ}-${nonce}`;
    }
    function createEmptyConstraintLedger(sessionId) {
      return {
        schemaVersion: 1,
        sessionId: typeof sessionId === 'string' && sessionId ? sessionId : WINDOW_SESSION_ID,
        turns: [],
        conflicts: [],
      };
    }
    function cloneConstraintLedgerSafe(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      try {
        const copy = JSON.parse(JSON.stringify(value));
        if (!copy || copy.schemaVersion !== 1 || !Array.isArray(copy.turns) || !Array.isArray(copy.conflicts)) {
          return null;
        }
        return copy;
      } catch {
        return null;
      }
    }
    function sanitizeRewriteVersionItem(item) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.text !== 'string') return null;
      const copy = {};
      for (const key of Object.keys(item)) {
        if (/constraint|conflict|ledger/i.test(key)) continue;
        copy[key] = item[key];
      }
      copy.text = item.text;
      return copy;
    }
    function rewriteVersionLedgerKey(item) {
      if (!item || typeof item !== 'object') return '';
      if (typeof item.versionClientId === 'string' && item.versionClientId) return item.versionClientId;
      const at = Number(item.at);
      const text = typeof item.text === 'string' ? item.text : '';
      return `${Number.isFinite(at) ? at : 0}|${clientContentHash(text)}`;
    }
    // E04：输入快照、选区规范化与写回门禁（纯客户端内存态，0 模型/0 网络）。
    const CLIENT_INPUT_VERSION_KEYS = ['draftVersionId', 'versionId', 'draftVersion', 'version', 'inputVersionId', 'inputVersion', 'revision', 'rev'];
    function normalizeClientDraftVersionId(snapshot) {
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
      for (const key of CLIENT_INPUT_VERSION_KEYS) {
        const value = snapshot[key];
        if (typeof value === 'string' && value.trim().length > 0) return value;
        if (typeof value === 'number' && Number.isFinite(value)) return String(value);
      }
      return null;
    }
    function normalizeClientInputSelection(snapshot, draftOverride) {
      const draft =
        typeof draftOverride === 'string'
          ? draftOverride
          : snapshot && typeof snapshot === 'object' && typeof snapshot.draft === 'string'
            ? snapshot.draft
            : '';
      let rawStart;
      let rawEnd;
      if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
        if (snapshot.selection && typeof snapshot.selection === 'object' && !Array.isArray(snapshot.selection)) {
          rawStart = snapshot.selection.start;
          rawEnd = snapshot.selection.end;
        } else if ('selectionStart' in snapshot || 'selectionEnd' in snapshot) {
          rawStart = snapshot.selectionStart;
          rawEnd = snapshot.selectionEnd;
        } else if (snapshot.range && typeof snapshot.range === 'object' && !Array.isArray(snapshot.range)) {
          rawStart = snapshot.range.start;
          rawEnd = snapshot.range.end;
        }
      }
      if (
        typeof rawStart !== 'number' ||
        typeof rawEnd !== 'number' ||
        !Number.isFinite(rawStart) ||
        !Number.isFinite(rawEnd)
      ) {
        return { selection: null, selectionVerified: false };
      }
      let start = Math.trunc(rawStart);
      let end = Math.trunc(rawEnd);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
        return { selection: null, selectionVerified: false };
      }
      if (start > end) {
        const swap = start;
        start = end;
        end = swap;
      }
      const max = draft.length;
      start = Math.min(max, Math.max(0, start));
      end = Math.min(max, Math.max(0, end));
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
        return { selection: null, selectionVerified: false };
      }
      return { selection: { start, end }, selectionVerified: true };
    }
    function normalizeClientInputSnapshot(snapshot) {
      const draft =
        snapshot && typeof snapshot === 'object' && typeof snapshot.draft === 'string' ? snapshot.draft : '';
      const selectionInfo = normalizeClientInputSelection(snapshot, draft);
      return {
        draft,
        draftVersionId: normalizeClientDraftVersionId(snapshot),
        draftHash: clientContentHash(draft),
        selection: selectionInfo.selection,
        selectionVerified: selectionInfo.selectionVerified,
      };
    }
    function selectClientInputDraft(snapshot) {
      return snapshot && typeof snapshot === 'object' && typeof snapshot.draft === 'string' ? snapshot.draft : '';
    }
    function selectClientInputVersionToken(snapshot) {
      return normalizeClientDraftVersionId(snapshot) || '';
    }
    function selectClientInputSelectionToken(snapshot) {
      const selectionInfo = normalizeClientInputSelection(snapshot, selectClientInputDraft(snapshot));
      if (!selectionInfo.selectionVerified) return 'unavailable';
      return `verified:${selectionInfo.selection.start}:${selectionInfo.selection.end}`;
    }
    function parseClientInputSelectionToken(token) {
      const match = /^verified:(\d+):(\d+)$/.exec(typeof token === 'string' ? token : '');
      if (!match) return { selection: null, selectionVerified: false };
      const start = Number(match[1]);
      const end = Number(match[2]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
        return { selection: null, selectionVerified: false };
      }
      return { selection: { start, end }, selectionVerified: true };
    }
    function sameClientInputSelection(a, b) {
      if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return !a && !b;
      return a.start === b.start && a.end === b.end;
    }
    function clientInputSnapshotsEqual(a, b) {
      if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
      return (
        a.draft === b.draft &&
        (a.draftVersionId || null) === (b.draftVersionId || null) &&
        a.draftHash === b.draftHash &&
        Boolean(a.selectionVerified) === Boolean(b.selectionVerified) &&
        sameClientInputSelection(a.selection, b.selection)
      );
    }
    function compareClientInputToBaseline(baseline, current) {
      if (!baseline || typeof baseline !== 'object') return { direct: false, reason: 'baseline_missing' };
      if (!current || typeof current !== 'object' || typeof current.draft !== 'string') {
        return { direct: false, reason: 'snapshot_changed' };
      }
      const baseText = typeof baseline.baseDraftText === 'string' ? baseline.baseDraftText : null;
      if (baseText === null) return { direct: false, reason: 'baseline_missing' };
      const baseHashOk =
        typeof baseline.baseDraftHash === 'string' && baseline.baseDraftHash === clientContentHash(baseText);
      const currentHashOk =
        typeof current.draftHash === 'string' && current.draftHash === clientContentHash(current.draft);
      if (current.draft !== baseText || !baseHashOk || !currentHashOk) {
        return { direct: false, reason: 'draft_changed' };
      }
      const baseVersion =
        typeof baseline.baseDraftVersionId === 'string' && baseline.baseDraftVersionId.length > 0
          ? baseline.baseDraftVersionId
          : null;
      const currentVersion =
        typeof current.draftVersionId === 'string' && current.draftVersionId.length > 0
          ? current.draftVersionId
          : null;
      if (!baseVersion || !currentVersion || baseVersion !== currentVersion) {
        return { direct: false, reason: 'version_changed' };
      }
      const baseSelOk =
        baseline.selectionVerified === true &&
        baseline.baseSelection &&
        typeof baseline.baseSelection === 'object' &&
        Number.isSafeInteger(baseline.baseSelection.start) &&
        Number.isSafeInteger(baseline.baseSelection.end) &&
        baseline.baseSelection.start >= 0 &&
        baseline.baseSelection.end >= baseline.baseSelection.start &&
        baseline.baseSelection.end <= baseText.length;
      const curSelOk =
        current.selectionVerified === true &&
        current.selection &&
        typeof current.selection === 'object' &&
        Number.isSafeInteger(current.selection.start) &&
        Number.isSafeInteger(current.selection.end) &&
        current.selection.start >= 0 &&
        current.selection.end >= current.selection.start &&
        current.selection.end <= current.draft.length;
      if (!baseSelOk || !curSelOk) return { direct: false, reason: 'selection_unavailable' };
      if (!sameClientInputSelection(baseline.baseSelection, current.selection)) {
        return { direct: false, reason: 'selection_changed' };
      }
      return { direct: true, reason: 'match' };
    }
    function createClientInputBaseline(kind, recordId, snapshot) {
      const normalized = snapshot && typeof snapshot === 'object' ? snapshot : normalizeClientInputSnapshot(null);
      const rid = typeof recordId === 'string' && recordId.length > 0 ? recordId : '';
      return {
        kind: typeof kind === 'string' && kind.length > 0 ? kind : 'rewrite',
        ...(rid ? { recordId: rid } : {}),
        baseDraftVersionId: normalized.draftVersionId || null,
        baseDraftHash: normalized.draftHash,
        baseDraftText: normalized.draft,
        baseSelection:
          normalized.selection && normalized.selectionVerified ? { ...normalized.selection } : null,
        selectionVerified: Boolean(normalized.selectionVerified),
      };
    }
    function buildClientUndoSnapshot(value, recordId, currentSnapshot, previousUndo, activeLedger, fallbackVersionId) {
      const beforeText = currentSnapshot && typeof currentSnapshot.draft === 'string' ? currentSnapshot.draft : '';
      const continuing = Boolean(previousUndo && previousUndo.value === beforeText);
      const prevSelection = continuing
        ? previousUndo.previousSelection && typeof previousUndo.previousSelection === 'object'
          ? { start: previousUndo.previousSelection.start, end: previousUndo.previousSelection.end }
          : null
        : currentSnapshot && currentSnapshot.selection && currentSnapshot.selectionVerified
          ? { start: currentSnapshot.selection.start, end: currentSnapshot.selection.end }
          : null;
      const prevSelectionVerified = continuing
        ? previousUndo.selectionVerified === true
        : Boolean(currentSnapshot && currentSnapshot.selectionVerified);
      const prevVersion = continuing
        ? previousUndo.previousDraftVersionId
        : (currentSnapshot && currentSnapshot.draftVersionId) ||
          (typeof fallbackVersionId === 'string' && fallbackVersionId ? fallbackVersionId : null);
      const prevHash = continuing
        ? previousUndo.previousHash
        : currentSnapshot
          ? currentSnapshot.draftHash
          : clientContentHash('');
      const prevLedger = continuing
        ? cloneConstraintLedgerSafe(previousUndo.previousLedgerSnapshot)
        : cloneConstraintLedgerSafe(activeLedger);
      const rid =
        typeof recordId === 'string' && recordId.length > 0
          ? recordId
          : continuing && typeof previousUndo.recordId === 'string'
            ? previousUndo.recordId
            : '';
      return {
        text: continuing ? previousUndo.text : beforeText,
        value,
        recordId: rid,
        previousDraftVersionId: prevVersion || null,
        previousHash: prevHash,
        previousSelection: prevSelection,
        selectionVerified: prevSelectionVerified,
        previousLedgerSnapshot: prevLedger,
      };
    }
    // D06：能力预查与操作状态分支（纯函数，便于本地 stub 验证）。
    function canUseRewriteCapabilities(value) {
      return Boolean(
        value &&
          typeof value === 'object' &&
          value.ok === true &&
          value.streaming === true &&
          value.endpoints &&
          typeof value.endpoints === 'object' &&
          value.endpoints.stream === true,
      );
    }
    function resolveOperationFollowup(status, generationSent, connectionUndelivered) {
      const normalized = typeof status === 'string' ? status : 'unknown';
      if (normalized === 'queued' || normalized === 'running') return 'poll';
      if (normalized === 'done') return 'reuse_done';
      if (normalized === 'failed' || normalized === 'cancelled') return 'failed_no_retry';
      if (normalized === 'not_found') {
        return generationSent !== true || connectionUndelivered === true ? 'retry_plain_once' : 'unknown_no_retry';
      }
      return 'unknown_no_retry';
    }
    function createRewriteOperationState(operationId) {
      return { operationId: typeof operationId === 'string' ? operationId : '', generationSent: false };
    }
    function markOperationGenerationSent(state) {
      if (state && typeof state === 'object') state.generationSent = true;
      return state;
    }
    // 0.53.37 项目图标：由 docs/icon.png 等比缩放得到的 64×64 PNG（base64 data URL），仅用于面板标题与底部入口的品牌位
    const LOGO_DATA_URL =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAOZUlEQVR42rVaa4xV1RVea997mbkDU2ZQBMbIEHk4MzhIEBoBBcTEINpYGi2FH1o1SMSUzNhSHxWlP9Sq8YeIPKxGoUZtqQ4mGnmITaRRhwIlqcCMipYqMFQEB+Z17z17rf5Y++yzz+PeGdSeZB733HP2Xmvtb317rbUXMjMUvyLfIiL8oBczf88x06VFl9GtGvamO7H9Vu7/P/SMz25nUXEzu/a2j7oyyU33tys0DliUyLylsRAXw9zs97WBoOtcTR5X+zvD6RwVEMvJDybbmyM3UV5wPiCCOykiMDBwMNq5qJEekG8xR21WfAr0dTC/2X8cff0SVAZgNnIzMJN5XKl+CSB5BQIFiJgZlQLfm12o+++y4JN9YdHXTywbZgIzsEwR2AXMEqAdmeXdUmowcykIsdaAiOb9pAet2SwWOAE7GLZ71GoyhntTzCdqEwMzplQxRyqunOeBUqCQzeWDEwMzurSAiMBh8PpfWjXsUqDr/QoAkYFDQ4GZFxUCImtdTE5V1PYqhYgWAP7oiCHwhO2BFgbGzII489EZx2It4FN2aF68GlicDxWCQiaKs2qyAkwEYhjfvRCFPQSX5CCEmQmj7igrZd3DCOIzAQMAqsCjkQEB0NIbCSEZOxgdUFkOHACEBNlsnueAhNAZhJkJmQFCpg08lB1WRccr2NIxR8hLpERlgMkQ2hhRKSaO72sq2fwxLkbDKe4X6NJjSGo0o/t4A/vJdyJAVGxGNcPK611dXUQUQagQKyAAcX8+4BMLc+CFyZsVIjv6yxIxERF5ntZaExk0MLPneZ7naU3GBGIjYMsCREREiHjN3Lk7d+5ExEKh4C6PeDnH9xGfZJiImJm0lv+JSO6Zn9CliTQzE5P/KomIPICrUPC09uwUMoB89fpfXweA+fPna18MVxh7x73QjTSFFlBJsClAZQAG39I+wu3mBQBIRACglAKAM2fO7PnHnj1797S1tXV0dHR3dSPCkMrKCy+8sL6ubtq0aVMuvzybzQKA1hoREBUToVIHDxxoamre9fdd6XQ6n8/X1NQs/9Xy5nua3ZggEgVHQwn0RQ4jnxDQSIzIwc5kpNdap1IpAGhtbX3pxRe379jx+eefl4gy6urq5s+//tZf3trY2AgA2vNkoyzPZkeNGlleXl4oFABx2LBh559/XnLQUSqYs3sH20iGhS7BeqRjDGJKqVTboUOrVq3a8uabuVwOADLp9Ljx4y65pK52dG11dRUAnDp9+si/j7S1t3322WdaawAYMmTIwoULV65cWVtbq7VWSok9tm3bNm/evJ/eeGPLli2J6RQT+4LEfMCAWWuDfSbSmrVmrUl7RJp9Z3BwyWueeaa6qkqGmjBhwoMPPri7tbW3pycO/e7u7g8/+OC+e+8de/HF8vyIESM2bdzIzFprz/MKhQIzz5w+490d7zJzrq+PZV5nurgPJChgXyDyFQh8N3Bo7XlL7rhDRBk1cuRTTz3V2dlpR9JaFwqFfD6fz+cL+bzr36e++eaxRx8bPny4vLtixQqhKSGurq4ubWY0hjOC+385rENpBYgC6YUHDOForX9+880iwXXzrvviiy98hil4nufbKcxcjpmZub29fe7VV8sIy+5aJjq4Bo68bJeCqb8VIPuc2FtrJi3SM1PB85j57mXLZO67ly2TV/P5vNbandbSfwQDsjii7S233CLj/H7VKmcddIS22Tf8gFaAfEtbO7A/okjz8p9e9i13l0WwFdHlb/djxKjW3r9YuFBG27Z1m+gQXwTfAIEm/SjgPxzFABF1HD8+YsQIALhm7lwLJ7MZUbAryc01a9asX7/efrSisD+g1rqnp2fy5MkAcMmECWfPntU6an4rDLPBgQuj4gqEDKaJtNjm1/fcAwDV1dWHDx+2BnNhYzU/fepUtjxbWVl5prPT6h8Bhrze+tFH2fJyAHjyiScFWkSaBJDBGvoKMA9sBZgdgbSYsKOj44LhwwHgdw88ILgPL7QZQyC+5plnBBt/fO45EcsBRqCM3BdnGDt2bNfZLpc2oux5rgrYFZBp1q9fDwDDhg378ssvXaM6cxiZCoXCpMZG2aGmTJki/BMoyT5MmQqeR0Stra2DBg0CgJaWFl9bivlV1AGKKGDXy9FB1vpnCxYg4oIFCwysw6MLvciT77zzDgBUVFRUVFQAwPbt2wVvRg0mZ3Qttpg2dSoALFmyxEdRRNxkCKl4fUPCNRMWmcyJU6lUb2/vvz7+mJlnzZplhPbfQ0StSSmVTqdTqdTf3nuvuak5k8lI/JPJZJYvX/7ezp0ppdLptDzspw2AgBJNzJw5EwD2/3M/EUl8ZbM0P6Pi5MpEfAUi/CVGPXz4cGVlJQBs3brVrLJdAGZm/u+JE2uffXb6FVdI3JLNZsvLy8vLy7PZrMSqP542bfXq1R0dHWG/NG7wwvMvAEBNTc3JkyfNCmvPbqAc0OgAIBS5RIG9e/eKCfft2+cQtmHEe5qbbVCUzWYrshXlZWVWgYqKComiAWDo0KFNTU2kjQsxs+cVmPntt98GgMrKSuE3LTGYw78mAaEYhKIlBkz+5BUKmiidTpeVlQXf+NWE3t7evlzOqbVEM3CllKxDri/X29MTHhwBQIYlrT3Pc+DCwBCqEWAspQwK5c6f6E2AQWVlkm30mOmdvEbh2nXrPvnkkycef/zSSy/t6enJ5fN+RQwQMZfPdXd319fVP/rII+3t7es3bJC8GZyiXW9vLwBkMoPKy8r8aiSiqYW49cDiPkDxYM6B0H+OHKmqqnKZLtjjnRAgn8u98frrtbW1mUxGWKisrKy2tnbz5s19fX02VnXjNvGBdevWAUBtbe2ZM2f8ZzRpj20g7CSfyT5ARXxAdrFcLjexoQEAHnrooYDpOPB2oVF5eEtLCwAMHjx48ODBALClpcXG2Cb0cEhRFFh651IAmD17dmBKE9hJKErxSC5ZgXgwaxdh8aJFiHjVVVfZ8MaNNEOZQC7XUF+fSqWUUhMnTszn8yJ65GE7fl9fX0N9PQCs+M0K2ePJ88jGiP4uFk9oVNxfOeqAQRns+uuvZ+bdu3fv27cPEUWHCBrFeTKDBt12220i8Z1Llpg9wTmVslU6rTUivrtjx6G2tpRSN/zkBsMEUhJnp2yTWOVJTGgiS2Dt3flt5+jRowFg0aJF1g04HHdYiB8/flzc4OTXX4fiDgqtm6ztnDlzEHHq5VMFmU6wpG02078PBApEwkYnRPvDY48BQCaT2bF9RzRE08HDItb999338EMPR6J895JwcONLG8W4r7zyir9FBv7H56oAxT1AkhqttdZdXV319fUAMGbMGNlTdZi43PWLJDRMNlkiq3zboUPnnXceAMyZPdvmRkzEmozooVh94El9SKbQcr///vvpdBoAZs6c+e2339okMFzSC1KWYARnerH90a+O1tfVAcDQHw1ta2tjYq/gO66kshJQaO8caDSwnxvo+9OL2VY//bT45fLlyyPRbzyYDfIoChUhDx442FDfIC7b8sYbxkBh3BJp1h5T4JmlYiGplnAShFyZBDOTL7tMKbV48WKTjHtaJDOFiXBubksSFk6bNm0accEFAKAUvvD880F0qCmWQ2t2a6M0sIQmVlMJSX/ixImamhoA2LBhg9babrGRK07bzLxz5875180XDqyqqtq8+S92W4zYK7xpJBe20kkVTGTg4GSOpSoqpXBTyt27d++xY8cymcy0qVOVUmVlZfv371+3du3Jb76ZOWPG9OnTx40fX11dLa7ied7pU6c//ezTXbt2vfXWWx9++KEUGK+68spnn13bOKnR87x0KsVJ59HopCrmcC1yEJ0QStisVWufEILQRXzggfsfAIDJkycz88EDB+64/XYJGWz0NmrkqEmNjTNmzJgxfcakxsZRI0e5u1BDQ8P6detkMQteIahB+e5r6N8KkLTlBxByaU6cWFiMEsIiM8SsWbMA4Nprr/3tihWS5QDA+PHj582bN2bMGIXJZ4cXXXTRTTfd9Nqrr3Z3dwsmbEGJ4tNZCzo7QNHzARMCmOq0gtDBanDWy8xKqePHjjU0TOzp7Umn0xJajx49etlddy1durSqurqzs7Otra29vf3o0aNdZ88CwJDKypqamvHjxtXX11cPG+ZnF14qnXKzVgCMpiLugQADICR0w4Sdjim+jzmGEfz8+bXXJGGXCvPKlStPnDghA/R7SCNc5IQVLlXoxFlLs0I61ufAAMrJ752sCc0xzLhx46urq4mouampqblZoiPP8yTnMqgNNxOgf6VSKWtUjqeCPnW4ZxHSsOBbPdZLEm3a0YQKIWgaYD/pCg7YEPGrr74irUfX1oroUkQAEPZypsDkSoLlumjzQbh3IdqSYxFeSgEicyjLJKADJsAUhFEnS+F5nkJEpYwEDMkHieHc2u35iJwPGQViHQvOYWv05DRKF6iUu4jBpOH2JglyUqkUKgXRg+OgTyI8BFgwxbvawHKGqUk5CltGYRhQx1Z4EXzRwqRUujEs3t+WTCz2cFS0Mz0gjOD3WJjzaGRgIAZAv0fBWYF4+xoqBcRMHDvH55isQcNKLNsKt+gwA1G8f9Cpt9lTfGRQpnXCaTtyOiwG1nLGnsaU8jsAONz+A0UwysV6h0DsjEVbrBJ7kILFpOSWoZI9c+w3PKVUYu2LowpwuBEuaA0yGEEEZrRIcbkTi3YRMhEwFJO+/6Y/1gTMoDBCXgwc3TZjDF2ib9Ch9KKvMJFpEynZOTeArkU2nXOGQPyyodvDhxBt6gtL2Y+WLkCDoghCadHPve2SIS56if5L1+sxYSR353Ufw4G2z5ZQoFgPKgcNXN+pS9Z1F8fNv0+rsirRFxzXLeKtic+UahwO/59IXz9M83cJssMi+/xAdrcB3o+vPxdZq9gRk7O3lzZPiS7172POuPnsItsdMzhvYkbE/wGrxcTshuw99QAAAABJRU5ErkJggg==';

    const MIN_W = 320;
    const MAX_W = 560;
    const DEFAULT_W = 480;
    // 520 以下才改底部抽屉；560 宽仍保留可拖拽的右侧抽屉，避免手柄被整段隐藏
    const NARROW = 520;
    const OUTPUT_TIER = 'deep';
    // 原文框高度：默认 3 行；上限随窗口高度收缩，避免把生成按钮顶出可视区
    const SOURCE_MIN_H = 72;
    const SOURCE_MAX_H = 480;
    const SOURCE_DEFAULT_H = 84;
    const FILTER_THRESHOLD = 4;
    // C07：窗口 privacy/trace 开关仅存进程内存；不随卸载持久化。
    const WINDOW_TRACE = { enabled: false };
    const RETENTION_NOTICE_KEY = 'pe.retentionNoticeSeen';
    const REWRITE_VERSION_PREFIX = 'pe.rewriteVersions.';
    // E6a/A-94：项目级场景偏好只存模板选择标识，不含原文；随清理一并删除
    const SCENARIO_PREF_PREFIX = 'pe.scenarioPrefs.';
    const SCENARIO_PACK_IDS = ['ad_review', 'listing_fact_check', 'buyer_reply_boundary'];
    const FEEDBACK_REASON_CODES = [
      'inaccurate',
      'missing_requirement',
      'unsupported_fact',
      'wrong_language',
      'wrong_length',
      'wrong_format',
      'too_verbose',
      'not_useful',
      'other',
    ];
    // C08：清理版本时写入的清除时间戳（非正文），存在时旧 savedAt 的版本一律拒读
    const REWRITE_VERSIONS_CLEARED_KEY = 'pe.rewriteVersionsClearedAt';
    // C08：清除全部插件文本的默认范围与保留项（预览接口不可用时仍能在确认框列出）
    const CLEANUP_SCOPE_IDS = [
      'results',
      'history',
      'session',
      'cloudCache',
      'idempotency',
      'feedback',
      'audit',
      'diagnostics',
      'client.versions',
    ];
    const CLEANUP_PRESERVED_IDS = ['serviceConfig', 'host'];

    /** C3-fix-1 D1：判断 /state 是否要求按当前宿主观测值重绑 trace（仅内存判断）。 */
    function traceRebindPlan(value) {
      const traceState = value && value.trace && typeof value.trace === 'object' ? value.trace : null;
      const traceEnabled = Boolean(traceState && traceState.enabled);
      const observedHost = value && typeof value.hostSessionId === 'string' ? value.hostSessionId.trim() : '';
      const needed = Boolean(
        traceEnabled &&
        observedHost &&
        (!traceState ||
          traceState.hostSessionId !== observedHost ||
          traceState.hostBound === false ||
          traceState.hostStale === true),
      );
      return { needed, traceEnabled, observedHost };
    }

    /** C3-fix-1 D1：重绑响应校验；失败返回 accepted:false，调用方不得宣称已绑定。 */
    function traceRebindOutcome(observedHost, responseOk, payload) {
      const host = typeof observedHost === 'string' ? observedHost.trim() : '';
      const accepted = Boolean(
        host &&
        responseOk === true &&
        payload &&
        payload.ok === true &&
        payload.trace === true &&
        payload.hostBound === true,
      );
      if (!accepted) {
        return { accepted: false, hostBound: false, hostSessionId: null, errorKey: 'traceToggleFailed' };
      }
      const returnedHost =
        typeof payload.hostSessionId === 'string' && payload.hostSessionId.trim()
          ? payload.hostSessionId.trim()
          : host;
      return { accepted: true, hostBound: true, hostSessionId: returnedHost, errorKey: '' };
    }

    /** C3-fix-1 D2：仅 HTTP 2xx + ok:true + trace 布尔且等于 desired 才接受；失败保持切换前状态。 */
    function traceToggleOutcome(desired, responseOk, payload, previousEnabled) {
      const next = desired === true;
      const previous = previousEnabled === true;
      const accepted = Boolean(
        responseOk === true &&
        payload &&
        payload.ok === true &&
        typeof payload.trace === 'boolean' &&
        payload.trace === next,
      );
      if (!accepted) {
        return {
          accepted: false,
          changed: false,
          enabled: previous,
          hostBound: null,
          hostSessionId: null,
          errorKey: 'traceToggleFailed',
        };
      }
      const hostSessionId =
        typeof payload.hostSessionId === 'string' && payload.hostSessionId.trim()
          ? payload.hostSessionId.trim()
          : null;
      const hostBound = next === true && payload.hostBound === true;
      return {
        accepted: true,
        changed: true,
        enabled: next,
        hostBound,
        hostSessionId,
        errorKey: next && !hostBound ? 'traceHostUnbound' : '',
      };
    }

    function sourceHeightMax() {
      const viewport = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : 900;
      return Math.min(SOURCE_MAX_H, Math.max(SOURCE_MIN_H, Math.round(viewport * 0.56)));
    }

    function clampSourceHeight(value) {
      if (value === null || value === undefined || value === '') return SOURCE_DEFAULT_H;
      const parsed = Number(value);
      const height = Number.isFinite(parsed) ? parsed : SOURCE_DEFAULT_H;
      return Math.min(sourceHeightMax(), Math.max(SOURCE_MIN_H, Math.round(height)));
    }

    /**
     * 0.32 流式读取：/rewrite/stream 一行一个 JSON 事件。
     *
     * next(ms) 支持首次心跳探测的超时上限：500ms 内拿不到 open 就整版回退 /rewrite。
     * 不依赖 response.body 的异步迭代（各宿主浏览器实现差异大），用 getReader 逐块解码。
     */
    function createNdjsonReader(response) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const lines = [];
      let buffer = '';
      let ended = false;
      const push = (chunk) => {
        buffer += chunk;
        let index = buffer.indexOf('\n');
        while (index >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (line.length > 0) lines.push(line);
          index = buffer.indexOf('\n');
        }
      };
      return {
        next(timeoutMs) {
          return new Promise((resolve, reject) => {
            let settled = false;
            const timer =
              timeoutMs > 0
                ? setTimeout(() => {
                    if (settled) return;
                    settled = true;
                    reject(Object.assign(new Error('stream_probe_timeout'), { name: 'StreamProbeTimeout' }));
                  }, timeoutMs)
                : null;
            const finish = (value) => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              resolve(value);
            };
            const fail = (cause) => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              reject(cause);
            };
            const step = () => {
              if (settled) return;
              // 缓冲里可能有非 JSON 的保活行；逐行解析，坏行跳过而不是让整个请求失败
              while (lines.length > 0) {
                const line = lines.shift();
                try {
                  finish(JSON.parse(line));
                  return;
                } catch {
                  // 继续看下一行
                }
              }
              if (ended) {
                finish(null);
                return;
              }
              reader
                .read()
                .then((chunk) => {
                  if (chunk.done) {
                    ended = true;
                    const rest = buffer.trim();
                    buffer = '';
                    if (rest.length > 0) lines.push(rest);
                    step();
                    return;
                  }
                  if (chunk.value) push(decoder.decode(chunk.value, { stream: true }));
                  step();
                })
                .catch(fail);
            };
            step();
          });
        },
        cancel() {
          try {
            reader.cancel();
          } catch {
            // 已经关闭的流再取消没有意义
          }
        },
      };
    }

    /** 常见服务的 API 端点；填成控制台网址是最常见的错误，给现成选项比写文档有用 */
    const SERVICE_PRESETS = [
      { name: 'DeepSeek', baseURL: 'https://api.deepseek.com', model: 'deepseek-chat' },
      { name: 'Kimi', baseURL: 'https://api.moonshot.cn/v1', model: 'kimi-k2.6' },
      { name: 'OpenAI', baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    ];

    /**
     * 抽屉必须挂到 document.body。
     * composer 的祖先链里有 transform（宿主为输入区做动画），会成为 fixed 的包含块，
     * 把抽屉压成输入区那么高。拿不到 react-dom 时降级为内嵌面板。
     */
    let ReactDOM = null;
    try {
      ReactDOM = require('react-dom');
    } catch {
      ReactDOM = null;
    }
    const canPortal = Boolean(ReactDOM && typeof ReactDOM.createPortal === 'function');

    const ZH = {
      entry: '提示词增强',
      skipped: '本次跳过',
      preview: '查看结果',
      close: '收起',
      tabNotice: '追加约束',
      tabFull: '扩写结果',
      tabDiag: '状态',
      stageOneHint: '只补边界、约束和规范，不改写原意',
      stageTwoNeedBase: '先生成「追加约束」，再扩写',
      nextFull: '点「生成扩写」继续',
      baseMissing: '基线未就绪',
      generateNotice: '生成约束',
      generateFull: '生成扩写',
      adReviewToggle: '广告复盘模板（试点）',
      adReviewChangedHint: '模板选择已变更，重新生成后生效',
      adReviewTitle: '广告复盘要素',
      adReviewMissing: '数据缺口 / 未提供',
      adReviewAmbiguous: '数据缺口（歧义）',
      adReviewGaps: '数据缺口',
      adReviewNoGaps: '本次输入未发现数据缺口',
      adReviewAllowed: '允许建议（须附本次输入证据）',
      adReviewForbidden: '禁止建议（只分析不建议）',
      adReviewNumericGuard: '数值支持性校验',
      adReviewNumericPassed: '通过',
      adReviewNumericFailed: '未通过',
      adReviewFieldSite: '站点',
      adReviewFieldPeriod: '周期',
      adReviewFieldCurrency: '币种',
      adReviewFieldCampaignLevel: '活动层级',
      adReviewFieldInventoryFlag: '库存标记',
      adReviewFieldRecommendationPermission: '建议权限',
      adReviewFieldAmount: '金额',
      adReviewFieldThreshold: '阈值',
      adReviewGapCodeMissing: '缺失',
      adReviewGapCodeAmbiguous: '歧义',
      listingFactToggle: 'Listing 事实核对（试点）',
      listingFactChangedHint: 'Listing 事实核对选择已变更，重新生成后生效',
      listingFactTitle: 'Listing 事实核对',
      listingFactConfirmed: '已确认属性',
      listingFactUnknown: '未知属性',
      listingFactForbidden: '禁用表达',
      listingFactTraceTitle: '卖点追溯',
      listingFactNoConfirmed: '无已确认属性（不生成卖点）',
      listingFactNoUnknown: '无未知属性',
      listingFactNoForbidden: '无禁用表达',
      listingFactMissing: '数据缺口 / 缺失',
      listingFactAmbiguous: '数据缺口 / 歧义（单位缺失或量词不明）',
      listingFactConflict: '数据缺口 / 冲突',
      listingFactAttributeQuantity: '件数/数量',
      listingFactAttributeDimensions: '尺寸',
      listingFactAttributeMaterial: '材质',
      listingFactAttributeColor: '颜色',
      listingFactQuote: '原文',
      listingFactSourceField: '字段',
      listingFactReason: '理由',
      buyerReplyToggle: '买家回复边界（试点）',
      buyerReplyChangedHint: '买家回复边界选择已变更，重新生成后生效',
      buyerReplyTitle: '买家回复边界',
      buyerReplyRecipient: '收件对象',
      buyerReplyFacts: '事实',
      buyerReplyAllowedOptions: '允许方案',
      buyerReplyAllowedOptionsNote: '可讨论、未执行',
      buyerReplyForbiddenPromises: '禁止承诺',
      buyerReplyLanguage: '目标语言',
      buyerReplyWordLimit: '长度上限',
      buyerReplyGaps: '数据缺口',
      buyerReplyNoGaps: '本次输入未发现数据缺口',
      buyerReplyMissing: '数据缺口 / 未提供',
      buyerReplyQuote: '原文',
      buyerReplySourceField: '字段',
      buyerReplyGapCodeMissing: '缺失',
      buyerReplyGapCodeAmbiguous: '歧义',
      buyerReplyGapCodeConflict: '冲突',
      buyerReplyWordUnitWord: '词',
      buyerReplyWordUnitCharacter: '字符',
      buyerReplyWordUnitHanzi: '汉字',
      resultReady: '扩写完成',
      composedTitle: '组合后提示词',
      copyComposed: '复制组合提示词',
      baseLabel: '基于 {n} 条约束',
      baseSource: '扩写基线',
      fixedDetail: '详细',
      boundaryTag: '边界',
      specTag: '规范',
      sourceLabel: '原文',
      sourceFold: '原文 {n} 字 · 展开',
      sourceCollapse: '收起原文',
      resizeHint: '拖动右下角手柄调整原文高度，双击复位',
      placeholder: '输入或粘贴要处理的提示词…',
      generating: '生成中…',
      useDraft: '读取聊天框',
      copied: '已复制',
      apply: '写入聊天框',
      undo: '撤销写入',
      applied: '已写入，发送前请确认',
      empty: '请先输入文本。',
      failed: '生成失败，可重新生成',
      notGenerated: '未生成',
      copyFailed: '复制失败',
      applyFailed: '无法写入聊天框',
      errorTimeout: '请求超时，请重试',
      errorCredentials: '缺少模型凭据，请先配置',
      errorAuth: '鉴权失败，请检查密钥',
      errorRate: '请求过于频繁，请稍后再试',
      errorQuota: '模型额度已达上限，请切换模型或等待额度恢复',
      errorBalance: '模型余额不足，请充值',
      errorAddress: '接口地址不正确',
      errorNetwork: '网络不可达，请检查连接',
      errorEmpty: '模型未返回内容，请重试',
      errorUnknown: '调用失败，可重试',
      errorDetailsShow: '详情',
      errorDetailsHide: '收起详情',
      errorDetailLabel: '原始信息',
      copyLast: '复制上次结果',
      lastResultTag: '上次结果 · {time}',
      staleResultTag: '旧文本结果 · {time}',
      guardPassLast: '校验通过（上次）',
      guardPass: '校验通过',
      guardFail: '校验未通过',
      autoCompressedOk: '已自动压缩到 {after} 字',
      autoCompressedIssue: '目标 {cap} 字过短，保留原文｜未能压到 {cap} 字，保留 {before} 字',
      insertBefore: '插入位置：输入框前',
      viewRaw: '查看插入原文',
      hideRaw: '收起插入原文',
      rawTitle: '实际插入内容（边界声明）',
      tokensEstimate: '≈ {n} tokens',
      applyHint: '替换输入框当前内容，写入后可撤销',
      writeGuardTitle: '写回前确认',
      writeGuardCompareTitle: '写回比较',
      writeGuardReasonLabel: '原因',
      writeGuardReasonBaselineMissing: '缺少写回基线',
      writeGuardReasonDraftChanged: '当前草案已变化',
      writeGuardReasonVersionChanged: '草稿版本已变化',
      writeGuardReasonSelectionChanged: '光标范围已变化',
      writeGuardReasonSelectionUnavailable: '选区未提供或未验证',
      writeGuardReasonSnapshotChanged: '输入快照已变化',
      writeGuardReasonMatch: '一致',
      writeGuardTarget: '待写回文本',
      writeGuardBaseDraft: '原草案',
      writeGuardCurrentDraft: '当前草案',
      writeGuardBaseSelection: '原光标范围',
      writeGuardCurrentSelection: '当前光标范围',
      writeGuardBaseVersion: '原草稿版本',
      writeGuardCurrentVersion: '当前草稿版本',
      writeGuardBaseHash: '原草稿哈希',
      writeGuardCurrentHash: '当前草稿哈希',
      writeGuardUnavailable: '未提供/未验证',
      writeGuardConfirm: '确认写回',
      writeGuardCancel: '取消',
      writeGuardChanged: '输入已变化，请重新确认',
      selectionNotRestored: '选区未恢复',
      undoUnavailable: '输入已变化，撤销已失效',
      liveGenerating: '开始生成',
      liveGenerated: '生成完成',
      liveGenerateFailed: '生成失败',
      liveGenerateCancelled: '已取消生成',
      liveConfirmOpened: '写回确认已打开',
      liveConfirmRefreshed: '输入已变化，请重新确认',
      liveWriteDone: '已写入聊天框',
      liveUndoDone: '已撤销写入',
      liveCopied: '复制成功',
      moveModelUp: '上移模型',
      moveModelDown: '下移模型',
      editResult: '编辑结果',
      saveEdit: '保存',
      cancelEdit: '取消',
      unsavedTag: '未保存',
      deliveryBlockedTitle: '交付校验未通过',
      deliveryBlockedHint: '有 {n} 项约束未满足或冲突，已隐藏“写入聊天框/采用”推荐；请先修正或重新生成。',
      deliveryManualTitle: '需人工复核',
      deliveryManualHint: '存在歧义或模糊约束，不能按已通过自动采用，请人工确认后再写入。',
      deliveryFailedList: '不通过项',
      deliveryManualList: '需人工复核项',
      footDeliveryBlocked: '交付校验未通过 · {n} 项不通过，已禁用采用',
      footDeliveryManual: '需人工复核后再采用',
      restoreTitle: '恢复历史版本？',
      restoreBody: '将替换当前面板内容为 {time} · {source} 的版本，聊天框不会改变。',
      restoreDirtyBody: '当前编辑还没保存，恢复会丢弃这些修改；聊天框不会改变。版本：{time} · {source}。',
      keepEditing: '继续编辑',
      discardEdits: '丢弃修改',
      discardEditsTitle: '放弃修改？',
      discardEditsBody: '当前编辑还没保存，离开后这些改动会丢失。',
      restoreVersion: '恢复版本',
      historyVersionTag: '历史版本 · {time}',
      restoreUndoAction: '撤销恢复',
      restoreUndone: '已撤销恢复',
      resultTitle: '扩写后的需求',
      constraintResultTitle: '约束结果',
      compareOriginal: '查看扩写基线',
      hideOriginal: '收起基线',
      todoRestore: '恢复原始',
      todoFilled: '已补齐',
      modelUnknown: '模型未报告',
      reviewSummary: '需要你确认 {n} 项 · {b} 项阻塞',
      reviewSummaryAllDefault: '需要你确认 {n} 项 · 均可采用默认',
      reviewTitle: '决策队列',
      reviewProgress: '已确认 {a}/{n}',
      reviewBlocking: '阻塞执行',
      reviewDefaultable: '可采用默认',
      reviewAllDefaults: '全部采用默认',
      reviewShow: '展开',
      reviewHide: '收起队列',
      reviewAnswered: '已确认',
      reviewFill: '填入',
      reviewOther: '其他',
      reviewInputPlaceholder: '输入具体值…',
      reviewDefaultChip: '用默认',
      reviewNoBlocking: '没有阻塞项，规格可以直接使用。',
      reviewDone: '决策已收口，可以写入聊天框。',
      footBlocking: '还有阻塞项未确认，写入会保留占位',
      footDefaults: '还有未确认项，写入将按默认假设补齐',
      downgradeDeep: '当前通道不支持详尽',
      downgradeLong: '输入过长',
      downgradeStructured: '原文已结构化',
      downgradeShort: '输入过短',
      downgradeSimple: '简单问答',
      downgradeLocal: '没有可用模型，回退本地模板',
      downgradeUnknown: '已自动降档',
      rewriteVersions: '改写版本',
      versionRestored: '已恢复 {time} 版本',
      stageConnect: '正在连接模型',
      stageOutline: '正在扩写结构',
      stagePolish: '正在整理约束',
      intentCode: '代码',
      intentCodeChange: '开发',
      intentCodeDebug: '排查',
      intentWriting: '写作',
      intentAnalysis: '分析',
      intentTranslation: '翻译',
      intentResearch: '研究',
      intentChat: '闲聊',
      intentGeneral: '通用问答',
      intentLife: '事务',
      status: '运行状态',
      intent: '意图',
      version: '版本',
      buildVersion: '构建版本',
      mode: '模式',
      steps: '步数',
      repeatShort: '重复抑制',
      statsInjected: '累计注入',
      skipDist: '跳过分布',
      noopHint: '原文已经足够：这次没有可追加的内容，模型会原样收到你的输入。',
      chars: '字',
      roleTag: '角色',
      ruleTag: '规则',
      assumeTag: '默认假设',
      gapTag: '待补充',
      reasonTooShort: '文本过短',
      reasonTooLong: '超过长度上限',
      reasonChat: '闲聊或确认语',
      reasonLight: '轻改档（短句/简单问答）',
      reasonEmptyRender: '没有可注入的内容',
      reasonEmpty: '空输入',
      reasonNeedDetail: '需求信息不足',
      reasonOk: '会注入',
      diffSummary: '新增 {add} 行 · 删除 {remove} 行',
      diffGap: '… {n} 行未变 …',
      diagHint: '数字来自 stats.json；反馈计数来自本地 feedback.jsonl。',
      statusHealthy: '运行正常',
      statusDegraded: '降级中',
      statusHealthyHint: '最近一次调用正常注入。',
      statusDegradedHint: '最近一次未注入：{reason}',
      statusNoCalls: '本次运行还没有调用记录。',
      statsUpdated: '数据更新于 {time}',
      refresh: '刷新',
      refreshing: '刷新中…',
      runtimeInfo: '运行信息',
      diagChannel: '当前通道',
      diagLastFailure: '最近一次失败',
      diagNoFailure: '最近无失败',
      diagModelBlock: '模型与基线',
      diagModelCurrent: '当前模型',
      diagThinking: '本模型思考',
      diagThinkingDisabled: '已关思考',
      diagThinkingLow: '低思考',
      diagThinkingOff: '未适配',
      diagBackupTimeout: '备用超时',
      diagModelEffective: '实际模型',
      diagValidSample: '有效样本',
      diagInvalidSample: '无效样本',
      diagFallbackHint: '本次由 {model} 完成；配置基线 {baseline} {target} 未变',
      diagBaselineModel: '最近基线',
      diagModelMatch: '基线一致性',
      diagMatchYes: '一致',
      diagMatchNo: '不一致',
      diagMatchUnknown: '未测',
      diagNoBaseline: '本次实际模型无基线（untested）',
      diagTimeoutInherited: '继承',
      diagTimeoutOverride: '覆盖',
      diagLatency: '近 20 次耗时',
      diagLatencyStages: '分阶段耗时',
      diagTarget: '目标',
      diagLastLatency: '最近一次',
      diagNoLatency: '暂无',
      diagLatencyExpand: '扩写耗时',
      diagLatencyConstraint: '约束耗时',
      diagSampleLow: '样本不足',
      diagNoBaselineHint: '当前模型无基线，质量结论不适用',
      coreStats: '调用统计',
      history: '记录',
      back: '返回',
      historyEmptyTitle: '尚无记录',
      historyEmptyBody: '生成一次约束后，这里会保留本次运行的输入和结果。',
      goGenerate: '去生成',
      historyHint: '仅本次运行内保留，重启清空；不写盘。',
      historyRewritten: '改写',
      historyRefined: '按要求重生成',
      refineLabel: '补充要求',
      refineSubmit: '按要求重生成',
      refinePlaceholderShort: '更简洁，控制在 300 字内',
      refinePlaceholderDrop: '去掉界面部分',
      refineNeedContext: '当前结果缺少原文，无法按要求重生成；请重新生成一次再试',
      historyInjected: '已注入',
      historySkipped: '已跳过',
      filterAll: '全部',
      filterPlaceholder: '过滤约束…',
      noMatch: '没有匹配的条目。',
      fbLabel: '这条有帮助吗',
      fbUp: '有帮助',
      fbDown: '没帮助',
      fbThanksUp: '已记录：有帮助',
      fbThanksDown: '已记录：没帮助',
      fbStats: '反馈',
      fbReasonTitle: '请选择原因（可多选）',
      fbReason_inaccurate: '不准确',
      fbReason_missing_requirement: '遗漏要求',
      fbReason_unsupported_fact: '缺乏事实依据',
      fbReason_wrong_language: '语言不对',
      fbReason_wrong_length: '长度不合适',
      fbReason_wrong_format: '格式不合适',
      fbReason_too_verbose: '过于冗长',
      fbReason_not_useful: '没有帮助',
      fbReason_other: '其他',
      fbShareLabel: '分享本次输入原文（可选）',
      fbShareHint: '仅在勾选并提交后写入本机反馈文件，随清理一并删除',
      fbShareUnavailable: '当前没有可分享的稳定原文',
      fbSubmit: '提交反馈',
      fbCancel: '取消',
      fbSubmitFailed: '提交失败，请重试',
      scenarioPrefSave: '将当前选择保存为本项目偏好',
      scenarioPrefClear: '清除本项目偏好',
      scenarioPrefSaved: '已保存本项目偏好',
      scenarioPrefLocalOnly: '仅本次生效，未保存',
      stale: '文本已变更，请重新生成约束',
      actionSeeFull: '查看改写结果',
      actionBackNotice: '返回追加内容',
      widthHint: '拖动左边缘的 ↔ 手柄调宽，双击复位',
      needDetailTitle: '这条需求还缺关键信息',
      needDetailHint: '补上这几点，模型更容易给出可直接用的结果。点「追加到原文」会在原文框末尾加一个占位，替换成实际内容即可。',
      insertSuggestion: '追加到原文',
      rewriting: '生成中…',
      rewriteHint: '以「追加约束」的组合提示词为基线扩写；不确定的项用【待补充】占位，不编造业务规则。',
      rewriteCloud: '内置通道',
      rewriteLocal: '本地模板',
      rewriteNone: '无模型结果',
      rewriteDirect: '直连 API',
      failureUnknown: '调用失败',
      fallbackHistoryUnknown: '历史记录未保存失败原因',
      fallbackTitle: '本次为本地模板 · {label}',
      fallbackNoneTitle: '本次没有模型结果 · {label}',
      fallbackNoModel: '未调用模型；可先启用一个可用配置再重新生成。',
      fallbackErrorBody: '已调用模型但全部失败；未显示本地模板。',
      fallbackActivate: '启用 {name}',
      fallbackSettings: '去模型设置',
      fallbackDetails: '查看诊断详情',
      fallbackHideDetails: '收起诊断详情',
      fallbackActivated: '已启用 {name}，可重新生成',
      fallbackSwitchFailed: '切换失败，当前配置未变，请重试',
      cancelled: '已取消',
      cancelKeptLast: '上一次结果仍在上方',
      cancelNoResult: '已取消，本次没有生成结果',
      thinking: '思考中…',
      streamingNow: '正在输出…',
      retryWait: '触发限流，{s}s 后重试（{n}/{max}）',
      partialHint: '内容可能不完整',
      cancelledPartial: '已取消（部分内容）',
      cancelPartialKept: '已取消，保留已生成的部分内容（不写入记录）',
      incompleteDraft: '未完成草稿（不可作为合格新稿）',
      incompleteDraftConnection: '连接中断，已保留未完成草稿（不写入记录）',
      connectionInterrupted: '连接中断',
      discardIncomplete: '丢弃半成品',
      models: '配置',
      providersTitle: '模型配置',
      providersHint: '模型改写优先用「当前使用」的配置；没有配置时回退内置通道或本地模板。',
      addProvider: '添加配置',
      saveProvider: '保存',
      cancel: '取消',
      more: '更多',
      pluginWord: '插件',
      copyResult: '复制结果',
      footNeedMore: '补 2–3 个信息再生成',
      copyAll: '复制约束清单',
      itemsUnit: '条约束',
      injectedCount: '会追加 {n} 条',
      tierLean: '简明',
      tierStandard: '标准',
      tierDeep: '详尽',
      ctrlEnterHint: 'Ctrl/⌘+Enter = 生成（发送请先 Esc 关闭本面板）',
      footAfterGen: '点「生成约束」后可查看追加内容',
      footBusy: '生成中…',
      footStale: '结果基于旧文本',
      stageEmptyTitle: '还没有约束',
      stageEmptySub: '生成约束，查看边界与规范',
      stageTwoEmptyTitle: '还没有扩写结果',
      footEditing: '编辑中，保存后可写入',
      editedTag: '已修改',
      footPreviewApply: '仅查看，不会发送；写入会替换输入框，可撤销',
      fbDone: '已记录',
      retry: '重新生成',
      apiNotReady: '接口未就绪',
      retryMount: '重试',
      retryingMount: '正在重试…',
      apiNotReadyHint: '接口未就绪，可重试',
      notChecked: '本次会话未检查',
      checkOk: '连接正常',
      checkFailed: '连接失败',
      addModel: '添加模型',
      lastUsed: '上次使用',
      unsetProviderConfirm: '不使用配置后，下次改写将走内置通道；内置通道不可用时回退本地模板。',
      unsetProviderAction: '确认不使用',

      editProvider: '编辑',
      removeProvider: '删除',
      activateProvider: '使用此配置',
      activeProvider: '当前使用',
      testProvider: '检查连接',
      testingProvider: '检查中…',
      testOk: '连接正常 · {ms}ms',
      providerName: '名称',
      presets: '常见服务',
      quickTitle: '快速开始',
      quickHint: '粘贴 API key，自动识别 DeepSeek / Kimi / OpenAI 并添加为配置',
      quickPlaceholder: 'sk-...',
      quickAuto: '识别并添加配置',
      quickBusy: '识别中…',
      quickOk: '已识别：{name} · {model}',
      manualConfig: '手动配置',
      providerBaseURL: 'API 地址',
      providerApiKey: 'API key',
      providerModel: '模型',
      providerModelPool: '备用模型池（每行一个，按顺序）',
      providerModelPoolHint: '主模型额度不足时按顺序尝试；最多 40 个，留空不启用',
      providerBackupTimeout: '备用模型超时（秒）',
      providerBackupTimeoutHint: '默认 20 秒，范围 5–90；主模型仍用 90 秒',
      providerModelTimeouts: '单模型超时覆盖',
      providerModelTimeoutsHint: '每行“模型=秒”，范围 5–90；留空继承上面的备用超时',
      providerPoolImport: '从模型列表填入全部聊天模型',
      providerPoolClear: '清空',
      providerPoolTest: '测试前 3 个',
      providerPoolTesting: '测试中…',
      providerPoolImportEmpty: '先拉取模型列表；未验证聊天能力的模型不会加入',
      providerPoolSaved: '已填入并保存 {count} 个模型，下一次改写即可按池切换',
      providerPoolNeedsSave: '已填入 {count} 个模型；字段有改动或尚未保存，请点保存后生效',
      globalFallbackTitle: '跨配置兜底',
      globalFallbackHint: '当前配置的模型池全部失败后，按顺序尝试其他配置（可能包含第三方服务）；默认关闭。',
      globalFallbackOn: '已开启',
      globalFallbackOff: '已关闭',
      globalFallbackConfirm: '开启后，提示词会发送到你选择的第三方配置。只在你信任这些服务时开启。',
      globalFallbackConfirmAction: '确认开启',
      globalFallbackSaved: '跨配置兜底已保存',
      globalFallbackNeedTwo: '先添加至少两个模型配置',
      globalFallbackNeedOrder: '开启时至少选择一个配置',
      globalFallbackOrderHint: '按点击顺序尝试，最多 3 个；当前配置不参与。',
      globalFallbackActiveHint: '当前配置',
      providerPoolTestResult: '前 3 个：{ok}/{total} 可用',
      providerPoolSummary: '主模型 + 备用 {count} 个',
      providerHealthOk: '健康',
      providerHealthQuota: '额度冷却',
      providerHealthRate: '限流冷却',
      providerHealthError: '调用错误',
      modelFallbackUnavailable: '主模型不可用，本次由 {to} 完成（第 {index} 个候选）',
      poolExhaustedTitle: '候选模型都不可用',
      poolExhaustedRetry: '最近可重试：{time}',
      resetHealth: '重置冷却',
      openProviderSettings: '打开配置',
      poolAttemptsSummary: '本次尝试 {count} 个候选',
      poolAttemptsHide: '收起明细',
      poolAttemptSkipped: '冷却中，未调用',
      healthReset: '已重置模型冷却',
      modelFallbackBanner: '主模型额度不足，本次由 {to} 完成（第 {index} 个候选）',
      fetchModels: '拉取模型',
      fetchingModels: '拉取中…',
      modelKeyFirst: '先填写 API key，再拉取模型',
      modelFetchFailed: '无法拉取模型列表：{error}',
      modelListAvailable: '账号可见列表：{count} 个模型',
      modelListEmpty: '账号可见列表为空，可直接手动填写',
      modelRecommended: '推荐',
      modelFilterEmpty: '没有匹配的模型，可直接手动填写',
      modelNotInList: '该模型不在账号可见列表（共 {count} 个），仍可保存但可能调用失败',
      modelCountLabel: '{count} 个模型',
      keyKeepHint: '留空表示保持原 key 不变',
      noProviders: '还没有配置。添加后，模型改写会优先走你选的服务。',
      noProvidersTitle: '还没有模型配置',
      configuredModels: '已配置模型',
      quickExpandHint: '添加新的模型配置',
      confirmRemoveProvider: '删除这条配置？',
      providerSaved: '已保存',
      saving: '保存中…',
      providerRemoved: '已删除',
      providerActivated: '已切换',
      clearActive: '不使用配置（由插件自动选择通道）',
      activeCleared: '已切换：由插件自动选择通道',
      resultsSection: '改写结果',
      previewSection: '预览记录',
      resultsEmptyTitle: '还没有改写结果',
      resultsEmptyBody: '生成一次约束或扩写后，结果会存到本地，重启宿主后仍可查看。',
      resultsLoading: '正在读取结果…',
      resultsLoadFailed: '结果读取失败，可重试。',
      resultsSearchPlaceholder: '搜索结果正文（至少 2 个字）',
      resultsFilterStageAll: '全部阶段',
      resultsFilterStageConstraint: '约束',
      resultsFilterStageExpand: '扩写',
      resultsFilterAppliedAll: '全部状态',
      resultsCount: '找到 {n} 条',
      resultsClearFilter: '清除筛选',
      resultsNoMatchTitle: '没有匹配的记录',
      resultsNoMatchBody: '换一个关键词，或清除筛选。',
      resultsDayToday: '今天',
      resultsDayYesterday: '昨天',
      resultsDayEarlier: '更早',
      resultWritten: '已写入',
      resultUnwritten: '未写入',
      resultCopyFull: '复制全文',
      resultViewSections: '查看分节',
      resultViewRaw: '查看原文',
      resultDetailViewAria: '详情视图',
      resultDetailCopyHint: '复制原始全文',
      resultDetailRawHint: '原始文本，可滚动查看',
      resultRestore: '恢复此结果',
      resultRestoreTitle: '恢复这条结果？',
      resultRestoreBody: '将把 {time} 的结果恢复到面板，聊天框不会改变；撤销只在当前会话有效。',
      resultRestored: '已恢复 {time} 的结果 · 撤销仅在本次会话有效',
      historyResultTag: '历史结果 · {time}',
      resultTruncated: '旧记录正文超过 16KB，已截断。',
      resultTooLargeUnsaved: '结果超过 16KB，未保存（未截断）',
      outcomeUnverified: '未验证',
      outcomeGen: '生成',
      outcomeContent: '内容',
      outcomeChange: '变化',
      outcomeRetention: '留存',
      outcomeSource: '来源',
      outcomeReason: '原因',
      outcomeLegacyHint: '旧数据缺少 outcome，无法验证内容/变化/来源',
      modelRequested: '请求模型',
      modelActual: '实际模型',
      modelSourceLabel: '来源',
      modelFallbackReasonLabel: '回退原因',
      modelSourceTiming: '生成 {gen}ms / 总 {total}ms',
      modelSourceUnverified: '未验证',
      modelSource_profile: '配置模型',
      modelSource_host: '宿主模型',
      modelSource_direct: '直连',
      modelSource_local: '本地模板',
      modelSource_none: '无模型',
      modelFallback_none: '无',
      modelFallback_quota: '额度不足',
      modelFallback_rate: '频率限制',
      modelFallback_error: '调用失败',
      modelFallback_auth: '鉴权失败',
      modelFallback_global_fallback: '跨配置兜底',
      modelFallback_host_fallback: '宿主通道兜底',
      modelFallback_direct_fallback: '直连通道兜底',
      modelFallback_local_fallback: '本地模板兜底',
      modelSourceBanner: '请求模型 {from} → 实际模型 {to} · 回退原因 {reason}（{label}）',
      outcomeStaleResult: '结果已过期/未采用',
      conflictNeedsConfirm: '检测到约束冲突，请确认保留旧项或采用新项',
      conflictOldLabel: '旧约束',
      conflictNewLabel: '新约束',
      conflictKeepOld: '保留旧项',
      conflictUseNew: '采用新项',
      conflictResolveFailed: '冲突确认失败，请重试',
      operationStatusUnknown: '生成状态不明，未自动重试；请手动重试',
      operationDoneNotRetained: '生成已完成，但正文未留存；未自动重发',
      operationFailedNoRetry: '生成失败或已取消，未自动重试',
      operationStillRunning: '生成仍在进行，请稍后重试',
      outcomeFailureDraft: '失败样稿',
      outcomeFailureHint: '内容未通过校验，不可作为合格新稿',
      outcomeFailureRetentionNote: '留存状态：{status}，保存成功也不代表内容合格',
      outcomeFailureSavedWarn: '内容失败（不可作为合格新稿）；即使已留存也不代表已验证合格',
      contentIssue_length_overflow: '长度超出上限',
      contentIssue_trim_complete_failed: '裁剪未完整保留',
      contentIssue_required_sections_missing: '缺少必需章节',
      contentIssue_recommended_sections_missing: '建议章节覆盖不足',
      outcomeDelta: '修改证明',
      outcomeDeltaApplied: '已落实',
      outcomeDeltaNotApplied: '未落实',
      outcomeDeltaUnverifiable: '无法验证',
      outcomeDeltaUnverified: '未验证（缺少修改证明）',
      outcomeDeltaUnverifiedHint: '旧记录或缺少证明数据，不能确认修改已落实',
      outcomeDeltaStale: '修改证明已失效',
      outcomeDeltaStaleHint: '当前稿与证明记录的指纹不一致，修改是否落实不可信',
      keyReqTitle: '关键要求（预览顶部）',
      keyReqGoal: '目标',
      keyReqHard: '硬要求',
      keyReqPending: '待确认项',
      keyReqSuggestions: '新增建议',
      keyReqMissing: '未提供/未验证',
      keyReqMissingHint: '旧响应或旧记录未提供关键要求，未推断、未补造',
      keyReqEmpty: '无',
      keyReqQuoteMissing: '原文未明确',
      keyReqQuoteLabel: '引用原文：',
      keyReqSourceOriginal: '用户原话',
      keyReqSourceConstraint: '本次补充要求',
      keyReqSourceTemplate: '自动建议（非原话）',
      keyReqTemplateQuestion: '模板待确认项（非原话）',
      keyReqAuto: '自动补充',
      keyReqVerified: '已验证',
      keyReqUnverified: '未验证',
      keyReqJumpHint: '定位到输入框对应原文',
      keyReqNoLocate: '无法定位，仅展开引用',
      taskBookTitle: '任务书视图',
      taskBookShort: '短版任务书',
      taskBookFull: '完整任务书',
      taskBookCopyCurrent: '复制当前视图',
      taskBookSourceLocal: '本地确定性生成',
      taskBookSourceResult: '完整结果原文',
      taskBookMissing: '短版未提供/未验证',
      taskBookMissingHint: '旧响应或旧记录未提供任务书视图；保持旧完整结果展示，未本地猜测补齐',
      taskBookCharCount: '{n} 字符',
      taskBookDefaultFull: '检测到显式复杂结构，默认显示完整任务书',
      taskBookDefaultShort: '普通任务，默认显示短版任务书',
      diffTitle: '语义差异（风险优先）',
      diffViewRisks: '仅看风险',
      diffViewAll: '全部改动',
      diffViewOriginal: '原文',
      diffMissing: '差异视图未提供/未验证',
      diffMissingHint: '旧响应或旧记录未提供差异视图；未本地推断或补造',
      diffNoRisks: '未识别到五类关键变化（不替代交付检查）',
      diffPriority: '优先级：金额 → 否定 → 日期 → 对象 → 单位',
      diffCompareSource: '改前引用：本轮改前',
      diffCompareRefineBase: '改前引用：本轮改前 · refine 改前',
      diffRiskAmount: '金额/数值',
      diffRiskNegation: '否定',
      diffRiskDate: '日期/时间',
      diffRiskObject: '受保护对象',
      diffRiskUnit: '单位/计量',
      diffGuardedTitle: '交付保护项（非五类语义差异）',
      diffGuardedEmpty: '无交付保护项',
      diffBefore: '改前',
      diffAfter: '改后',
      diffBeforeQuote: '改前引文',
      diffAfterQuote: '改后引文',
      diffEvidence: '证据',
      diffOriginalTitle: '原文（sourceText，精确）',
      diffSentenceChanges: '句子级变化',
      diffNoSentenceChanges: '无句子级变化',
      diffRiskMark: '风险',
      diffOpEqual: '未变',
      diffOpReplace: '替换',
      diffOpAdd: '新增',
      diffOpRemove: '删除',
      diffRiskSourceSemantic: '本地语义差异',
      diffGuardedSourceDelivery: '交付检查',
      diffGuardedSourceContent: '内容检查',
      diffGuardedSourceDelta: '增量落实',
      diffOriginalEmpty: '原文为空',
      traceEnable: '开启隐私模式',
      traceDisable: '关闭隐私模式',
      traceOn: '本窗口隐私模式已开启',
      traceOff: '本窗口隐私模式已关闭',
      traceHostBound: '已绑定宿主会话（hostBound）',
      traceHostUnbound: '仅本窗口，未绑定宿主会话',
      traceToggleFailed: '隐私模式切换失败，请稍后重试',
      retentionTitle: '本机留存与清除说明',
      retentionConfirm: '我已了解',
      retentionClearTitle: '清除方式',
      resultsHint: '结果保存在本机 ~/.dsh/prompt-enhancer/results.jsonl，最多 50 条，每条上限 16KB；清空只删这个文件。',
      clearResults: '清空记录',
      clearResultsConfirmTitle: '清空全部改写结果？',
      clearResultsConfirmBody: '会删除本机 results.jsonl，预览记录不受影响；此操作不可撤销。',
      clearResultsConfirm: '确认清空',
      clearResultsDone: '记录已清空',
      clearResultsFailed: '清空失败，请稍后重试',
      cleanupTitle: '清除全部插件文本',
      cleanupHint: '清除本插件保存的文本与派生记录；服务配置（providers.json/密钥）与宿主数据保留不动。',
      cleanupAllText: '清除全部插件文本',
      cleanupConfirmTitle: '确认清除全部插件文本？',
      cleanupConfirmBody: '将清除以下范围：',
      cleanupPreservedLabel: '保留不动：',
      cleanupPreserved_serviceConfig: '服务配置（providers.json、密钥等）',
      cleanupPreserved_host: '宿主数据',
      cleanupConfirm: '确认清除',
      cleanupReceiptTitle: '逐层清理回执',
      cleanupStatus_cleared: '已清除',
      cleanupStatus_failed: '失败',
      cleanupStatus_skipped: '跳过',
      cleanupRetry: '重试失败层',
      cleanupDone: '全部插件文本已清除',
      cleanupPartialFailed: '部分层清理失败，未全部清空，请查看回执后重试',
      cleanupFailed: '清除失败，请稍后重试',
      cleanupEpochFailed: '清理代际标记写入失败，未清除任何层',
      cleanupPreviewFailed: '范围预览加载失败，仍将按默认范围清理',
      cleanupRemoved: '删除 {n} 项',
      cleanupErrorCode: '错误码：{code}',
      cleanupLayer_results: '改写结果（results.jsonl）',
      cleanupLayer_history: '预览历史',
      cleanupLayer_session: '会话内存（改写/幂等/详情）',
      cleanupLayer_cloudCache: '云端草稿缓存',
      cleanupLayer_idempotency: '幂等表（idempotency.json）',
      cleanupLayer_feedback: '反馈记录（feedback.jsonl）',
      cleanupLayer_audit: '审计日志（audit.jsonl）',
      cleanupLayer_diagnostics: '诊断文件',
      cleanupLayer_clientVersions: '本窗口版本（localStorage）',
      cleanupLayer_serviceConfig: '服务配置（保留）',
      cleanupLayer_host: '宿主数据（保留）',
      policyBannerAllowed: '生效通道：{channels}',
      policyBannerDenied: '当前不可生成：{reason} · 生效通道：仅本地模板（已停用）',
      policyReason_disposed: '插件已释放（disposed）',
      policyReason_master_off: '主开关已关闭（master_off）',
      policyReason_runtime_off: '运行时已关闭（runtime_off），可用 /enhance on 恢复',
      policyReason_path_disabled: '当前目录已被禁用（path_disabled）',
      policyReason_default: '访问被拒绝',
      policyLocalOnly: '仅本地模板',
      policyHostModel: '宿主模型',
      policyOwnKeyAll: '全部自配 API',
      policyOwnKeyProfiles: '自配 API（{list}）',
      policyDirect: '直连',
      policyNotAllowedReason: '当前未授权该操作（channel_not_allowed）',
      policyProviderNotAllowedReason: '该配置不在授权范围内（provider_not_allowed）',
      policyAutoNeedsAll: '自动识别会创建或改写任意服务商配置，需要全部自配 API 授权（当前受 allowedProviders 限制）',
      providerSaveHint: '保存只校验格式，不会联网；拉取模型与测试连接才会联网，并受通道许可限制。',
      providerModelsPurpose: '拉取模型会向该地址发送 GET /models 请求，需自配 API 许可。',
      providerTestPurpose: '测试连接会向该地址发送最小对话请求，需自配 API 许可。',
      providerAutoConfirm: '自动识别会依次请求 DeepSeek / Kimi / OpenAI，并保存识别结果。确认继续？',
      providerAutoPurpose: '自动识别会联网探测 DeepSeek / Kimi / OpenAI，需全部自配 API 授权，点击后还需二次确认。',
      providerAutoConfirmAction: '确认识别',
      providerSavedFormatOnly: '已保存（仅校验格式，未联网）',
      providerPoolSavedFormatOnly: '已填入并保存 {count} 个模型（仅校验格式，未联网），下一次改写即可按池切换',
    };

    const EN = {
      entry: 'Prompt enhancer',
      skipped: 'Skipped',
      preview: 'View result',
      close: 'Collapse',
      tabNotice: 'Add constraints',
      tabFull: 'Expanded result',
      tabDiag: 'Status',
      stageOneHint: 'Adds boundaries, constraints, and specs only; the original intent stays unchanged',
      stageTwoNeedBase: 'Generate "Add constraints" first, then expand',
      nextFull: 'Click "Generate expansion" to continue',
      baseMissing: 'Base not ready',
      generateNotice: 'Generate constraints',
      generateFull: 'Generate expansion',
      adReviewToggle: 'Ad review template (pilot)',
      adReviewChangedHint: 'Template selection changed; regenerate to apply it',
      adReviewTitle: 'Ad review elements',
      adReviewMissing: 'Data gap / not provided',
      adReviewAmbiguous: 'Data gap (ambiguous)',
      adReviewGaps: 'Data gaps',
      adReviewNoGaps: 'No data gaps found in this input',
      adReviewAllowed: 'Suggestions allowed (must cite this input as evidence)',
      adReviewForbidden: 'Suggestions forbidden (analysis only)',
      adReviewNumericGuard: 'Numeric support check',
      adReviewNumericPassed: 'Passed',
      adReviewNumericFailed: 'Failed',
      adReviewFieldSite: 'Site',
      adReviewFieldPeriod: 'Period',
      adReviewFieldCurrency: 'Currency',
      adReviewFieldCampaignLevel: 'Campaign level',
      adReviewFieldInventoryFlag: 'Inventory status',
      adReviewFieldRecommendationPermission: 'Recommendation permission',
      adReviewFieldAmount: 'Amount',
      adReviewFieldThreshold: 'Threshold',
      adReviewGapCodeMissing: 'Missing',
      adReviewGapCodeAmbiguous: 'Ambiguous',
      listingFactToggle: 'Listing fact check (pilot)',
      listingFactChangedHint: 'Listing fact check selection changed; regenerate to apply it',
      listingFactTitle: 'Listing fact check',
      listingFactConfirmed: 'Confirmed attributes',
      listingFactUnknown: 'Unknown attributes',
      listingFactForbidden: 'Forbidden expressions',
      listingFactTraceTitle: 'Selling point trace',
      listingFactNoConfirmed: 'No confirmed attributes (no selling points generated)',
      listingFactNoUnknown: 'No unknown attributes',
      listingFactNoForbidden: 'No forbidden expressions',
      listingFactMissing: 'Data gap / missing',
      listingFactAmbiguous: 'Data gap / ambiguous (missing or unclear unit)',
      listingFactConflict: 'Data gap / conflict',
      listingFactAttributeQuantity: 'Quantity',
      listingFactAttributeDimensions: 'Dimensions',
      listingFactAttributeMaterial: 'Material',
      listingFactAttributeColor: 'Color',
      listingFactQuote: 'Quote',
      listingFactSourceField: 'Field',
      listingFactReason: 'Reason',
      buyerReplyToggle: 'Buyer reply boundary (pilot)',
      buyerReplyChangedHint: 'Buyer reply boundary selection changed; regenerate to apply it',
      buyerReplyTitle: 'Buyer reply boundary',
      buyerReplyRecipient: 'Recipient',
      buyerReplyFacts: 'Facts',
      buyerReplyAllowedOptions: 'Allowed options',
      buyerReplyAllowedOptionsNote: 'discussable, not executed',
      buyerReplyForbiddenPromises: 'Forbidden promises',
      buyerReplyLanguage: 'Target language',
      buyerReplyWordLimit: 'Length limit',
      buyerReplyGaps: 'Data gaps',
      buyerReplyNoGaps: 'No data gaps found in this input',
      buyerReplyMissing: 'Data gap / not provided',
      buyerReplyQuote: 'Quote',
      buyerReplySourceField: 'Field',
      buyerReplyGapCodeMissing: 'Missing',
      buyerReplyGapCodeAmbiguous: 'Ambiguous',
      buyerReplyGapCodeConflict: 'Conflict',
      buyerReplyWordUnitWord: 'words',
      buyerReplyWordUnitCharacter: 'characters',
      buyerReplyWordUnitHanzi: 'hanzi',
      resultReady: 'Expanded',
      composedTitle: 'Combined prompt',
      copyComposed: 'Copy combined prompt',
      baseLabel: 'Based on {n} constraints',
      baseSource: 'Expansion base',
      fixedDetail: 'Detailed',
      boundaryTag: 'boundary',
      specTag: 'spec',
      sourceLabel: 'Original',
      sourceFold: 'Original {n} chars · Expand',
      sourceCollapse: 'Collapse original',
      resizeHint: 'Drag the bottom-right handle to resize the original text; double-click to reset',
      placeholder: 'Type or paste a prompt…',
      generating: 'Generating…',
      useDraft: 'Read composer',
      copied: 'Copied',
      apply: 'Write to composer',
      undo: 'Undo write',
      applied: 'Written — review before sending',
      empty: 'Enter some text first.',
      failed: 'Generation failed — regenerate',
      notGenerated: 'Not generated',
      copyFailed: 'Copy failed',
      applyFailed: 'Could not write to composer',
      errorTimeout: 'Request timed out — retry',
      errorCredentials: 'Model credentials missing',
      errorAuth: 'Authentication failed — check the key',
      errorRate: 'Rate limited — try again shortly',
      errorQuota: 'Model quota reached — switch models or wait for the quota to reset',
      errorBalance: 'Model balance is insufficient',
      errorAddress: 'API address is incorrect',
      errorNetwork: 'Network unreachable — check the connection',
      errorEmpty: 'The model returned no content — retry',
      errorUnknown: 'Call failed — retry',
      errorDetailsShow: 'Details',
      errorDetailsHide: 'Hide details',
      errorDetailLabel: 'Raw error',
      copyLast: 'Copy last result',
      lastResultTag: 'Last result · {time}',
      staleResultTag: 'Older result · {time}',
      guardPassLast: 'validated (last)',
      guardPass: 'validated',
      guardFail: 'not validated',
      autoCompressedOk: 'Auto-compressed to {after} chars',
      autoCompressedIssue: 'Target {cap} chars is too short; kept the original｜Could not reach {cap} chars; kept {before}',
      insertBefore: 'Insert position: before the composer text',
      viewRaw: 'View inserted text',
      hideRaw: 'Hide inserted text',
      rawTitle: 'Actual inserted content (guardrail)',
      tokensEstimate: '≈ {n} tokens',
      applyHint: 'Replaces the composer content; undo is available after writing',
      writeGuardTitle: 'Confirm before writing',
      writeGuardCompareTitle: 'Write comparison',
      writeGuardReasonLabel: 'Reason',
      writeGuardReasonBaselineMissing: 'Write baseline missing',
      writeGuardReasonDraftChanged: 'Current draft changed',
      writeGuardReasonVersionChanged: 'Draft version changed',
      writeGuardReasonSelectionChanged: 'Selection changed',
      writeGuardReasonSelectionUnavailable: 'Selection not provided or unverified',
      writeGuardReasonSnapshotChanged: 'Input snapshot changed',
      writeGuardReasonMatch: 'Matched',
      writeGuardTarget: 'Text to write',
      writeGuardBaseDraft: 'Original draft',
      writeGuardCurrentDraft: 'Current draft',
      writeGuardBaseSelection: 'Original selection',
      writeGuardCurrentSelection: 'Current selection',
      writeGuardBaseVersion: 'Original draft version',
      writeGuardCurrentVersion: 'Current draft version',
      writeGuardBaseHash: 'Original draft hash',
      writeGuardCurrentHash: 'Current draft hash',
      writeGuardUnavailable: 'Not provided / unverified',
      writeGuardConfirm: 'Confirm write',
      writeGuardCancel: 'Cancel',
      writeGuardChanged: 'Input changed; please confirm again',
      selectionNotRestored: 'selection not restored',
      undoUnavailable: 'Input changed; undo is no longer valid',
      liveGenerating: 'Generation started',
      liveGenerated: 'Generation complete',
      liveGenerateFailed: 'Generation failed',
      liveGenerateCancelled: 'Generation cancelled',
      liveConfirmOpened: 'Write confirmation opened',
      liveConfirmRefreshed: 'Input changed; please confirm again',
      liveWriteDone: 'Written to chat box',
      liveUndoDone: 'Write reverted',
      liveCopied: 'Copied',
      moveModelUp: 'Move model up',
      moveModelDown: 'Move model down',
      editResult: 'Edit result',
      saveEdit: 'Save',
      cancelEdit: 'Cancel',
      unsavedTag: 'Unsaved',
      deliveryBlockedTitle: 'Delivery check failed',
      deliveryBlockedHint: '{n} constraint(s) are missing or conflicting; “Apply” is hidden. Fix the text or regenerate first.',
      deliveryManualTitle: 'Manual review required',
      deliveryManualHint: 'Some constraints are ambiguous; do not auto-apply as passed—review before writing.',
      deliveryFailedList: 'Failed items',
      deliveryManualList: 'Items needing review',
      footDeliveryBlocked: 'Delivery check failed · {n} item(s); apply disabled',
      footDeliveryManual: 'Review manually before applying',
      restoreTitle: 'Restore this version?',
      restoreBody: 'Replaces the panel with the {time} · {source} version. Composer text stays unchanged.',
      restoreDirtyBody: 'Your edits are unsaved. Restoring discards them; composer text stays unchanged. Version: {time} · {source}.',
      keepEditing: 'Keep editing',
      discardEdits: 'Discard changes',
      discardEditsTitle: 'Discard changes?',
      discardEditsBody: 'This edit has not been saved. Leaving now will lose it.',
      restoreVersion: 'Restore version',
      historyVersionTag: 'History · {time}',
      restoreUndoAction: 'Undo restore',
      restoreUndone: 'Restore undone',
      resultTitle: 'Expanded requirements',
      constraintResultTitle: 'Constraint result',
      compareOriginal: 'View expansion base',
      hideOriginal: 'Hide expansion base',
      todoRestore: 'Restore original',
      todoFilled: 'Filled',
      modelUnknown: 'model not reported',
      reviewSummary: '{n} item(s) to confirm · {b} blocking',
      reviewSummaryAllDefault: '{n} item(s) to confirm · all defaultable',
      reviewTitle: 'Decision queue',
      reviewProgress: '{a}/{n} confirmed',
      reviewBlocking: 'Blocking',
      reviewDefaultable: 'Defaultable',
      reviewAllDefaults: 'Use all defaults',
      reviewShow: 'Expand',
      reviewHide: 'Collapse queue',
      reviewAnswered: 'Confirmed',
      reviewFill: 'Fill',
      reviewOther: 'Other',
      reviewInputPlaceholder: 'Enter a value…',
      reviewDefaultChip: 'Use default',
      reviewNoBlocking: 'No blocking items; the spec is ready to use.',
      reviewDone: 'All decisions settled. Ready to write.',
      footBlocking: 'Blocking items remain; writing keeps placeholders',
      footDefaults: 'Unconfirmed items remain; writing applies default assumptions',
      downgradeDeep: 'this channel has no deep mode',
      downgradeLong: 'input too long',
      downgradeStructured: 'already structured',
      downgradeShort: 'input too short',
      downgradeSimple: 'simple question',
      downgradeLocal: 'no model available; local template used',
      downgradeUnknown: 'auto-downgraded',
      rewriteVersions: 'Rewrite versions',
      versionRestored: 'Version {time} restored',
      stageConnect: 'Connecting to model',
      stageOutline: 'Expanding structure',
      stagePolish: 'Polishing constraints',
      intentCode: 'code',
      intentCodeChange: 'build',
      intentCodeDebug: 'debug',
      intentWriting: 'writing',
      intentAnalysis: 'analysis',
      intentTranslation: 'translation',
      intentResearch: 'research',
      intentChat: 'chat',
      intentGeneral: 'general Q&A',
      intentLife: 'task',
      status: 'Run status',
      intent: 'intent',
      version: 'version',
      buildVersion: 'Build version',
      mode: 'mode',
      steps: 'steps',
      repeatShort: 'repeats',
      statsInjected: 'injected',
      skipDist: 'skip reasons',
      noopHint: 'The prompt is already sufficient — nothing to add; the model receives it as-is.',
      chars: 'chars',
      roleTag: 'role',
      ruleTag: 'rule',
      assumeTag: 'assumption',
      gapTag: 'missing',
      reasonTooShort: 'too short',
      reasonTooLong: 'over the limit',
      reasonChat: 'small talk',
      reasonLight: 'light tier (short / simple)',
      reasonEmptyRender: 'nothing to inject',
      reasonEmpty: 'empty input',
      reasonNeedDetail: 'not enough detail',
      reasonOk: 'will inject',
      diffSummary: '+{add} / -{remove} lines',
      diffGap: '… {n} unchanged lines …',
      diagHint: 'Numbers come from stats.json; feedback counts from the local feedback.jsonl.',
      statusHealthy: 'Running normally',
      statusDegraded: 'Degraded',
      statusHealthyHint: 'The latest call injected normally.',
      statusDegradedHint: 'Latest call did not inject: {reason}',
      statusNoCalls: 'No calls in this run yet.',
      statsUpdated: 'Updated at {time}',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      runtimeInfo: 'Runtime',
      diagChannel: 'Current channel',
      diagLastFailure: 'Latest failure',
      diagNoFailure: 'No recent failure',
      diagModelBlock: 'Model & baseline',
      diagModelCurrent: 'Current model',
      diagThinking: 'Thinking',
      diagThinkingDisabled: 'Disabled',
      diagThinkingLow: 'Low',
      diagThinkingOff: 'Not tuned',
      diagBackupTimeout: 'Backup timeout',
      diagModelEffective: 'Effective model',
      diagValidSample: 'valid sample',
      diagInvalidSample: 'invalid sample',
      diagFallbackHint: 'This run used {model}; configured baseline {baseline} {target} unchanged.',
      diagBaselineModel: 'Latest baseline',
      diagModelMatch: 'Baseline match',
      diagMatchYes: 'Matched',
      diagMatchNo: 'Mismatch',
      diagMatchUnknown: 'Untested',
      diagNoBaseline: 'No baseline for the effective model (untested)',
      diagTimeoutInherited: 'inherited',
      diagTimeoutOverride: 'override',
      diagLatency: 'Last 20 durations',
      diagLatencyStages: 'By stage',
      diagTarget: 'Target',
      diagLastLatency: 'Latest',
      diagNoLatency: 'None yet',
      diagLatencyExpand: 'Expand',
      diagLatencyConstraint: 'Constraint',
      diagSampleLow: 'Not enough samples',
      diagNoBaselineHint: 'No baseline for the current model; quality results do not apply.',
      coreStats: 'Call stats',
      history: 'History',
      back: 'Back',
      historyEmptyTitle: 'No records yet',
      historyEmptyBody: 'Generate constraints once and this run’s input and result will appear here.',
      goGenerate: 'Generate now',
      historyHint: 'Kept in memory for this run only; nothing is written to disk.',
      historyRewritten: 'rewrite',
      historyRefined: 'refined',
      refineLabel: 'Additional requirement',
      refineSubmit: 'Regenerate as asked',
      refinePlaceholderShort: 'Shorter — within 300 characters',
      refinePlaceholderDrop: 'Remove the UI section',
      refineNeedContext: 'The original request is missing for this result, so it cannot be refined. Generate it again first.',
      historyInjected: 'injected',
      historySkipped: 'skipped',
      filterAll: 'All',
      filterPlaceholder: 'Filter constraints…',
      noMatch: 'No matching items.',
      fbLabel: 'Was this helpful?',
      fbUp: 'Helpful',
      fbDown: 'Not helpful',
      fbThanksUp: 'Saved: helpful',
      fbThanksDown: 'Saved: not helpful',
      fbStats: 'feedback',
      fbReasonTitle: 'What went wrong? (select any)',
      fbReason_inaccurate: 'Inaccurate',
      fbReason_missing_requirement: 'Missed a requirement',
      fbReason_unsupported_fact: 'Unsupported fact',
      fbReason_wrong_language: 'Wrong language',
      fbReason_wrong_length: 'Wrong length',
      fbReason_wrong_format: 'Wrong format',
      fbReason_too_verbose: 'Too verbose',
      fbReason_not_useful: 'Not useful',
      fbReason_other: 'Other',
      fbShareLabel: 'Share this input’s original text (optional)',
      fbShareHint: 'Written to the local feedback file only when opted in and submitted; removed with cleanup',
      fbShareUnavailable: 'No stable original text is available to share',
      fbSubmit: 'Submit feedback',
      fbCancel: 'Cancel',
      fbSubmitFailed: 'Could not submit — try again',
      scenarioPrefSave: 'Save current choice as this project’s preference',
      scenarioPrefClear: 'Clear this project’s preference',
      scenarioPrefSaved: 'Saved as this project’s preference',
      scenarioPrefLocalOnly: 'This session only — not saved',
      stale: 'Text changed — regenerated for the new text',
      actionSeeFull: 'View the final prompt',
      actionBackNotice: 'Back to added content',
      widthHint: 'Drag the ↔ handle on the left edge to resize; double-click to reset',
      needDetailTitle: 'This request is missing key details',
      needDetailHint: 'Fill these in and the model can produce something usable. 「Append to original」 adds a placeholder you can replace.',
      insertSuggestion: 'Append to original',
      rewriting: 'Generating…',
      rewriteHint: 'Expands the "Add constraints" combined prompt; unknown items stay as [TODO], no invented business rules.',
      rewriteCloud: 'built-in channel',
      rewriteLocal: 'local template',
      rewriteNone: 'no model result',
      rewriteDirect: 'Direct API',
      failureUnknown: 'Request failed',
      fallbackHistoryUnknown: 'Failure reason was not saved with this history record',
      fallbackTitle: 'Local template · {label}',
      fallbackNoneTitle: 'No model result · {label}',
      fallbackNoModel: 'No model was called. Activate an available profile and generate again.',
      fallbackErrorBody: 'The model was called but all attempts failed; no local template was shown.',
      fallbackActivate: 'Activate {name}',
      fallbackSettings: 'Open model settings',
      fallbackDetails: 'View diagnostic details',
      fallbackHideDetails: 'Hide diagnostic details',
      fallbackActivated: 'Activated {name}; generate again when ready',
      fallbackSwitchFailed: 'Switch failed; the current profile is unchanged',
      cancelled: 'Cancelled',
      cancelKeptLast: 'The previous result is still shown above',
      cancelNoResult: 'Cancelled — no result was generated',
      thinking: 'Thinking…',
      streamingNow: 'Writing…',
      retryWait: 'Rate limited — retrying in {s}s ({n}/{max})',
      partialHint: 'Content may be incomplete',
      cancelledPartial: 'Cancelled (partial)',
      cancelPartialKept: 'Cancelled — the partial result is kept and not saved to history',
      incompleteDraft: 'Incomplete draft (not a valid new prompt)',
      incompleteDraftConnection: 'Connection lost — incomplete draft kept, not saved to history',
      connectionInterrupted: 'Connection lost',
      discardIncomplete: 'Discard draft',
      models: 'Configuration',
      providersTitle: 'Model configuration',
      providersHint: 'Model rewrite prefers the active profile; without one it falls back to the built-in channel or the local template.',
      addProvider: 'Add configuration',
      saveProvider: 'Save',
      cancel: 'Cancel',
      more: 'More',
      pluginWord: 'plugin',
      copyResult: 'Copy result',
      footNeedMore: 'Add 2–3 details and regenerate',
      copyAll: 'Copy added content',
      itemsUnit: 'items',
      injectedCount: 'Will add {n}',
      tierLean: 'Brief',
      tierStandard: 'Standard',
      tierDeep: 'Detailed',
      ctrlEnterHint: 'Ctrl/⌘+Enter = Generate (Esc to close this panel before sending)',
      footAfterGen: 'Run "Generate constraints" to inspect what gets added',
      footBusy: 'Generating…',
      footStale: 'Result is based on older text',
      stageEmptyTitle: 'No constraints yet',
      stageEmptySub: 'Generate constraints to view boundaries and specs',
      stageTwoEmptyTitle: 'Nothing expanded yet',
      footEditing: 'Editing — save before writing',
      editedTag: 'Edited',
      footPreviewApply: 'View only — nothing is sent; writing replaces the composer (undo available)',
      fbDone: 'Saved',
      retry: 'Regenerate',
      apiNotReady: 'API not ready',
      retryMount: 'Retry',
      retryingMount: 'Retrying…',
      apiNotReadyHint: 'API not ready — retry when the host is up',
      notChecked: 'Not checked this session',
      checkOk: 'Connected',
      checkFailed: 'Connection failed',
      addModel: 'Add model',
      lastUsed: 'Last used',
      unsetProviderConfirm: 'The next rewrite will use the built-in channel; if unavailable, it falls back to the local template.',
      unsetProviderAction: 'Stop using',

      editProvider: 'Edit',
      removeProvider: 'Delete',
      activateProvider: 'Use this configuration',
      activeProvider: 'Active',
      testProvider: 'Check connection',
      testingProvider: 'Checking…',
      testOk: 'Connected · {ms}ms',
      providerName: 'Name',
      presets: 'Presets',
      quickTitle: 'Quick start',
      quickHint: 'Paste an API key — DeepSeek / Kimi / OpenAI is detected and added as a configuration',
      quickPlaceholder: 'sk-...',
      quickAuto: 'Detect & add',
      quickBusy: 'Detecting…',
      quickOk: 'Detected: {name} · {model}',
      manualConfig: 'Manual setup',
      providerBaseURL: 'Base URL',
      providerApiKey: 'API key',
      providerModel: 'Model',
      providerModelPool: 'Fallback model pool (one per line, in order)',
      providerModelPoolHint: 'Tried in order when the primary model runs out of quota; up to 40, leave blank to disable',
      providerBackupTimeout: 'Backup model timeout (s)',
      providerBackupTimeoutHint: 'Default 20s, range 5–90; the primary model still uses 90s',
      providerModelTimeouts: 'Per-model timeout overrides',
      providerModelTimeoutsHint: 'One “model=seconds” per line, 5–90; empty inherits the backup timeout above',
      providerPoolImport: 'Fill all chat models from the list',
      providerPoolClear: 'Clear',
      providerPoolTest: 'Test first 3',
      providerPoolTesting: 'Testing…',
      providerPoolImportEmpty: 'Fetch the model list first; unverified models are not added',
      providerPoolSaved: 'Filled and saved {count} models; the next rewrite can use the pool',
      providerPoolNeedsSave: 'Filled {count} models; fields changed or not saved yet, click Save to apply',
      globalFallbackTitle: 'Cross-provider fallback',
      globalFallbackHint: 'If every model in the active pool fails, try other providers in order (may include third-party services). Off by default.',
      globalFallbackOn: 'On',
      globalFallbackOff: 'Off',
      globalFallbackConfirm: 'When enabled, prompts will be sent to the third-party providers you select. Only enable this if you trust them.',
      globalFallbackConfirmAction: 'Enable',
      globalFallbackSaved: 'Cross-provider fallback saved',
      globalFallbackNeedTwo: 'Add at least two provider profiles first',
      globalFallbackNeedOrder: 'Select at least one provider when enabling',
      globalFallbackOrderHint: 'Tries in click order, up to 3; the active provider is excluded.',
      globalFallbackActiveHint: 'Active',
      providerPoolTestResult: 'First 3: {ok}/{total} available',
      providerPoolSummary: 'Primary + {count} fallback',
      providerHealthOk: 'Healthy',
      providerHealthQuota: 'Quota cooldown',
      providerHealthRate: 'Rate-limit cooldown',
      providerHealthError: 'Call error',
      modelFallbackUnavailable: 'Primary model unavailable; this result used {to} (candidate {index})',
      poolExhaustedTitle: 'No candidate model is available',
      poolExhaustedRetry: 'Earliest retry: {time}',
      resetHealth: 'Reset cooldowns',
      openProviderSettings: 'Open settings',
      poolAttemptsSummary: 'Tried {count} candidates',
      poolAttemptsHide: 'Hide details',
      poolAttemptSkipped: 'Cooling down; not called',
      healthReset: 'Model cooldowns reset',
      modelFallbackBanner: 'Primary model quota reached; this result used {to} (candidate {index})',
      fetchModels: 'Fetch models',
      fetchingModels: 'Fetching…',
      modelKeyFirst: 'Enter an API key before fetching models',
      modelFetchFailed: 'Could not fetch models: {error}',
      modelListAvailable: 'Visible to this account: {count} models',
      modelListEmpty: 'No models are visible; enter one manually',
      modelRecommended: 'Recommended',
      modelFilterEmpty: 'No matching model; you can type one manually',
      modelNotInList: 'This model is not in the visible list ({count} models). You can still save it, but calls may fail.',
      modelCountLabel: '{count} models',
      keyKeepHint: 'Leave blank to keep the existing key',
      noProviders: 'No configurations yet. Once added, model rewrite prefers the selected service.',
      noProvidersTitle: 'No model configuration yet',
      configuredModels: 'Configured models',
      quickExpandHint: 'Add another model configuration',
      confirmRemoveProvider: 'Delete this profile?',
      providerSaved: 'Saved',
      saving: 'Saving…',
      providerRemoved: 'Deleted',
      providerActivated: 'Switched',
      clearActive: 'Do not use a configuration (plugin picks the channel)',
      activeCleared: 'Switched: the plugin now picks the channel',
      resultsSection: 'Rewrite results',
      previewSection: 'Preview log',
      resultsEmptyTitle: 'No rewrite results yet',
      resultsEmptyBody: 'After generating constraints or an expansion, results are saved locally and remain available after restarting the host.',
      resultsLoading: 'Loading results…',
      resultsLoadFailed: 'Could not load results. Try again.',
      resultsSearchPlaceholder: 'Search result text (2+ characters)',
      resultsFilterStageAll: 'All stages',
      resultsFilterStageConstraint: 'Constraints',
      resultsFilterStageExpand: 'Expansion',
      resultsFilterAppliedAll: 'Any status',
      resultsCount: '{n} found',
      resultsClearFilter: 'Clear filters',
      resultsNoMatchTitle: 'No matching records',
      resultsNoMatchBody: 'Try another keyword, or clear the filters.',
      resultsDayToday: 'Today',
      resultsDayYesterday: 'Yesterday',
      resultsDayEarlier: 'Earlier',
      resultWritten: 'Written',
      resultUnwritten: 'Not written',
      resultCopyFull: 'Copy full text',
      resultViewSections: 'Sections',
      resultViewRaw: 'Raw text',
      resultDetailViewAria: 'Result view',
      resultDetailCopyHint: 'Copy the full raw text',
      resultDetailRawHint: 'Raw text, scrollable',
      resultRestore: 'Restore this result',
      resultRestoreTitle: 'Restore this result?',
      resultRestoreBody: 'The {time} result will replace the panel content. The composer is unchanged; undo lasts only this session.',
      resultRestored: 'Restored the {time} result · undo lasts only this session',
      historyResultTag: 'Saved result · {time}',
      resultTruncated: 'Old record body exceeded 16KB and was truncated.',
      resultTooLargeUnsaved: 'Result exceeds 16KB and was not saved (not truncated)',
      outcomeUnverified: 'Unverified',
      outcomeGen: 'gen',
      outcomeContent: 'content',
      outcomeChange: 'change',
      outcomeRetention: 'retention',
      outcomeSource: 'source',
      outcomeReason: 'reason',
      outcomeLegacyHint: 'Old data has no outcome; content/change/source cannot be verified',
      modelRequested: 'Requested model',
      modelActual: 'Actual model',
      modelSourceLabel: 'Source',
      modelFallbackReasonLabel: 'Fallback reason',
      modelSourceTiming: 'generation {gen}ms / total {total}ms',
      modelSourceUnverified: 'Unverified',
      modelSource_profile: 'Profile',
      modelSource_host: 'Host',
      modelSource_direct: 'Direct',
      modelSource_local: 'Local template',
      modelSource_none: 'No model',
      modelFallback_none: 'None',
      modelFallback_quota: 'Quota',
      modelFallback_rate: 'Rate limit',
      modelFallback_error: 'Call failed',
      modelFallback_auth: 'Auth failed',
      modelFallback_global_fallback: 'Cross-profile fallback',
      modelFallback_host_fallback: 'Host channel fallback',
      modelFallback_direct_fallback: 'Direct channel fallback',
      modelFallback_local_fallback: 'Local template fallback',
      modelSourceBanner: 'Requested model {from} → actual model {to} · fallback reason {reason} ({label})',
      outcomeStaleResult: 'Result expired / not adopted',
      conflictNeedsConfirm: 'Constraint conflict detected; choose to keep the old item or use the new item',
      conflictOldLabel: 'Old constraint',
      conflictNewLabel: 'New constraint',
      conflictKeepOld: 'Keep old',
      conflictUseNew: 'Use new',
      conflictResolveFailed: 'Failed to confirm conflict; please retry',
      operationStatusUnknown: 'Generation status unknown; not retried automatically. Please retry manually.',
      operationDoneNotRetained: 'Generation completed, but the text was not retained; not resent automatically.',
      operationFailedNoRetry: 'Generation failed or was cancelled; not retried automatically.',
      operationStillRunning: 'Generation is still running; please retry later.',
      outcomeFailureDraft: 'Failed draft',
      outcomeFailureHint: 'Content failed verification and cannot be used as a qualified draft',
      outcomeFailureRetentionNote: 'retention: {status}; saved does not mean qualified',
      outcomeFailureSavedWarn: 'Content failed (not a qualified draft); even if saved, it is not verified as qualified',
      contentIssue_length_overflow: 'Length exceeds limit',
      contentIssue_trim_complete_failed: 'Trim did not preserve everything',
      contentIssue_required_sections_missing: 'Required sections missing',
      contentIssue_recommended_sections_missing: 'Recommended section coverage too low',
      outcomeDelta: 'Refine proof',
      outcomeDeltaApplied: 'applied',
      outcomeDeltaNotApplied: 'not applied',
      outcomeDeltaUnverifiable: 'unverifiable',
      outcomeDeltaUnverified: 'Unverified (no refine proof)',
      outcomeDeltaUnverifiedHint: 'Old record or missing proof; cannot confirm the refinement was applied',
      outcomeDeltaStale: 'Refine proof expired',
      outcomeDeltaStaleHint: 'Current draft hash differs from the proof; applied status cannot be trusted',
      keyReqTitle: 'Key requirements (top of preview)',
      keyReqGoal: 'Goal',
      keyReqHard: 'Hard requirements',
      keyReqPending: 'Pending questions',
      keyReqSuggestions: 'Suggestions',
      keyReqMissing: 'Not provided / unverified',
      keyReqMissingHint: 'Old response or record has no key requirements; nothing inferred or fabricated',
      keyReqEmpty: 'None',
      keyReqQuoteMissing: 'Not stated in source',
      keyReqQuoteLabel: 'Quoted source: ',
      keyReqSourceOriginal: 'Original wording',
      keyReqSourceConstraint: 'Added this time',
      keyReqSourceTemplate: 'Auto suggestion (not original wording)',
      keyReqTemplateQuestion: 'Template question (not original wording)',
      keyReqAuto: 'Auto-added',
      keyReqVerified: 'Verified',
      keyReqUnverified: 'Unverified',
      keyReqJumpHint: 'Locate matching text in the input',
      keyReqNoLocate: 'Cannot locate; expand quote only',
      taskBookTitle: 'Task brief view',
      taskBookShort: 'Short task brief',
      taskBookFull: 'Full task brief',
      taskBookCopyCurrent: 'Copy current view',
      taskBookSourceLocal: 'Deterministic local projection',
      taskBookSourceResult: 'Exact result text',
      taskBookMissing: 'Short brief not provided / unverified',
      taskBookMissingHint: 'Old response or record has no task brief view; the old full result stays visible and nothing is fabricated locally',
      taskBookCharCount: '{n} chars',
      taskBookDefaultFull: 'Explicit complex structure detected; showing the full task brief by default',
      taskBookDefaultShort: 'Regular task; showing the short task brief by default',
      diffTitle: 'Semantic diff (risk first)',
      diffViewRisks: 'Risks only',
      diffViewAll: 'All changes',
      diffViewOriginal: 'Original',
      diffMissing: 'Diff view not provided / unverified',
      diffMissingHint: 'Old response or record has no diff view; nothing inferred or fabricated locally',
      diffNoRisks: 'No key changes detected in the five classes (does not replace delivery checks)',
      diffPriority: 'Priority: amount → negation → date → object → unit',
      diffCompareSource: 'Before reference: current-round baseline',
      diffCompareRefineBase: 'Before reference: current-round baseline · refine baseline',
      diffRiskAmount: 'Amount / numeric',
      diffRiskNegation: 'Negation',
      diffRiskDate: 'Date / time',
      diffRiskObject: 'Protected object',
      diffRiskUnit: 'Unit / measure',
      diffGuardedTitle: 'Delivery guard items (not semantic diffs)',
      diffGuardedEmpty: 'No delivery guard items',
      diffBefore: 'Before',
      diffAfter: 'After',
      diffBeforeQuote: 'Before quote',
      diffAfterQuote: 'After quote',
      diffEvidence: 'Evidence',
      diffOriginalTitle: 'Original (sourceText, exact)',
      diffSentenceChanges: 'Sentence changes',
      diffNoSentenceChanges: 'No sentence changes',
      diffRiskMark: 'Risk',
      diffOpEqual: 'Unchanged',
      diffOpReplace: 'Replace',
      diffOpAdd: 'Added',
      diffOpRemove: 'Removed',
      diffRiskSourceSemantic: 'Local semantic diff',
      diffGuardedSourceDelivery: 'Delivery check',
      diffGuardedSourceContent: 'Content check',
      diffGuardedSourceDelta: 'Refine delta',
      diffOriginalEmpty: 'Original text is empty',
      traceEnable: 'Enable private mode',
      traceDisable: 'Disable private mode',
      traceOn: 'Private mode is on for this window',
      traceOff: 'Private mode is off for this window',
      traceHostBound: 'Bound to host session (hostBound)',
      traceHostUnbound: 'This window only; host session not bound',
      traceToggleFailed: 'Could not toggle private mode. Try again.',
      retentionTitle: 'Local retention and clearing notice',
      retentionConfirm: 'Got it',
      retentionClearTitle: 'How to clear',
      resultsHint: 'Results are stored locally at ~/.dsh/prompt-enhancer/results.jsonl (max 50, 16KB each). Clearing removes only this file.',
      clearResults: 'Clear results',
      clearResultsConfirmTitle: 'Clear all rewrite results?',
      clearResultsConfirmBody: 'This deletes the local results.jsonl. Preview log is unaffected; this cannot be undone.',
      clearResultsConfirm: 'Clear',
      clearResultsDone: 'Results cleared',
      clearResultsFailed: 'Could not clear results. Try again.',
      cleanupTitle: 'Clear all plugin text',
      cleanupHint: 'Clears text and derived records saved by this plugin; service config (providers.json/keys) and host data are preserved.',
      cleanupAllText: 'Clear all plugin text',
      cleanupConfirmTitle: 'Clear all plugin text?',
      cleanupConfirmBody: 'The following will be cleared:',
      cleanupPreservedLabel: 'Preserved:',
      cleanupPreserved_serviceConfig: 'Service config (providers.json, keys)',
      cleanupPreserved_host: 'Host data',
      cleanupConfirm: 'Clear',
      cleanupReceiptTitle: 'Per-layer cleanup receipt',
      cleanupStatus_cleared: 'Cleared',
      cleanupStatus_failed: 'Failed',
      cleanupStatus_skipped: 'Skipped',
      cleanupRetry: 'Retry failed layers',
      cleanupDone: 'All plugin text cleared',
      cleanupPartialFailed: 'Some layers failed; not everything was cleared. Review the receipt and retry.',
      cleanupFailed: 'Cleanup failed. Try again.',
      cleanupEpochFailed: 'Could not write cleanup epoch marker; nothing was cleared.',
      cleanupPreviewFailed: 'Could not load scope preview; the default scope will be cleared.',
      cleanupRemoved: '{n} removed',
      cleanupErrorCode: 'Error code: {code}',
      cleanupLayer_results: 'Rewrite results (results.jsonl)',
      cleanupLayer_history: 'Preview history',
      cleanupLayer_session: 'Session memory (rewrite/idempotency/details)',
      cleanupLayer_cloudCache: 'Cloud draft cache',
      cleanupLayer_idempotency: 'Idempotency table (idempotency.json)',
      cleanupLayer_feedback: 'Feedback log (feedback.jsonl)',
      cleanupLayer_audit: 'Audit log (audit.jsonl)',
      cleanupLayer_diagnostics: 'Diagnostics files',
      cleanupLayer_clientVersions: 'Window versions (localStorage)',
      cleanupLayer_serviceConfig: 'Service config (preserved)',
      cleanupLayer_host: 'Host data (preserved)',
      policyBannerAllowed: 'Active channels: {channels}',
      policyBannerDenied: 'Generation unavailable: {reason} · Active channels: local template only (disabled)',
      policyReason_disposed: 'Plugin disposed (disposed)',
      policyReason_master_off: 'Master switch is off (master_off)',
      policyReason_runtime_off: 'Runtime is off (runtime_off); use /enhance on to resume',
      policyReason_path_disabled: 'Current directory is disabled (path_disabled)',
      policyReason_default: 'Access denied',
      policyLocalOnly: 'Local template only',
      policyHostModel: 'Host model',
      policyOwnKeyAll: 'All custom APIs',
      policyOwnKeyProfiles: 'Custom APIs ({list})',
      policyDirect: 'Direct',
      policyNotAllowedReason: 'This action is not authorized (channel_not_allowed)',
      policyProviderNotAllowedReason: 'This profile is not authorized (provider_not_allowed)',
      policyAutoNeedsAll: 'Auto-detect may create or update any provider profile and requires unrestricted custom API access (currently limited by allowedProviders)',
      providerSaveHint: 'Saving only validates the format locally; fetching models and testing access the network and require channel permission.',
      providerModelsPurpose: 'Fetch models sends GET /models to this address and requires custom API permission.',
      providerTestPurpose: 'Test connection sends a minimal chat request to this address and requires custom API permission.',
      providerAutoConfirm: 'Auto-detect will contact DeepSeek / Kimi / OpenAI and save the result. Continue?',
      providerAutoPurpose: 'Auto-detect probes DeepSeek / Kimi / OpenAI over the network, requires unrestricted custom API access, and asks for confirmation before sending.',
      providerAutoConfirmAction: 'Confirm detect',
      providerSavedFormatOnly: 'Saved (format check only, no network request)',
      providerPoolSavedFormatOnly: 'Filled and saved {count} models (format check only, no network request); the pool is used on the next rewrite',
    };

    const STYLE = `
:root,
[data-pe-theme="light"] {
color-scheme: light;
--pe-surface-0: light-dark(#ffffff, #17171a);
--pe-surface-1: light-dark(#fbfbfc, #1c1c20);
--pe-surface-2: light-dark(#f4f4f5, #232328);
--pe-surface-3: light-dark(#ececef, #2a2a2f);
--pe-text-1: light-dark(#17171a, #ededee);
--pe-text-2: light-dark(#55555c, #a8a8b0);
--pe-text-3: light-dark(#71717a, #8b8b93);
--pe-text-disabled: light-dark(#a8a8ae, #5f5f66);
--pe-border-1: light-dark(#e5e5e8, #2a2a2e);
--pe-border-2: light-dark(#d4d4d8, #3a3a40);
--pe-ink: light-dark(#17171a, #ededee);
--pe-on-ink: light-dark(#ffffff, #17171a);
--pe-accent: var(--dsw-alias-brand-primary, #4d6bfe);
--pe-accent-text: light-dark(#1d4ed8, #93b4ff);
--pe-accent-weak: color-mix(in srgb, var(--pe-accent) 10%, var(--pe-surface-1));
--pe-focus-ring: var(--pe-accent);
--pe-focus-ring-width: 2px;
--pe-focus-ring-offset: 1px;
--pe-ok-text: light-dark(#12703f, #5fd39a);
--pe-warn-text: light-dark(#6a4a00, #f0c878);
--pe-err-text: light-dark(#a8271f, #ff9188);
--pe-ok-fill: var(--pe-ok-text);
--pe-err-fill: var(--pe-err-text);
--pe-warn-fill: var(--pe-warn-text);
--pe-ok-surface: color-mix(in srgb, var(--pe-ok-text) 8%, var(--pe-surface-1));
--pe-warn-surface: color-mix(in srgb, var(--pe-warn-text) 8%, var(--pe-surface-1));
--pe-err-surface: color-mix(in srgb, var(--pe-err-text) 8%, var(--pe-surface-1));
--pe-todo-surface: var(--pe-warn-surface);
--pe-todo-border: color-mix(in srgb, var(--pe-warn-text) 45%, var(--pe-border-1));
--pe-todo-text: var(--pe-warn-text);
--pe-err-border: var(--pe-err-text);
--pe-diff-add-surface: color-mix(in srgb, var(--pe-ok-text) 8%, var(--pe-surface-1));
--pe-diff-add-border: var(--pe-ok-text);
--pe-diff-add-text: var(--pe-text-1);
--pe-diff-add-mark: color-mix(in srgb, var(--pe-ok-text) 16%, var(--pe-surface-0));
--pe-diff-del-surface: color-mix(in srgb, var(--pe-err-text) 8%, var(--pe-surface-1));
--pe-diff-del-border: var(--pe-err-text);
--pe-diff-del-text: var(--pe-text-1);
--pe-diff-del-mark: color-mix(in srgb, var(--pe-err-text) 16%, var(--pe-surface-0));
--pe-shadow-tint-1: light-dark(rgba(17, 17, 20, 0.05), rgba(0, 0, 0, 0.4));
--pe-shadow-tint-2: light-dark(rgba(17, 17, 20, 0.08), rgba(0, 0, 0, 0.5));
--pe-shadow-tint-3: light-dark(rgba(17, 17, 20, 0.06), rgba(0, 0, 0, 0.45));
--pe-shadow-1: 0 1px 2px var(--pe-shadow-tint-1);
--pe-shadow-2: 0 8px 24px var(--pe-shadow-tint-2);
--pe-shadow-3: -8px 0 24px var(--pe-shadow-tint-3);
--pe-scrollbar-thumb: var(--pe-border-2);
--pe-scrollbar-thumb-hover: var(--pe-text-3);
--pe-skeleton-base: var(--pe-surface-2);
--pe-skeleton-sheen: light-dark(rgba(255, 255, 255, 0.45), rgba(255, 255, 255, 0.07));
--pe-font-nano: 11px;
--pe-font-ui: 12px;
--pe-font-body: 13px;
--pe-font-title: 13px;
--pe-font-panel: 15px;
--pe-font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
--pe-lh-nano: 1.45;
--pe-lh-ui: 1.5;
--pe-lh-body: 1.65;
--pe-lh-title: 1.4;
--pe-lh-panel: 1.3;
--pe-space-0: 2px;
--pe-space-1: 4px;
--pe-space-2: 8px;
--pe-space-3: 12px;
--pe-space-4: 16px;
--pe-space-5: 24px;
--pe-radius-mark: 2px;
--pe-radius-control: 6px;
--pe-radius-container: 8px;
--pe-radius-pill: 999px;
--pe-control-sm: 24px;
--pe-control-md: 28px;
--pe-control-lg: 32px;
--pe-h-control-sm: var(--pe-control-sm);
--pe-h-control: var(--pe-control-md);
--pe-h-icon-btn: var(--pe-control-sm);
--pe-h-head: 44px;
--pe-h-head-row2: 32px;
--pe-h-row: 36px;
--pe-h-dock: 24px;
--pe-h-chip: 18px;
--pe-h-seg: 28px;
--pe-rail-width: 3px;
--pe-hairline: 1px;
--pe-drawer-min: 320px;
--pe-drawer-default: 480px;
--pe-drawer-max: 560px;
--pe-compact-threshold: 460px;
--pe-dur-fast: 120ms;
--pe-dur-base: 180ms;
--pe-ease-out: cubic-bezier(0.2, 0.7, 0.3, 1);
--pe-fw-regular: 400;
--pe-fw-medium: 500;
--pe-fw-strong: 600;
--pe-lh-tight: 1.4;
--pe-lh-loose: 1.65
}
@media (prefers-color-scheme: dark) {
:root:not([data-pe-theme="light"]) {
color-scheme: dark;
}
}

:root[data-pe-theme="dark"],
body[data-pe-theme="dark"],
.pe-root[data-pe-theme="dark"] {
color-scheme: dark;
}

:root[data-pe-theme="light"],
body[data-pe-theme="light"],
.pe-root[data-pe-theme="light"] {
color-scheme: light;
}
:where(.pe-root) {
color-scheme: light
}

:where([data-pe-theme="dark"], [data-pe-theme="dark"] .pe-root) {
color-scheme: dark
}

:where([data-pe-theme="light"] .pe-root) {
color-scheme: light
}

.pe-btn:hover {
border-color: var(--pe-border-2)
}

.pe-body::-webkit-scrollbar-thumb:active {
background: var(--pe-text-3);
background-clip: padding-box
}

.pe-list-row + .pe-list-row {
border-top: 1px solid var(--pe-border-1)
}

.pe-drawer.is-compact .pe-card {
padding: var(--pe-space-3) var(--pe-space-3)
}

.pe-drawer.is-compact .pe-btn {
font-size: var(--pe-font-ui);
padding: var(--pe-space-0) var(--pe-space-2)
}

.pe-drawer.is-compact .pe-textarea {
min-height: 56px
}

.pe-body::-webkit-scrollbar {
width: 10px;
height: 10px
}

.pe-body::-webkit-scrollbar-track {
background: transparent
}

.pe-body::-webkit-scrollbar-thumb {
background: var(--pe-scrollbar-thumb);
border-radius: var(--pe-radius-pill);
border: 3px solid transparent;
background-clip: padding-box
}

.pe-body::-webkit-scrollbar-thumb:hover {
background: var(--pe-scrollbar-thumb-hover);
background-clip: padding-box
}

.pe-body:focus {
outline: none
}

.pe-body:focus-visible {
outline: var(--pe-focus-ring-width) solid var(--pe-focus-ring);
outline-offset: -2px
}

.pe-live {
position: absolute;
width: 1px;
height: 1px;
margin: -1px;
padding: 0;
overflow: hidden;
clip: rect(0 0 0 0);
clip-path: inset(50%);
white-space: nowrap;
border: 0
}

.pe-btn[disabled] {
opacity: .55;
cursor: default
}

.pe-btn-secondary[disabled] {
background: transparent;
color: var(--pe-text-disabled);
border-color: var(--pe-border-1)
}

.pe-btn-ghost:hover:not([disabled]) {
background: var(--pe-surface-2);
color: var(--pe-text-1)
}

.pe-btn-ghost:active:not([disabled]) {
box-shadow: inset 0 0 0 1px var(--pe-border-1)
}

.pe-btn-ghost[disabled] {
color: var(--pe-text-disabled);
cursor: default
}

.pe-btn-icon:hover {
background: var(--pe-surface-2);
color: var(--pe-text-1)
}

.pe-btn-icon:active {
background: var(--pe-surface-2);
box-shadow: inset 0 0 0 1px var(--pe-border-1)
}

.pe-btn-icon[disabled] {
color: var(--pe-text-disabled);
cursor: default
}

.pe-label {
min-width: 0;
overflow: hidden;
text-overflow: ellipsis;
white-space: nowrap;
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-textarea-wrap {
position: relative;
display: flex;
flex-direction: column;
min-width: 0
}

.pe-textarea-wrap .pe-textarea {
min-height: 72px;
border-radius: var(--pe-radius-container);
padding-bottom: var(--pe-space-3)
}

.pe-textarea:hover {
border-color: var(--pe-border-2)
}

.pe-textarea::placeholder {
color: var(--pe-text-3)
}

.pe-resize {
position: absolute;
right: 1px;
bottom: 1px;
display: flex;
align-items: center;
justify-content: center;
width: 18px;
height: 18px;
padding: 0;
border: 0;
border-radius: 0 0 var(--pe-radius-container) 0;
background: transparent;
cursor: nwse-resize;
touch-action: none
}

.pe-resize.is-dragging {
background: var(--pe-accent-weak)
}

.pe-resize-grip {
width: 10px;
height: 10px;
border-radius: var(--pe-radius-mark);
background: repeating-linear-gradient(135deg, var(--pe-text-3) 0 1px, transparent 1px 3px);
opacity: 0;
transition: opacity var(--pe-dur-fast) linear, background var(--pe-dur-fast) linear
}

.pe-resize:hover .pe-resize-grip,
.pe-resize.is-dragging .pe-resize-grip,
.pe-resize:focus-visible .pe-resize-grip {
background: repeating-linear-gradient(135deg, var(--pe-accent) 0 1px, transparent 1px 3px);
opacity: 1
}

.pe-resize:focus-visible {
outline: var(--pe-focus-ring-width) solid var(--pe-focus-ring);
outline-offset: -2px
}

.pe-input::placeholder {
color: var(--pe-text-3)
}

.pe-hint {
min-width: 0;
font-size: var(--pe-font-nano);
line-height: var(--pe-lh-ui);
color: var(--pe-text-3);
overflow-wrap: anywhere
}

.pe-fallback {
margin: 10px 0 8px;
padding: 10px 12px;
border: 1px solid color-mix(in srgb, var(--pe-warn-text) 30%, var(--pe-border-1));
border-radius: var(--pe-radius-container);
background: var(--pe-surface-2);
min-width: 0
}

.pe-fallback-title {
font-size: var(--pe-font-ui);
line-height: var(--pe-lh-ui);
font-weight: 500;
color: var(--pe-text-1);
overflow-wrap: anywhere
}

.pe-fallback-sub {
margin-top: 3px;
font-size: var(--pe-font-nano);
line-height: var(--pe-lh-ui);
color: var(--pe-text-3);
overflow-wrap: anywhere
}

.pe-fallback-actions {
display: flex;
flex-wrap: wrap;
gap: 8px;
align-items: center;
margin-top: 8px
}

.pe-fallback-error {
margin-top: 8px;
font-size: var(--pe-font-nano);
line-height: var(--pe-lh-ui);
color: var(--pe-err-text);
overflow-wrap: anywhere
}

.pe-fallback-detail {
margin-top: 8px;
padding-top: 8px;
border-top: 1px solid var(--pe-border-1);
font-size: var(--pe-font-nano);
line-height: var(--pe-lh-ui);
color: var(--pe-text-3);
white-space: pre-wrap;
overflow-wrap: anywhere;
max-height: 180px;
overflow: auto
}

.pe-root {
font-family: inherit;
min-width: 0
}

.pe-root,
.pe-root *,
.pe-root *::before,
.pe-root *::after,
.pe-overlay,
.pe-overlay *,
.pe-overlay *::before,
.pe-overlay *::after {
box-sizing: border-box
}

.pe-dock:hover {
background: color-mix(in srgb, var(--pe-surface-2) 84%, var(--pe-text-3))
}

.pe-dock-main:hover {
background: var(--pe-surface-0)
}

.pe-dock-main:hover .pe-text {
color: var(--pe-text-1)
}

.pe-dock-main:active {
box-shadow: inset 0 0 0 1px var(--pe-border-1)
}

.pe-sep {
flex: none;
color: var(--pe-text-3);
font-size: var(--pe-font-nano)
}

.pe-spacer {
flex: 1 1 auto;
min-width: 0
}

.pe-dot {
width: 6px;
height: 6px;
flex: none;
box-sizing: border-box;
border-radius: var(--pe-radius-pill);
background: var(--pe-ink)
}

.pe-dot.is-skip {
background: transparent;
box-shadow: inset 0 0 0 1.5px var(--pe-text-3)
}

.pe-dot.is-error {
background: var(--pe-err-fill);
box-shadow: 0 0 0 2px var(--pe-err-surface)
}

.pe-dot.is-busy {
background: var(--pe-accent);
animation: pe-pulse 1.2s ease-in-out infinite
}

.pe-inline .pe-drawer {
position: static;
width: 100%;
max-height: 70vh;
margin-top: var(--pe-space-3);
border: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-container);
box-shadow: none;
animation: none
}

.pe-grip {
position: absolute;
left: 0;
top: 0;
bottom: 0;
z-index: 2;
width: 16px;
padding: 0;
border: 0;
background: transparent;
cursor: col-resize;
touch-action: none
}

.pe-grip::before {
content: "";
position: absolute;
left: 0;
top: 0;
bottom: 0;
width: 3px;
background: var(--pe-border-2);
opacity: 0;
transition: width var(--pe-dur-fast) linear, background var(--pe-dur-fast) linear
}

.pe-grip::after {
content: "↔";
position: absolute;
left: 0;
top: 50%;
transform: translateY(-50%);
width: 18px;
height: 46px;
display: flex;
align-items: center;
justify-content: center;
border: 1px solid var(--pe-border-2);
border-left: 0;
border-radius: 0 var(--pe-radius-container) var(--pe-radius-container) 0;
background: var(--pe-surface-2);
color: var(--pe-text-2);
font-size: var(--pe-font-ui);
font-weight: 600;
line-height: 1;
opacity: 0;
pointer-events: none;
box-shadow: 0 2px 8px color-mix(in srgb, var(--pe-text-1) 14%, transparent);
transition: background var(--pe-dur-fast) linear, color var(--pe-dur-fast) linear
}

.pe-grip:hover::before,
.pe-grip:focus-visible::before,
.pe-grip.is-dragging::before {
width: 4px;
background: var(--pe-accent);
opacity: 1
}

.pe-grip:hover::after,
.pe-grip:focus-visible::after,
.pe-grip.is-dragging::after {
opacity: 1;
background: var(--pe-surface-2);
color: var(--pe-text-1)
}

.pe-grip.is-dragging::before,
.pe-grip.is-dragging::after {
transition: none
}

.pe-grip:focus-visible {
outline: var(--pe-focus-ring-width) solid var(--pe-focus-ring);
outline-offset: -2px
}

.pe-seg:hover {
color: var(--pe-text-1);
background: color-mix(in srgb, var(--pe-text-1) 6%, transparent)
}

.pe-seg:active {
background: color-mix(in srgb, var(--pe-text-1) 10%, transparent)
}

.pe-seg:focus-visible {
outline: var(--pe-focus-ring-width) solid var(--pe-focus-ring);
outline-offset: -2px
}

.pe-seg[disabled] {
color: var(--pe-text-disabled)
}

.pe-seg[disabled]:hover {
background: transparent;
color: var(--pe-text-disabled)
}

.pe-back:hover {
background: var(--pe-surface-2);
color: var(--pe-text-1)
}

.pe-menu-item:hover {
background: var(--pe-surface-2)
}

.pe-menu-item[aria-current="true"] {
font-weight: var(--pe-fw-strong)
}

.pe-menu-item:focus-visible {
outline: var(--pe-focus-ring-width) solid var(--pe-focus-ring);
outline-offset: -2px
}

.pe-menu-check {
margin-left: auto;
flex: none;
font-size: var(--pe-font-ui);
color: var(--pe-text-3)
}

.pe-diff {
margin: 0;
white-space: pre-wrap;
word-break: break-word;
border-radius: var(--pe-radius-control);
border-top: 1px solid var(--pe-border-1);
background: var(--pe-surface-0);
font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
font-size: var(--pe-font-ui);
line-height: var(--pe-lh-loose);
overflow: hidden
}

.pe-dl {
display: flex;
gap: var(--pe-space-2);
min-height: 20px;
padding: 0 var(--pe-space-3);
border-left: var(--pe-rail-width) solid transparent;
overflow-wrap: anywhere;
word-break: break-word
}

.pe-dl.is-add {
background: var(--pe-diff-add-surface);
border-left-color: var(--pe-diff-add-border);
color: var(--pe-diff-add-text)
}

.pe-dl.is-remove {
background: var(--pe-diff-del-surface);
border-left-color: var(--pe-diff-del-border);
color: var(--pe-diff-del-text)
}

.pe-dl-sign {
flex: none;
width: 14px;
color: var(--pe-text-3);
user-select: none
}

.pe-mark {
background: var(--pe-diff-add-mark);
border-radius: var(--pe-radius-mark);
padding: 0 var(--pe-space-0);
color: inherit
}

.pe-dl.is-remove .pe-mark {
background: var(--pe-diff-del-mark)
}

.pe-diff-gap {
text-align: center;
padding: var(--pe-space-0) 0;
display: flex;
align-items: center;
justify-content: center;
height: 20px;
margin: var(--pe-space-0) 0;
background: var(--pe-surface-2);
border-radius: var(--pe-radius-control);
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-diff.is-dim {
opacity: .45
}

.pe-todo:hover {
box-shadow: inset 0 0 0 1px var(--pe-todo-border)
}

.pe-skeleton {
height: 20px;
border-radius: var(--pe-radius-control);
background: var(--pe-skeleton-base);
animation: pe-pulse 1.4s ease-in-out infinite
}

.pe-errorbar {
display: flex;
flex-wrap: wrap;
align-items: center;
gap: var(--pe-space-3);
padding: var(--pe-space-3) var(--pe-space-4);
border: 1px solid color-mix(in srgb, var(--pe-err-border) 32%, transparent);
border-left: var(--pe-rail-width) solid var(--pe-err-border);
border-radius: var(--pe-radius-control);
background: var(--pe-err-surface)
}

.pe-errorbar-detail {
flex: 1 1 100%;
display: flex;
align-items: baseline;
gap: var(--pe-space-2);
min-width: 0;
margin-top: var(--pe-space-1);
padding-top: var(--pe-space-2);
border-top: 1px solid color-mix(in srgb, var(--pe-err-border) 28%, transparent)
}

.pe-errorbar-detail-label {
flex: 0 0 auto;
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-errorbar-detail-text {
flex: 1 1 auto;
min-width: 0;
font-size: var(--pe-font-nano);
line-height: var(--pe-lh-body);
color: var(--pe-text-2);
overflow-wrap: anywhere;
word-break: break-word
}

.pe-error-shelf {
margin: 0 var(--pe-space-4) var(--pe-space-2)
}

.pe-errorbar-text {
flex: 1 1 auto;
min-width: 0;
font-size: var(--pe-font-ui);
line-height: var(--pe-lh-body);
color: var(--pe-err-text);
overflow-wrap: anywhere
}

.pe-errorbar .pe-btn-ghost {
color: var(--pe-err-text)
}

.pe-errorbar .pe-btn-ghost:hover {
background: color-mix(in srgb, var(--pe-err-text) 12%, transparent);
color: var(--pe-err-text)
}

.pe-errorbar.is-warn {
border-color: color-mix(in srgb, var(--pe-todo-border) 32%, transparent);
border-left-color: var(--pe-todo-border);
background: var(--pe-todo-surface)
}

.pe-errorbar.is-warn .pe-errorbar-text {
color: var(--pe-warn-text)
}

.pe-note-title {
font-size: var(--pe-font-body);
font-weight: var(--pe-fw-strong);
color: var(--pe-text-1)
}

.pe-feedback {
display: flex;
align-items: center;
gap: var(--pe-space-2);
min-height: var(--pe-h-control-sm);
margin-top: var(--pe-space-2);
flex-wrap: wrap
}

.pe-feedback-label {
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-feedback-done {
display: inline-flex;
align-items: center;
gap: var(--pe-space-1);
font-size: var(--pe-font-nano);
font-weight: var(--pe-fw-medium);
color: var(--pe-ok-text)
}

.pe-feedback-down-panel {
flex: 1 1 100%;
display: flex;
flex-direction: column;
gap: 6px;
min-width: 0;
max-width: 100%;
box-sizing: border-box;
padding: 8px;
border: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-container)
}

.pe-feedback-reason-title {
font-size: var(--pe-font-nano);
color: var(--pe-text-2)
}

.pe-feedback-reasons {
display: flex;
flex-wrap: wrap;
gap: 6px 10px;
min-width: 0;
max-width: 100%
}

.pe-feedback-reason,
.pe-feedback-share {
display: inline-flex;
align-items: center;
gap: 6px;
min-width: 0;
max-width: 100%;
font-size: var(--pe-font-nano);
color: var(--pe-text-1);
overflow-wrap: anywhere;
cursor: pointer
}

.pe-feedback-reason input,
.pe-feedback-share input {
width: 16px;
height: 16px;
margin: 0;
flex: 0 0 auto
}

.pe-feedback-reason input:focus-visible,
.pe-feedback-share input:focus-visible,
.pe-feedback-actions button:focus-visible {
outline: 2px solid currentColor;
outline-offset: 2px
}

.pe-feedback-share input:disabled {
cursor: not-allowed
}

.pe-feedback-share-hint {
overflow-wrap: anywhere
}

.pe-feedback-actions {
display: flex;
flex-wrap: wrap;
gap: 6px
}

.pe-foot-note.is-warn {
color: var(--pe-warn-text)
}

.pe-foot-acts {
display: flex;
align-items: center;
flex-wrap: wrap;
gap: var(--pe-space-2);
flex: none;
min-width: 0;
max-width: 100%
}

.pe-kv-key {
min-width: 0;
color: var(--pe-text-3)
}

.pe-kv-val {
word-break: break-word;
min-width: 0;
color: var(--pe-text-1);
overflow-wrap: anywhere
}

.pe-confirm {
display: flex;
align-items: center;
gap: var(--pe-space-2);
flex-wrap: wrap;
padding: var(--pe-space-2) var(--pe-space-3);
margin-top: var(--pe-space-1);
border: 1px solid color-mix(in srgb, var(--pe-err-border) 32%, transparent);
border-radius: var(--pe-radius-control);
background: var(--pe-err-surface)
}

.pe-confirm-text {
flex: 1 1 auto;
min-width: 0;
font-size: var(--pe-font-nano);
color: var(--pe-err-text)
}

.pe-toast.is-on {
opacity: 1
}

.pe-drawer.is-compact .pe-body {
padding: var(--pe-space-4) var(--pe-space-4) var(--pe-space-5);
gap: var(--pe-space-4)
}

.pe-drawer.is-compact .pe-head {
padding: 0 var(--pe-space-3) 0 var(--pe-space-4)
}

.pe-drawer.is-compact .pe-head-row2 {
padding: 0 var(--pe-space-4) var(--pe-space-3)
}

.pe-drawer.is-compact .pe-foot {
padding: var(--pe-space-4)
}

.pe-drawer.is-narrow .pe-kv {
grid-template-columns: minmax(0, 1fr);
gap: var(--pe-space-0) 0
}

.pe-drawer.is-narrow .pe-kv-key {
padding-top: var(--pe-space-2)
}

.pe-drawer.is-narrow .pe-foot {
flex-wrap: wrap
}

.pe-drawer.is-narrow .pe-foot-note {
flex-basis: 100%
}

.pe-drawer.is-narrow .pe-reviewbar {
align-items: flex-start
}

.pe-drawer.is-narrow .pe-status {
display: none
}

.pe-drawer.is-narrow .pe-title {
flex: 1 1 auto
}

.pe-drawer.is-narrow .pe-reviewbar-title {
flex: 1 1 auto;
white-space: nowrap;
overflow: hidden;
text-overflow: ellipsis
}

.pe-drawer.is-narrow .pe-reviewbar-progress {
display: none
}

.pe-drawer.is-narrow .pe-q-inputrow {
flex-wrap: wrap
}

.pe-drawer.is-narrow .pe-q-input {
flex-basis: 100%
}

.pe-drawer.is-narrow .pe-q-inputrow .pe-q-fill,
.pe-drawer.is-narrow .pe-q-inputrow .pe-q-default {
flex: none
}

.pe-tag {
border: 1px solid var(--pe-border-1);
flex: none;
padding: 0 var(--pe-space-2);
line-height: var(--pe-h-chip);
border-radius: var(--pe-radius-control);
background: var(--pe-surface-2);
font-size: var(--pe-font-nano);
color: var(--pe-text-2)
}

.pe-item-text {
min-width: 0;
font-size: var(--pe-font-body);
line-height: var(--pe-lh-body);
color: var(--pe-text-1);
white-space: pre-wrap;
word-break: break-word
}

.pe-actions {
display: flex;
align-items: center;
gap: var(--pe-space-2);
flex-wrap: wrap
}

.pe-btn-xs {
height: 20px;
padding: 0 var(--pe-space-2);
font-size: var(--pe-font-nano)
}

.pe-hist {
gap: var(--pe-space-2);
display: flex;
flex-direction: column
}

.pe-hist-item {
border-radius: var(--pe-radius-container);
min-width: 0;
padding: var(--pe-space-3);
text-align: left;
border: 0;
border-top: 1px solid var(--pe-border-1);
background: transparent;
font: inherit;
color: inherit;
cursor: pointer
}

.pe-hist-item:first-child {
border-top: 0
}

.pe-hist-item:hover {
border-color: var(--pe-border-2);
background: var(--pe-surface-2)
}

.pe-hist-meta {
display: flex;
gap: var(--pe-space-2);
flex-wrap: wrap;
margin-bottom: var(--pe-space-0);
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-hist-text {
display: -webkit-box;
-webkit-line-clamp: 2;
-webkit-box-orient: vertical;
overflow: hidden;
font-size: var(--pe-font-ui);
line-height: var(--pe-lh-ui);
color: var(--pe-text-1)
}

.pe-subhead {
margin-top: var(--pe-space-3)
}

.pe-result-detail {
display: flex;
flex-direction: column;
gap: var(--pe-space-2);
min-width: 0
}

.pe-result-detail-head {
display: flex;
align-items: center;
gap: var(--pe-space-2);
flex-wrap: wrap;
min-width: 0
}

.pe-result-detail-back {
flex: none
}

.pe-result-detail-title {
display: flex;
align-items: baseline;
gap: var(--pe-space-1);
flex: 1 1 170px;
min-width: 0
}

.pe-result-detail-title-text {
min-width: 0;
overflow: hidden;
text-overflow: ellipsis;
white-space: nowrap;
color: var(--pe-text-1);
font-size: var(--pe-font-title);
font-weight: var(--pe-fw-strong)
}

.pe-result-detail-title-time {
flex: none;
white-space: nowrap;
font-family: var(--pe-font-mono);
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-result-detail-tools {
display: flex;
align-items: center;
gap: var(--pe-space-2);
flex: none;
flex-wrap: nowrap;
margin-left: auto
}

.pe-result-detail-actions {
display: flex;
flex: none;
flex-wrap: nowrap;
gap: var(--pe-space-2)
}

.pe-result-detail-actions .pe-btn {
flex: none
}

.pe-result-viewseg {
flex: none
}

.pe-result-viewseg .pe-seg {
padding: 2px 6px;
min-height: 24px;
font-size: var(--pe-font-nano);
line-height: 1.4
}

.pe-result-detail-foot {
flex: none;
display: flex;
align-items: center;
justify-content: flex-end;
gap: var(--pe-space-2);
min-height: 48px;
padding: var(--pe-space-3) var(--pe-space-4);
border-top: 1px solid var(--pe-border-1);
background: var(--pe-surface-0)
}

.pe-result-detail-foot .pe-btn {
flex: none
}

.pe-result-detail-sub {
display: flex;
align-items: center;
gap: var(--pe-space-2);
flex-wrap: wrap;
min-width: 0
}

.pe-result-detail-sub .pe-result-meta {
flex: 1 1 auto;
min-width: 0
}

.pe-result-meta {
margin: 0
}

.pe-result-body {
min-width: 0;
margin: 0;
padding: var(--pe-space-3);
border: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-container);
background: var(--pe-surface-1);
font: inherit;
font-size: var(--pe-font-ui);
line-height: var(--pe-lh-ui);
color: var(--pe-text-1);
overflow-wrap: anywhere
}

.pe-result-raw {
max-height: 42vh;
overflow: auto;
white-space: pre-wrap;
font-family: var(--pe-font-mono);
font-size: var(--pe-font-ui);
line-height: var(--pe-lh-loose)
}

.pe-result-sections {
padding: var(--pe-space-2) 0 0;
border: 0;
background: transparent
}

.pe-result-detail .pe-result-sections {
display: flex;
flex-direction: column;
min-width: 0
}

.pe-result-detail .pe-result-section {
display: flex;
flex-direction: column;
gap: var(--pe-space-2);
min-width: 0
}

.pe-result-detail .pe-result-section + .pe-result-section {
margin-top: 12px
}

.pe-result-detail .pe-rich-h {
margin: 0;
font-size: var(--pe-font-ui);
font-weight: 600;
color: var(--pe-text-1)
}

.pe-result-detail .pe-sec-body {
min-width: 0;
padding-bottom: 0
}

.pe-result-detail .pe-sec-body > .pe-rich-p:last-child {
margin-bottom: 0
}

.pe-result-warning {
font-size: var(--pe-font-nano);
line-height: var(--pe-lh-ui);
color: var(--pe-text-3)
}

.pe-clear-confirm {
display: flex;
flex-direction: column;
gap: var(--pe-space-1);
min-width: 0;
padding: var(--pe-space-3);
border: 1px solid var(--pe-border-2);
border-radius: var(--pe-radius-container);
background: var(--pe-surface-2);
text-align: left
}

.pe-clear-row {
display: flex;
justify-content: flex-end;
min-width: 0
}

.pe-suggests {
gap: var(--pe-space-2);
display: flex;
flex-direction: column
}

.pe-suggest {
border: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-container);
background: var(--pe-surface-1);
display: flex;
align-items: center;
gap: var(--pe-space-2);
min-width: 0;
padding: var(--pe-space-1) 0;
border-top: 1px solid var(--pe-border-1)
}

.pe-suggest-main {
display: flex;
align-items: center;
gap: var(--pe-space-2);
flex: 1 1 auto;
min-width: 0
}

.pe-btn:not(.pe-btn-primary):not(.pe-btn-secondary):not(.pe-btn-ghost):not(.pe-btn-icon):not(.pe-btn-danger) {
border: 1px solid var(--pe-border-1);
background: var(--pe-surface-1);
color: var(--pe-text-1)
}

.pe-btn:not(.pe-btn-primary):not(.pe-btn-secondary):not(.pe-btn-ghost):not(.pe-btn-icon):not(.pe-btn-danger):hover:not([disabled]) {
border-color: var(--pe-border-2);
background: var(--pe-surface-2)
}

.pe-hrow {
display: flex;
align-items: center;
gap: var(--pe-space-2);
flex-wrap: wrap;
min-width: 0
}

.pe-hrow > .pe-spacer {
flex: 1 1 auto
}

.pe-hrow > .pe-input {
flex: 1 1 160px;
width: auto
}

.pe-head {
position: sticky;
top: 0;
z-index: 3;
flex: none;
display: flex;
align-items: center;
flex-wrap: wrap;
min-width: 0;
border-bottom: 1px solid var(--pe-border-1);
background: var(--pe-surface-0);
min-height: 44px;
padding: 0 var(--pe-space-3) 0 var(--pe-space-4);
gap: var(--pe-space-2);
border-bottom-color: var(--pe-border-1)
}

.pe-logo {
display: inline-block;
width: 18px;
height: 18px;
flex: none;
object-fit: contain
}

.pe-logo-sm {
width: 14px;
height: 14px
}

.pe-seg.is-on {
border-color: var(--pe-ink);
color: var(--pe-text-1);
background: var(--pe-surface-0);
font-weight: 500;
box-shadow: 0 0 0 1px rgba(17, 17, 20, 0.06)
}

.pe-back {
display: inline-flex;
align-items: center;
gap: var(--pe-space-1);
min-width: 0;
flex: none;
padding: 0 var(--pe-space-2) 0 var(--pe-space-1);
border: 0;
border-radius: var(--pe-radius-control);
background: transparent;
font: inherit;
font-weight: var(--pe-fw-medium);
color: var(--pe-text-2);
cursor: pointer;
height: 24px;
font-size: var(--pe-font-ui)
}

.pe-subview-name {
min-width: 0;
overflow: hidden;
text-overflow: ellipsis;
white-space: nowrap;
font-weight: var(--pe-fw-medium);
color: var(--pe-text-3);
font-size: var(--pe-font-ui)
}

.pe-menu-sep {
height: 1px;
background: var(--pe-border-1);
margin: var(--pe-space-1) var(--pe-space-2)
}

.pe-menu-meta {
padding: var(--pe-space-2) var(--pe-space-2) var(--pe-space-1);
font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
font-size: var(--pe-font-nano);
letter-spacing: 0.02em;
color: var(--pe-text-3)
}

.pe-menu-item[aria-current="true"] .pe-menu-check {
color: var(--pe-text-1)
}

.pe-field {
display: flex;
flex-direction: column;
min-width: 0;
gap: var(--pe-space-2)
}

.pe-field.is-folded {
gap: 0
}

.pe-source-fold {
display: flex;
align-items: center;
box-sizing: border-box;
width: 100%;
height: 28px;
padding: 0 var(--pe-space-2);
border: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-control);
background: var(--pe-surface-0);
font: inherit;
font-size: var(--pe-font-ui);
color: var(--pe-text-2);
cursor: pointer;
white-space: nowrap
}

.pe-source-fold:hover {
border-color: var(--pe-border-2);
background: var(--pe-surface-2);
color: var(--pe-text-1)
}

.pe-source-fold-label {
min-width: 0;
overflow: hidden;
text-overflow: ellipsis;
white-space: nowrap
}

.pe-label,
.pe-hint {
font-size: var(--pe-font-nano);
color: var(--pe-text-3);
letter-spacing: 0.01em
}

.pe-textarea:focus-visible {
border-color: var(--pe-accent);
box-shadow: 0 0 0 3px var(--pe-accent-weak);
outline: var(--pe-focus-ring-width) solid var(--pe-focus-ring);
outline-offset: var(--pe-focus-ring-offset)
}

.pe-controls {
display: flex;
align-items: center;
flex-wrap: wrap;
min-width: 0;
gap: var(--pe-space-2)
}

.pe-controls > .pe-btn {
margin-left: auto
}

.pe-btn-sm {
height: 24px;
padding: 0 var(--pe-space-2);
font-size: var(--pe-font-nano)
}

.pe-btn-primary.is-warn {
background: color-mix(in srgb, var(--pe-accent) 82%, #000);
border-color: color-mix(in srgb, var(--pe-accent) 82%, #000);
color: #fff
}

.pe-btn-primary.is-warn:hover:not([disabled]) {
background: color-mix(in srgb, var(--pe-accent) 72%, #000);
border-color: color-mix(in srgb, var(--pe-accent) 72%, #000)
}

.pe-btn-ghost {
display: inline-flex;
align-items: center;
justify-content: center;
gap: var(--pe-space-1);
flex: none;
border: 1px solid transparent;
background: transparent;
font: inherit;
font-weight: var(--pe-fw-medium);
line-height: var(--pe-lh-ui);
color: var(--pe-text-2);
cursor: pointer;
white-space: nowrap;
height: 24px;
padding: 0 var(--pe-space-2);
font-size: var(--pe-font-nano);
border-radius: var(--pe-radius-control)
}

.pe-empty {
display: flex;
flex-direction: column;
align-items: center;
justify-content: center;
text-align: center;
min-height: 200px;
gap: var(--pe-space-2);
padding: var(--pe-space-5)
}

.pe-empty-title {
color: var(--pe-text-1);
font-size: var(--pe-font-body);
font-weight: 500
}

.pe-empty-actions {
display: flex;
align-items: center;
justify-content: center;
flex-wrap: wrap;
gap: var(--pe-space-2);
margin-top: var(--pe-space-1);
max-width: 100%
}

.pe-diag-summary {
display: flex;
flex-wrap: wrap;
align-items: flex-start;
gap: var(--pe-space-3);
min-width: 0;
padding: var(--pe-space-3);
border: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-container);
background: var(--pe-surface-1)
}

.pe-diag-summary-main {
display: flex;
flex: 1 1 180px;
flex-direction: column;
gap: var(--pe-space-1);
min-width: 0
}

.pe-diag-summary-title {
display: flex;
align-items: center;
gap: var(--pe-space-2);
min-width: 0;
color: var(--pe-text-1);
font-size: var(--pe-font-body);
font-weight: 500;
line-height: var(--pe-lh-ui)
}

.pe-diag-summary-title.is-degraded {
color: var(--pe-warn-text)
}

.pe-diag-summary-hint {
color: var(--pe-text-3);
font-size: var(--pe-font-nano);
line-height: var(--pe-lh-ui);
overflow-wrap: anywhere
}

.pe-diag-updated {
display: flex;
align-items: center;
flex-wrap: wrap;
gap: var(--pe-space-2);
min-width: 0;
color: var(--pe-text-3);
font-size: var(--pe-font-nano)
}

.pe-diag-updated-text {
white-space: nowrap
}

.pe-dot.is-warn {
background: var(--pe-warn-fill);
box-shadow: 0 0 0 2px var(--pe-warn-surface)
}

.pe-quick-fold {
display: flex;
align-items: center;
gap: var(--pe-space-2);
width: 100%;
min-width: 0;
height: 28px;
padding: 0 var(--pe-space-2);
border: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-control);
background: var(--pe-surface-0);
font: inherit;
font-size: var(--pe-font-ui);
color: var(--pe-text-2);
text-align: left;
cursor: pointer
}

.pe-quick-fold:hover {
border-color: var(--pe-border-2);
background: var(--pe-surface-2);
color: var(--pe-text-1)
}

.pe-quick-fold:focus-visible {
outline: 2px solid var(--pe-accent);
outline-offset: 1px
}

.pe-inline-link {
align-self: flex-start;
padding: 0;
border: 0;
background: none;
font: inherit;
font-size: var(--pe-font-nano);
color: var(--pe-text-2);
text-decoration: underline;
text-underline-offset: 2px;
cursor: pointer
}

.pe-inline-link:hover,
.pe-inline-link:focus-visible {
color: var(--pe-accent);
outline: 2px solid var(--pe-accent);
outline-offset: 2px
}

.pe-provider-status {
display: flex;
align-items: center;
gap: var(--pe-space-2) var(--pe-space-3);
flex-wrap: wrap;
margin-top: var(--pe-space-1);
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-provider-check,
.pe-provider-last-used {
min-width: 0;
overflow-wrap: anywhere
}

.pe-field-head {
align-items: center;
gap: var(--pe-space-2)
}

.pe-field-head .pe-label {
flex: 1 1 auto
}

.pe-model-wrap {
position: relative;
min-width: 0
}

.pe-model-pop {
position: absolute;
z-index: 6;
top: calc(100% + 4px);
left: 0;
right: 0;
box-sizing: border-box;
max-height: 220px;
overflow: auto;
padding: var(--pe-space-1);
border: 1px solid var(--pe-border-2);
border-radius: var(--pe-radius-control);
background: var(--pe-surface-0);
box-shadow: var(--pe-shadow-2)
}

.pe-model-option {
display: flex;
align-items: center;
box-sizing: border-box;
width: 100%;
min-height: 28px;
padding: 0 var(--pe-space-2);
border: 0;
border-radius: var(--pe-radius-control);
background: transparent;
color: var(--pe-text-1);
font: inherit;
font-size: var(--pe-font-ui);
text-align: left;
cursor: pointer
}

.pe-model-option:hover,
.pe-model-option:focus-visible {
background: var(--pe-accent-weak);
outline: none
}

.pe-model-option-label {
min-width: 0;
overflow-wrap: anywhere
}

.pe-model-option-tag {
flex: none;
margin-left: auto;
padding-left: var(--pe-space-2);
font-size: var(--pe-font-nano);
color: var(--pe-accent-text)
}

.pe-model-empty {
padding: var(--pe-space-2);
font-size: var(--pe-font-nano);
line-height: var(--pe-lh-ui);
color: var(--pe-text-3);
overflow-wrap: anywhere
}

.pe-model-error,
.pe-model-warning {
color: var(--pe-text-2)
}

.pe-model-fallback {
margin: 10px 0 8px;
padding: 8px 10px;
border: 1px solid color-mix(in srgb, var(--pe-warn-text) 28%, var(--pe-border-1));
border-radius: var(--pe-radius-container);
background: var(--pe-surface-2);
color: var(--pe-text-2);
font-size: 12px;
line-height: 1.5
}

.pe-model-pool-input {
min-height: 82px;
resize: vertical;
font-family: inherit;
line-height: 1.5
}

.pe-model-pool-actions {
flex-wrap: wrap;
gap: 6px;
margin-top: 6px
}

.pe-model-pool-list {
display: flex;
flex-direction: column;
gap: 4px;
margin-top: 8px
}

.pe-model-pool-item {
display: flex;
align-items: center;
min-width: 0;
gap: 4px;
padding: 3px 6px;
border: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-container);
background: var(--pe-surface-2);
font-size: var(--pe-font-nano)
}

.pe-model-pool-name {
min-width: 0;
overflow: hidden;
text-overflow: ellipsis;
white-space: nowrap;
color: var(--pe-text-2)
}

.pe-provider-pool {
margin-top: 2px
}

.pe-global-fallback {
margin-top: 12px
}

.pe-fallback-order {
display: flex;
flex-wrap: wrap;
gap: 6px;
margin-top: 8px
}

.pe-fallback-option {
display: inline-flex;
align-items: center;
gap: 6px;
min-width: 0;
max-width: 100%;
padding: 5px 8px;
border: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-control);
background: transparent;
color: inherit;
font: inherit;
cursor: pointer
}

.pe-fallback-option:disabled {
cursor: not-allowed;
opacity: .55
}

.pe-fallback-option.is-selected {
border-color: var(--pe-accent);
background: color-mix(in srgb, var(--pe-accent) 12%, transparent)
}

.pe-fallback-option-index {
display: inline-grid;
place-items: center;
width: 18px;
height: 18px;
border-radius: 50%;
background: color-mix(in srgb, var(--pe-accent) 18%, transparent);
font-size: 11px;
font-variant-numeric: tabular-nums
}

.pe-fallback-confirm {
margin-top: 8px;
flex-wrap: wrap
}

.pe-pool-attempts {
margin-top: 4px
}

.pe-pool-attempt-list {
display: flex;
flex-direction: column;
gap: 3px;
margin-top: 4px
}

.pe-pool-attempt-item {
display: flex;
flex-wrap: wrap;
align-items: baseline;
gap: 6px;
font-size: 12px
}

.pe-pool-attempt-model {
font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace
}

.pe-provider-health {
flex: none;
padding: 1px 6px;
border-radius: 999px;
background: var(--pe-surface-2);
color: var(--pe-text-2);
font-size: var(--pe-font-nano)
}

.pe-provider-health.is-quota,
.pe-provider-health.is-error {
color: var(--pe-warn-text)
}

.pe-provider-health.is-ok {
color: var(--pe-accent-text)
}

.pe-model-pool-fail {
margin: 10px 0 8px;
padding: 10px;
border: 1px solid color-mix(in srgb, var(--pe-warn-text) 36%, var(--pe-border-1));
border-radius: var(--pe-radius-container);
background: var(--pe-surface-2);
color: var(--pe-text-2);
font-size: 12px
}

.pe-model-pool-fail-title {
font-weight: 600;
margin-bottom: 4px
}

.pe-clear-provider {
flex-direction: column;
align-items: stretch
}

.pe-clear-provider .pe-confirm {
width: 100%
}

.pe-quick-fold-hint {
min-width: 0;
overflow: hidden;
text-overflow: ellipsis;
white-space: nowrap;
color: var(--pe-text-3);
font-size: var(--pe-font-nano)
}

.pe-quick-fold-plus {
flex: none;
margin-left: auto;
color: var(--pe-text-2)
}

.pe-note {
font-size: var(--pe-font-ui);
line-height: 1.55;
color: var(--pe-text-2);
display: flex;
flex-direction: column;
gap: var(--pe-space-2);
min-width: 0;
border: 1px solid var(--pe-border-1);
background: var(--pe-surface-1);
padding: var(--pe-space-3) var(--pe-space-3);
border-radius: var(--pe-radius-container)
}

/* 取消提示只做 3 秒轻量反馈，不用红色错误态 */
.pe-note.is-cancelled {
animation: pe-cancel-fade 3s ease forwards
}

.pe-dock {
display: flex;
align-items: center;
max-width: 100%;
min-width: 0;
margin: var(--pe-space-0) var(--pe-space-1) 0;
line-height: var(--pe-lh-ui);
color: var(--pe-text-2);
transition: background var(--pe-dur-fast) linear;
height: 24px;
padding: 0 var(--pe-space-2);
gap: var(--pe-space-2);
border-radius: var(--pe-radius-control);
background: var(--pe-surface-2);
font-size: var(--pe-font-nano)
}

.pe-dock-main {
display: flex;
align-items: center;
gap: var(--pe-space-2);
min-width: 0;
flex: 0 1 auto;
height: 100%;
border: 0;
background: transparent;
font: inherit;
color: inherit;
text-align: left;
cursor: pointer;
padding: 0 var(--pe-space-1);
border-radius: var(--pe-radius-control)
}

.pe-text {
color: var(--pe-text-1);
max-width: min(42vw, 320px);
min-width: 0;
overflow: hidden;
text-overflow: ellipsis;
white-space: nowrap;
font-weight: 500
}

.pe-kv {
display: grid;
gap: var(--pe-space-2) var(--pe-space-4);
line-height: var(--pe-lh-body);
grid-template-columns: 76px minmax(0, 1fr);
padding: var(--pe-space-3);
font-size: var(--pe-font-ui)
}

.pe-list {
border: 1px solid var(--pe-border-1);
overflow: hidden;
border-radius: var(--pe-radius-container);
background: var(--pe-surface-0)
}

.pe-list-head {
display: flex;
align-items: center;
gap: var(--pe-space-2);
background: transparent;
padding: var(--pe-space-2) var(--pe-space-3);
border-bottom: 1px solid var(--pe-border-1)
}

.pe-list-row {
display: flex;
align-items: flex-start;
padding: var(--pe-space-2) var(--pe-space-3);
gap: var(--pe-space-2)
}

.pe-list-row .pe-tag {
flex: none;
min-width: 34px;
padding: 0;
background: transparent;
border-radius: 0;
font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
font-size: var(--pe-font-nano);
line-height: 1.6;
color: var(--pe-text-3)
}

.pe-list-text {
color: var(--pe-text-1);
word-break: break-word;
font-size: var(--pe-font-body);
line-height: 1.6
}

.pe-label-row {
display: flex;
align-items: center;
gap: var(--pe-space-2);
min-width: 0;
flex-wrap: wrap;
row-gap: var(--pe-space-1)
}

.pe-count {
font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
font-size: var(--pe-font-nano);
letter-spacing: 0.02em;
color: var(--pe-text-3);
white-space: nowrap
}

.pe-insertbar {
display: flex;
align-items: center;
flex-wrap: wrap;
gap: var(--pe-space-2);
min-height: 32px;
padding: var(--pe-space-2) var(--pe-space-3);
border: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-control);
background: var(--pe-surface-1);
font-size: var(--pe-font-nano);
line-height: 1.4;
color: var(--pe-text-2)
}

.pe-insertbar-sign {
font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
color: var(--pe-text-3)
}

.pe-insertbar-count {
font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
font-size: var(--pe-font-nano);
color: var(--pe-text-3);
white-space: nowrap
}

.pe-insertbar .pe-btn-ghost {
margin-left: auto;
flex: none
}

.pe-raw {
display: flex;
flex-direction: column;
gap: var(--pe-space-1);
padding: var(--pe-space-2) var(--pe-space-3);
border: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-control);
background: var(--pe-surface-2)
}

.pe-raw-head {
font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
font-size: var(--pe-font-nano);
letter-spacing: 0.04em;
color: var(--pe-text-3)
}

.pe-raw-body {
margin: 0;
max-height: 120px;
overflow: auto;
font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
font-size: var(--pe-font-nano);
line-height: 1.55;
color: var(--pe-text-2);
white-space: pre-wrap;
overflow-wrap: anywhere
}

.pe-meta-row {
display: flex;
align-items: center;
gap: var(--pe-space-2);
flex-wrap: wrap;
font-size: var(--pe-font-nano);
line-height: 1.4;
color: var(--pe-text-3)
}

.pe-meta-intent {
color: var(--pe-text-2);
font-weight: 500
}

.pe-meta-guard.is-fail {
color: var(--pe-warn-text)
}

.pe-meta-compress {
min-width: 0;
max-width: 100%;
overflow: hidden;
color: var(--pe-text-3);
text-overflow: ellipsis;
white-space: nowrap
}

.pe-source-note {
display: flex;
align-items: center;
gap: var(--pe-space-2);
flex-wrap: wrap;
font-size: var(--pe-font-nano);
line-height: 1.4;
color: var(--pe-text-3)
}

.pe-source-desc {
min-width: 0;
overflow-wrap: anywhere
}

.pe-origin {
display: flex;
flex-direction: column;
gap: var(--pe-space-1);
padding: var(--pe-space-2) var(--pe-space-3);
border: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-control);
background: var(--pe-surface-2)
}

.pe-origin-head {
font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
font-size: var(--pe-font-nano);
letter-spacing: 0.04em;
color: var(--pe-text-3)
}

.pe-origin-text {
max-height: 120px;
overflow: auto;
font-size: var(--pe-font-ui);
line-height: 1.6;
color: var(--pe-text-2);
white-space: pre-wrap;
overflow-wrap: anywhere
}

.pe-card-head {
display: flex;
align-items: center;
gap: var(--pe-space-2);
margin-bottom: var(--pe-space-2);
min-width: 0;
flex-wrap: wrap;
row-gap: var(--pe-space-2)
}

.pe-dirty {
padding: 0 var(--pe-space-1);
border-radius: var(--pe-radius-mark);
background: var(--pe-todo-surface);
color: var(--pe-warn-text);
font-size: var(--pe-font-nano);
line-height: 16px
}

.pe-versiontag {
display: inline-flex;
align-items: center;
flex: 0 1 auto;
min-width: 0;
padding: 0 var(--pe-space-2);
border: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-mark);
color: var(--pe-text-3);
font-size: var(--pe-font-nano);
line-height: 16px;
white-space: nowrap;
overflow: hidden;
text-overflow: ellipsis
}

.pe-edited {
display: inline-flex;
align-items: center;
flex: 0 0 auto;
padding: 0 var(--pe-space-1);
border-radius: var(--pe-radius-mark);
background: var(--pe-accent-weak);
color: var(--pe-accent-text);
font-size: var(--pe-font-nano);
line-height: 16px
}

.pe-lasttag {
display: inline-flex;
align-items: center;
flex: 0 0 auto;
padding: 0 var(--pe-space-2);
border: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-mark);
color: var(--pe-text-3);
font-size: var(--pe-font-nano);
line-height: 16px;
white-space: nowrap
}

.pe-partial-tag {
color: var(--pe-warn-text);
border-color: color-mix(in srgb, var(--pe-warn-text) 45%, var(--pe-border-1))
}

/* 结果卡头只留一个动作：标题先让位，标记其次省略，320 下不横向溢出 */
.pe-result .pe-card-head {
flex-wrap: nowrap;
overflow: hidden
}

.pe-result .pe-card-title {
flex: 0 1 auto;
min-width: 0;
overflow: hidden;
text-overflow: ellipsis;
white-space: nowrap
}

.pe-result .pe-lasttag,
.pe-result .pe-versiontag {
flex: 0 1 auto;
min-width: 0;
overflow: hidden;
text-overflow: ellipsis
}

.pe-result .pe-card-head > .pe-btn {
flex: 0 0 auto
}

.pe-rich {
min-width: 0;
color: var(--pe-text-1);
font-size: var(--pe-font-body);
line-height: 1.65
}

.pe-stream-body {
min-width: 0;
white-space: pre-wrap;
word-break: break-word;
font-size: var(--pe-font-body);
line-height: 1.65;
color: var(--pe-text-1)
}

.pe-cursor {
display: inline-block;
width: 6px;
margin-left: 2px;
color: var(--pe-accent);
animation: pe-caret 1s steps(2, start) infinite
}

@keyframes pe-caret {
to {
opacity: 0
}
}

.pe-rich p {
word-break: break-word;
margin: 0 0 var(--pe-space-2);
line-height: 1.65;
white-space: pre-wrap
}

.pe-rich p:last-child {
margin-bottom: 0
}

.pe-rich-h {
display: flex;
align-items: center;
gap: var(--pe-space-2);
margin: calc(var(--pe-space-4) + 4px) 0 var(--pe-space-2);
font-size: var(--pe-font-ui);
font-weight: 600;
color: var(--pe-text-1)
}

.pe-rich-h::after {
content: '';
flex: 1;
height: 1px;
background: var(--pe-border-1)
}

.pe-rich-h:first-child {
margin-top: 0
}

.pe-sec-body {
padding-bottom: var(--pe-space-0)
}

.pe-li {
display: flex;
align-items: flex-start;
gap: var(--pe-space-2);
padding: var(--pe-space-0) 0;
font-size: var(--pe-font-body);
line-height: 1.65
}

.pe-li-mark {
flex: none;
width: 16px;
padding-top: var(--pe-space-0);
text-align: right;
font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-li-text {
min-width: 0;
overflow-wrap: anywhere
}

.pe-todo {
display: inline-block;
padding: var(--pe-space-0) var(--pe-space-1);
border-radius: var(--pe-radius-control);
background: var(--pe-todo-surface);
color: var(--pe-todo-text);
font-size: var(--pe-font-nano);
line-height: var(--pe-lh-ui);
font-weight: 600
}

.pe-reviewbar.is-warn {
border-color: color-mix(in srgb, var(--pe-todo-border) 55%, var(--pe-border-1))
}

.pe-reviewbar.is-done {
opacity: 0.72
}

.pe-reviewbar-sign {
flex: none;
width: 16px;
height: 16px;
display: inline-flex;
align-items: center;
justify-content: center;
border-radius: var(--pe-radius-pill);
background: var(--pe-todo-surface);
color: var(--pe-warn-text);
font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
font-size: var(--pe-font-nano);
font-weight: 600
}

.pe-reviewbar-title {
flex: 1 1 auto;
min-width: 0;
font-size: var(--pe-font-nano);
font-weight: 600;
color: var(--pe-text-1);
white-space: nowrap;
overflow: hidden;
text-overflow: ellipsis
}

.pe-reviewbar-progress {
flex: none;
font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-reviewbar:focus-visible {
outline: 1px solid var(--pe-accent);
outline-offset: 2px
}

.pe-review {
display: flex;
flex-direction: column;
gap: var(--pe-space-0);
margin: var(--pe-space-2) 0 var(--pe-space-3);
padding: var(--pe-space-2) 0 0;
border: 0;
border-top: 1px solid var(--pe-border-1);
border-radius: 0;
background: transparent
}

.pe-review-head {
display: flex;
align-items: center;
gap: var(--pe-space-2);
flex-wrap: wrap
}

.pe-q-group-title {
margin-top: var(--pe-space-2);
padding-top: var(--pe-space-2);
border-top: 1px solid var(--pe-border-1);
font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
font-size: var(--pe-font-nano);
letter-spacing: 0.04em;
color: var(--pe-text-3)
}

.pe-q {
display: flex;
flex-direction: column;
gap: var(--pe-space-1);
padding: var(--pe-space-2) 0;
border-top: 1px solid var(--pe-border-1)
}

.pe-q:first-of-type {
border-top: 0
}

.pe-q.is-answered {
opacity: 0.55
}

.pe-q.is-focus {
box-shadow: inset 2px 0 0 var(--pe-accent);
padding-left: var(--pe-space-2)
}

.pe-q-line {
display: flex;
align-items: center;
gap: var(--pe-space-2);
flex-wrap: wrap;
min-width: 0
}

.pe-q-label {
min-width: 0;
font-size: var(--pe-font-nano);
font-weight: 500;
color: var(--pe-text-1);
overflow-wrap: anywhere
}

.pe-q-badge {
flex: none;
padding: 0 var(--pe-space-1);
border-radius: var(--pe-radius-mark);
background: var(--pe-todo-surface);
color: var(--pe-warn-text);
font-size: var(--pe-font-nano);
line-height: 15px
}

.pe-q-done {
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-q-opts {
display: flex;
align-items: center;
gap: var(--pe-space-1);
flex-wrap: wrap
}

.pe-q-opt {
max-width: 100%;
height: 24px;
padding: 0 var(--pe-space-2);
border-radius: var(--pe-radius-control);
border: 1px solid transparent;
background: var(--pe-surface-2);
font: inherit;
font-size: var(--pe-font-nano);
color: var(--pe-text-1);
cursor: pointer
}

.pe-q-opt:hover {
border-color: var(--pe-text-1)
}

.pe-q-opt.is-recommended {
border-color: transparent;
background: var(--pe-accent-weak);
color: var(--pe-accent-text)
}

.pe-q-opt.is-other {
color: var(--pe-text-2);
border-style: solid;
border-color: transparent
}

.pe-q-defaultline {
display: flex
}

.pe-q-default {
max-width: 100%;
padding: 0;
border: 0;
background: transparent;
text-align: left;
font: inherit;
font-size: var(--pe-font-nano);
line-height: 1.5;
color: var(--pe-text-3);
cursor: pointer;
overflow-wrap: anywhere
}

.pe-q-default:hover {
color: var(--pe-text-1);
text-decoration: underline
}

.pe-q-inputrow {
display: flex;
align-items: center;
gap: var(--pe-space-1);
min-width: 0
}

.pe-q-input {
flex: 1;
min-width: 0;
height: 24px;
box-sizing: border-box;
padding: 0 var(--pe-space-2);
border: 1px solid var(--pe-border-2);
border-radius: var(--pe-radius-control);
background: var(--pe-surface-0);
color: var(--pe-text-1);
font: inherit;
font-size: var(--pe-font-nano)
}

.pe-q-input:focus-visible {
border-color: var(--pe-accent);
outline: var(--pe-focus-ring-width) solid var(--pe-focus-ring);
outline-offset: var(--pe-focus-ring-offset)
}

.pe-q-fill {
flex: none;
height: 24px;
padding: 0 var(--pe-space-2);
border-radius: var(--pe-radius-control);
border: 1px solid var(--pe-border-2);
background: var(--pe-surface-0);
font: inherit;
font-size: var(--pe-font-nano);
color: var(--pe-text-1);
cursor: pointer
}

.pe-review-defaults {
display: flex;
align-items: center;
gap: var(--pe-space-2);
flex-wrap: wrap;
margin-top: var(--pe-space-2);
padding-top: var(--pe-space-2);
border-top: 1px solid var(--pe-border-1)
}

.pe-review-more {
padding: 0;
border: 0;
background: transparent;
font: inherit;
font-size: var(--pe-font-nano);
color: var(--pe-text-3);
cursor: pointer
}

.pe-review-more:hover {
color: var(--pe-text-1)
}

.pe-review-default-list {
display: flex;
flex-direction: column;
gap: 0
}

.pe-review-foot {
display: flex;
justify-content: flex-end;
padding-top: var(--pe-space-1)
}

.pe-edit-area:focus-visible {
border-color: var(--pe-accent);
box-shadow: 0 0 0 3px var(--pe-accent-weak);
outline: var(--pe-focus-ring-width) solid var(--pe-focus-ring);
outline-offset: var(--pe-focus-ring-offset)
}

.pe-toast {
max-width: calc(100% - var(--pe-space-5) * 2);
line-height: var(--pe-lh-ui);
pointer-events: none;
opacity: 0;
transition: opacity var(--pe-dur-fast) linear;
position: fixed;
right: 24px;
bottom: 24px;
z-index: 9002;
background: var(--pe-ink);
color: var(--pe-on-ink);
font-size: var(--pe-font-ui);
padding: var(--pe-space-2) var(--pe-space-3);
border-radius: var(--pe-radius-pill);
display: flex;
align-items: center;
gap: var(--pe-space-3)
}

.pe-toast.has-action {
pointer-events: auto
}

.pe-toast-action {
border: 0;
background: transparent;
color: var(--pe-on-ink);
font: inherit;
font-weight: var(--pe-fw-strong);
line-height: var(--pe-lh-ui);
text-decoration: underline;
text-underline-offset: 2px;
cursor: pointer;
padding: 0 2px;
margin: 0
}

.pe-toast-action:focus-visible {
outline: 2px solid var(--pe-on-ink);
outline-offset: 2px
}

.pe-title {
flex: 0 1 auto;
min-width: 0;
overflow: hidden;
text-overflow: ellipsis;
white-space: nowrap;
color: var(--pe-text-1);
letter-spacing: -0.005em;
font-size: var(--pe-font-panel);
line-height: var(--pe-lh-panel);
font-weight: var(--pe-fw-strong)
}

.pe-head-row2 {
flex: none;
display: flex;
align-items: center;
flex-wrap: wrap;
gap: var(--pe-space-3);
background: var(--pe-surface-1);
min-width: 0;
min-height: 32px;
padding: 0 var(--pe-space-4) var(--pe-space-2)
}

.pe-body {
flex: 1 1 auto;
min-height: 0;
overflow-y: auto;
overflow-x: hidden;
scrollbar-gutter: stable;
display: flex;
flex-direction: column;
scrollbar-width: thin;
scrollbar-color: var(--pe-scrollbar-thumb) transparent;
touch-action: pan-y;
padding: var(--pe-space-4);
gap: var(--pe-space-4);
overscroll-behavior: contain
}

.pe-foot {
position: sticky;
bottom: 0;
z-index: 3;
flex: none;
display: flex;
align-items: center;
flex-wrap: wrap;
min-width: 0;
border-top: 1px solid var(--pe-border-1);
background: var(--pe-surface-0);
gap: var(--pe-space-2);
flex-direction: row;
justify-content: space-between;
padding: var(--pe-space-3) var(--pe-space-4);
min-height: 48px
}

.pe-guardbar {
flex: none;
display: flex;
align-items: center;
justify-content: space-between;
flex-wrap: wrap;
gap: var(--pe-space-2) var(--pe-space-3);
padding: var(--pe-space-3) var(--pe-space-4);
border-top: 1px solid var(--pe-todo-border);
background: var(--pe-warn-surface);
color: var(--pe-text-1)
}

.pe-guardbar-copy {
display: flex;
flex: 1 1 180px;
min-width: 0;
flex-direction: column;
gap: var(--pe-space-0)
}

.pe-guardbar-title {
font-weight: var(--pe-fw-strong);
line-height: var(--pe-lh-ui)
}

.pe-guardbar-body {
color: var(--pe-text-2);
font-size: var(--pe-font-ui);
line-height: var(--pe-lh-ui);
overflow-wrap: anywhere
}

.pe-guardbar-acts {
display: flex;
flex: none;
flex-wrap: wrap;
justify-content: flex-end;
gap: var(--pe-space-2);
margin-left: auto
}

.pe-ad-review-option { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; max-width: 100%; margin: 6px 0; }
.pe-ad-review-toggle { display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; cursor: pointer; font-size: inherit; overflow-wrap: anywhere; }
.pe-ad-review-toggle input { width: 16px; height: 16px; margin: 0; flex: 0 0 auto; }
.pe-ad-review-toggle input:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.pe-ad-review-card { margin-top: 10px; min-width: 0; max-width: 100%; box-sizing: border-box; }
.pe-ad-review-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; min-width: 0; }
.pe-ad-review-row { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
.pe-ad-review-key { font-weight: 600; flex: 0 0 auto; max-width: 100%; }
.pe-ad-review-val { min-width: 0; max-width: 100%; overflow-wrap: anywhere; word-break: break-word; }
.pe-ad-review-gaps { margin: 4px 0 0; padding-left: 18px; min-width: 0; overflow-wrap: anywhere; }
.pe-listing-fact-toggle { display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; cursor: pointer; font-size: inherit; overflow-wrap: anywhere; }
.pe-listing-fact-toggle input { width: 16px; height: 16px; margin: 0; flex: 0 0 auto; }
.pe-listing-fact-toggle input:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.pe-scenario-pref { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; max-width: 100%; margin-top: 2px; }
.pe-scenario-pref button { max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
.pe-scenario-pref button:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.pe-scenario-pref-status { overflow-wrap: anywhere; }
.pe-listing-fact-card { margin-top: 10px; min-width: 0; max-width: 100%; box-sizing: border-box; overflow-wrap: anywhere; }
.pe-listing-fact-section { margin-top: 8px; min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
.pe-listing-fact-list { margin: 4px 0 0; padding-left: 18px; min-width: 0; max-width: 100%; overflow-wrap: anywhere; word-break: break-word; }
.pe-listing-fact-row { display: flex; flex-wrap: wrap; gap: 4px 8px; min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
.pe-listing-fact-key { font-weight: 600; flex: 0 0 auto; max-width: 100%; }
.pe-listing-fact-val { min-width: 0; max-width: 100%; overflow-wrap: anywhere; word-break: break-word; }
.pe-buyer-reply-toggle { display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; cursor: pointer; font-size: inherit; overflow-wrap: anywhere; }
.pe-buyer-reply-toggle input { width: 16px; height: 16px; margin: 0; flex: 0 0 auto; }
.pe-buyer-reply-toggle input:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.pe-buyer-reply-card { margin-top: 10px; min-width: 0; max-width: 100%; box-sizing: border-box; overflow-wrap: anywhere; }
.pe-buyer-reply-section { margin-top: 8px; min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
.pe-buyer-reply-list { margin: 4px 0 0; padding-left: 18px; min-width: 0; max-width: 100%; overflow-wrap: anywhere; word-break: break-word; }
.pe-buyer-reply-row { display: flex; flex-wrap: wrap; gap: 4px 8px; min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
.pe-buyer-reply-key { font-weight: 600; flex: 0 0 auto; max-width: 100%; }
.pe-buyer-reply-val { min-width: 0; max-width: 100%; overflow-wrap: anywhere; word-break: break-word; }

.pe-card {
min-width: 0;
border: 1px solid var(--pe-border-1);
background: var(--pe-surface-1);
border-radius: var(--pe-radius-container);
padding: var(--pe-space-3)
}

.pe-segmented {
grid-template-columns: repeat(2, 1fr);
gap: var(--pe-space-0);
min-width: 0;
display: inline-flex;
width: auto;
max-width: 100%;
padding: var(--pe-space-0);
border: 1px solid var(--pe-border-1);
background: var(--pe-surface-2);
height: 28px;
border-radius: var(--pe-radius-container)
}

.pe-seg {
display: flex;
align-items: center;
justify-content: center;
min-width: 0;
border: 0;
background: transparent;
font: inherit;
line-height: var(--pe-lh-ui);
color: var(--pe-text-2);
cursor: pointer;
overflow: hidden;
text-overflow: ellipsis;
white-space: nowrap;
flex: 0 1 auto;
padding: 0 var(--pe-space-3);
font-size: var(--pe-font-ui);
font-weight: 400;
height: 24px;
border-radius: var(--pe-radius-control)
}

.pe-menu {
display: flex;
flex-direction: column;
gap: var(--pe-space-0);
position: absolute;
z-index: 6;
max-width: calc(100% - var(--pe-space-5));
border: 1px solid var(--pe-border-1);
background: var(--pe-surface-0);
right: 12px;
min-width: 196px;
padding: var(--pe-space-1);
border-radius: var(--pe-radius-container);
box-shadow: var(--pe-shadow-2), var(--pe-shadow-1);
top: 48px
}

.pe-menu-item {
display: flex;
align-items: center;
width: 100%;
min-width: 0;
border: 0;
background: transparent;
font: inherit;
font-weight: var(--pe-fw-regular);
color: var(--pe-text-1);
text-align: left;
cursor: pointer;
padding: 0 var(--pe-space-2);
border-radius: var(--pe-radius-control);
font-size: var(--pe-font-body);
gap: var(--pe-space-2);
height: 28px
}

.pe-btn {
background: var(--pe-surface-2);
color: var(--pe-text-1);
display: inline-flex;
align-items: center;
justify-content: center;
gap: var(--pe-space-1);
flex: none;
border: 1px solid transparent;
font: inherit;
line-height: var(--pe-lh-tight);
cursor: pointer;
white-space: nowrap;
transition: background var(--pe-dur-fast) linear, border-color var(--pe-dur-fast) linear, color var(--pe-dur-fast) linear;
padding: 0 var(--pe-space-3);
font-weight: 500;
height: var(--pe-control-md);
border-radius: var(--pe-radius-control);
font-size: var(--pe-font-ui)
}

.pe-btn-sm, .pe-btn-ghost, .pe-btn-xs {
height: var(--pe-control-sm);
padding: 0 var(--pe-space-2)
}

.pe-btn.pe-btn-ghost {
color: var(--pe-text-2)
}

.pe-btn-icon {
display: inline-flex;
align-items: center;
justify-content: center;
flex: none;
padding: 0;
border: 1px solid transparent;
background: transparent;
font: inherit;
line-height: 1;
color: var(--pe-text-3);
cursor: pointer;
border-radius: var(--pe-radius-control);
width: var(--pe-control-sm);
height: var(--pe-control-sm);
font-size: var(--pe-font-panel)
}

.pe-btn-primary {
font-weight: var(--pe-fw-strong);
background: var(--pe-ink);
border-color: var(--pe-ink);
color: var(--pe-on-ink)
}

.pe-btn-primary:hover:not([disabled]) {
background: color-mix(in srgb, var(--pe-ink) 92%, var(--pe-surface-2));
border-color: color-mix(in srgb, var(--pe-ink) 92%, var(--pe-surface-2))
}

.pe-btn-primary[disabled] {
background: color-mix(in oklab, var(--pe-ink) 40%, var(--pe-surface-1));
color: var(--pe-text-disabled);
opacity: .55
}

.pe-btn-secondary {
color: var(--pe-text-1);
background: var(--pe-surface-0);
border-color: var(--pe-border-2)
}

.pe-btn-secondary:hover:not([disabled]) {
border-color: var(--pe-border-2);
background: var(--pe-surface-2)
}

.pe-btn-danger {
display: inline-flex;
align-items: center;
height: var(--pe-h-control-sm);
padding: 0 var(--pe-space-3);
flex: none;
border: 0;
border-radius: var(--pe-radius-control);
font: inherit;
font-size: var(--pe-font-ui);
font-weight: var(--pe-fw-medium);
cursor: pointer;
white-space: nowrap;
color: var(--pe-err-text);
background: transparent
}

.pe-btn-danger:hover {
box-shadow: inset 0 0 0 1px var(--pe-err-border);
background: var(--pe-err-surface)
}

.pe-status .pe-dot {
width: 6px;
height: 6px
}

.pe-status {
display: inline-flex;
align-items: center;
flex: none;
line-height: var(--pe-lh-ui);
white-space: nowrap;
height: 18px;
padding: 0;
gap: var(--pe-space-1);
background: transparent;
border-radius: 0;
font-weight: 400;
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-label, .pe-hint, .pe-insertbar, .pe-source-note, .pe-meta-row {
font-size: var(--pe-font-nano)
}

.pe-textarea {
box-sizing: border-box;
width: 100%;
height: var(--pe-source-h, 84px);
max-height: min(56vh, 480px);
resize: none;
overflow-y: auto;
overscroll-behavior: contain;
scrollbar-gutter: stable;
border: 1px solid var(--pe-border-1);
background: var(--pe-surface-0);
color: var(--pe-text-1);
font: inherit;
scrollbar-width: thin;
scrollbar-color: var(--pe-scrollbar-thumb) transparent;
padding: var(--pe-space-2) var(--pe-space-3);
border-radius: var(--pe-radius-container);
border-color: var(--pe-border-2);
min-height: 84px;
font-size: var(--pe-font-body);
line-height: var(--pe-lh-body)
}

.pe-select {
flex: 0 0 auto;
height: var(--pe-control-md);
padding: 0 var(--pe-space-3);
border: 1px solid var(--pe-border-2);
border-radius: var(--pe-radius-control);
background: var(--pe-surface-0);
color: var(--pe-text-1);
font: inherit;
font-size: var(--pe-font-ui)
}

.pe-filters {
display: flex;
flex-direction: column;
gap: var(--pe-space-2)
}

.pe-filter-row {
display: flex;
align-items: center;
gap: var(--pe-space-2);
flex-wrap: wrap
}

.pe-filters .pe-input {
flex: 0 0 auto;
height: var(--pe-control-md)
}

.pe-filter-row .pe-select {
max-width: 46%
}

.pe-hist-title {
font-size: var(--pe-font-body);
font-weight: var(--pe-fw-medium);
line-height: var(--pe-lh-ui);
color: var(--pe-text-1)
}

.pe-group-label {
padding: var(--pe-space-2) 0 var(--pe-space-1);
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-input {
flex: 1 1 140px;
min-width: 0;
border: 1px solid var(--pe-border-1);
background: var(--pe-surface-0);
color: var(--pe-text-1);
font: inherit;
padding: 0 var(--pe-space-2);
border-radius: var(--pe-radius-control);
border-color: var(--pe-border-2);
height: var(--pe-control-md);
font-size: var(--pe-font-ui)
}

.pe-field .pe-input {
flex: 0 0 auto;
box-sizing: border-box;
width: 100%
}

.pe-q-input, .pe-q-opt, .pe-q-fill {
height: var(--pe-control-sm);
font-size: var(--pe-font-ui)
}

.pe-refine {
display: flex;
align-items: center;
gap: var(--pe-space-2);
margin-top: var(--pe-space-3);
padding-top: var(--pe-space-3);
border-top: 1px solid var(--pe-border-1)
}

.pe-refine-input {
flex: 1 1 auto;
width: auto;
min-width: 0;
height: var(--pe-control-md);
font-size: var(--pe-font-ui)
}

.pe-edit-area {
width: 100%;
box-sizing: border-box;
max-height: 50vh;
resize: vertical;
padding: var(--pe-space-3);
border: 1px solid var(--pe-border-2);
border-radius: var(--pe-radius-container);
background: var(--pe-surface-0);
color: var(--pe-text-1);
font: inherit;
min-height: 160px;
font-size: var(--pe-font-body);
line-height: var(--pe-lh-body)
}

.pe-rich, .pe-rich-p, .pe-list-text, .pe-item-text {
font-size: var(--pe-font-body);
line-height: var(--pe-lh-body)
}

.pe-card-title, .pe-menu-item, .pe-seg, .pe-back, .pe-subview-name {
font-size: var(--pe-font-ui)
}

.pe-card-title {
color: var(--pe-text-1);
font-size: var(--pe-font-title);
font-weight: var(--pe-fw-strong)
}

.pe-menu-meta, .pe-count, .pe-insertbar-sign, .pe-insertbar-count,
.pe-menu-check, .pe-raw-head, .pe-origin-head, .pe-li-mark, .pe-q-group-title,
.pe-reviewbar-progress, .pe-kv-key, .pe-hist-meta {
font-family: var(--pe-font-mono);
font-size: var(--pe-font-nano)
}

.pe-foot-note {
flex: 1 1 auto;
min-width: 0;
line-height: var(--pe-lh-ui);
overflow-wrap: anywhere;
color: var(--pe-text-3);
font-size: var(--pe-font-nano)
}

.pe-drawer {
max-height: 100dvh;
position: fixed;
top: 40px;
right: 0;
bottom: 0;
z-index: 9001;
-webkit-app-region: no-drag;
display: flex;
flex-direction: column;
width: var(--pe-drawer-default);
max-width: 100vw;
max-width: 100%;
box-sizing: border-box;
min-width: 0;
overflow-x: hidden;
background: var(--pe-surface-1);
color: var(--pe-text-1);
font-family: inherit;
font-size: var(--pe-font-body);
line-height: var(--pe-lh-body);
animation: pe-slide var(--pe-dur-base) var(--pe-ease-out);
border-left: 1px solid var(--pe-border-1);
box-shadow: var(--pe-shadow-3)
}

.pe-overlay {
display: block;
max-width: 100vw;
box-sizing: border-box
}

.pe-body > * {
min-width: 0
}

.pe-result {
min-width: 0
}

.pe-keyreq {
margin: 0 0 var(--pe-space-2);
padding: var(--pe-space-2);
border: 1px solid var(--pe-border-1);
border-radius: 8px;
background: var(--pe-surface-1);
max-height: 360px;
overflow-y: auto;
overflow-x: hidden;
min-width: 0
}

.pe-keyreq-head {
display: flex;
align-items: center;
gap: var(--pe-space-2);
margin-bottom: var(--pe-space-1);
font-size: var(--pe-font-ui);
font-weight: 600;
color: var(--pe-text-1)
}

.pe-keyreq-missing,
.pe-keyreq-empty {
padding: var(--pe-space-1) 0;
font-size: var(--pe-font-ui);
color: var(--pe-text-3)
}

.pe-keyreq-section {
margin-top: var(--pe-space-2);
min-width: 0
}

.pe-keyreq-section:first-of-type {
margin-top: 0
}

.pe-keyreq-section-title {
margin-bottom: var(--pe-space-1);
font-size: var(--pe-font-ui);
font-weight: 600;
color: var(--pe-text-2)
}

.pe-keyreq-list {
display: flex;
flex-direction: column;
gap: var(--pe-space-1);
min-width: 0
}

.pe-keyreq-item {
display: flex;
flex-direction: column;
gap: 3px;
width: 100%;
min-width: 0;
padding: 6px 8px;
border: 1px solid var(--pe-border-1);
border-radius: 6px;
background: transparent;
color: inherit;
font: inherit;
text-align: left;
cursor: pointer
}

.pe-keyreq-item:focus-visible {
outline: var(--pe-focus-ring-width) solid var(--pe-focus-ring);
outline-offset: var(--pe-focus-ring-offset);
box-shadow: none
}

.pe-keyreq-item-main {
font-size: var(--pe-font-ui);
color: var(--pe-text-1);
overflow-wrap: anywhere
}

.pe-keyreq-meta {
display: flex;
flex-wrap: wrap;
align-items: center;
gap: 4px;
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-keyreq-badge {
display: inline-block;
padding: 0 5px;
border: 1px solid var(--pe-border-1);
border-radius: 4px
}

.pe-keyreq-hint {
color: var(--pe-text-3)
}

.pe-keyreq-template,
.pe-keyreq-quote {
margin-top: 2px;
padding: 4px 6px;
border-left: 2px solid var(--pe-border-1);
font-size: var(--pe-font-nano);
color: var(--pe-text-2);
white-space: pre-wrap;
overflow-wrap: anywhere
}

.pe-writeguard {
display: flex;
flex-direction: column;
gap: var(--pe-space-2);
margin: 0 var(--pe-space-3) var(--pe-space-2);
padding: var(--pe-space-2);
border: 1px solid var(--pe-border-1);
border-radius: 8px;
background: var(--pe-bg-2, var(--pe-surface-2, transparent));
max-height: 46vh;
overflow-y: auto;
overflow-x: hidden;
min-width: 0;
max-width: 100%;
box-sizing: border-box
}

.pe-writeguard-head {
display: flex;
flex-wrap: wrap;
align-items: baseline;
gap: var(--pe-space-1);
font-size: var(--pe-font-ui);
font-weight: 600;
color: var(--pe-text-1)
}

.pe-writeguard-reason,
.pe-writeguard-message {
font-size: var(--pe-font-sm);
color: var(--pe-text-2)
}

.pe-writeguard-message {
color: var(--pe-warn, var(--pe-text-1));
font-weight: 600
}

.pe-write-compare {
display: grid;
grid-template-columns: repeat(2, minmax(0, 1fr));
gap: 6px;
max-height: 28vh;
overflow-y: auto;
overflow-x: hidden;
min-width: 0
}

.pe-write-compare-row {
display: flex;
flex-direction: column;
gap: 2px;
min-width: 0
}

.pe-write-compare-row.is-wide {
grid-column: 1 / -1
}

.pe-write-compare-label {
font-size: var(--pe-font-xs);
color: var(--pe-text-2)
}

.pe-write-compare-value {
margin: 0;
padding: 4px 6px;
border: 1px solid var(--pe-border-1);
border-radius: 5px;
background: transparent;
color: var(--pe-text-1);
font: inherit;
font-size: var(--pe-font-sm);
white-space: pre-wrap;
word-break: break-word;
overflow-wrap: anywhere;
max-height: 9em;
overflow-y: auto;
overflow-x: hidden;
min-width: 0
}

.pe-writeguard-acts {
display: flex;
flex-wrap: wrap;
justify-content: flex-end;
gap: 6px;
min-width: 0
}

.pe-taskbook,
.pe-meandiff {
margin: 0 0 var(--pe-space-2);
padding: var(--pe-space-2);
border: 1px solid var(--pe-border-1);
border-radius: 8px;
background: var(--pe-surface-1);
max-height: 420px;
overflow-y: auto;
min-width: 0
}

.pe-taskbook-head,
.pe-meandiff-head {
display: flex;
flex-wrap: wrap;
align-items: center;
gap: var(--pe-space-1);
margin-bottom: var(--pe-space-1);
font-size: var(--pe-font-ui);
font-weight: 600;
color: var(--pe-text-1)
}

.pe-taskbook-tabs,
.pe-meandiff-tabs {
display: flex;
flex-wrap: wrap;
gap: 4px;
margin-bottom: var(--pe-space-1)
}

.pe-taskbook-tab,
.pe-meandiff-tab {
padding: 3px 8px;
border: 1px solid var(--pe-border-1);
border-radius: 5px;
background: transparent;
color: var(--pe-text-2);
font: inherit;
cursor: pointer
}

.pe-taskbook-tab.is-active,
.pe-meandiff-tab.is-active {
border-color: var(--pe-accent, var(--pe-border-1));
color: var(--pe-text-1);
font-weight: 600
}

.pe-taskbook-tab:focus-visible,
.pe-meandiff-tab:focus-visible,
.pe-taskbook-text:focus-visible,
.pe-meandiff-body:focus-visible,
.pe-meandiff-item:focus-visible {
outline: var(--pe-focus-ring-width) solid var(--pe-focus-ring);
outline-offset: var(--pe-focus-ring-offset);
box-shadow: none
}

.pe-taskbook-missing,
.pe-meandiff-missing,
.pe-taskbook-meta,
.pe-meandiff-note,
.pe-taskbook-empty,
.pe-meandiff-empty {
padding: var(--pe-space-1) 0;
font-size: var(--pe-font-ui);
color: var(--pe-text-3);
overflow-wrap: anywhere
}

.pe-taskbook-text,
.pe-meandiff-original {
padding: var(--pe-space-1);
border: 1px solid var(--pe-border-1);
border-radius: 6px;
background: var(--pe-surface-2, transparent);
font-size: var(--pe-font-ui);
color: var(--pe-text-1);
white-space: pre-wrap;
overflow-wrap: anywhere
}

.pe-meandiff-body {
max-height: 320px;
overflow-y: auto;
overflow-x: hidden;
min-width: 0
}

.pe-meandiff-section-title {
margin-top: var(--pe-space-2);
margin-bottom: var(--pe-space-1);
font-size: var(--pe-font-ui);
font-weight: 600;
color: var(--pe-text-2)
}

.pe-meandiff-list {
display: flex;
flex-direction: column;
gap: var(--pe-space-1);
min-width: 0
}

.pe-meandiff-item {
display: flex;
flex-direction: column;
gap: 3px;
min-width: 0;
padding: 6px 8px;
border: 1px solid var(--pe-border-1);
border-radius: 6px;
background: transparent;
font-size: var(--pe-font-ui);
color: var(--pe-text-1);
overflow-wrap: anywhere
}

.pe-meandiff-item-meta {
display: flex;
flex-wrap: wrap;
align-items: center;
gap: 4px;
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-meandiff-badge {
display: inline-block;
padding: 0 5px;
border: 1px solid var(--pe-border-1);
border-radius: 4px
}

.pe-meandiff-quote {
margin-top: 2px;
padding: 4px 6px;
border-left: 2px solid var(--pe-border-1);
font-size: var(--pe-font-nano);
color: var(--pe-text-2);
white-space: pre-wrap;
overflow-wrap: anywhere
}

.pe-meandiff-sentence {
display: flex;
flex-direction: column;
gap: 3px;
padding: 5px 7px;
border: 1px solid var(--pe-border-1);
border-radius: 6px;
font-size: var(--pe-font-ui);
overflow-wrap: anywhere
}

.pe-meandiff-sentence.is-add {
border-left: 3px solid var(--pe-success, var(--pe-border-1))
}

.pe-meandiff-sentence.is-remove {
border-left: 3px solid var(--pe-danger, var(--pe-border-1))
}

.pe-meandiff-sentence.is-replace {
border-left: 3px solid var(--pe-warn, var(--pe-border-1))
}

.pe-meandiff-mark {
padding: 0 2px;
border-radius: 3px;
background: var(--pe-warn-bg, rgba(255, 196, 0, 0.25));
color: inherit
}

.pe-rich-p {
margin: 0 0 var(--pe-space-2);
white-space: pre-wrap;
overflow-wrap: anywhere
}

.pe-empty-sub {
line-height: var(--pe-lh-ui);
max-width: 32ch;
text-align: center;
font-size: var(--pe-font-ui);
color: var(--pe-text-3)
}

.pe-insertbar-label {
font-size: var(--pe-font-nano);
color: var(--pe-text-3)
}

.pe-reviewbar {
display: flex;
align-items: center;
gap: var(--pe-space-2);
min-width: 0;
margin: var(--pe-space-2) 0 var(--pe-space-0);
padding: var(--pe-space-2) 0;
border: 0;
border-top: 1px solid var(--pe-border-1);
border-radius: 0;
background: var(--pe-surface-1);
cursor: pointer;
user-select: none;
position: sticky;
top: calc(-1 * var(--pe-space-4));
z-index: 2;
min-height: 32px
}

.pe-foot-acts .pe-btn-primary {
height: var(--pe-control-md)
}

.pe-root :focus-visible,
.pe-drawer :focus-visible {
outline: var(--pe-focus-ring-width) solid var(--pe-focus-ring);
outline-offset: var(--pe-focus-ring-offset);
box-shadow: none
}

.pe-textarea:focus-visible,
.pe-input:focus-visible,
.pe-edit-area:focus-visible,
.pe-q-input:focus-visible {
outline: var(--pe-focus-ring-width) solid var(--pe-focus-ring);
outline-offset: var(--pe-focus-ring-offset);
box-shadow: 0 0 0 3px var(--pe-accent-weak)
}

@media (forced-colors: active) {
.pe-root :focus-visible,
.pe-drawer :focus-visible,
.pe-body:focus-visible,
.pe-textarea:focus-visible,
.pe-input:focus-visible,
.pe-edit-area:focus-visible,
.pe-q-input:focus-visible,
.pe-writeguard :focus-visible {
outline: 2px solid Highlight !important;
outline-offset: 2px !important;
forced-color-adjust: auto
}
}

@media (max-width: 520px) {
.pe-drawer {
top: auto;
left: 0;
right: 0;
width: 100% !important;
max-width: 100vw;
box-sizing: border-box;
height: 72dvh;
border-left: 0;
border-top: 1px solid var(--pe-border-1);
border-radius: var(--pe-radius-container) var(--pe-radius-container) 0 0;
box-shadow: 0 -16px 40px color-mix(in srgb, var(--pe-text-1) 18%, transparent)
}

.pe-grip {
display: none
}

.pe-inline .pe-drawer {
border-radius: var(--pe-radius-container)
}

.pe-head,
.pe-head-row2,
.pe-foot,
.pe-refine,
.pe-writeguard-acts,
.pe-guardbar-acts,
.pe-controls {
flex-wrap: wrap;
height: auto;
min-width: 0
}

.pe-foot-note {
flex: 1 1 100%
}

.pe-foot-acts {
flex: 1 1 100%;
justify-content: flex-end;
min-width: 0
}

.pe-foot-acts .pe-btn,
.pe-guardbar-acts .pe-btn,
.pe-writeguard-acts .pe-btn {
flex: 0 1 auto;
min-width: 0;
max-width: 100%;
white-space: normal;
overflow-wrap: anywhere;
height: auto;
min-height: var(--pe-control-md)
}
}

@media (max-width: 480px) {
.pe-drawer {
max-width: 100vw;
box-sizing: border-box;
overflow-x: hidden
}

.pe-write-compare {
grid-template-columns: minmax(0, 1fr)
}

.pe-write-compare-value,
.pe-taskbook-text,
.pe-meandiff-original,
.pe-meandiff-item,
.pe-meandiff-quote,
.pe-keyreq-item-main,
.pe-foot-note {
overflow-wrap: anywhere;
word-break: break-word
}
}

@media (max-width: 360px) {
.pe-drawer {
max-width: 100vw;
width: 100% !important;
box-sizing: border-box;
overflow-x: hidden
}

.pe-head,
.pe-head-row2,
.pe-foot {
flex-wrap: wrap;
min-width: 0;
height: auto
}

.pe-title,
.pe-status,
.pe-subview-name {
min-width: 0;
white-space: normal;
overflow-wrap: anywhere
}

.pe-foot-acts .pe-btn,
.pe-writeguard-acts .pe-btn,
.pe-refine .pe-btn {
flex: 1 1 auto;
max-width: 100%;
white-space: normal;
overflow-wrap: anywhere
}
}

@media (max-width: 320px) {
.pe-drawer {
max-width: 100vw;
box-sizing: border-box;
overflow-x: hidden;
min-width: 0
}

.pe-body {
padding-left: var(--pe-space-3);
padding-right: var(--pe-space-3)
}

.pe-write-compare {
grid-template-columns: minmax(0, 1fr)
}

.pe-write-compare-value,
.pe-taskbook-text,
.pe-meandiff-original,
.pe-meandiff-item,
.pe-meandiff-quote,
.pe-keyreq-item-main,
.pe-writeguard-message,
.pe-foot-note {
overflow-wrap: anywhere;
word-break: break-word
}

.pe-writeguard-acts,
.pe-guardbar-acts,
.pe-foot-acts {
flex-wrap: wrap;
min-width: 0
}

.pe-writeguard-acts .pe-btn,
.pe-guardbar-acts .pe-btn,
.pe-foot-acts .pe-btn {
flex: 1 1 auto;
min-width: 0;
max-width: 100%;
white-space: normal;
overflow-wrap: anywhere;
height: auto;
min-height: var(--pe-control-md)
}
}

@media (min-width: 721px) {
.pe-head {
padding-right: var(--pe-space-4)
}
}

@media (hover: none) {
.pe-grip::before {
opacity: .9
}

.pe-grip::after {
opacity: 1
}
}

@media (prefers-reduced-motion: reduce) {
.pe-root,
.pe-drawer {
--pe-dur-fast: 0ms;
--pe-dur-base: 0ms
}

.pe-drawer,
.pe-dot.is-busy,
.pe-skeleton,
.pe-dock,
.pe-dock-main,
.pe-btn,
.pe-toast,
.pe-note.is-cancelled,
.pe-grip::before {
animation: none;
transition: none
}
}

@keyframes pe-slide {
from { transform: translateX(12px); opacity: .6 } to { transform: none; opacity: 1 }
}

@keyframes pe-cancel-fade {
0%, 85% { opacity: 1 } 100% { opacity: 0 }
}

@keyframes pe-pulse {
0%, 100% { opacity: .55 } 50% { opacity: 1 }
}

    `;

    /** notice 文本条目化：第一行是边界声明，其余按前缀归类 */
    function parseNotice(text) {
      const lines = String(text || '').split('\n');
      const head = lines.length > 0 ? lines[0].trim() : '';
      const items = [];
      for (const line of lines.slice(1)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('-')) continue;
        const body = trimmed.replace(/^-\s*/, '');
        let kind = 'rule';
        if (/^角色[:：]/.test(body)) kind = 'role';
        else if (/^待补充[:：]|缺少|待补|先列出/.test(body)) kind = 'gap';
        else if (/^默认[:：]|没有明确说明|默认/.test(body)) kind = 'assume';
        else if (/^边界[:：]/.test(body)) kind = 'boundary';
        else if (/^规范[:：]/.test(body)) kind = 'spec';
        // 标签列已经写了「边界 / 约束 / 规范」，正文不再重复前缀
        const bodyText = body.replace(/^(角色|规则|缺少|假设|边界|约束|规范|默认|待补充)\s*[:：]\s*/, '');
        items.push({ kind, body: bodyText });
      }
      return { head, items };
    }

    function reasonLabel(t, reason) {
      const map = {
        ok: 'reasonOk',
        too_short: 'reasonTooShort',
        too_long: 'reasonTooLong',
        chat: 'reasonChat',
        light_tier: 'reasonLight',
        empty_render: 'reasonEmptyRender',
        empty: 'reasonEmpty',
        need_detail: 'reasonNeedDetail',
      };
      return map[reason] ? t(map[reason]) : String(reason || '');
    }

    function tierReasonLabel(t, reason) {
      const map = {
        deep_requires_system_prompt: 'downgradeDeep',
        long_input_cap: 'downgradeLong',
        already_structured: 'downgradeStructured',
        short_input: 'downgradeShort',
        simple_question: 'downgradeSimple',
        rewrite_fallback_local: 'downgradeLocal',
      };
      return map[reason] ? t(map[reason]) : t('downgradeUnknown');
    }

    /** 耗时：毫秒级取整，秒级一位小数，十秒以上取整 */
    function formatDuration(ms) {
      const value = Number(ms);
      if (!Number.isFinite(value) || value < 0) return '';
      if (value < 1000) return `${Math.round(value)} ms`;
      if (value < 10000) return `${(value / 1000).toFixed(1)} s`;
      return `${Math.round(value / 1000)} s`;
    }

    /** 粗估 token：中日韩字符按 1 计，拉丁词按 1.3 计；只用于提示预算，不承诺精确 */
    function estimateTokens(text) {
      const value = String(text || '');
      if (value.trim().length === 0) return 0;
      const cjk = (value.match(/[\u3400-\u9fff]/g) || []).length;
      const words = (
        value
          .replace(/[\u3400-\u9fff]/g, ' ')
          .match(/[A-Za-z0-9]+(?:['’.-][A-Za-z0-9]+)*/g) || []
      ).length;
      return Math.ceil(cjk * 1.05 + words * 1.3);
    }

    const INTENT_KEYS = {
      code_change: 'intentCodeChange',
      code_debug: 'intentCodeDebug',
      code: 'intentCode',
      writing: 'intentWriting',
      analysis: 'intentAnalysis',
      translation: 'intentTranslation',
      research: 'intentResearch',
      chat: 'intentChat',
      general_qa: 'intentGeneral',
      life: 'intentLife',
    };

    function intentName(t, value) {
      const key = INTENT_KEYS[String(value || '')];
      return key ? t(key) : String(value || '');
    }

    /** 0.38：二次压缩结果只加一行说明；ok/failed/unsupported 三态共用两个 i18n 键 */
    function autoCompressLabel(t, rewrite) {
      const status = rewrite && typeof rewrite.autoCompressed === 'string' ? rewrite.autoCompressed : '';
      if (status !== 'ok' && status !== 'failed' && status !== 'unsupported') return '';
      const cap = Number(rewrite.autoCompressedCap);
      const before = Number(rewrite.autoCompressedBefore);
      const after = Number(rewrite.autoCompressedAfter);
      if (status === 'ok') {
        return t('autoCompressedOk').replace('{after}', Number.isFinite(after) ? String(after) : '-');
      }
      const parts = t('autoCompressedIssue').split('｜');
      const template = status === 'unsupported' ? parts[0] : parts[1] || parts[0];
      return template
        .replaceAll('{cap}', Number.isFinite(cap) ? String(cap) : '-')
        .replace('{before}', Number.isFinite(before) ? String(before) : '-');
    }

    const SECTION_TITLE_SET = new Set([
      '目标', '功能', '界面与体验', '界面', '交付', '验收', '要求', '需求',
      '读者', '结构', '必须包含', '篇幅', '语气', '数据范围', '分析维度',
      '输出', '合规', '需要提供', '沟通要点', '边界与异常', '技术栈',
      '读者与用途', '结构大纲', '篇幅与语气', '数据与接口', '口径', '输出形式', '异常与边界',
      '对象与事实', '诉求', '沟通渠道', '时限', '目标语言', '术语表', '风格', '格式', '需要你提供',
      '问题', '范围', '候选覆盖', '判断标准', '交付物',
      'Goal', 'Features', 'Feature', 'UI', 'UI & UX', 'UX', 'Delivery',
      'Acceptance', 'Requirements', 'Requirement', 'Reader', 'Structure',
      'Must include', 'Length', 'Tone', 'Scope', 'Dimensions', 'Output',
      'Compliance', 'Provide', 'Message', 'Edge cases', 'Stack',
      'Reader & Purpose', 'Structure Outline', 'Length & Tone', 'Data & Interfaces',
      'Data Scope', 'Definitions', 'Output Format', 'Subject & Facts', 'Request', 'Channel', 'Deadline',
      'Target language', 'Glossary', 'Style', 'Format', 'What you need to provide', 'Question',
      'Candidate coverage', 'Judgment criteria', 'Edge Cases',
    ]);

    /** 去掉 markdown 装饰，识别「· 目标」「**目标**」「目标：内容」这类标题行 */
    function normalizeHeading(line) {
      // 列表项里的「技术栈：Go」是值，不是节标题；否则回答后会把内联值顶成大标题
      if (/^\s*[-*•·]\s+/u.test(String(line || ''))) return null;
      const cleaned = String(line || '')
        .trim()
        .replace(/^[#>*\-\u00b7\u2022]+\s*/u, '')
        .replace(/\*\*/g, '')
        .trim();
      const match = cleaned.match(/^([^：:]{1,16})(?:[：:]\s*(.*))?$/u);
      if (!match) return null;
      const title = match[1].trim();
      if (!SECTION_TITLE_SET.has(title)) return null;
      return { title, rest: (match[2] || '').trim() };
    }

    /** 按小标题切段；标题上的装饰与行内内容一起归一化 */
    function splitSections(text) {
      const lines = String(text || '').split('\n');
      const sections = [];
      let current = { title: '', body: [] };
      const flush = () => {
        if (current.title.length > 0 || current.body.some((item) => item.trim().length > 0)) {
          sections.push(current);
        }
      };
      for (const line of lines) {
        const heading = normalizeHeading(line);
        if (heading) {
          flush();
          current = { title: heading.title, body: heading.rest ? [heading.rest] : [] };
        } else {
          current.body.push(line);
        }
      }
      flush();
      return sections;
    }

    function questionRaws(question) {
      if (!question) return [];
      if (Array.isArray(question.raws) && question.raws.length > 0) return question.raws;
      return typeof question.raw === 'string' ? [question.raw] : [];
    }

    function questionOpen(question, text) {
      return questionRaws(question).some((raw) => raw.length > 0 && String(text || '').includes(raw));
    }

    /** 恢复元数据三态：缺字段 / 显式 null / {hint 或 fallbackHint 字符串}。 */
    function restoredFallbackMeta(source) {
      if (!source || typeof source !== 'object') return { present: false, state: 'missing', value: undefined };
      if (Object.prototype.hasOwnProperty.call(source, 'fallbackHint')) {
        const raw = source.fallbackHint;
        if (typeof raw === 'string' && raw.trim().length > 0) {
          return { present: true, state: 'hint', value: raw };
        }
        return { present: true, state: 'explicit-null', value: null };
      }
      if (Object.prototype.hasOwnProperty.call(source, 'failure')) {
        const failure = source.failure;
        if (failure && typeof failure === 'object' && typeof failure.hint === 'string' && failure.hint.trim().length > 0) {
          return { present: true, state: 'hint', value: failure.hint };
        }
        return { present: true, state: 'explicit-null', value: null };
      }
      return { present: false, state: 'missing', value: undefined };
    }

    /** 本地模板/无模型结果的失败提示块：三态 + constraint 不渲染。 */
    function resolveFallbackView(rewrite, translate) {
      if (!rewrite) return { visible: false, state: 'none', hint: '', title: '' };
      if (rewrite.stage === 'constraint') return { visible: false, state: 'constraint', hint: '', title: '' };
      const provider = rewrite.provider || '';
      if (provider !== 'local-template' && provider !== 'none') {
        return { visible: false, state: 'none', hint: '', title: '' };
      }
      const meta = restoredFallbackMeta(rewrite);
      const hint =
        meta.state === 'hint' && typeof meta.value === 'string' && meta.value.length > 0
          ? meta.value
          : translate('fallbackHistoryUnknown');
      const title = translate(provider === 'none' ? 'fallbackNoneTitle' : 'fallbackTitle').replace('{label}', hint);
      return { visible: true, state: meta.state, hint, title };
    }

    const OUTCOME_TERMINALS = ['completed', 'partial', 'cancelled', 'failed', 'denied', 'skipped', 'stale', 'cleanup_stale'];
    const OUTCOME_CONTENT = ['pass', 'fail', 'manual_review', 'unverified', 'not_applicable'];
    const OUTCOME_CHANGE = ['changed', 'unchanged', 'not_applicable', 'format_only', 'unverified'];
    const OUTCOME_RETENTION = ['saved', 'skipped', 'failed', 'not_attempted'];
    const OUTCOME_SOURCE_KINDS = ['none', 'local', 'cloud'];
    const OUTCOME_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
    const OUTCOME_POLICY_SKIP_REASONS = ['trace', 'persistence_disabled', 'cleanup_stale', 'preview'];

    function isClientSafeOutcomeCode(value) {
      return typeof value === 'string' && value.length > 0 && OUTCOME_CODE_PATTERN.test(value);
    }

    function isValidClientOutcome(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      if (value.schemaVersion !== 1 || typeof value.verified !== 'boolean') return false;
      if (!value.generation || !OUTCOME_TERMINALS.includes(value.generation.terminal)) return false;
      if (!value.content || !OUTCOME_CONTENT.includes(value.content.verdict)) return false;
      if (value.content.reasonCodes !== undefined) {
        if (!Array.isArray(value.content.reasonCodes) || !value.content.reasonCodes.every(isClientSafeOutcomeCode)) return false;
      }
      if (!value.change || !OUTCOME_CHANGE.includes(value.change.verdict)) return false;
      if (value.change.reasonCodes !== undefined) {
        if (!Array.isArray(value.change.reasonCodes) || !value.change.reasonCodes.every(isClientSafeOutcomeCode)) return false;
      }
      if (!value.retention || !OUTCOME_RETENTION.includes(value.retention.status)) return false;
      if (!value.source || !OUTCOME_SOURCE_KINDS.includes(value.source.kind)) return false;
      if (value.reason !== undefined) {
        if (!value.reason || typeof value.reason !== 'object' || Array.isArray(value.reason)) return false;
        if (!isClientSafeOutcomeCode(value.reason.code)) return false;
      }
      return true;
    }

    function legacyClientRetention(item) {
      if (item.persisted === true) {
        const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : '';
        return { status: 'saved', ...(id ? { resultId: id } : {}) };
      }
      const skipRaw = typeof item.persistSkipped === 'string' ? item.persistSkipped.trim() : '';
      const skipCode = isClientSafeOutcomeCode(skipRaw) ? skipRaw : '';
      if (skipCode && OUTCOME_POLICY_SKIP_REASONS.includes(skipCode)) {
        return { status: 'skipped', reason: skipCode };
      }
      const errRaw = typeof item.persistError === 'string' ? item.persistError.trim() : '';
      if (errRaw.length > 0) {
        return { status: 'failed', reason: isClientSafeOutcomeCode(errRaw) ? errRaw : 'persist_failed' };
      }
      if (skipCode) return { status: 'not_attempted', reason: skipCode };
      return { status: 'not_attempted', reason: 'not_attempted' };
    }

    /** D01：旧包/旧版本/旧记录缺 outcome 时的只读合成；一律未验证，不冒充已保存。 */
    function legacyClientOutcome(source) {
      const item = source && typeof source === 'object' ? source : {};
      const text = typeof item.text === 'string' ? item.text : '';
      const provider = typeof item.provider === 'string' ? item.provider : '';
      const model = typeof item.model === 'string' ? item.model : '';
      const failed = text.length === 0 || item.status === 'failed' || item.status === 'degraded' || item.status === 'skipped';
      const kind = provider === '' || provider === 'none' ? 'none' : provider === 'local-template' || provider === 'local' ? 'local' : 'cloud';
      return {
        schemaVersion: 1,
        verified: false,
        unverifiedFields: ['content', 'change', 'source'],
        generation: { terminal: failed ? 'failed' : 'completed' },
        content: { verdict: 'unverified', basis: 'legacy' },
        change: { verdict: 'unverified' },
        retention: legacyClientRetention(item),
        source: { kind, provider, model, fallback: false },
        reason: { code: 'legacy_unverified' },
      };
    }

    function resolveClientOutcome(outcome, source) {
      return isValidClientOutcome(outcome) ? outcome : legacyClientOutcome(source);
    }

    /**
     * D09：流式已收到至少一个 delta 后取消/断流时的半成品草稿。
     * 只存在于当前窗口内存；带 incomplete/partial 标记与不合格 outcome，绝不当完整稿落盘。
     */
    function buildIncompleteDraft(input) {
      const source = input && typeof input === 'object' ? input : {};
      const reason = source.reason === 'connection_lost' ? 'connection_lost' : 'user_cancel';
      const cancelled = reason === 'user_cancel';
      const code = cancelled ? 'cancelled' : 'stream_interrupted';
      const at = Number.isFinite(Number(source.at)) ? Number(source.at) : Date.now();
      const durationMs = Math.max(0, Math.round(Number(source.durationMs) || 0));
      return {
        at,
        durationMs,
        text: typeof source.text === 'string' ? source.text : '',
        incomplete: true,
        partial: true,
        requestId: typeof source.requestId === 'string' ? source.requestId : '',
        draftVersionId: typeof source.draftVersionId === 'string' ? source.draftVersionId : '',
        reason,
        outcome: {
          schemaVersion: 1,
          verified: true,
          generation: { terminal: cancelled ? 'cancelled' : 'failed', reasonCode: code },
          content: { verdict: 'fail', basis: 'guard' },
          change: { verdict: 'unverified' },
          retention: { status: 'not_attempted', reason: 'not_stored' },
          source: { kind: 'none', provider: '', model: '', fallback: false },
          reason: { code },
        },
      };
    }

    const CONTENT_ISSUE_CODES = [
      'length_overflow',
      'trim_complete_failed',
      'required_sections_missing',
      'recommended_sections_missing',
    ];
    const DELTA_ITEM_KINDS = ['format', 'content', 'unverifiable'];
    const DELTA_ITEM_STATUSES = ['applied', 'not_applied', 'unverifiable'];
    const DELTA_HASH_PATTERN = /^[0-9a-f]{16}$/;

    /** D03：与服务端同口径的 UTF-8 FNV-1a 64-bit（16 位小写 hex）。 */
    function clientContentHash(value) {
      const text = typeof value === 'string' ? value : '';
      const bytes = [];
      for (let i = 0; i < text.length; i += 1) {
        let cp = text.charCodeAt(i);
        if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
          const lo = text.charCodeAt(i + 1);
          if (lo >= 0xdc00 && lo <= 0xdfff) {
            cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
            i += 1;
          }
        }
        if (cp < 0x80) bytes.push(cp);
        else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
        else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      }
      let hash = 0xcbf29ce484222325n;
      const prime = 0x100000001b3n;
      const mask = 0xffffffffffffffffn;
      for (const byte of bytes) {
        hash ^= BigInt(byte);
        hash = (hash * prime) & mask;
      }
      return hash.toString(16).padStart(16, '0');
    }

    function normalizeClientContentIssues(value) {
      if (!Array.isArray(value)) return [];
      const issues = [];
      for (const raw of value) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const code = typeof raw.code === 'string' && CONTENT_ISSUE_CODES.includes(raw.code) ? raw.code : '';
        const severity = raw.severity === 'error' || raw.severity === 'warning' ? raw.severity : '';
        if (!code || !severity) continue;
        const issue = { code, severity };
        if (raw.details && typeof raw.details === 'object' && !Array.isArray(raw.details)) {
          const details = {};
          if (typeof raw.details.kind === 'string') details.kind = raw.details.kind.slice(0, 64);
          if (typeof raw.details.cap === 'number' && Number.isFinite(raw.details.cap)) details.cap = raw.details.cap;
          if (typeof raw.details.actual === 'number' && Number.isFinite(raw.details.actual)) details.actual = raw.details.actual;
          if (Array.isArray(raw.details.missing)) {
            details.missing = raw.details.missing.filter((item) => typeof item === 'string').map((item) => item.slice(0, 64)).slice(0, 20);
          }
          if (typeof raw.details.coverage === 'number' && Number.isFinite(raw.details.coverage)) details.coverage = raw.details.coverage;
          if (Object.keys(details).length > 0) issue.details = details;
        }
        issues.push(issue);
      }
      return issues.sort((a, b) => CONTENT_ISSUE_CODES.indexOf(a.code) - CONTENT_ISSUE_CODES.indexOf(b.code));
    }

    /** D03：规范化并校验 delta；不合法返回 undefined（按无证明处理）。 */
    function normalizeClientDelta(value, context) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
      if (value.schemaVersion !== 1) return undefined;
      const hashes = ['sourceHash', 'baseDraftHash', 'incrementHash', 'finalHash'];
      for (const key of hashes) {
        if (typeof value[key] !== 'string' || !DELTA_HASH_PATTERN.test(value[key])) return undefined;
      }
      if (!Array.isArray(value.items) || value.items.length > 12) return undefined;
      const items = [];
      for (const raw of value.items) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
        if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 32) return undefined;
        if (!DELTA_ITEM_KINDS.includes(raw.kind)) return undefined;
        if (typeof raw.snippet !== 'string') return undefined;
        if (!DELTA_ITEM_STATUSES.includes(raw.status)) return undefined;
        const item = { id: raw.id, kind: raw.kind, snippet: raw.snippet, status: raw.status };
        if (typeof raw.reasonCode === 'string' && isClientSafeOutcomeCode(raw.reasonCode)) item.reasonCode = raw.reasonCode;
        else if (raw.reasonCode !== undefined) item.reasonCode = 'unverified';
        items.push(item);
      }
      let supplement;
      if (value.supplement !== undefined) {
        if (typeof value.supplement !== 'string') return undefined;
        supplement = value.supplement;
      }
      const delta = {
        schemaVersion: 1,
        sourceHash: value.sourceHash,
        baseDraftHash: value.baseDraftHash,
        incrementHash: value.incrementHash,
        finalHash: value.finalHash,
        ...(value.stale === true ? { stale: true } : {}),
        items,
        ...(supplement !== undefined ? { supplement } : {}),
      };
      const ctx = context && typeof context === 'object' ? context : {};
      let stale = delta.stale === true || ctx.edited === true;
      if (!stale && typeof ctx.finalText === 'string' && clientContentHash(ctx.finalText) !== delta.finalHash) stale = true;
      if (!stale && typeof ctx.currentDraftText === 'string' && clientContentHash(ctx.currentDraftText) !== delta.baseDraftHash) stale = true;
      if (stale) delta.stale = true;
      return delta;
    }

    function applyClientDeltaStaleness(delta, context) {
      return normalizeClientDelta(delta, context);
    }

    function deltaStatusView(delta, translate, context) {
      const tr = typeof translate === 'function' ? translate : (key) => key;
      const resolved = normalizeClientDelta(delta, context);
      if (!resolved) {
        return {
          present: false,
          stale: false,
          unverified: true,
          label: tr('outcomeDeltaUnverified'),
          detail: tr('outcomeDeltaUnverifiedHint'),
          appliedCount: 0,
          total: 0,
          data: {
            'data-pe-delta': 'unverified',
            'data-pe-delta-stale': 'false',
            'data-pe-delta-applied': '0',
            'data-pe-delta-total': '0',
          },
        };
      }
      const total = resolved.items.length;
      if (resolved.stale === true) {
        const label = tr('outcomeDeltaStale');
        return {
          present: true,
          stale: true,
          unverified: true,
          delta: resolved,
          label,
          detail: tr('outcomeDeltaStaleHint'),
          appliedCount: 0,
          total,
          data: {
            'data-pe-delta': 'stale',
            'data-pe-delta-stale': 'true',
            'data-pe-delta-applied': '0',
            'data-pe-delta-total': String(total),
          },
        };
      }
      const appliedCount = resolved.items.filter((item) => item.status === 'applied').length;
      const label = `${tr('outcomeDelta')}: ${appliedCount}/${total} ${tr('outcomeDeltaApplied')}`;
      return {
        present: true,
        stale: false,
        unverified: false,
        delta: resolved,
        label,
        detail: label,
        appliedCount,
        total,
        data: {
          'data-pe-delta': 'fresh',
          'data-pe-delta-stale': 'false',
          'data-pe-delta-applied': String(appliedCount),
          'data-pe-delta-total': String(total),
        },
      };
    }

    /** E01：校验并规范化 keyRequirements；缺失或畸形返回 null，由 UI 展示“未提供/未验证”。 */
    function normalizeClientKeyRequirements(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      if (value.schemaVersion !== 1) return null;
      const rawGoal = value.goal;
      if (!rawGoal || typeof rawGoal !== 'object' || Array.isArray(rawGoal)) return null;
      if (
        !Array.isArray(value.hardRequirements) ||
        !Array.isArray(value.pendingQuestions) ||
        !Array.isArray(value.suggestions)
      ) {
        return null;
      }
      const normalizePos = (start, end, quote) => {
        if (!quote) return { start: null, end: null };
        if (typeof start !== 'number' || typeof end !== 'number') return { start: null, end: null };
        if (!Number.isFinite(start) || !Number.isFinite(end)) return { start: null, end: null };
        if (!Number.isInteger(start) || !Number.isInteger(end)) return { start: null, end: null };
        if (start < 0 || end <= start || end - start !== quote.length) return { start: null, end: null };
        return { start, end };
      };
      const normalizeItem = (raw, index, prefix) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const quote = typeof raw.quote === 'string' && raw.quote.length > 0 ? raw.quote : null;
        const pos = normalizePos(raw.quoteStart, raw.quoteEnd, quote);
        const source = raw.source === 'constraint' ? 'constraint' : raw.source === 'template' ? 'template' : 'original';
        const quoteTarget = raw.quoteTarget === 'constraint' ? 'constraint' : 'source';
        const autoAdded = raw.autoAdded === true;
        const verified = typeof raw.verified === 'boolean' ? raw.verified : quote !== null && source !== 'template';
        return {
          ...raw,
          id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `${prefix}-${index + 1}`,
          source,
          quoteTarget,
          autoAdded,
          quote,
          quoteStart: pos.start,
          quoteEnd: pos.end,
          verified,
        };
      };
      const goal = normalizeItem(rawGoal, 0, 'goal');
      if (!goal) return null;
      const hardRequirements = value.hardRequirements
        .map((item, index) => normalizeItem(item, index, 'hard'))
        .filter(Boolean);
      const pendingQuestions = value.pendingQuestions
        .map((item, index) => normalizeItem(item, index, 'pending'))
        .filter(Boolean);
      const suggestions = value.suggestions
        .map((item, index) => normalizeItem(item, index, 'suggestion'))
        .filter(Boolean);
      return { schemaVersion: 1, goal, hardRequirements, pendingQuestions, suggestions };
    }

    /**
     * E01：在当前输入框中定位 quote 范围。只认 quoteTarget=source、verified!==false 且 exact 命中的引文；
     * 有位置时必须边界与精确命中二次校验，失败返回 null（不伪造跳转）。
     */
    function locateClientKeyQuoteRange(sourceText, item) {
      if (typeof sourceText !== 'string' || !item || typeof item !== 'object') return null;
      if (typeof item.quote !== 'string' || item.quote.length === 0) return null;
      if (item.quoteTarget !== 'source') return null;
      if (item.verified === false) return null;
      const quote = item.quote;
      const hasStart = typeof item.quoteStart === 'number' && Number.isFinite(item.quoteStart);
      const hasEnd = typeof item.quoteEnd === 'number' && Number.isFinite(item.quoteEnd);
      if (hasStart || hasEnd) {
        if (!hasStart || !hasEnd) return null;
        const start = item.quoteStart;
        const end = item.quoteEnd;
        if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
        if (start < 0 || end <= start || end > sourceText.length) return null;
        if (end - start !== quote.length) return null;
        if (sourceText.slice(start, end) !== quote) return null;
        return { start, end };
      }
      const start = sourceText.indexOf(quote);
      if (start < 0) return null;
      const end = start + quote.length;
      if (end > sourceText.length || sourceText.slice(start, end) !== quote) return null;
      return { start, end };
    }

    function clientKeyRequirementVerified(item) {
      if (!item || typeof item !== 'object') return false;
      if (typeof item.verified === 'boolean') return item.verified;
      return typeof item.quote === 'string' && item.quote.length > 0 && item.source !== 'template';
    }

    function clientKeyRequirementSourceKey(item, section) {
      if (!item) return 'keyReqMissing';
      if (item.source === 'constraint') return 'keyReqSourceConstraint';
      if (item.source === 'template') return section === 'suggestions' ? 'keyReqSourceTemplate' : 'keyReqTemplateQuestion';
      return 'keyReqSourceOriginal';
    }

    /** E02：严格校验任务书响应；缺失或畸形返回 null，由 UI 展示“短版未提供/未验证”。 */
    function normalizeClientTaskBook(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      if (value.schemaVersion !== 1) return null;
      if (value.defaultView !== 'short' && value.defaultView !== 'full') return null;
      if (typeof value.complexStructure !== 'boolean') return null;
      if (value.verified !== true) return null;
      const shortView = value.short;
      const fullView = value.full;
      if (!shortView || typeof shortView !== 'object' || Array.isArray(shortView)) return null;
      if (!fullView || typeof fullView !== 'object' || Array.isArray(fullView)) return null;
      if (typeof shortView.text !== 'string' || typeof fullView.text !== 'string') return null;
      if (!Number.isInteger(shortView.charCount) || shortView.charCount !== shortView.text.length) return null;
      if (!Number.isInteger(fullView.charCount) || fullView.charCount !== fullView.text.length) return null;
      if (shortView.source !== 'local' || fullView.source !== 'result') return null;
      return {
        schemaVersion: 1,
        defaultView: value.defaultView,
        complexStructure: value.complexStructure,
        short: { text: shortView.text, charCount: shortView.charCount, source: 'local' },
        full: { text: fullView.text, charCount: fullView.charCount, source: 'result' },
        verified: true,
      };
    }

    function resolveClientTaskBookView(taskBook, requestedView, requestedKey, identity) {
      if (!taskBook) return '';
      if (
        requestedKey &&
        identity &&
        requestedKey === identity &&
        (requestedView === 'short' || requestedView === 'full')
      ) {
        return requestedView;
      }
      return taskBook.defaultView;
    }

    function clientTaskBookTextForView(taskBook, view) {
      if (!taskBook) return '';
      return view === 'full' ? taskBook.full.text : taskBook.short.text;
    }

    function normalizeClientTaskBookView(view) {
      return view === 'short' || view === 'full' ? view : 'short';
    }

    /** E03：严格校验语义差异响应；缺失或畸形返回 null，由 UI 展示“差异视图未提供/未验证”。 */
    function normalizeClientMeaningfulDiff(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      if (value.schemaVersion !== 1) return null;
      if (typeof value.originalText !== 'string') return null;
      if (value.compareBase !== 'source' && value.compareBase !== 'refineBase') return null;
      if (!Array.isArray(value.priority) || !Array.isArray(value.riskItems) || !Array.isArray(value.guardedItems)) {
        return null;
      }
      if (!Array.isArray(value.sentenceChanges) || typeof value.unverified !== 'boolean') return null;
      const validClasses = new Set(['amount', 'negation', 'date', 'object', 'unit']);
      const priority = value.priority.filter((item) => validClasses.has(item));
      if (priority.length !== value.priority.length) return null;
      const riskItems = [];
      for (const raw of value.riskItems) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        if (typeof raw.id !== 'string' || !validClasses.has(raw.class)) continue;
        if (typeof raw.before !== 'string' || typeof raw.after !== 'string') continue;
        if (!raw.evidence || typeof raw.evidence !== 'object' || Array.isArray(raw.evidence)) continue;
        if (typeof raw.evidence.beforeQuote !== 'string' || typeof raw.evidence.afterQuote !== 'string') continue;
        riskItems.push({
          id: raw.id,
          class: raw.class,
          source: typeof raw.source === 'string' ? raw.source : 'semantic',
          title: typeof raw.title === 'string' ? raw.title : raw.class,
          before: raw.before,
          after: raw.after,
          evidence: {
            beforeQuote: raw.evidence.beforeQuote,
            afterQuote: raw.evidence.afterQuote,
            ...(typeof raw.evidence.requirementId === 'string' && raw.evidence.requirementId
              ? { requirementId: raw.evidence.requirementId }
              : {}),
          },
          verified: raw.verified === true,
        });
      }
      const guardedItems = [];
      for (const raw of value.guardedItems) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        if (typeof raw.id !== 'string' || typeof raw.source !== 'string') continue;
        guardedItems.push({
          id: raw.id,
          source: raw.source,
          kind: typeof raw.kind === 'string' ? raw.kind : '',
          title: typeof raw.title === 'string' ? raw.title : raw.kind || raw.source,
          evidence: typeof raw.evidence === 'string' ? raw.evidence : '',
          verified: raw.verified !== false,
          ...(typeof raw.detail === 'string' && raw.detail ? { detail: raw.detail } : {}),
        });
      }
      const sentenceChanges = [];
      for (const raw of value.sentenceChanges) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        if (typeof raw.id !== 'string') continue;
        if (!['equal', 'replace', 'add', 'remove'].includes(raw.op)) continue;
        const riskClasses = Array.isArray(raw.riskClasses)
          ? raw.riskClasses.filter((item) => validClasses.has(item))
          : [];
        sentenceChanges.push({
          id: raw.id,
          op: raw.op,
          before: typeof raw.before === 'string' ? raw.before : null,
          after: typeof raw.after === 'string' ? raw.after : null,
          beforeQuote: typeof raw.beforeQuote === 'string' ? raw.beforeQuote : null,
          afterQuote: typeof raw.afterQuote === 'string' ? raw.afterQuote : null,
          beforeStart: Number.isInteger(raw.beforeStart) ? raw.beforeStart : null,
          beforeEnd: Number.isInteger(raw.beforeEnd) ? raw.beforeEnd : null,
          afterStart: Number.isInteger(raw.afterStart) ? raw.afterStart : null,
          afterEnd: Number.isInteger(raw.afterEnd) ? raw.afterEnd : null,
          segments: raw.segments && typeof raw.segments === 'object' ? raw.segments : null,
          riskIds: Array.isArray(raw.riskIds) ? raw.riskIds.filter((item) => typeof item === 'string') : [],
          riskClasses,
          verified: raw.verified === true,
        });
      }
      return {
        schemaVersion: 1,
        originalText: value.originalText,
        compareBase: value.compareBase,
        priority,
        riskItems,
        guardedItems,
        sentenceChanges,
        unverified: value.unverified,
      };
    }

    function resolveClientMeaningfulDiffView(diff, requestedView, requestedKey, identity) {
      if (!diff) return 'risks';
      if (
        requestedKey &&
        identity &&
        requestedKey === identity &&
        (requestedView === 'risks' || requestedView === 'all' || requestedView === 'original')
      ) {
        return requestedView;
      }
      return 'risks';
    }

    function normalizeClientMeaningfulDiffView(view) {
      return view === 'risks' || view === 'all' || view === 'original' ? view : 'risks';
    }

    function clientMeaningfulDiffClassKey(value) {
      if (value === 'amount') return 'diffRiskAmount';
      if (value === 'negation') return 'diffRiskNegation';
      if (value === 'date') return 'diffRiskDate';
      if (value === 'object') return 'diffRiskObject';
      return 'diffRiskUnit';
    }

    function clientMeaningfulDiffGuardSourceKey(value) {
      if (value === 'deliveryCheck') return 'diffGuardedSourceDelivery';
      if (value === 'contentIssues') return 'diffGuardedSourceContent';
      return 'diffGuardedSourceDelta';
    }

    function clientMeaningfulDiffCompareKey(compareBase) {
      return compareBase === 'refineBase' ? 'diffCompareRefineBase' : 'diffCompareSource';
    }

    /** 响应归一：保留全部旧字段，只在顶层补/规范 outcome、contentIssues、delta。 */
    function normalizeRewritePayload(payload, context) {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
      const outcome = resolveClientOutcome(payload.outcome, payload);
      const contentIssues = normalizeClientContentIssues(
        payload.contentIssues !== undefined ? payload.contentIssues : payload.expandHardening && payload.expandHardening.issues,
      );
      const ctx = context && typeof context === 'object' ? context : {};
      const deltaContext = { ...ctx, finalText: typeof ctx.finalText === 'string' ? ctx.finalText : typeof payload.text === 'string' ? payload.text : undefined };
      const delta = payload.delta !== undefined ? normalizeClientDelta(payload.delta, deltaContext) : undefined;
      const next = { ...payload, outcome, contentIssues };
      if (delta) next.delta = delta;
      else if (payload.delta !== undefined) delete next.delta;
      return next;
    }

    function outcomeStatusView(outcome, translate, contentIssues) {
      const tr = typeof translate === 'function' ? translate : (key) => key;
      const issues = normalizeClientContentIssues(contentIssues);
      const resolved = isValidClientOutcome(outcome) ? outcome : legacyClientOutcome({});
      if (resolved.verified !== true) {
        const label = tr('outcomeUnverified');
        return {
          verified: false,
          unverified: true,
          contentFailed: false,
          contentIssues: issues,
          outcome: resolved,
          label,
          text: label,
          detail: tr('outcomeLegacyHint'),
        };
      }
      const retention = `${resolved.retention.status}${resolved.retention.reason ? `(${resolved.retention.reason})` : ''}`;
      const sourceText = `${resolved.source.kind}/${resolved.source.provider || '-'}/${resolved.source.model || '-'}${resolved.source.fallback ? '/fallback' : ''}`;
      const reasonCode = resolved.reason && typeof resolved.reason.code === 'string' ? resolved.reason.code : '';
      const hasErrorIssue = issues.some((issue) => issue.severity === 'error');
      const contentFailed = resolved.content.verdict === 'fail' || hasErrorIssue;
      const parts = [
        `${tr('outcomeGen')}:${resolved.generation.terminal}`,
        `${tr('outcomeContent')}:${resolved.content.verdict}`,
        `${tr('outcomeChange')}:${resolved.change.verdict}`,
        `${tr('outcomeRetention')}:${retention}`,
        `${tr('outcomeSource')}:${sourceText}`,
        `${tr('outcomeReason')}:${reasonCode || '-'}`,
      ];
      if (contentFailed) parts.push(`${tr('outcomeFailureDraft')} (${tr('outcomeFailureRetentionNote').replace('{status}', resolved.retention.status)})`);
      const label = parts.join(' · ');
      return {
        verified: true,
        unverified: false,
        contentFailed,
        contentIssues: issues,
        outcome: resolved,
        label,
        text: label,
        detail: contentFailed ? `${tr('outcomeFailureHint')} · ${label}` : label,
      };
    }

    function outcomeDataAttributes(outcome, contentIssues) {
      const resolved = isValidClientOutcome(outcome) ? outcome : legacyClientOutcome({});
      const issues = normalizeClientContentIssues(contentIssues);
      const contentFailed = resolved.content.verdict === 'fail' || issues.some((issue) => issue.severity === 'error');
      return {
        'data-pe-outcome': 'true',
        'data-pe-outcome-verified': String(resolved.verified === true),
        'data-pe-outcome-terminal': resolved.generation.terminal,
        'data-pe-outcome-content': resolved.content.verdict,
        'data-pe-outcome-change': resolved.change.verdict,
        'data-pe-outcome-retention': resolved.retention.status,
        'data-pe-outcome-retention-reason': resolved.retention.reason || '',
        'data-pe-outcome-source': resolved.source.kind,
        'data-pe-outcome-reason':
          resolved.reason && typeof resolved.reason.code === 'string' ? resolved.reason.code : '',
        'data-pe-outcome-fail': String(contentFailed),
        'data-pe-outcome-failure-sample': String(contentFailed),
        'data-pe-content-issues': issues.map((issue) => issue.code).join(','),
      };
    }

    const CLIENT_MODEL_SOURCE_KINDS = ['profile', 'host', 'direct', 'local', 'none'];
    const CLIENT_MODEL_SOURCE_FALLBACKS = [
      'quota',
      'rate',
      'error',
      'auth',
      'global_fallback',
      'host_fallback',
      'direct_fallback',
      'local_fallback',
    ];
    const CLIENT_MODEL_SOURCE_TEXT_LIMIT = 128;

    /** D10：客户端窄校验 modelSource；旧记录缺字段返回 undefined，不补造。 */
    function normalizeClientModelSource(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
      const narrowText = (raw) => {
        if (typeof raw !== 'string' || raw.length > CLIENT_MODEL_SOURCE_TEXT_LIMIT) return undefined;
        if (/[\u0000-\u001f\u007f]/.test(raw)) return undefined;
        return raw.trim();
      };
      const requestedModel = narrowText(value.requestedModel);
      const actualModel = narrowText(value.actualModel);
      if (requestedModel === undefined || actualModel === undefined) return undefined;
      if (!CLIENT_MODEL_SOURCE_KINDS.includes(value.source)) return undefined;
      const fallbackReason = value.fallbackReason === null
        ? null
        : CLIENT_MODEL_SOURCE_FALLBACKS.includes(value.fallbackReason)
          ? value.fallbackReason
          : undefined;
      if (fallbackReason === undefined) return undefined;
      const narrowMs = (raw) => {
        if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined;
        return Math.round(raw);
      };
      const durationMs = narrowMs(value.durationMs);
      const generationMs = narrowMs(value.generationMs);
      const fallbackMs = narrowMs(value.fallbackMs);
      if (durationMs === undefined || generationMs === undefined || fallbackMs === undefined) return undefined;
      if (typeof value.strictSample !== 'boolean' || typeof value.verified !== 'boolean') return undefined;
      return {
        requestedModel,
        actualModel,
        source: value.source,
        fallbackReason,
        durationMs,
        generationMs,
        fallbackMs,
        strictSample: value.strictSample,
        verified: value.verified,
      };
    }

    /** D10：结果卡/历史卡统一模型来源视图；旧记录/未验证一律显示“未验证”。 */
    function resolveModelSourceView(value, translate) {
      const tr = typeof translate === 'function' ? translate : (key) => key;
      const unverified = {
        verified: false,
        unverified: true,
        requestedModel: '',
        actualModel: '',
        source: '',
        sourceLabel: '',
        fallbackReason: null,
        fallbackLabel: '',
        generationMs: null,
        durationMs: null,
        fields: [],
        text: tr('modelSourceUnverified'),
        bannerText: '',
      };
      const normalized = normalizeClientModelSource(value);
      if (!normalized || normalized.verified !== true) return unverified;
      const sourceLabel = tr(`modelSource_${normalized.source}`);
      const fallbackLabel = normalized.fallbackReason
        ? tr(`modelFallback_${normalized.fallbackReason}`)
        : tr('modelFallback_none');
      const requestedText = normalized.requestedModel || '—';
      const actualText = normalized.actualModel || '—';
      const fallbackText = normalized.fallbackReason
        ? `${fallbackLabel}（${normalized.fallbackReason}）`
        : fallbackLabel;
      const timingText = tr('modelSourceTiming')
        .replace('{gen}', String(normalized.generationMs))
        .replace('{total}', String(normalized.durationMs));
      const fields = [
        `${tr('modelRequested')}：${requestedText}`,
        `${tr('modelActual')}：${actualText}`,
        `${tr('modelSourceLabel')}：${sourceLabel}`,
        `${tr('modelFallbackReasonLabel')}：${fallbackText}`,
        timingText,
      ];
      const bannerText = normalized.fallbackReason
        ? tr('modelSourceBanner')
            .replace('{from}', requestedText)
            .replace('{to}', actualText)
            .replace('{reason}', normalized.fallbackReason)
            .replace('{label}', fallbackLabel)
        : '';
      return {
        verified: true,
        unverified: false,
        requestedModel: normalized.requestedModel,
        actualModel: normalized.actualModel,
        source: normalized.source,
        sourceLabel,
        fallbackReason: normalized.fallbackReason,
        fallbackLabel,
        generationMs: normalized.generationMs,
        durationMs: normalized.durationMs,
        fields,
        text: fields.join(' · '),
        bannerText,
      };
    }

    function modelSourceFallbackBannerText(fallback, modelSource, translate) {
      const view = resolveModelSourceView(modelSource, translate);
      if (!view.verified || !view.fallbackReason) return '';
      return view.bannerText;
    }

    /** 恢复历史结果/版本时，把结构化待确认项与 fallback 元数据一并带入 rewrite 状态。 */
    function buildRestoredRewrite(item, origin, context) {
      const questions = Array.isArray(item.questions) ? item.questions.slice() : null;
      const assumptions = Array.isArray(item.assumptions) ? item.assumptions.slice() : null;
      const fallback = restoredFallbackMeta(item);
      const outcome = resolveClientOutcome(item.outcome, item);
      const contentIssues = normalizeClientContentIssues(item.contentIssues);
      const ctx = context && typeof context === 'object' ? context : {};
      const delta = item.delta !== undefined
        ? normalizeClientDelta(item.delta, {
            ...ctx,
            finalText: typeof ctx.finalText === 'string' ? ctx.finalText : typeof item.text === 'string' ? item.text : undefined,
          })
        : undefined;
      const modelSource = normalizeClientModelSource(item.modelSource);
      return {
        id: typeof item.id === 'string' ? item.id : '',
        text: item.text,
        stage: typeof item.stage === 'string' ? item.stage : '',
        provider: item.provider || '',
        model: item.model || '',
        durationMs: item.durationMs || 0,
        autoCompressed: item.autoCompressed || '',
        autoCompressedCap: item.autoCompressedCap,
        autoCompressedBefore: item.autoCompressedBefore,
        autoCompressedAfter: item.autoCompressedAfter,
        autoCompressedReason: item.autoCompressedReason || '',
        compressCalls: item.compressCalls,
        outcome,
        contentIssues,
        ...(item.retained && typeof item.retained === 'object' ? { retained: item.retained } : {}),
        ...(delta ? { delta } : {}),
        ...(modelSource ? { modelSource } : {}),
        ...(questions !== null ? { questions } : {}),
        ...(assumptions !== null ? { assumptions } : {}),
        ...(fallback.present ? { fallbackHint: fallback.value } : {}),
        ...(typeof item.requestId === 'string' && item.requestId ? { requestId: item.requestId } : {}),
        ...(typeof item.sessionId === 'string' && item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(typeof item.draftVersionId === 'string' && item.draftVersionId ? { draftVersionId: item.draftVersionId } : {}),
        ...(typeof item.baseDraftHash === 'string' && item.baseDraftHash ? { baseDraftHash: item.baseDraftHash } : {}),
        restored: true,
        restoredKind: origin,
      };
    }

    /** 版本快照同步保存 questions / assumptions / fallback / outcome 元数据；旧快照缺字段保持缺字段。 */
    function buildRewriteVersion(payload, sourceText, at, context) {
      const version = {
        versionClientId: nextRewriteVersionClientId(),
        at,
        text: typeof payload.text === 'string' ? payload.text : '',
        provider: payload.provider || '',
        model: payload.model || '',
        durationMs: payload.durationMs || 0,
        stage: payload.stage === 'refine' ? 'refine' : 'expand',
        sourceText: typeof sourceText === 'string' ? sourceText : '',
      };
      if (Array.isArray(payload.questions)) version.questions = payload.questions.slice();
      if (Array.isArray(payload.assumptions)) version.assumptions = payload.assumptions.slice();
      const fallback = restoredFallbackMeta(payload);
      if (fallback.present) version.fallbackHint = fallback.value;
      if (typeof payload.requestId === 'string' && payload.requestId) version.requestId = payload.requestId;
      if (typeof payload.sessionId === 'string' && payload.sessionId) version.sessionId = payload.sessionId;
      if (typeof payload.draftVersionId === 'string' && payload.draftVersionId) version.draftVersionId = payload.draftVersionId;
      if (typeof payload.baseDraftHash === 'string' && payload.baseDraftHash) version.baseDraftHash = payload.baseDraftHash;
      if (isValidClientOutcome(payload.outcome)) version.outcome = payload.outcome;
      const contentIssues = normalizeClientContentIssues(
        payload.contentIssues !== undefined ? payload.contentIssues : payload.expandHardening && payload.expandHardening.issues,
      );
      if (contentIssues.length > 0) version.contentIssues = contentIssues;
      if (payload.delta !== undefined) {
        const delta = normalizeClientDelta(payload.delta, {
          ...(context && typeof context === 'object' ? context : {}),
          finalText: typeof payload.text === 'string' ? payload.text : undefined,
        });
        if (delta) version.delta = delta;
      }
      const modelSource = normalizeClientModelSource(payload.modelSource);
      if (modelSource) version.modelSource = modelSource;
      return version;
    }

    /** 待确认统计与摘要：恢复结果与实时结果共用同一口径。 */
    function reviewStateFor(questions, activeText) {
      const active = Array.isArray(questions) ? questions : [];
      const open = active.filter((item) => questionOpen(item, activeText));
      const blocking = open.filter((item) => item.priority === 'blocking');
      const defaults = open.filter((item) => item.priority !== 'blocking');
      return {
        activeQuestions: active,
        openQuestions: open,
        blockingOpen: blocking,
        defaultOpen: defaults,
        answeredCount: active.length - open.length,
      };
    }

    function reviewSummaryFor(state, translate) {
      if (!state || state.activeQuestions.length === 0) return '';
      return state.blockingOpen.length > 0
        ? translate('reviewSummary')
            .replace('{n}', String(state.openQuestions.length))
            .replace('{b}', String(state.blockingOpen.length))
        : translate('reviewSummaryAllDefault').replace('{n}', String(state.openQuestions.length));
    }

    /** 默认项替换：内部纯函数，供 applyAllDefaults / resolveRewriteText 与测试共用。 */
    function replaceDefaultsInText(rewrite, currentText) {
      const current = typeof currentText === 'string' ? currentText : rewrite && typeof rewrite.text === 'string' ? rewrite.text : '';
      let next = current;
      let applied = 0;
      if (!rewrite || !Array.isArray(rewrite.assumptions) || rewrite.assumptions.length === 0) {
        return { text: next, applied };
      }
      for (const assumption of rewrite.assumptions) {
        const question = (rewrite.questions || []).find((item) => item.id === assumption.id);
        const raws = question && Array.isArray(question.raws) ? question.raws : [];
        for (const raw of raws) {
          if (typeof raw === 'string' && raw.length > 0 && next.includes(raw)) {
            next = next.split(raw).join(assumption.value);
            applied += 1;
          }
        }
      }
      return { text: next, applied };
    }

    function applyAllDefaultsFor(rewrite, currentText) {
      return replaceDefaultsInText(rewrite, currentText);
    }

    function resolveRewriteTextFor(rewrite, currentText) {
      return replaceDefaultsInText(rewrite, currentText).text;
    }

    /**
     * B10：把路由返回的 deliveryCheck/blocked/manualReview 归一为客户端可见状态。
     * blocked/missing/conflict 优先阻断自动采用；存在 ambiguous 或编辑后未复核时需人工复核。
     */
    function deliveryStateOf(rewrite, activeText) {
      const check =
        rewrite && rewrite.deliveryCheck && typeof rewrite.deliveryCheck === 'object' ? rewrite.deliveryCheck : null;
      const items = check && Array.isArray(check.items) ? check.items.filter(Boolean) : [];
      const failedItems = items.filter((item) => item.verdict === 'missing' || item.verdict === 'conflict');
      const ambiguousItems = items.filter((item) => item.verdict === 'ambiguous');
      let blocked = Boolean(
        (rewrite && rewrite.blocked === true) ||
          (check && (check.blocked === true || check.status === 'blocked')) ||
          failedItems.length > 0,
      );
      let manualReview = Boolean(
        (rewrite && rewrite.manualReview === true) ||
          (check && (check.manualReview === true || check.status === 'manual')) ||
          ambiguousItems.length > 0,
      );
      if (
        typeof activeText === 'string' &&
        rewrite &&
        typeof rewrite.text === 'string' &&
        activeText !== rewrite.text &&
        !blocked
      ) {
        manualReview = true;
        ambiguousItems.push({
          id: 'edited-text',
          requirementId: 'delivery.edited',
          object: '编辑后的正文',
          expected: '编辑后重新逐条核对约束',
          actual: '正文已被编辑，尚未重新校验',
          verdict: 'ambiguous',
          evidence: '编辑后需人工复核约束是否仍全部满足',
        });
      }
      if (blocked) manualReview = false;
      const status = blocked ? 'blocked' : manualReview ? 'manual' : 'pass';
      return {
        status,
        blocked,
        manualReview,
        items,
        failedItems,
        ambiguousItems,
        canAutoAdopt: !blocked && !manualReview,
      };
    }

    /** 错误分类只决定用户读到的短句，原始 message 仍保留在详情里。 */
    const ERROR_KIND_KEYS = [
      'errorTimeout',
      'errorCredentials',
      'errorAuth',
      'errorRate',
      'errorQuota',
      'errorBalance',
      'errorAddress',
      'errorNetwork',
      'errorEmpty',
      'errorUnknown',
    ];
    const ERROR_PROFILES = [
      {
        key: 'errorTimeout',
        test: /(timed?\s*out|timeout|ETIMEDOUT|deadline exceeded|请求超时|超时)/i,
      },
      {
        key: 'errorCredentials',
        test: /(credentials?\s+(missing|required)|missing\s+(api\s*)?key|no\s+(api\s*)?key|缺少.*(凭据|密钥)|未配置.*(凭据|密钥|api)|api\s*key\s+missing)/i,
      },
      {
        key: 'errorAuth',
        test: /(401|403|unauthorized|forbidden|invalid.*(api\s*)?key|authentication|auth\s*failed|鉴权|认证失败|密钥无效)/i,
      },
      {
        key: 'errorQuota',
        test: /(SetLimitExceeded|SafeExperienceMode|quota\s*(?:exceeded|exhausted|limit)|usage\s*limit|额度上限|用量上限|配额.*(?:上限|用尽|耗尽))/i,
      },
      {
        key: 'errorRate',
        test: /(429|rate\s*limit|too\s+many\s+requests|限流|请求过于频繁|频率限制)/i,
      },
      {
        key: 'errorBalance',
        test: /(402|insufficient.*(balance|quota|credit)|balance.*(low|empty)|余额不足|额度不足|欠费)/i,
      },
      {
        key: 'errorAddress',
        test: /(base\s*url|api\s*url|not\s+an\s+api|text\/html|返回\s*html|接口地址|地址.*(不正确|无效)|404|not\s+found)/i,
      },
      {
        key: 'errorNetwork',
        test: /(network|ECONN|ENOTFOUND|EAI_AGAIN|fetch\s*failed|failed\s+to\s+fetch|连接失败|网络不可达|断网|offline)/i,
      },
      {
        key: 'errorEmpty',
        test: /(empty\s+(response|body)|no\s+content|响应为空|返回为空|模型未返回)/i,
      },
    ];

    function classifyError(raw, translate) {
      const message = String(raw || '').trim();
      if (message.length === 0) {
        return { key: 'errorUnknown', text: translate('errorUnknown'), raw: '' };
      }
      const found = ERROR_PROFILES.find((item) => item.test.test(message));
      const key = found ? found.key : 'errorUnknown';
      return { key, text: translate(key), raw: message };
    }

    /** 本地时区、24 小时制；旧结果标记和详情共用。 */
    function formatClockTime(value) {
      const date = new Date(value || Date.now());
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    }

    /** 版本列表既可能是 Date.now() 数字，也可能是 results.jsonl 的 ISO 时间。 */
    function timestampValue(value) {
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      const raw = String(value || '');
      if (/^\d{10,13}$/.test(raw)) {
        const numeric = Number(raw);
        return numeric < 1e12 ? numeric * 1000 : numeric;
      }
      const parsed = Date.parse(raw);
      return Number.isFinite(parsed) ? parsed : Date.now();
    }

    /** 状态页刷新时间：秒级，证明点击刷新后确实重新取到了快照。 */
    function formatClockSeconds(value) {
      const date = new Date(value);
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`;
    }

    /** 本次记录时间：同日只显示时分，跨日补日期，旧数据缺字段时保持可读。 */
    function formatHistoryTimestamp(value) {
      if (!value) return '—';
      const raw = String(value);
      const numeric = /^\d{10,13}$/.test(raw);
      const date = numeric ? new Date(Number(raw) < 1e12 ? Number(raw) * 1000 : Number(raw)) : new Date(raw);
      if (Number.isNaN(date.getTime())) return raw.replace('T', ' ').slice(0, 16);
      return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${formatClockTime(date)}`;
    }


    /** 列表摘要：去掉【执行边界】这类模板前缀与行首符号，剥空了回退原文 */
    function resultExcerpt(text) {
      const raw = String(text || '').trim();
      if (raw.length === 0) return '—';
      const stripped = raw
        .replace(/^(?:\s*【[^】]{1,12}】\s*)+/, '')
        .replace(/^[-·•]\s*/, '')
        .trim();
      return stripped.length > 0 ? stripped : raw;
    }

    /** B02：客户端展示摘要按字素簇切分，禁止切断 emoji/组合字符/ZWJ 序列 */
    function sliceGraphemesClient(text, max) {
      const value = String(text || '');
      if (max <= 0) return '';
      const Segmenter = typeof Intl !== 'undefined' && Intl && Intl.Segmenter;
      if (Segmenter) {
        const pieces = Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value), (item) => item.segment);
        return pieces.length <= max ? value : pieces.slice(0, max).join('');
      }
      const pieces = Array.from(value);
      return pieces.length <= max ? value : pieces.slice(0, max).join('');
    }

    /** 独立展示摘要：不写回原文、不参与正文生成；仅按字素簇安全截断 */
    function displaySummaryFor(rawText, max = 120) {
      const clean = String(rawText || '').replace(/\s+/g, ' ').trim();
      if (!clean) return '—';
      if (clean.length === 0) return '—';
      const Segmenter = typeof Intl !== 'undefined' && Intl && Intl.Segmenter;
      const pieces = Segmenter
        ? Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(clean), (item) => item.segment)
        : Array.from(clean);
      if (pieces.length <= max) return clean;
      return `${pieces.slice(0, max).join('')}…`;
    }

    /** 行内 token：待补充占位、[TODO]、**加粗** 三种 */
    function renderInline(text, keyPrefix, todoLabels) {
      const parts = String(text || '').split(/(【待补充：[^】\]]*(?:】|\])|\[TODO:[^\]]*\]|\*\*[^*]+\*\*)/g);
      return parts.filter((part) => part.length > 0).map((part, index) => {
        if (part.startsWith('【待补充：') || part.startsWith('[TODO:')) {
          const label = todoLabels instanceof Map ? todoLabels.get(part) : '';
          const chip = label ? `【待补充：${label}】` : part;
          return h('span', { className: 'pe-todo', key: `${keyPrefix}-todo-${index}` }, chip);
        }
        if (part.startsWith('**') && part.endsWith('**')) {
          return h('strong', { key: `${keyPrefix}-b-${index}` }, part.slice(2, -2));
        }
        return h('span', { key: `${keyPrefix}-t-${index}` }, part);
      });
    }

    /** 纯文本 → 标题 / 列表 / 段落；列表不再被压成一坨换行 */
    function parseBlocks(text) {
      const blocks = [];
      let paragraph = [];
      const flush = () => {
        if (paragraph.length > 0) {
          blocks.push({ type: 'p', text: paragraph.join('\n') });
          paragraph = [];
        }
      };
      for (const rawLine of String(text || '').split('\n')) {
        const line = rawLine.trim();
        if (line.length === 0) {
          flush();
          continue;
        }
        const heading = normalizeHeading(line);
        if (heading) {
          flush();
          blocks.push({ type: 'h', text: heading.title });
          if (heading.rest.length > 0) blocks.push({ type: 'p', text: heading.rest });
          continue;
        }
        const bullet = line.match(/^[-*•·]\s+(.*)$/u);
        if (bullet) {
          flush();
          blocks.push({ type: 'li', marker: '•', text: bullet[1] });
          continue;
        }
        const numbered = line.match(/^(\d+)[.、)]\s+(.*)$/u);
        if (numbered) {
          flush();
          blocks.push({ type: 'li', marker: `${numbered[1]}.`, text: numbered[2] });
          continue;
        }
        paragraph.push(line);
      }
      flush();
      return blocks;
    }

    /** 块级渲染：标题带细线，列表悬挂缩进，段落保留换行 */
    function renderBlocks(text, keyPrefix, todoLabels) {
      return parseBlocks(text).map((block, index) => {
        const key = `${keyPrefix}-${index}`;
        if (block.type === 'h') {
          return h('div', { className: 'pe-rich-h', key }, block.text);
        }
        if (block.type === 'li') {
          return h(
            'div',
            { className: 'pe-li', key },
            h('span', { className: 'pe-li-mark', 'aria-hidden': 'true' }, block.marker),
            h('span', { className: 'pe-li-text' }, ...renderInline(block.text, key, todoLabels)),
          );
        }
        return h('p', { className: 'pe-rich-p', key }, ...renderInline(block.text, key, todoLabels));
      });
    }

    /** 保留旧入口，内部统一走结构化渲染；详情复用同一套，但换 key 前缀避免重复 */
    function renderRich(text, keyPrefix, todoLabels) {
      return renderBlocks(text, keyPrefix || 'rich', todoLabels);
    }

    /** C09：改写版本按 projectId 命名空间存；旧全局键 pe.rewriteVersions 不再读取；trace/关闭持久化不读写 */
    function rewriteVersionKey(projectId) {
      const id = String(projectId || '').trim();
      return id.length > 0 ? `${REWRITE_VERSION_PREFIX}${id}` : '';
    }

    function readRewriteVersionsClearedAt() {
      try {
        const raw = window.localStorage.getItem(REWRITE_VERSIONS_CLEARED_KEY);
        if (raw === null || raw === '') return null;
        const value = Number(raw);
        return Number.isFinite(value) && value > 0 ? value : null;
      } catch {
        return null;
      }
    }

    function normalizeRewriteVersionItems(items) {
      if (!Array.isArray(items)) return [];
      return items
        .map((item) => sanitizeRewriteVersionItem(item))
        .filter((item) => item && typeof item.text === 'string' && item.text.length > 0)
        .slice(0, 5);
    }

    /** C08 A-69：无 clearedAt 时兼容旧裸数组与 v2；有 clearedAt 时仅接受 savedAt 更新的 {v:2,items} */
    function readRewriteVersions(projectId, trace, persistenceAllowed) {
      if (trace === true || persistenceAllowed === false) return [];
      const key = rewriteVersionKey(projectId);
      if (key.length === 0) return [];
      try {
        const clearedAt = readRewriteVersionsClearedAt();
        const parsed = JSON.parse(window.localStorage.getItem(key) || '[]');
        if (clearedAt === null) {
          if (Array.isArray(parsed)) return normalizeRewriteVersionItems(parsed);
          if (parsed && typeof parsed === 'object' && parsed.v === 2 && Number.isFinite(parsed.savedAt)) {
            return normalizeRewriteVersionItems(parsed.items);
          }
          return [];
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
        if (parsed.v !== 2 || typeof parsed.savedAt !== 'number' || !Number.isFinite(parsed.savedAt)) return [];
        if (!(parsed.savedAt > clearedAt)) return [];
        return normalizeRewriteVersionItems(parsed.items);
      } catch {
        return [];
      }
    }

    function writeRewriteVersions(projectId, list, trace, persistenceAllowed) {
      if (trace === true || persistenceAllowed === false) return;
      const key = rewriteVersionKey(projectId);
      if (key.length === 0) return;
      try {
        list = normalizeRewriteVersionItems(list);
        const clearedAt = readRewriteVersionsClearedAt() || 0;
        const savedAt = Math.max(Date.now(), clearedAt + 1);
        window.localStorage.setItem(key, JSON.stringify({ v: 2, savedAt, items: list.slice(0, 5) }));
      } catch {
        // 隐私模式 / 配额满：只在本次会话里保留
      }
    }

    /** E6a/A-94：项目级场景偏好键与 fail-closed 解析；无 projectId / trace / 禁止持久化时不读写 */
    function scenarioPreferenceKey(projectId) {
      const id = typeof projectId === 'string' ? projectId.trim() : '';
      return id.length > 0 ? `${SCENARIO_PREF_PREFIX}${id}` : '';
    }

    function parseScenarioPreference(raw) {
      if (typeof raw !== 'string' || raw.trim().length === 0) return null;
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        if (parsed.v !== 1) return null;
        if (typeof parsed.template !== 'string') return null;
        if (parsed.template !== 'none' && SCENARIO_PACK_IDS.indexOf(parsed.template) < 0) return null;
        if (typeof parsed.savedAt !== 'string' || parsed.savedAt.trim().length === 0) return null;
        return { v: 1, template: parsed.template, savedAt: parsed.savedAt };
      } catch {
        return null;
      }
    }

    function readProjectScenarioPreference(projectId, trace, persistenceAllowed) {
      if (trace === true || persistenceAllowed === false) return null;
      const key = scenarioPreferenceKey(projectId);
      if (key.length === 0) return null;
      try {
        return parseScenarioPreference(window.localStorage.getItem(key));
      } catch {
        return null;
      }
    }

    function writeProjectScenarioPreference(projectId, template, trace, persistenceAllowed) {
      if (trace === true || persistenceAllowed === false) return false;
      const key = scenarioPreferenceKey(projectId);
      if (key.length === 0) return false;
      if (template !== 'none' && SCENARIO_PACK_IDS.indexOf(template) < 0) return false;
      try {
        const record = { v: 1, template, savedAt: new Date().toISOString() };
        window.localStorage.setItem(key, JSON.stringify(record));
        return true;
      } catch {
        return false;
      }
    }

    function clearProjectScenarioPreference(projectId, trace, persistenceAllowed) {
      if (trace === true || persistenceAllowed === false) return false;
      const key = scenarioPreferenceKey(projectId);
      if (key.length === 0) return false;
      try {
        window.localStorage.removeItem(key);
        return true;
      } catch {
        return false;
      }
    }

    /** C08/C4-fix-1：用户确认清理后一律删除全部项目命名空间版本；仅全部键删除成功后才写入 clearedAt 使旧版本拒读（trace/persistenceAllowed 保留为兼容占位，不改写运行时策略） */
    function clearClientRewriteVersions(trace, persistenceAllowed) {
      // trace / persistenceAllowed 仅为兼容既有函数签名；清理是显式确认动作，不受 trace 或持久化开关限制。
      void trace;
      void persistenceAllowed;
      let removed = 0;
      try {
        const keys = [];
        for (let index = 0; index < window.localStorage.length; index += 1) {
          const key = window.localStorage.key(index);
          if (typeof key === 'string' && (key.indexOf(REWRITE_VERSION_PREFIX) === 0 || key.indexOf(SCENARIO_PREF_PREFIX) === 0)) {
            keys.push(key);
          }
        }
        let failedKeys = 0;
        for (const key of keys) {
          try {
            window.localStorage.removeItem(key);
            removed += 1;
          } catch {
            // 单键失败继续清其余键，但整体不得伪装已清空
            failedKeys += 1;
          }
        }
        if (failedKeys > 0) {
          // A-70：存在未删成功的键时不推进 clearedAt，便于失败诊断与重试删除剩余键
          return { status: 'failed', removed, errorCode: 'CLIENT_STORAGE_FAILED', retryable: true };
        }
        const previous = readRewriteVersionsClearedAt() || 0;
        const clearedAt = Math.max(Date.now(), previous + 1);
        window.localStorage.setItem(REWRITE_VERSIONS_CLEARED_KEY, String(clearedAt));
        return { status: 'cleared', removed, retryable: false };
      } catch {
        return { status: 'failed', removed, errorCode: 'CLIENT_STORAGE_FAILED', retryable: true };
      }
    }

    /** C08：按层 id 取中英文案，未知层退回服务端标签。 */
    function cleanupLayerLabel(t, id, fallback) {
      const camel = String(id || '').replace(/\.([a-zA-Z0-9])/g, (_match, ch) => String(ch).toUpperCase());
      const key = `cleanupLayer_${camel.replace(/[^a-zA-Z0-9_]/g, '_')}`;
      const label = t(key);
      if (label && label !== key) return label;
      return fallback || String(id || '');
    }

    /** C08：把客户端版本层清理结果合并回服务端逐层回执，并同口径重算汇总 */
    function mergeClientCleanupReceipt(serverReceipt, clientResult) {
      if (!serverReceipt || !Array.isArray(serverReceipt.layers) || !clientResult) return serverReceipt;
      const layers = serverReceipt.layers.map((layer) => {
        if (!layer || layer.id !== 'client.versions') return layer;
        if (clientResult.status === 'failed') {
          return {
            ...layer,
            status: 'failed',
            errorCode: clientResult.errorCode || 'cleanup_failed',
            retryable: clientResult.retryable !== false,
          };
        }
        if (clientResult.status === 'skipped') return { ...layer, status: 'skipped', retryable: false };
        return {
          ...layer,
          status: 'cleared',
          ...(typeof clientResult.removed === 'number' ? { removed: clientResult.removed } : {}),
          retryable: false,
        };
      });
      const cleared = layers.filter((layer) => layer && layer.status === 'cleared').length;
      const failed = layers.filter((layer) => layer && layer.status === 'failed').length;
      const skipped = layers.filter((layer) => layer && layer.status === 'skipped').length;
      const kept = Array.isArray(serverReceipt.preserved) ? serverReceipt.preserved.length : 0;
      const retryable = layers.some((layer) => layer && layer.status === 'failed' && layer.retryable !== false);
      return {
        ...serverReceipt,
        ok: failed === 0,
        partial: failed > 0,
        layers,
        summary: { cleared, failed, skipped, kept },
        retryable,
      };
    }
    /** 从改写结果里抽出待确认项：标签 + 模板里给出的候选值 */
    function extractTodos(text) {
      const sourceText = String(text || '');
      const out = [];
      const seen = new Set();
      const re = /【待补充：([^】\]]*)(?:】|\])/g;
      let match;
      while ((match = re.exec(sourceText)) !== null) {
        const raw = match[0];
        if (seen.has(raw)) continue;
        seen.add(raw);
        const inner = String(match[1] || '').trim();
        let label = inner;
        let valuePart = inner;

        const colon = inner.match(/([^：:]+)[：:]\s*(.*)/);
        const paren = inner.match(/([^（(]+)[（(]([^）)]*)[）)]/);
        const comma = inner.match(/([^，,；;]+)[，,；;]\s*(.*)/);
        if (colon) {
          label = colon[1].trim();
          valuePart = colon[2].trim();
        } else if (paren) {
          label = paren[1].trim();
          valuePart = paren[2].trim();
        } else if (comma) {
          label = comma[1].trim();
          valuePart = comma[2].trim();
        }

        // 占位前紧邻的「存储方式：」比占位内部更会说明这一项是什么
        if (!colon && !paren && !comma) {
          const before = sourceText.slice(Math.max(0, match.index - 20), match.index);
          const context = before.match(/([^\n：:]{1,14})[：:]\s*$/u);
          if (context) label = context[1].trim().replace(/^[-*•·]\s*/u, '');
        }

        const optionsRaw = valuePart
          .replace(/^如\s*/u, '')
          .split(/[\/|]/)
          .map((item) => item.trim())
          .filter((item) => item.length > 0 && item.length <= 16);
        // 选项不能等于标签、不能是「其他」、不能把问题本身当答案
        const options = Array.from(
          new Set(
            optionsRaw.filter(
              (item) => item !== label && item !== '其他' && !/^(是否需要|是否|要不要|能不能|能否)/u.test(item),
            ),
          ),
        ).slice(0, 3);
        const boolean = options.length === 0 && /^(是否需要|是否|要不要|能不能|能否|需不需要)/u.test(label);
        out.push({
          raw,
          raws: [raw],
          label: label || '待补充',
          kind: boolean ? 'boolean' : options.length > 0 ? 'choice' : 'text',
          options: boolean ? ['是', '否'] : options,
          priority: 'blocking',
          allowOther: /其他/u.test(valuePart),
          default: undefined,
        });
      }
      return out;
    }


    /** 基线比较只抹平换行和首尾空白；任何实际文字改动仍然判过期 */
    function normalizeBasis(value) {
      return String(value || '').replace(/\r\n?/g, '\n').trim();
    }

    /**
     * 量出宿主标题栏高度。
     *
     * 抽屉从 top:0 铺满时，头部会压在标题栏上——那一层是 -webkit-app-region: drag，
     * 点击会被窗口拖动吃掉，按钮看着完整却点不动。所以抽屉必须从标题栏下方开始。
     */
    function measureTitlebar() {
      if (typeof document === 'undefined') return 0;
      const selectors = ['.titlebar', '[data-titlebar]', '[class*="titlebar"]', '[class*="TitleBar"]'];
      for (const selector of selectors) {
        const el = document.querySelector(selector);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (rect.top <= 1 && rect.height >= 20 && rect.height <= 80) return Math.round(rect.bottom);
      }
      // 找不到自绘标题栏时按 Windows 无边框窗口的常见高度兜底
      return 40;
    }

    function useNarrow() {
      const [narrow, setNarrow] = React.useState(() => typeof window !== 'undefined' && window.innerWidth <= NARROW);
      React.useEffect(() => {
        if (typeof window === 'undefined') return undefined;
        const onResize = () => setNarrow(window.innerWidth <= NARROW);
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
      }, []);
      return narrow;
    }

    /** E05：焦点/输入法纯辅助；任何宿主环境缺字段时安全退化为无操作。 */
    function safeActiveElement() {
      try {
        if (typeof document !== 'undefined' && document) return document.activeElement || null;
      } catch {
        // 宿主不提供 document 时安全跳过
      }
      return null;
    }

    function isDocumentBodyElement(el) {
      if (!el) return true;
      try {
        if (typeof document !== 'undefined' && document && (el === document.body || el === document.documentElement)) return true;
      } catch {
        // 忽略比较异常
      }
      return false;
    }

    function isVisibleFocusableElement(el) {
      if (!el || typeof el !== 'object' || typeof el.focus !== 'function') return false;
      if (el.isConnected === false) return false;
      if (el.disabled === true || el.hidden === true) return false;
      if (el.offsetParent === null) return false;
      try {
        if (typeof el.getAttribute === 'function') {
          if (el.getAttribute('disabled') !== null) return false;
          if (el.getAttribute('aria-hidden') === 'true') return false;
        }
      } catch {
        // 忽略属性读取异常
      }
      return true;
    }

    function focusElementSafely(el) {
      if (!el || typeof el.focus !== 'function') return false;
      try {
        el.focus();
        return true;
      } catch {
        return false;
      }
    }

    function isImeComposingEvent(event) {
      if (!event) return false;
      const native = event.nativeEvent;
      return Boolean(
        (native && native.isComposing === true) ||
          event.isComposing === true ||
          event.keyCode === 229 ||
          (native && native.keyCode === 229),
      );
    }

    function isNodeInsideElement(node, root) {
      if (!node || !root) return false;
      if (node === root) return true;
      try {
        if (typeof root.contains === 'function' && root.contains(node)) return true;
      } catch {
        // 忽略 contains 异常
      }
      let cur = node;
      let depth = 0;
      while (cur && depth < 60) {
        if (cur === root) return true;
        cur = cur.parent || null;
        depth += 1;
      }
      return false;
    }

    function createDock(ctx) {
      const t = ctx.locale.bind(NS);

      return function EnhancerDock(props) {
        // E04：稳定 selector 只返回原始值并保存原快照 ref，避免在 selector 内新建对象引发重渲染。
        const latestRawInputRef = React.useRef(null);
        const latestDraftRef = React.useRef('');
        const latestInputVersionTokenRef = React.useRef('');
        const latestInputSelectionTokenRef = React.useRef('unavailable');
        const captureInputDraft = React.useCallback((snapshot) => {
          latestRawInputRef.current = snapshot && typeof snapshot === 'object' ? snapshot : null;
          return selectClientInputDraft(snapshot);
        }, []);
        const draft = props.useInput(captureInputDraft);
        const inputVersionToken = props.useInput(selectClientInputVersionToken);
        const inputSelectionToken = props.useInput(selectClientInputSelectionToken);
        latestDraftRef.current = typeof draft === 'string' ? draft : '';
        latestInputVersionTokenRef.current = typeof inputVersionToken === 'string' ? inputVersionToken : '';
        latestInputSelectionTokenRef.current =
          typeof inputSelectionToken === 'string' ? inputSelectionToken : 'unavailable';
        const inputActions = props.inputActions;
        const narrow = useNarrow();

        const [open, setOpen] = React.useState(false);
        const [tab, setTab] = React.useState('notice');
        const [text, setText] = React.useState('');
        // 输出详略不再作为用户选项：所有生成统一按详细档请求
        const tier = OUTPUT_TIER;
        const [busy, setBusy] = React.useState(false);
        const [runtime, setRuntime] = React.useState(null);
        const [apiReady, setApiReady] = React.useState(true);
        const [mountRetrying, setMountRetrying] = React.useState(false);
        const [runtimeAt, setRuntimeAt] = React.useState(0);
        const [stateRefreshing, setStateRefreshing] = React.useState(false);
        const [notice, setNotice] = React.useState(null);
        const [full, setFull] = React.useState(null);
        // E5a（E06）：试点广告复盘模板，必须用户主动勾选；默认关闭，仅内存态，不读写 localStorage。
        const [adReviewEnabled, setAdReviewEnabled] = React.useState(false);
        // E5b（E07）：试点 Listing 事实核对，必须用户主动勾选；默认关闭，仅内存态，不读写 localStorage。
        const [listingFactEnabled, setListingFactEnabled] = React.useState(false);
        // E5c（E08）：试点买家回复边界（主动选择，默认关闭，仅内存态，不读写 localStorage）。
        const [buyerReplyEnabled, setBuyerReplyEnabled] = React.useState(false);
        const [error, setError] = React.useState('');
        const [errorDetailOpen, setErrorDetailOpen] = React.useState(false);
        const [noticeAt, setNoticeAt] = React.useState(0);
        const [rewriteAt, setRewriteAt] = React.useState(0);
        const [toast, setToast] = React.useState('');
        const [liveMessage, setLiveMessage] = React.useState('');
        const [undo, setUndo] = React.useState(null);
        const [writeGuard, setWriteGuard] = React.useState(null);
        const [writeBusy, setWriteBusy] = React.useState(false);
        const undoRef = React.useRef(null);
        const writeGuardRef = React.useRef(null);
        const writeLockRef = React.useRef(false);
        const revertLockRef = React.useRef(false);
        const inputBaselinesRef = React.useRef(new Map());
        const writeCancelRef = React.useRef(null);
        const writeConfirmRef = React.useRef(null);
        const undoButtonRef = React.useRef(null);
        const dockMainRef = React.useRef(null);
        const drawerRef = React.useRef(null);
        const preOpenFocusRef = React.useRef(null);
        const lastInternalFocusRef = React.useRef(null);
        const writeGuardTriggerRef = React.useRef(null);
        const leaveTriggerRef = React.useRef(null);
        const restoreTriggerRef = React.useRef(null);
        const pendingFocusIntentRef = React.useRef('');
        const openRef = React.useRef(false);
        const lastLiveRef = React.useRef({ key: '', message: '' });
        const writeGuardFocusLastRef = React.useRef('');
        const writeGuardFocusRedirectRef = React.useRef(false);
        const composingRef = React.useRef(false);
        const compositionJustEndedRef = React.useRef(false);
        const compositionEndTimerRef = React.useRef(null);
        const resultDetailReturnIdRef = React.useRef('');
        undoRef.current = undo;
        writeGuardRef.current = writeGuard;
        const [stale, setStale] = React.useState(false);
        const [rewriteStale, setRewriteStale] = React.useState(false);
        const [tag, setTag] = React.useState('all');
        const [query, setQuery] = React.useState('');
        const [history, setHistory] = React.useState([]);
        const [results, setResults] = React.useState([]);
        const [resultsLoading, setResultsLoading] = React.useState(false);
        const [resultsError, setResultsError] = React.useState('');
        const [resultQuery, setResultQuery] = React.useState({ q: '', stage: 'all', applied: 'all' });
        const [resultCounts, setResultCounts] = React.useState({ matched: 0, total: 0 });
        const resultQueryRef = React.useRef({ q: '', stage: 'all', applied: 'all' });
        const resultSearchTimer = React.useRef(null);
        const [resultDetail, setResultDetail] = React.useState(null);
        const [resultDetailLoading, setResultDetailLoading] = React.useState(false);
        const [resultDetailView, setResultDetailView] = React.useState('sections');
        const [clearResultsArmed, setClearResultsArmed] = React.useState(false);
        const [clearingResults, setClearingResults] = React.useState(false);
        // C08：清除全部插件文本（确认框 / 范围预览 / 逐层回执 / 失败重试）
        const [cleanupArmed, setCleanupArmed] = React.useState(false);
        const [cleanupBusy, setCleanupBusy] = React.useState(false);
        const [cleanupPreview, setCleanupPreview] = React.useState(null);
        const [cleanupPreviewError, setCleanupPreviewError] = React.useState(false);
        const [cleanupReceipt, setCleanupReceipt] = React.useState(null);
        const [cleanupError, setCleanupError] = React.useState('');
        // 视图状态收敛成一个 overlay，避免三个布尔互相排斥靠手写
        const [overlay, setOverlay] = React.useState(null);
        const [menuOpen, setMenuOpen] = React.useState(false);
        const [confirmingId, setConfirmingId] = React.useState(null);
        const [applied, setApplied] = React.useState(false);
        const [fbDone, setFbDone] = React.useState(false);
        // E6a/A-94：纠错反馈原因多选、显式分享原文 opt-in 与本项目场景偏好提示
        const [fbDownOpen, setFbDownOpen] = React.useState(false);
        const [fbReasons, setFbReasons] = React.useState([]);
        const [fbShareOriginal, setFbShareOriginal] = React.useState(false);
        const [fbSubmitting, setFbSubmitting] = React.useState(false);
        const [scenarioPrefSaved, setScenarioPrefSaved] = React.useState('');
        const dockRef = React.useRef(null);
        const menuBtnRef = React.useRef(null);
        const hintShown = React.useRef(false);
        // 第二段固定走扩写引擎，不再让用户切换本地/模型策略
        const [source, setSource] = React.useState('deep');
        const [rewriting, setRewriting] = React.useState(false);
        const [rewriteCancel, setRewriteCancel] = React.useState(null);
        const [rewrite, setRewrite] = React.useState(null);
        const [rewriteError, setRewriteError] = React.useState('');
        const [profiles, setProfiles] = React.useState([]);
        const [activeProfileId, setActiveProfileId] = React.useState(null);
        const [editing, setEditing] = React.useState(null);
        const [providerError, setProviderError] = React.useState('');
        const [providerChecks, setProviderChecks] = React.useState({});
        const [providerHealth, setProviderHealth] = React.useState([]);
        const [globalFallback, setGlobalFallback] = React.useState({ enabled: false, order: [] });
        const [fallbackConfirmOpen, setFallbackConfirmOpen] = React.useState(false);
        const [poolSaving, setPoolSaving] = React.useState(false);
        const [poolTest, setPoolTest] = React.useState(null);
        const [poolTesting, setPoolTesting] = React.useState(false);
        const [poolDetailOpen, setPoolDetailOpen] = React.useState(false);
        const [fallbackDetailOpen, setFallbackDetailOpen] = React.useState(false);
        const [fallbackSwitching, setFallbackSwitching] = React.useState('');
        const [fallbackSwitchError, setFallbackSwitchError] = React.useState('');
        const [clearActiveArmed, setClearActiveArmed] = React.useState(false);
        const [testingId, setTestingId] = React.useState('');
        const [quickKey, setQuickKey] = React.useState('');
        const [quickBusy, setQuickBusy] = React.useState(false);
        const [quickError, setQuickError] = React.useState('');
        const [quickOpen, setQuickOpen] = React.useState(false);
        const [autoConfirmOpen, setAutoConfirmOpen] = React.useState(false);
        // 0.22：模型列表只服务当前编辑中的配置，切换配置/地址后立即清空
        const [modelOptions, setModelOptions] = React.useState([]);
        const [chatModelIds, setChatModelIds] = React.useState([]);
        const [modelListOpen, setModelListOpen] = React.useState(false);
        const [modelLoading, setModelLoading] = React.useState(false);
        const [modelListError, setModelListError] = React.useState('');
        const [modelRecommended, setModelRecommended] = React.useState('');
        const [modelListCount, setModelListCount] = React.useState(null);
        const modelRequestRef = React.useRef(0);
        const modelAbortRef = React.useRef(null);
        const editingModelKey = editing ? `${editing.id || 'draft'}\n${editing.baseURL}` : '';
        React.useEffect(() => {
          modelRequestRef.current += 1;
          if (modelAbortRef.current) {
            modelAbortRef.current.abort();
            modelAbortRef.current = null;
          }
          setModelOptions([]);
          setChatModelIds([]);
          setModelListOpen(false);
          setModelLoading(false);
          setModelListError('');
          setModelRecommended('');
          setModelListCount(null);
          setPoolTest(null);
          setPoolTesting(false);
          setProviderChecks((prev) => {
            if (!prev.draft) return prev;
            const next = { ...prev };
            delete next.draft;
            return next;
          });
        }, [editingModelKey]);
        const [rewriteStartedAt, setRewriteStartedAt] = React.useState(0);
        const [elapsed, setElapsed] = React.useState(0);
        const [rewriteText, setRewriteText] = React.useState('');
        // 0.32：流式增量只存在于当前请求；done 后用 payload 覆盖，取消后由 streamCancel 持有残稿
        const [streamText, setStreamText] = React.useState('');
        const [streamPhase, setStreamPhase] = React.useState('');
        // 0.34：限流退避的本地倒计时；只存起点，秒数由 elapsed 的 200ms 心跳推
        const [streamRetry, setStreamRetry] = React.useState(null);
        const [streamCancel, setStreamCancel] = React.useState(null);
        // C06：窗口关闭时用 keepalive 通知 host 清理本会话的快照/预览/历史/去重
        React.useEffect(() => {
          if (typeof window === 'undefined') return undefined;
          const closeWindowSession = () => {
            try {
              // C07：pagehide/beforeunload 同时释放本窗口 trace 登记与临时版本；只清内存，不写 localStorage
              windowTraceRef.current = false;
              WINDOW_TRACE.enabled = false;
              try {
                if (abortRef.current) abortRef.current.abort();
              } catch {
                // 卸载阶段忽略中止失败
              }
              try {
                setVersions([]);
              } catch {
                // 卸载阶段忽略 React 状态更新
              }
              try {
                constraintLedgerMemoryRef.current.clear();
                activeConstraintLedgerRef.current = null;
                setPendingConflict(null);
              } catch {
                // 卸载阶段忽略内存清理异常
              }
              const traceBody = { sessionId: WINDOW_SESSION_ID, trace: false };
              if (hostSessionIdRef.current) traceBody.hostSessionId = hostSessionIdRef.current;
              fetch(`${API}/session/trace`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(traceBody),
                keepalive: true,
              }).catch(() => {});
              fetch(`${API}/session/close`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionId: WINDOW_SESSION_ID }),
                keepalive: true,
              }).catch(() => {});
            } catch {
              // 页面卸载阶段忽略网络失败
            }
          };
          const onPageHide = () => closeWindowSession();
          window.addEventListener('pagehide', onPageHide);
          window.addEventListener('beforeunload', onPageHide);
          return () => {
            window.removeEventListener('pagehide', onPageHide);
            window.removeEventListener('beforeunload', onPageHide);
          };
        }, []);
        const [rewriteDraft, setRewriteDraft] = React.useState('');
        const [editingRewrite, setEditingRewrite] = React.useState(false);
        // 0.19：编辑保存是独立状态，不能和 rewriteDirty（未保存）混用
        const [edited, setEdited] = React.useState(false);
        const [restoredAt, setRestoredAt] = React.useState(0);
        // 'version' = localStorage 本次会话版本；'result' = results.jsonl 落盘结果
        const [restoredKind, setRestoredKind] = React.useState('');
        // 离开确认与历史恢复确认共用底部确认条，但来源分开记录
        const [leaveGuard, setLeaveGuard] = React.useState(null);
        const [restoreCandidate, setRestoreCandidate] = React.useState(null);
        // 恢复版本的一次性快照：只覆盖“最近一次恢复”，下次恢复会替换
        const [versionUndo, setVersionUndo] = React.useState(null);
        const [toastAction, setToastAction] = React.useState(null);
        const [showOriginal, setShowOriginal] = React.useState(false);
        const [rawOpen, setRawOpen] = React.useState(false);
        const [versions, setVersions] = React.useState([]);
        // C07/C09：项目作用域、持久化开关、窗口 trace（仅内存）与首次使用留存说明标记
        const projectIdRef = React.useRef('');
        const persistenceAllowedRef = React.useRef(true);
        const windowTraceRef = React.useRef(false);
        const hostSessionIdRef = React.useRef(null);
        const traceRebindInFlightRef = React.useRef(null);
        const [traceOn, setTraceOn] = React.useState(false);
        const [traceHostBound, setTraceHostBound] = React.useState(false);
        const [retentionInfo, setRetentionInfo] = React.useState(null);
        const [retentionSeen, setRetentionSeen] = React.useState(() => {
          try {
            return window.localStorage.getItem(RETENTION_NOTICE_KEY) === '1';
          } catch {
            return false;
          }
        });
        const [refineDraft, setRefineDraft] = React.useState('');
        const [refineSource, setRefineSource] = React.useState('');
        const [reviewOpen, setReviewOpen] = React.useState(false);
        const [showAllDefaults, setShowAllDefaults] = React.useState(false);
        const [answerDrafts, setAnswerDrafts] = React.useState({});
        const [otherFor, setOtherFor] = React.useState('');
        const [focusQuestion, setFocusQuestion] = React.useState('');
        const abortRef = React.useRef(null);
        const cancelRequestedRef = React.useRef(false);
        const streamTextRef = React.useRef('');
        // D05：当前草稿版本 id 与活跃请求三元组（sessionId/requestId/draftVersionId）
        const draftVersionRef = React.useRef('');
        const activeRewriteRequestRef = React.useRef(null);
        const activeDraftTextRef = React.useRef('');
        // D04：独立内存约束台账表（按版本唯一键关联）与当前活跃台账/待确认冲突；绝不挂到 versions 对象或 localStorage。
        const constraintLedgerMemoryRef = React.useRef(new Map());
        const activeConstraintLedgerRef = React.useRef(null);
        const [constraintLedgerState, setConstraintLedgerState] = React.useState(null);
        const [pendingConflict, setPendingConflict] = React.useState(null);
        // 用户手动上滚后不再自动跟随底部；滚回底部即恢复
        const streamFollowRef = React.useRef(true);
        const [width, setWidth] = React.useState(() => {
          try {
            const saved = Number(window.localStorage.getItem('pe.drawerWidth'));
            return Number.isFinite(saved) && saved >= MIN_W && saved <= MAX_W ? saved : DEFAULT_W;
          } catch {
            return DEFAULT_W;
          }
        });
        const [dragging, setDragging] = React.useState(false);
        const [sourceResizing, setSourceResizing] = React.useState(false);
        const [sourceHeight, setSourceHeight] = React.useState(() => {
          try {
            return clampSourceHeight(window.localStorage.getItem('pe.sourceHeight'));
          } catch {
            return SOURCE_DEFAULT_H;
          }
        });
        const [sourceFoldOpen, setSourceFoldOpen] = React.useState(false);
        const [keyReqExpanded, setKeyReqExpanded] = React.useState(null);
        const keyReqJumpRef = React.useRef(null);
        const [taskBookView, setTaskBookView] = React.useState('');
        const [taskBookViewKey, setTaskBookViewKey] = React.useState('');
        const [meaningfulDiffView, setMeaningfulDiffView] = React.useState('');
        const [meaningfulDiffViewKey, setMeaningfulDiffViewKey] = React.useState('');
        const [topOffset, setTopOffset] = React.useState(40);

        const toastTimer = React.useRef(null);
        const versionUndoTimer = React.useRef(null);
        const bodyRef = React.useRef(null);
        // 第一段的合法基线同时接受原文和组合文本：组合文本回填不算“原文被改坏”
        const noticeBasisRef = React.useRef({ source: '', composed: '' });
        const rewriteBaseRef = React.useRef('');
        const widthRef = React.useRef(width);
        const dragRef = React.useRef(null);
        const gripCleanup = React.useRef(null);
        const widthTimer = React.useRef(null);
        const sourceHeightRef = React.useRef(sourceHeight);
        const sourceAutoFoldRef = React.useRef(true);
        const sourceFoldRestoreRef = React.useRef(null);
        const autoScrolledRewriteRef = React.useRef('');
        const sourceDragRef = React.useRef(null);
        const hasStageResult = Boolean(notice || rewrite || full);
        const sourceResizeCleanup = React.useRef(null);

        // C01/C04/C05：/state.policy 是只读策略快照；旧宿主没有该字段时按可生成处理。
        const policy = runtime && runtime.policy && typeof runtime.policy === 'object' ? runtime.policy : null;
        const policyAllowed = !policy || policy.allowed !== false;
        const policyReasonLabel = (reason) => {
          const key = `policyReason_${reason || 'default'}`;
          const translated = t(key);
          return translated && translated !== key ? translated : t('policyReason_default');
        };
        const policyChannelSummary = () => {
          if (!policy || !policy.channels) return t('policyLocalOnly');
          const channels = policy.channels;
          if (!policy.allowed || (!channels.hostModel && !channels.ownKey)) return t('policyLocalOnly');
          const parts = [];
          if (channels.localTemplate) parts.push(t('policyLocalOnly'));
          if (channels.hostModel) parts.push(t('policyHostModel'));
          if (channels.ownKey) {
            if (channels.profiles === 'all') parts.push(t('policyOwnKeyAll'));
            else if (Array.isArray(channels.profiles) && channels.profiles.length > 0) {
              parts.push(t('policyOwnKeyProfiles').replace('{list}', channels.profiles.join(', ')));
            }
            if (channels.direct) parts.push(t('policyDirect'));
          }
          return parts.join(' + ');
        };
        const policyDenyMessage = (reason) =>
          `${t('policyBannerDenied').split(' · ')[0].replace('{reason}', policyReasonLabel(reason))}`;
        const policyDeniedForResponse = (value) => {
          if (!value) return t('policyReason_default');
          if (value.error === 'channel_not_allowed') return t('policyNotAllowedReason');
          if (value.error === 'provider_not_allowed') return t('policyProviderNotAllowedReason');
          if (value.error === 'access_denied') return policyReasonLabel(value.reason);
          return (value && value.error) || t('failed');
        };

        widthRef.current = width;
        sourceHeightRef.current = sourceHeight;
        activeDraftTextRef.current =
          typeof rewriteText === 'string' && rewriteText.length > 0
            ? rewriteText
            : rewrite && typeof rewrite.text === 'string'
              ? rewrite.text
              : text;

        /** D05：best-effort 公告新草稿版本；不等 ACK、失败不回滚本地，也不写 localStorage。 */
        const announceDraftVersion = (draftVersionId, draftHash) => {
          try {
            fetch(`${API}/draft/version`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(makeDraftVersionAnnouncement(draftVersionId, draftHash)),
              keepalive: true,
            }).catch(() => {});
          } catch {
            // 公告失败不回滚本地版本：服务端进站还会按更高版本提升
          }
        };

        /** D05：手改/恢复/取消/切会话时立即废弃在途请求并提升本地草稿版本序号。 */
        const invalidateRewriteForDraftChange = (nextText) => {
          const controller = abortRef.current;
          abortRef.current = null;
          if (controller) {
            try {
              controller.abort();
            } catch {
              // 已结束的请求忽略
            }
          }
          activeRewriteRequestRef.current = null;
          const draftVersionId = nextDraftVersionId();
          draftVersionRef.current = draftVersionId;
          const draftHash = clientContentHash(typeof nextText === 'string' ? nextText : '');
          announceDraftVersion(draftVersionId, draftHash);
          return { draftVersionId, draftHash };
        };

        /** C3-fix-1 D1：trace 开启期间宿主 session 变化时单飞重绑；失败保持 trace 开启但不宣称已绑定。 */
        const runTraceRebind = React.useCallback((observedHost) => {
          const host = typeof observedHost === 'string' ? observedHost.trim() : '';
          if (!host) return Promise.resolve(null);
          if (traceRebindInFlightRef.current) return traceRebindInFlightRef.current;
          const pending = fetch(`${API}/session/trace`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              sessionId: WINDOW_SESSION_ID,
              trace: true,
              hostSessionId: host,
            }),
          })
            .then(async (response) => {
              const payload = await response.json().catch(() => null);
              const outcome = traceRebindOutcome(host, response.ok === true, payload);
              if (!outcome.accepted) {
                setTraceHostBound(false);
                setRewriteError(t(outcome.errorKey || 'traceToggleFailed'));
                return null;
              }
              const boundHost = outcome.hostSessionId || host;
              hostSessionIdRef.current = boundHost;
              setTraceHostBound(true);
              setRewriteError((prev) =>
                prev === t('traceToggleFailed') || prev === t('traceHostUnbound') ? '' : prev,
              );
              // 按重绑返回的 state 刷新界面 trace 状态，不重新请求 /state 形成循环
              const returnedState =
                payload && payload.state && typeof payload.state === 'object' ? payload.state : null;
              setRuntime((prev) => {
                if (!prev || typeof prev !== 'object') return prev;
                return {
                  ...prev,
                  hostSessionId: boundHost,
                  trace: {
                    ...(prev.trace && typeof prev.trace === 'object' ? prev.trace : {}),
                    ...(returnedState || {}),
                    enabled: true,
                    hostBound: true,
                    hostSessionId: boundHost,
                    hostStale: false,
                    windowSessionId: WINDOW_SESSION_ID,
                  },
                };
              });
              return payload;
            })
            .catch(() => {
              setTraceHostBound(false);
              setRewriteError(t('traceToggleFailed'));
              return null;
            })
            .finally(() => {
              traceRebindInFlightRef.current = null;
            });
          traceRebindInFlightRef.current = pending;
          return pending;
        }, [t]);

        const loadState = React.useCallback((titlebar) => {
          const suffix = typeof titlebar === 'number' ? `&titlebar=${titlebar}` : '';
          const projectParam = projectIdRef.current ? `&projectId=${encodeURIComponent(projectIdRef.current)}` : '';
          return fetch(`${API}/state?source=client&sessionId=${encodeURIComponent(WINDOW_SESSION_ID)}${projectParam}${suffix}`, { headers: { accept: 'application/json' } })
            .then((response) => {
              if (!response.ok) {
                // 只有「路由不存在」才代表挂载失败；网络抖动仍走既有错误态
                if (response.status === 404) setApiReady(false);
                throw new Error(`state_http_${response.status}`);
              }
              return response.json();
            })
            .then((value) => {
              if (value && value.ok) {
                const nextProject = typeof value.projectId === 'string' ? value.projectId.trim() : '';
                const prevProject = projectIdRef.current;
                const persistenceEnabled = value.persistenceEnabled !== false;
                persistenceAllowedRef.current = persistenceEnabled;
                const traceState = value.trace && typeof value.trace === 'object' ? value.trace : null;
                const traceEnabled = Boolean(traceState && traceState.enabled);
                const rebindPlan = traceRebindPlan(value);
                const observedHost =
                  typeof value.hostSessionId === 'string' && value.hostSessionId.trim() ? value.hostSessionId.trim() : '';
                const prevHostSession = hostSessionIdRef.current;
                const projectSwitched = nextProject.length > 0 && nextProject !== prevProject && prevProject.length > 0;
                const hostSessionSwitched = Boolean(
                  prevHostSession && observedHost && observedHost !== prevHostSession,
                );
                windowTraceRef.current = traceEnabled;
                WINDOW_TRACE.enabled = traceEnabled;
                setTraceOn(traceEnabled);
                setTraceHostBound(Boolean(traceState && traceState.hostBound) && !rebindPlan.needed);
                hostSessionIdRef.current = observedHost || null;
                if (projectSwitched || hostSessionSwitched) {
                  // E5a（E06）：切换项目/会话重置模板主动选择态（默认关闭）。
                  setAdReviewEnabled(false);
                  // D05：切换项目/会话时立即废弃在途请求并提升草稿版本序号（旧会话响应不得落到新会话）。
                  invalidateRewriteForDraftChange(activeDraftTextRef.current);
                  setListingFactEnabled(false);
                  setBuyerReplyEnabled(false);
                  setScenarioPrefSaved('');
                  // D04：切换项目/会话清空独立内存约束台账（不推断、不补造）
                  constraintLedgerMemoryRef.current.clear();
                  activeConstraintLedgerRef.current = null;
                  setConstraintLedgerState(null);
                  setPendingConflict(null);
                }
                if (nextProject.length > 0 && nextProject !== prevProject) {
                  projectIdRef.current = nextProject;
                  setVersions(
                    traceEnabled || !persistenceEnabled
                      ? []
                      : readRewriteVersions(nextProject, traceEnabled, persistenceEnabled),
                  );
                  const restoredPref = readProjectScenarioPreference(nextProject, traceEnabled, persistenceEnabled);
                  setAdReviewEnabled(Boolean(restoredPref && restoredPref.template === 'ad_review'));
                  setListingFactEnabled(Boolean(restoredPref && restoredPref.template === 'listing_fact_check'));
                  setBuyerReplyEnabled(Boolean(restoredPref && restoredPref.template === 'buyer_reply_boundary'));
                  setScenarioPrefSaved(restoredPref ? 'saved' : '');
                } else if (traceEnabled || !persistenceEnabled) {
                  setVersions([]);
                }
                setRuntime(value);
                setRuntimeAt(Date.now());
                setApiReady(true);
                if (rebindPlan.needed) {
                  setTraceHostBound(false);
                  return runTraceRebind(rebindPlan.observedHost).then(() => value);
                }
              }
              return value;
            })
            .catch(() => {
              // 保持上一次挂载状态；真正 404 已在上面标成 down
            });
        }, [runTraceRebind]);

        /** 手动重挂只尝试一次；失败后保持「接口未就绪」，不弹错误堆栈。 */
        const retryMount = React.useCallback(() => {
          if (mountRetrying) return;
          setMountRetrying(true);
          fetch(`${API}/mount-retry`, { method: 'POST', headers: { accept: 'application/json' } })
            .catch(() => {})
            .finally(() => {
              setMountRetrying(false);
              void loadState();
            });
        }, [loadState, mountRetrying]);

        const refreshState = React.useCallback(() => {
          setStateRefreshing(true);
          return loadState().finally(() => setStateRefreshing(false));
        }, [loadState]);

        const loadHistory = React.useCallback(() => {
          // C07：trace 或关闭持久化时不读历史（不复用旧内容）
          if (windowTraceRef.current || persistenceAllowedRef.current === false) {
            setHistory([]);
            return Promise.resolve();
          }
          const projectParam = projectIdRef.current ? `&projectId=${encodeURIComponent(projectIdRef.current)}` : '';
          return fetch(`${API}/history?sessionId=${encodeURIComponent(WINDOW_SESSION_ID)}${projectParam}`, { headers: { accept: 'application/json' } })
            .then((response) => response.json())
            .then((value) => {
              if (windowTraceRef.current) return;
              if (value && value.ok) setHistory(Array.isArray(value.items) ? value.items : []);
            })
            .catch(() => {});
        }, []);

        /** 记录页的持久结果：与内存 /history 分开请求，互不覆盖。 */
        const loadResults = React.useCallback((query) => {
          const current = query || resultQueryRef.current;
          // C07：trace 或关闭持久化时不读记录（不复用旧结果）
          if (windowTraceRef.current || persistenceAllowedRef.current === false) {
            setResults([]);
            setResultCounts({ matched: 0, total: 0 });
            setResultsLoading(false);
            return Promise.resolve();
          }
          const projectId = projectIdRef.current;
          // C3-fix-1 D3：projectId 缺失时 fail-closed，不发送无项目作用域的 /results 请求
          if (!projectId) {
            setResults([]);
            setResultCounts({ matched: 0, total: 0 });
            setResultsLoading(false);
            return Promise.resolve();
          }
          const params = new URLSearchParams();
          params.set('limit', '20');
          params.set('projectId', projectId);
          params.set('viewerSessionId', WINDOW_SESSION_ID);
          const keyword = String(current.q || '').trim();
          if (keyword.length >= 2) params.set('q', keyword);
          if (current.stage && current.stage !== 'all') params.set('stage', current.stage);
          if (current.applied === 'yes') params.set('applied', 'true');
          if (current.applied === 'no') params.set('applied', 'false');
          if (current.since) params.set('since', String(current.since));
          setResultsLoading(true);
          setResultsError('');
          return fetch(`${API}/results?${params.toString()}`, { headers: { accept: 'application/json' } })
            .then((response) => response.json())
            .then((value) => {
              if (windowTraceRef.current) return;
              if (value && value.ok) {
                const items = Array.isArray(value.items) ? value.items : [];
                setResults(items);
                setResultCounts({
                  matched: typeof value.matched === 'number' ? value.matched : items.length,
                  total: typeof value.total === 'number' ? value.total : items.length,
                });
              } else {
                setResultsError(t('resultsLoadFailed'));
              }
            })
            .catch(() => setResultsError(t('resultsLoadFailed')))
            .finally(() => setResultsLoading(false));
        }, [t]);

        // 搜索防抖 250ms；阶段与状态切换立即生效
        const resultFilterActive =
          resultQuery.q.trim().length > 0 || resultQuery.stage !== 'all' || resultQuery.applied !== 'all';

        function applyResultQuery(next, immediate) {
          resultQueryRef.current = next;
          setResultQuery(next);
          if (resultSearchTimer.current) clearTimeout(resultSearchTimer.current);
          if (immediate) {
            loadResults(next);
            return;
          }
          resultSearchTimer.current = setTimeout(() => loadResults(next), 250);
        }

        function clearResultFilters() {
          applyResultQuery({ q: '', stage: 'all', applied: 'all' }, true);
        }

        function resultDayLabel(value) {
          const date = new Date(value);
          if (Number.isNaN(date.getTime())) return t('resultsDayEarlier');
          const now = new Date();
          const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
          const time = date.getTime();
          if (time >= todayStart) return t('resultsDayToday');
          if (time >= todayStart - 86400000) return t('resultsDayYesterday');
          return t('resultsDayEarlier');
        }

        React.useEffect(
          () => () => {
            if (resultSearchTimer.current) clearTimeout(resultSearchTimer.current);
          },
          [],
        );

        React.useEffect(() => {
          // 挂载即测量并回报：重启后无需打开面板也能确认标题栏高度
          const measured = measureTitlebar();
          setTopOffset(measured);
          loadState(measured);
        }, [loadState]);

        React.useEffect(() => {
          if (!open) return undefined;
          const measured = measureTitlebar();
          setTopOffset(measured);
          // 把测量值报给宿主诊断文件：确认抽屉真的从标题栏下方开始
          loadState(measured);
          const timer = setTimeout(() => {
            if (bodyRef.current) bodyRef.current.focus();
          }, 40);
          // C3-fix-1 D1：面板打开期间轻量轮询 /state，及时感知 hostSessionId 变化并触发单飞重绑
          const traceWatch = setInterval(() => {
            if (windowTraceRef.current) void loadState();
          }, 5000);
          return () => {
            clearTimeout(timer);
            clearInterval(traceWatch);
          };
        }, [open, tab, overlay, loadState]);

        // C07：首次使用显示留存层清单与清除方式；仅写非正文布尔标记 pe.retentionNoticeSeen
        React.useEffect(() => {
          if (!open || retentionSeen) return undefined;
          let cancelled = false;
          fetch(`${API}/retention`, { headers: { accept: 'application/json' } })
            .then((response) => response.json())
            .then((value) => {
              if (!cancelled && value && value.ok) setRetentionInfo(value);
            })
            .catch(() => {});
          return () => {
            cancelled = true;
          };
        }, [open, retentionSeen]);

        React.useEffect(
          () => () => {
            if (toastTimer.current) clearTimeout(toastTimer.current);
            if (versionUndoTimer.current) clearTimeout(versionUndoTimer.current);
            if (compositionEndTimerRef.current) clearTimeout(compositionEndTimerRef.current);
            if (gripCleanup.current) gripCleanup.current();
            if (sourceResizeCleanup.current) sourceResizeCleanup.current();
          },
          [],
        );

        React.useEffect(() => {
          if (!menuOpen) return undefined;
          const close = () => setMenuOpen(false);
          document.addEventListener('click', close);
          return () => document.removeEventListener('click', close);
        }, [menuOpen]);

        // 结果页降级时要判断“哪个 key 可用”，所以组件挂载就拉一次配置；
        // 不打开配置页也拿得到候选，但不自动切换，只在用户点按钮后生效。
        React.useEffect(() => {
          loadProfiles();
        }, []);

        // 生成结果后收为一行摘要；手动拖高过的原文不再自动折叠
        React.useEffect(() => {
          if (hasStageResult && sourceAutoFoldRef.current) {
            setSourceFoldOpen(false);
          }
        }, [hasStageResult, notice, rewrite, full]);

        // 结果生成后把第一段正文滚进首屏 30% 以内；同一份结果只自动滚动一次
        React.useLayoutEffect(() => {
          if (!rewrite || !rewrite.text) {
            autoScrolledRewriteRef.current = '';
            return undefined;
          }
          const key = rewrite.text.slice(0, 48);
          if (autoScrolledRewriteRef.current === key) return undefined;
          const timer = setTimeout(() => {
            const body = bodyRef.current;
            if (!body) return;
            const head = body.querySelector('.pe-result .pe-rich-h');
            if (!head) return;
            const viewport = window.innerHeight || body.clientHeight;
            const target = head.getBoundingClientRect().top + body.scrollTop - viewport * 0.27;
            const cardHead = body.querySelector('.pe-result .pe-card-title');
            // 不让自动滚动把卡头裁掉：卡头至少留 8px 在可视区
            const headCap = cardHead
              ? cardHead.getBoundingClientRect().top + body.scrollTop - body.getBoundingClientRect().top - 8
              : Number.POSITIVE_INFINITY;
            const next = Math.min(target, headCap);
            body.scrollTop = Math.max(0, Math.min(next, body.scrollHeight - body.clientHeight));
            autoScrolledRewriteRef.current = key;
          }, 100);
          return () => clearTimeout(timer);
        }, [rewrite, sourceFoldOpen]);

        // 0.32 流式：增量期间锚定底部；用户手动上滚后不再拉回，滚回底部自动恢复
        React.useLayoutEffect(() => {
          if (!rewriting || streamText.length === 0) return;
          const body = bodyRef.current;
          if (!body || !streamFollowRef.current) return;
          body.scrollTop = body.scrollHeight;
        }, [streamText, rewriting]);

        // 第一段失败：把错误条带进视口，但只滚到刚好露出它，避免把触发按钮顶出去
        React.useEffect(() => {
          const message = error || (tab === 'full' ? rewriteError : '');
          if (!message || tab !== 'notice') return undefined;
          const timer = setTimeout(() => {
            const body = bodyRef.current;
            const bar = body && body.querySelector('.pe-errorbar');
            if (!body || !bar) return;
            const bodyRect = body.getBoundingClientRect();
            const barRect = bar.getBoundingClientRect();
            let next = body.scrollTop;
            if (barRect.top < bodyRect.top + 8) {
              next += barRect.top - bodyRect.top - 8;
            } else if (barRect.bottom > bodyRect.bottom - 8) {
              next += barRect.bottom - bodyRect.bottom + 8;
            }
            body.scrollTop = Math.max(0, Math.min(next, body.scrollHeight - body.clientHeight));
          }, 60);
          return () => clearTimeout(timer);
        }, [error, rewriteError, tab]);

        // 折叠/展开保持阅读位置，避免正文因高度变化突然跳动
        React.useLayoutEffect(() => {
          const top = sourceFoldRestoreRef.current;
          if (top === null) return;
          sourceFoldRestoreRef.current = null;
          if (bodyRef.current) bodyRef.current.scrollTop = top;
        }, [sourceFoldOpen]);

        // 长请求要有可感知的进度：每 200ms 刷一次秒数，超过 3 秒才给取消
        React.useEffect(() => {
          if (!rewriting || rewriteStartedAt === 0) return undefined;
          const timer = setInterval(() => setElapsed(Date.now() - rewriteStartedAt), 200);
          return () => clearInterval(timer);
        }, [rewriting, rewriteStartedAt]);

        // 取消提示只停留 3 秒；不是错误态，不参与重试/错误条。
        React.useEffect(() => {
          if (!rewriteCancel) return undefined;
          const timer = setTimeout(() => setRewriteCancel(null), 3000);
          return () => clearTimeout(timer);
        }, [rewriteCancel]);

        // E04：full 结果成为当前可写回候选时记录输入基线；无 full 时不动作。
        React.useEffect(() => {
          if (!full) return;
          recordInputBaseline('full', typeof full.id === 'string' ? full.id : '');
        }, [full]);

        // E04/E05：写回确认层打开/刷新时默认聚焦取消按钮（Esc 取消、Tab 不劫持、Enter 不自动确认）。
        React.useEffect(() => {
          if (!writeGuard) return;
          const el = writeCancelRef.current;
          if (el && typeof el.focus === 'function') {
            try {
              el.focus();
            } catch {
              // 测试环境无布局实现时忽略
            }
          }
          writeGuardFocusLastRef.current = 'cancel';
          rememberInternalFocus(el);
        }, [writeGuard]);

        function clearVersionUndo() {
          if (versionUndoTimer.current) {
            clearTimeout(versionUndoTimer.current);
            versionUndoTimer.current = null;
          }
          setToastAction(null);
          setVersionUndo(null);
        }

        function flash(message) {
          clearVersionUndo();
          setToast(message);
          if (toastTimer.current) clearTimeout(toastTimer.current);
          toastTimer.current = setTimeout(() => setToast(''), 1800);
        }

        // 历史恢复的“撤销”只在这次 toast 生命周期内有效；下一次恢复会替换快照
        function flashVersionUndo(message) {
          if (versionUndoTimer.current) clearTimeout(versionUndoTimer.current);
          setToast(message);
          setToastAction('version-undo');
          if (toastTimer.current) clearTimeout(toastTimer.current);
          versionUndoTimer.current = setTimeout(() => {
            setToast('');
            setToastAction(null);
            setVersionUndo(null);
          }, 5000);
        }

        /** E05：仅播报离散状态；相同 key+文案不因父级重渲染重复触发。 */
        function announceLive(key, message) {
          if (typeof message !== 'string' || message.length === 0) return;
          const last = lastLiveRef.current;
          if (last && last.key === key && last.message === message) return;
          lastLiveRef.current = { key: key || message, message };
          setLiveMessage(message);
        }

        function rememberInternalFocus(node) {
          if (!node || isDocumentBodyElement(node)) return;
          if (node && typeof node === 'object') lastInternalFocusRef.current = node;
        }

        function captureTriggerTarget() {
          const active = safeActiveElement();
          if (active && !isDocumentBodyElement(active)) return active;
          return lastInternalFocusRef.current || null;
        }

        function findDockMainTrigger() {
          if (dockMainRef.current && typeof dockMainRef.current.focus === 'function') return dockMainRef.current;
          try {
            if (dockRef.current && typeof dockRef.current.querySelector === 'function') {
              const found = dockRef.current.querySelector('.pe-dock-main');
              if (found) return found;
            }
            if (typeof document !== 'undefined' && document && typeof document.querySelector === 'function') {
              return document.querySelector('.pe-dock-main') || null;
            }
          } catch {
            // 忽略查询异常
          }
          return null;
        }

        function findFocusableInDrawer(selector) {
          const drawer = drawerRef.current;
          if (!drawer || typeof drawer.querySelector !== 'function') return null;
          try {
            const node = selector ? drawer.querySelector(selector) : null;
            if (node && isVisibleFocusableElement(node)) return node;
          } catch {
            // 忽略选择器异常
          }
          return null;
        }

        function focusBodyOrNextVisible() {
          const body = bodyRef.current;
          if (body && isVisibleFocusableElement(body)) {
            focusElementSafely(body);
            lastInternalFocusRef.current = body;
            return true;
          }
          if (drawerRef.current && typeof drawerRef.current.querySelectorAll === 'function') {
            try {
              const candidates = Array.from(
                drawerRef.current.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])') || [],
              );
              for (const candidate of candidates) {
                if (isVisibleFocusableElement(candidate)) {
                  focusElementSafely(candidate);
                  lastInternalFocusRef.current = candidate;
                  return true;
                }
              }
            } catch {
              // 忽略列表查询异常
            }
          }
          return false;
        }

        function restoreLayerTrigger(el, fallbackPending) {
          if (el && isVisibleFocusableElement(el)) {
            focusElementSafely(el);
            lastInternalFocusRef.current = el;
            return true;
          }
          if (fallbackPending) {
            pendingFocusIntentRef.current = fallbackPending;
            return true;
          }
          focusBodyOrNextVisible();
          return false;
        }

        function restorePanelFocus() {
          const previous = preOpenFocusRef.current;
          preOpenFocusRef.current = null;
          if (previous && !isDocumentBodyElement(previous) && isVisibleFocusableElement(previous)) {
            if (focusElementSafely(previous)) {
              lastInternalFocusRef.current = previous;
              return;
            }
          }
          const trigger = findDockMainTrigger();
          if (trigger && isVisibleFocusableElement(trigger)) {
            if (focusElementSafely(trigger)) {
              lastInternalFocusRef.current = trigger;
              return;
            }
          }
          const body = bodyRef.current;
          if (body) focusElementSafely(body);
        }

        function compositionShortcutBlocked(event) {
          if (!event) return false;
          const key = event.key;
          const composing = composingRef.current === true || isImeComposingEvent(event);
          const postCompositionEnter = compositionJustEndedRef.current === true && key === 'Enter';
          if (!composing && !postCompositionEnter) return false;
          if (typeof event.stopPropagation === 'function') {
            if (key === 'Escape' || key === 'Enter' || (event.altKey && key === 'ArrowLeft')) {
              try {
                event.stopPropagation();
              } catch {
                // 忽略事件异常
              }
            }
          }
          return true;
        }

        function handleCompositionStart() {
          composingRef.current = true;
          compositionJustEndedRef.current = false;
          if (compositionEndTimerRef.current) {
            clearTimeout(compositionEndTimerRef.current);
            compositionEndTimerRef.current = null;
          }
        }

        function handleCompositionEnd() {
          composingRef.current = false;
          compositionJustEndedRef.current = true;
          if (compositionEndTimerRef.current) clearTimeout(compositionEndTimerRef.current);
          compositionEndTimerRef.current = setTimeout(() => {
            compositionJustEndedRef.current = false;
            compositionEndTimerRef.current = null;
          }, 0);
        }

        function handleDrawerFocus(event) {
          rememberInternalFocus(event && event.target);
        }

        /** E05：控件卸载/禁用或窗口失焦后的焦点恢复。 */
        React.useEffect(() => {
          openRef.current = open;
          if (!open) return;
          const active = safeActiveElement();
          const last = lastInternalFocusRef.current;
          const activeInvalid = Boolean(
            active &&
              !isDocumentBodyElement(active) &&
              (active.isConnected === false || active.disabled === true),
          );
          const lastInvalid = Boolean(last && (last.isConnected === false || last.disabled === true));
          const activeMissing = !active || isDocumentBodyElement(active);
          if (activeInvalid || (lastInvalid && activeMissing)) {
            focusBodyOrNextVisible();
          }
        });

        React.useEffect(() => {
          const intent = pendingFocusIntentRef.current;
          if (!intent) return;
          pendingFocusIntentRef.current = '';
          if (!open) return;
          if (intent === 'undo-or-body') {
            const undoBtn = undoButtonRef.current;
            if (undoBtn && isVisibleFocusableElement(undoBtn)) {
              focusElementSafely(undoBtn);
              lastInternalFocusRef.current = undoBtn;
              return;
            }
          } else if (intent === 'edit-start-or-body') {
            const editStart = findFocusableInDrawer('[data-pe-action="edit-start"]');
            if (editStart) {
              focusElementSafely(editStart);
              lastInternalFocusRef.current = editStart;
              return;
            }
          } else if (intent === 'clear-results-or-body') {
            const clearBtn = findFocusableInDrawer('[data-pe-action="clear-results"]');
            if (clearBtn) {
              focusElementSafely(clearBtn);
              lastInternalFocusRef.current = clearBtn;
              return;
            }
          } else if (intent === 'result-detail-or-body') {
            const returnId = resultDetailReturnIdRef.current;
            const sel = returnId ? `[data-pe-result-id="${String(returnId).replace(/"/g, '')}"]` : '';
            const item = sel ? findFocusableInDrawer(sel) : null;
            if (item) {
              focusElementSafely(item);
              lastInternalFocusRef.current = item;
              return;
            }
          }
          focusBodyOrNextVisible();
        });

        React.useEffect(() => {
          if (!open) return undefined;
          if (typeof window === 'undefined' || !window || typeof window.addEventListener !== 'function') return undefined;
          const recoverWindowFocus = () => {
            if (!openRef.current) return;
            const active = safeActiveElement();
            if (active && !isDocumentBodyElement(active)) return;
            const last = lastInternalFocusRef.current;
            if (last && isVisibleFocusableElement(last)) {
              if (focusElementSafely(last)) return;
            }
            focusBodyOrNextVisible();
          };
          window.addEventListener('blur', recoverWindowFocus);
          window.addEventListener('focus', recoverWindowFocus);
          return () => {
            window.removeEventListener('blur', recoverWindowFocus);
            window.removeEventListener('focus', recoverWindowFocus);
          };
        }, [open]);

        React.useEffect(() => {
          if (!open) return undefined;
          if (typeof document === 'undefined' || !document || typeof document.addEventListener !== 'function') return undefined;
          const onFocusIn = (event) => {
            const target = event && event.target;
            if (target && isNodeInsideElement(target, drawerRef.current) && !isDocumentBodyElement(target)) {
              rememberInternalFocus(target);
            }
          };
          document.addEventListener('focusin', onFocusIn, true);
          return () => document.removeEventListener('focusin', onFocusIn, true);
        }, [open]);

        React.useEffect(() => {
          if (!writeGuard) return undefined;
          if (typeof document === 'undefined' || !document || typeof document.addEventListener !== 'function') return undefined;
          const onFocusIn = (event) => {
            if (!writeGuardRef.current) return;
            const target = event && event.target;
            const cancelEl = writeCancelRef.current;
            const confirmEl = writeConfirmRef.current;
            if (target && target === cancelEl) {
              writeGuardFocusLastRef.current = 'cancel';
              return;
            }
            if (target && target === confirmEl) {
              writeGuardFocusLastRef.current = 'confirm';
              return;
            }
            if (writeGuardFocusRedirectRef.current) return;
            let nextEl;
            if (writeGuardFocusLastRef.current === 'cancel') nextEl = confirmEl;
            else if (writeGuardFocusLastRef.current === 'confirm') nextEl = cancelEl;
            else nextEl = cancelEl;
            if (!nextEl || typeof nextEl.focus !== 'function') return;
            writeGuardFocusRedirectRef.current = true;
            try {
              nextEl.focus();
            } catch {
              // 忽略聚焦异常
            }
            writeGuardFocusRedirectRef.current = false;
            writeGuardFocusLastRef.current = nextEl === confirmEl ? 'confirm' : 'cancel';
          };
          document.addEventListener('focusin', onFocusIn, true);
          return () => document.removeEventListener('focusin', onFocusIn, true);
        }, [writeGuard]);

        /** C07：切换窗口 trace：先取 /state.hostSessionId，再登记 /session/trace；状态仅内存，不写 localStorage。 */
        async function toggleWindowTrace(next) {
          const desired = next === true;
          const previous = windowTraceRef.current === true;
          try {
            const stateResponse = await fetch(
              `${API}/state?source=client&sessionId=${encodeURIComponent(WINDOW_SESSION_ID)}`,
              { headers: { accept: 'application/json' } },
            );
            const stateValue = await stateResponse.json().catch(() => null);
            const observedHost =
              stateValue && typeof stateValue.hostSessionId === 'string' && stateValue.hostSessionId.trim().length > 0
                ? stateValue.hostSessionId.trim()
                : '';
            const requestBody = {
              sessionId: WINDOW_SESSION_ID,
              trace: desired,
              ...(observedHost ? { hostSessionId: observedHost } : {}),
            };
            const response = await fetch(`${API}/session/trace`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(requestBody),
            });
            const payload = await response.json().catch(() => null);
            const outcome = traceToggleOutcome(desired, response.ok === true, payload, previous);
            // C3-fix-1 D2：HTTP 非 2xx、非 JSON、ok:false、trace 缺失/不符时保持切换前状态，不虚报成功
            if (!outcome.accepted) {
              setRewriteError(t(outcome.errorKey || 'traceToggleFailed'));
              return null;
            }
            windowTraceRef.current = outcome.enabled;
            WINDOW_TRACE.enabled = outcome.enabled;
            setTraceOn(outcome.enabled);
            setTraceHostBound(outcome.hostBound === true);
            if (outcome.hostSessionId) {
              hostSessionIdRef.current = outcome.hostSessionId;
            } else if (observedHost) {
              hostSessionIdRef.current = observedHost;
            }
            setRewriteError((prev) =>
              outcome.errorKey
                ? t(outcome.errorKey)
                : prev === t('traceToggleFailed') || prev === t('traceHostUnbound')
                  ? ''
                  : prev,
            );
            // 仅在确认成功后清空当前窗口内存版本；trace 期间不读不复用版本/历史/缓存
            setVersions([]);
            if (outcome.enabled) {
              setHistory([]);
              setResults([]);
              setResultCounts({ matched: 0, total: 0 });
            }
            return payload;
          } catch {
            // 网络/解析异常：保持切换前状态，不清空版本/历史冒充成功
            windowTraceRef.current = previous;
            WINDOW_TRACE.enabled = previous;
            setTraceOn(previous);
            setRewriteError(t('traceToggleFailed'));
            return null;
          }
        }

        function confirmRetentionNotice() {
          try {
            // 只写非正文布尔标记，不保存任何正文
            window.localStorage.setItem(RETENTION_NOTICE_KEY, '1');
          } catch {
            // 隐私模式下仅本次会话记住
          }
          setRetentionSeen(true);
        }

        /** C06：预览请求体也携带内存会话标识；host 历史条目按 sessionId 归属，closeSession 时清除对应项。 */
        async function requestPreviewSnapshot(seed, view) {
          const value = String(seed || '').trim();
          if (value.length === 0) return null;
          const response = await fetch(`${API}/preview`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              text: value,
              view: view === 'full' ? 'full' : 'notice',
              tier: OUTPUT_TIER,
              sessionId: WINDOW_SESSION_ID,
              ...(adReviewEnabled ? { template: 'ad_review' } : {}),
              ...(listingFactEnabled ? { template: 'listing_fact_check' } : {}),
              ...(buyerReplyEnabled ? { template: 'buyer_reply_boundary' } : {}),
              ...(projectIdRef.current ? { projectId: projectIdRef.current } : {}),
            }),
          });
          return response.json();
        }

        /** 第一段：只生成边界/约束/规范；只有显式点击或快捷键会进来 */
        async function requestConstraints(seed) {
          if (!policyAllowed) {
            setError(policyDenyMessage(policy && policy.reason));
            return;
          }
          const value = String(seed || '').trim();
          if (value.length === 0) {
            setError(t('empty'));
            return;
          }
          announceLive('generate-start', t('liveGenerating'));
          setBusy(true);
          setError('');
          setErrorDetailOpen(false);
          setApplied(false);
          setFbDone(false);
          resetFeedbackDraft();
          setRewriteStale(Boolean(rewrite));
          try {
            const constraintsUrl = `${API}/constraints${projectIdRef.current ? `?projectId=${encodeURIComponent(projectIdRef.current)}` : ''}`;
            const constraintsInit = buyerReplyEnabled
              ? {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ text: value, sessionId: WINDOW_SESSION_ID, template: 'buyer_reply_boundary' }),
                }
              : listingFactEnabled
              ? {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ text: value, sessionId: WINDOW_SESSION_ID, template: 'listing_fact_check' }),
                }
              : adReviewEnabled
                ? {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ text: value, sessionId: WINDOW_SESSION_ID, template: 'ad_review' }),
                  }
                : {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ text: value, sessionId: WINDOW_SESSION_ID }),
                  };
            const response = await fetch(constraintsUrl, constraintsInit);
            const payload = await response.json();
            // C07：>16KiB 不截断、不保存，给出明确提示
            if (payload && (payload.code === 'result_too_large' || payload.persistError === 'result_too_large' || payload.error === 'result_too_large')) {
              setError(t('resultTooLargeUnsaved'));
              announceLive('generate-failed', t('liveGenerateFailed'));
              return;
            }
            if (!payload || payload.ok === false) throw new Error((payload && payload.error) || t('failed'));
            setNotice(payload);
            recordInputBaseline('notice', typeof payload.id === 'string' ? payload.id : '');
            writeLockRef.current = false;
            setNoticeAt(Date.now());
            loadResults();
            noticeBasisRef.current = {
              source: normalizeBasis(typeof payload.sourceText === 'string' ? payload.sourceText : value),
              composed: normalizeBasis(payload.composedText),
            };
            setStale(false);
            if (rewrite) setRewriteStale(rewriteBaseRef.current !== String(payload.composedText || ''));
            announceLive('generate-done', t('liveGenerated'));
          } catch (cause) {
            setError(String((cause && cause.message) || cause));
            announceLive('generate-failed', t('liveGenerateFailed'));
          } finally {
            setBusy(false);
          }
        }

        function openPanel(nextTab) {
          const target = nextTab || 'notice';
          preOpenFocusRef.current = safeActiveElement();
          setAdReviewEnabled(false);
          setListingFactEnabled(false);
          setBuyerReplyEnabled(false);
          lastInternalFocusRef.current = null;
          pendingFocusIntentRef.current = '';
          lastLiveRef.current = { key: '', message: '' };
          setLiveMessage('');
          clearInputBaselines();
          cancelWriteGuard(true);
          writeLockRef.current = false;
          openRef.current = true;
          // 输入框仍是上一轮写入的结果时，保留撤销；否则清掉已经失配的旧快照。
          const stillApplied = Boolean(undo && undo.value === draft);
          setUndo(stillApplied ? undo : null);
          setTab(target);
          setOpen(true);
          setOverlay(null);
          setEditing(null);
          setProviderError('');
          setApplied(stillApplied);
          setFbDone(false);
          resetFeedbackDraft();
          setError('');
          setErrorDetailOpen(false);
          setNotice(null);
          setNoticeAt(0);
          setFull(null);
          setStale(false);
          setRewriteStale(false);
          setTag('all');
          setQuery('');
          setSource('deep');
          setRewrite(null);
          setRewriteAt(0);
          setRewriteError('');
          setRewriteDraft('');
          setStreamCancel(null);
          setStreamText('');
          streamTextRef.current = '';
          setRefineDraft('');
          setRefineSource('');
          setEditingRewrite(false);
          setEdited(false);
          setRestoredAt(0);
          setRestoredKind('');
          setResultDetail(null);
          setClearResultsArmed(false);
          setClearActiveArmed(false);
          setLeaveGuard(null);
          setRestoreCandidate(null);
          clearVersionUndo();
          noticeBasisRef.current = { source: '', composed: '' };
          rewriteBaseRef.current = '';
          const restoredPref = readProjectScenarioPreference(
            projectIdRef.current,
            windowTraceRef.current,
            persistenceAllowedRef.current,
          );
          setAdReviewEnabled(Boolean(restoredPref && restoredPref.template === 'ad_review'));
          setListingFactEnabled(Boolean(restoredPref && restoredPref.template === 'listing_fact_check'));
          setBuyerReplyEnabled(Boolean(restoredPref && restoredPref.template === 'buyer_reply_boundary'));
          setScenarioPrefSaved(restoredPref ? 'saved' : '');
          loadState();
          const seed = draft || '';
          setText(seed);
          // 打开面板只预填文本；生成必须由「生成约束 / 扩写需求」或 Ctrl/⌘+Enter 显式触发
        }

        function draftIsDirty() {
          return Boolean(rewrite && editingRewrite && rewriteDraft !== activeRewriteText);
        }

        /** 丢弃编辑态并关闭抽屉；焦点还给打开前元素或 dock 触发器 */
        function commitClose() {
          setOpen(false);
          setAdReviewEnabled(false);
          setListingFactEnabled(false);
          openRef.current = false;
          lastLiveRef.current = { key: '', message: '' };
          setLiveMessage('');
          pendingFocusIntentRef.current = '';
          setMenuOpen(false);
          setEditing(null);
          setEditingRewrite(false);
          setRewriteDraft('');
          setStreamCancel(null);
          setBuyerReplyEnabled(false);
          setScenarioPrefSaved('');
          resetFeedbackDraft();
          setStreamText('');
          streamTextRef.current = '';
          cancelWriteGuard(true);
          setLeaveGuard(null);
          setRestoreCandidate(null);
          leaveTriggerRef.current = null;
          restoreTriggerRef.current = null;
          restorePanelFocus();
        }

        function applyTab(next) {
          setTab(next);
          setOverlay(null);
          setEditing(null);
          setApplied(false);
          setFbDone(false);
          resetFeedbackDraft();
          setError('');
          setErrorDetailOpen(false);
          setEditingRewrite(false);
          setRewriteDraft('');
          setShowOriginal(false);
          pendingFocusIntentRef.current = 'body';
        }

        function applySource(next) {
          setSource(next || 'deep');
          setError('');
          setShowOriginal(false);
        }

        /** 只有 dirty 时才拦下离开动作；确认条只显示一次 */
        function requestLeave(kind, next) {
          if (!draftIsDirty()) {
            performLeave(kind, next);
            return false;
          }
          leaveTriggerRef.current = captureTriggerTarget();
          setRestoreCandidate(null);
          setLeaveGuard({ kind, next });
          return true;
        }

        function performLeave(kind, next) {
          setLeaveGuard(null);
          leaveTriggerRef.current = null;
          if (kind === 'tab') applyTab(next);
          else if (kind === 'close') commitClose();
          else if (kind === 'source') applySource(next);
          else if (kind === 'history') useHistoryItem(next);
        }

        function cancelLeave() {
          const trigger = leaveTriggerRef.current;
          leaveTriggerRef.current = null;
          setLeaveGuard(null);
          restoreLayerTrigger(trigger, 'body');
        }

        function confirmLeave() {
          const pending = leaveGuard;
          if (!pending) return;
          performLeave(pending.kind, pending.next);
        }

        /** 历史版本/落盘结果先出确认条，确认后才替换当前结果 */
        function requestRestore(item, origin = 'version') {
          if (!item || typeof item.text !== 'string') return;
          restoreTriggerRef.current = captureTriggerTarget();
          setLeaveGuard(null);
          setRestoreCandidate({ ...item, origin: origin === 'result' ? 'result' : 'version' });
        }

        function cancelRestore() {
          const trigger = restoreTriggerRef.current;
          restoreTriggerRef.current = null;
          setRestoreCandidate(null);
          restoreLayerTrigger(trigger, 'body');
        }

        function confirmRestore() {
          const item = restoreCandidate;
          if (!item) return;
          restoreTriggerRef.current = null;
          setRestoreCandidate(null);
          useRewriteVersion(item);
          pendingFocusIntentRef.current = 'body';
        }

        function cancelRewriteEdit() {
          setRewriteDraft('');
          setEditingRewrite(false);
          pendingFocusIntentRef.current = 'edit-start-or-body';
        }

        function saveRewriteEdit() {
          if (!rewrite) return;
          if (String(rewriteDraft || '').trim().length === 0) {
            setError(t('empty'));
            return;
          }
          const next = rewriteDraft;
          const changed = next !== activeRewriteText;
          // D05：手改立即 abort 在途请求 → 提升本地 draftVersionId → best-effort 公告 /draft/version。
          invalidateRewriteForDraftChange(next);
          if (changed) setRewriteText(next);
          setEdited(Boolean(edited || changed));
          setEditingRewrite(false);
          setRewriteDraft('');
          pendingFocusIntentRef.current = 'edit-start-or-body';
          flash(t('saveEdit'));
        }

        /** 撤销最近一次历史恢复；只覆盖面板，不触碰聊天框 */
        function undoRestore() {
          const snapshot = versionUndo;
          if (!snapshot) return;
          invalidateRewriteForDraftChange(typeof snapshot.rewriteText === 'string' ? snapshot.rewriteText : '');
          // D04：撤销恢复时同步恢复独立内存台账快照（仅本地状态，不重新调用模型、不重写 results）
          const restoredLedger = cloneConstraintLedgerSafe(snapshot.constraintLedger);
          activeConstraintLedgerRef.current = restoredLedger;
          setConstraintLedgerState(restoredLedger ? cloneConstraintLedgerSafe(restoredLedger) : null);
          setPendingConflict(null);
          clearVersionUndo();
          setTab(snapshot.tab || 'full');
          setOverlay(null);
          setRewrite(snapshot.rewrite);
          setRewriteText(snapshot.rewriteText);
          setRewriteAt(snapshot.rewriteAt);
          recordInputBaseline(
            'history',
            snapshot.rewrite && typeof snapshot.rewrite.id === 'string' ? snapshot.rewrite.id : '',
          );
          writeLockRef.current = false;
          setEdited(snapshot.edited);
          setRestoredAt(snapshot.restoredAt);
          setRestoredKind(snapshot.restoredKind || '');
          setEditingRewrite(false);
          setRewriteDraft('');
          setApplied(false);
          flash(t('restoreUndone'));
        }

        /**
         * 切 Tab 只切视图，不发请求。
         * 旧结果是否过期由 stale / rewriteStale 标出，重新生成仍由按钮决定。
         */
        function switchTab(next) {
          if (next === tab) return;
          if (requestLeave('tab', next)) return;
        }

        async function copy(value, label) {
          try {
            await navigator.clipboard.writeText(value);
            flash(label || t('copied'));
          } catch {
            setError(t('copyFailed'));
          }
        }

        /** E04：读取最新输入快照并规范化；任何缺失字段不猜测。 */
        function readCurrentInputSnapshot() {
          const raw = latestRawInputRef.current;
          let snapshot;
          if (raw && typeof raw === 'object') {
            snapshot = normalizeClientInputSnapshot(raw);
          } else {
            const fallbackDraft = typeof latestDraftRef.current === 'string' ? latestDraftRef.current : '';
            snapshot = {
              draft: fallbackDraft,
              draftVersionId: null,
              draftHash: clientContentHash(fallbackDraft),
              selection: null,
              selectionVerified: false,
            };
          }
          if (!snapshot.draftVersionId && latestInputVersionTokenRef.current) {
            snapshot.draftVersionId = latestInputVersionTokenRef.current;
          }
          if (!snapshot.selectionVerified) {
            const parsed = parseClientInputSelectionToken(latestInputSelectionTokenRef.current);
            if (
              parsed.selectionVerified &&
              parsed.selection &&
              parsed.selection.start >= 0 &&
              parsed.selection.end >= parsed.selection.start &&
              parsed.selection.end <= snapshot.draft.length
            ) {
              snapshot.selection = { ...parsed.selection };
              snapshot.selectionVerified = true;
            }
          }
          return snapshot;
        }

        /** E04：候选成为当前可写回对象时，只在内存记录输入快照基线。 */
        function recordInputBaseline(kind, recordId) {
          const raw = latestRawInputRef.current;
          if (!raw || typeof raw !== 'object') return;
          const normalizedKind = kind === 'history' ? 'rewrite' : kind;
          const rid = typeof recordId === 'string' && recordId.length > 0 ? recordId : '';
          const baseline = createClientInputBaseline(kind, rid, readCurrentInputSnapshot());
          inputBaselinesRef.current.set(`${normalizedKind}:${rid}`, baseline);
          if (rid) inputBaselinesRef.current.set(`record:${rid}`, baseline);
        }

        function findInputBaseline(kind, recordId) {
          const normalizedKind = kind === 'history' ? 'rewrite' : kind;
          const rid = typeof recordId === 'string' ? recordId : recordId != null ? String(recordId) : '';
          const map = inputBaselinesRef.current;
          const exact = map.get(`${normalizedKind}:${rid}`);
          if (exact) return exact;
          if (rid) {
            const byRecord = map.get(`record:${rid}`);
            if (byRecord) return byRecord;
          }
          return null;
        }

        function clearInputBaselines() {
          inputBaselinesRef.current.clear();
        }

        function writeGuardReasonLabel(reason) {
          const keyOf = {
            baseline_missing: 'writeGuardReasonBaselineMissing',
            draft_changed: 'writeGuardReasonDraftChanged',
            version_changed: 'writeGuardReasonVersionChanged',
            selection_changed: 'writeGuardReasonSelectionChanged',
            selection_unavailable: 'writeGuardReasonSelectionUnavailable',
            snapshot_changed: 'writeGuardReasonSnapshotChanged',
            match: 'writeGuardReasonMatch',
          };
          return t(keyOf[reason] || 'writeGuardReasonSnapshotChanged');
        }

        function formatWriteGuardSelection(selection, verified) {
          if (!verified || !selection || !Number.isSafeInteger(selection.start) || !Number.isSafeInteger(selection.end)) {
            return t('writeGuardUnavailable');
          }
          return `[${selection.start}, ${selection.end}]`;
        }

        function openWriteGuard(value, recordId, candidateKind, baseline, currentSnapshot, reason, message) {
          if (!writeGuardRef.current) writeGuardTriggerRef.current = captureTriggerTarget();
          const next = {
            value,
            recordId: typeof recordId === 'string' ? recordId : '',
            candidateKind,
            reason: reason || 'snapshot_changed',
            baseline: baseline
              ? {
                  ...baseline,
                  baseSelection: baseline.baseSelection ? { ...baseline.baseSelection } : null,
                }
              : null,
            shownSnapshot: {
              ...currentSnapshot,
              selection: currentSnapshot.selection ? { ...currentSnapshot.selection } : null,
            },
            message: typeof message === 'string' ? message : '',
          };
          writeGuardRef.current = next;
          setWriteGuard(next);
          announceLive(`confirm-open:${next.reason}:${next.shownSnapshot.draftHash || ''}`, t('liveConfirmOpened'));
        }

        function cancelWriteGuard() {
          if (!writeGuardRef.current) return;
          const skipRestore = arguments[0] === true;
          writeGuardRef.current = null;
          setWriteGuard(null);
          setWriteBusy(false);
          if (skipRestore) {
            writeGuardTriggerRef.current = null;
          } else {
            const trigger = writeGuardTriggerRef.current;
            writeGuardTriggerRef.current = null;
            restoreLayerTrigger(trigger, 'body');
          }
        }

        /**
         * 统一写入提交：仅由门禁命中或确认层二次复核一致后调用；只 setDraft(value) 一次。
         * 撤销保存的是「本轮第一次写入前的原文」，不是上一段结果。
         */
        function commitWrite(value, recordId, currentSnapshot) {
          if (!inputActions || typeof inputActions.setDraft !== 'function') {
            setError(t('applyFailed'));
            return false;
          }
          const nextUndo = buildClientUndoSnapshot(
            value,
            recordId,
            currentSnapshot,
            undoRef.current,
            activeConstraintLedgerRef.current,
            draftVersionRef.current,
          );
          try {
            inputActions.setDraft(value);
          } catch (cause) {
            setError(t('applyFailed'));
            return false;
          }
          // D05：写回使旧在途请求失效并推进/公告草稿版本。
          invalidateRewriteForDraftChange(value);
          // D04：写回改变草稿，活动台账失效并清空（仅内存，不写 localStorage）。
          activeConstraintLedgerRef.current = null;
          setConstraintLedgerState(null);
          setPendingConflict(null);
          undoRef.current = nextUndo;
          setUndo(nextUndo);
          setApplied(true);   // 替换成功后 primary 立即消失，避免重复点击
          pendingFocusIntentRef.current = 'undo-or-body';
          writeGuardTriggerRef.current = null;
          flash(t('applied'));
          const appliedRecordId = nextUndo.recordId || '';
          if (appliedRecordId.length > 0 && !windowTraceRef.current) {
            if (persistenceAllowedRef.current === false) return true;
            fetch(
              `${API}/results/${encodeURIComponent(appliedRecordId)}/applied?viewerSessionId=${encodeURIComponent(WINDOW_SESSION_ID)}`,
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ applied: true }),
              },
            )
              .then((response) => response.json())
              .then((payload) => {
                if (payload && payload.ok) {
                  setResults((items) =>
                    items.map((item) => (item.id === appliedRecordId ? { ...item, applied: true } : item)),
                  );
                  setResultDetail((item) =>
                    item && item.id === appliedRecordId ? { ...item, applied: true } : item,
                  );
                }
              })
              .catch(() => {});
          }
          return true;
        }

        /** A-89：确认点击时必须再次采集输入快照并与 shownSnapshot 逐项核对。A-90：多击 detail>=2 直接忽略。 */
        function confirmWriteGuard() {
          const clickEvent = arguments.length > 0 ? arguments[0] : undefined;
          if (Number(clickEvent && clickEvent.detail) >= 2) return;
          const guard = writeGuardRef.current;
          if (!guard || writeLockRef.current) return;
          const current = readCurrentInputSnapshot();
          if (!clientInputSnapshotsEqual(current, guard.shownSnapshot)) {
            const decision = compareClientInputToBaseline(guard.baseline, current);
            const next = {
              ...guard,
              reason: decision.direct ? 'snapshot_changed' : decision.reason,
              shownSnapshot: {
                ...current,
                selection: current.selection ? { ...current.selection } : null,
              },
              message: t('writeGuardChanged'),
            };
            writeGuardRef.current = next;
            setWriteGuard(next);
            announceLive(
              `confirm-refresh:${current.draftVersionId || ''}:${current.draftHash}|${current.draft}`,
              t('liveConfirmRefreshed'),
            );
            return;
          }
          writeLockRef.current = true;
          setWriteBusy(true);
          let ok = false;
          try {
            ok = commitWrite(guard.value, guard.recordId, current);
          } catch {
            setError(t('applyFailed'));
            ok = false;
          }
          if (ok) {
            writeGuardRef.current = null;
            setWriteGuard(null);
            setWriteBusy(false);
          } else {
            setWriteBusy(false);
            writeLockRef.current = false;
          }
        }

        /**
         * 统一入口：写入聊天框。所有写回入口统一走门禁。
         * 基线/当前快照完整一致（版本、hash、文本、选区）才可直接 setDraft；
         * 任一不一致/缺失都先打开确认层，确认前不 setDraft。
         */
        function applyText(value, recordId, candidateKind) {
          if (typeof value !== 'string' || value.length === 0) {
            setError(t('failed'));
            return;
          }
          if (!inputActions || typeof inputActions.setDraft !== 'function') {
            setError(t('applyFailed'));
            return;
          }
          if (writeLockRef.current) return;
          const kind = candidateKind || (tab === 'full' ? 'rewrite' : 'notice');
          const baseline = findInputBaseline(kind, recordId);
          const current = readCurrentInputSnapshot();
          const decision = compareClientInputToBaseline(baseline, current);
          if (!decision.direct) {
            openWriteGuard(value, recordId, kind, baseline, current, decision.reason, '');
            return;
          }
          writeLockRef.current = true;
          let ok = false;
          try {
            ok = commitWrite(value, recordId, current);
          } catch {
            setError(t('applyFailed'));
            ok = false;
          }
          if (ok) {
            writeGuardRef.current = null;
            setWriteGuard(null);
          } else {
            writeLockRef.current = false;
          }
        }

        function applyFull() {
          if (!full || typeof full.enhancedText !== 'string') {
            setError(t('failed'));
            return;
          }
          applyText(full.enhancedText, typeof full.id === 'string' ? full.id : '', 'full');
        }

        /** 第二段：显式扩写；基线必须是第一段的 composedText */
        /** 流式：open 之后的每个事件都落到当前面板；done 才把 payload 交回调用方 */
        async function runStreamRewrite(controller, requestBody, operationState) {
          const requestStillActive = () => {
            const active = activeRewriteRequestRef.current;
            return Boolean(
              active &&
                active.sessionId === WINDOW_SESSION_ID &&
                active.requestId === requestBody.requestId &&
                active.draftVersionId === requestBody.draftVersionId,
            );
          };
          const staleResultError = () => Object.assign(new Error('stale_result'), { name: 'StaleResult' });
          let response;
          if (operationState) markOperationGenerationSent(operationState);
          try {
            response = await fetch(`${API}/rewrite/stream`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
              body: buyerReplyEnabled
                ? JSON.stringify({ ...requestBody, template: 'buyer_reply_boundary' })
                : JSON.stringify(requestBody),
              signal: controller.signal,
            });
          } catch (cause) {
            if (cause && cause.name === 'AbortError') throw cause;
            throw Object.assign(new Error('stream_unreachable'), {
              name: 'StreamConnectionError',
              generationSent: true,
            });
          }
          if (!response.ok || !response.body || typeof response.body.getReader !== 'function') {
            throw Object.assign(new Error('stream_unavailable'), {
              name: 'StreamUnavailable',
              generationSent: true,
            });
          }
          const reader = createNdjsonReader(response);
          let first;
          try {
            // D06：500ms 心跳只用于等待 open；超时不 abort、不取消读取、不直接回退普通生成。
            first = await reader.next(500);
          } catch (cause) {
            if (cause && cause.name === 'StreamProbeTimeout') {
              throw Object.assign(new Error('stream_probe_timeout'), {
                name: 'StreamProbeTimeout',
                generationSent: true,
                operationId: requestBody.requestId,
              });
            }
            reader.cancel();
            if (cause && cause.name === 'AbortError') throw cause;
            throw Object.assign(new Error('stream_unreachable'), {
              name: 'StreamConnectionError',
              generationSent: true,
            });
          }
          if (!first || first.type !== 'open') {
            // C01：流式拒绝（先 error 再 end）不得回退普通入口重试，直接按拒绝展示
            if (first && first.type === 'error' && first.code === 'access_denied') {
              reader.cancel();
              const denied = new Error(policyDenyMessage(first.reason));
              denied.name = 'AccessDenied';
              denied.reason = first.reason;
              throw denied;
            }
            if (!first) {
              // 未收到 open 即断流：同样不自动重发，交由上层先查询操作状态。
              throw Object.assign(new Error('stream_closed_before_open'), {
                name: 'StreamProbeTimeout',
                generationSent: true,
                operationId: requestBody.requestId,
              });
            }
            reader.cancel();
            const streamErr = new Error(
              (first.failure && first.failure.hint) || first.message || t('failed'),
            );
            streamErr.name = first.type === 'error' ? 'StreamEventError' : 'StreamUnavailable';
            throw streamErr;
          }
          if (!requestStillActive()) {
            reader.cancel();
            throw staleResultError();
          }
          setStreamPhase('thinking');
          let sawDelta = false;
          while (true) {
            let event;
            try {
              event = await reader.next(0);
            } catch (cause) {
              if (cause && cause.name === 'AbortError') throw cause;
              if (sawDelta && streamTextRef.current.length > 0) {
                reader.cancel();
                throw Object.assign(new Error('stream_interrupted'), {
                  name: 'StreamConnectionError',
                  generationSent: true,
                  partialReceived: true,
                });
              }
              throw cause;
            }
            if (!event) {
              if (sawDelta && streamTextRef.current.length > 0) {
                reader.cancel();
                throw Object.assign(new Error('stream_interrupted'), {
                  name: 'StreamConnectionError',
                  generationSent: true,
                  partialReceived: true,
                });
              }
              throw new Error(t('failed'));
            }
            if (!requestStillActive()) {
              reader.cancel();
              throw staleResultError();
            }
            if (event.type === 'phase') {
              if (event.phase === 'retry_wait') {
                setStreamPhase('retry_wait');
                setStreamRetry({
                  retryIn: Number.isFinite(Number(event.retryIn)) ? Number(event.retryIn) : 0,
                  attempt: Number.isFinite(Number(event.attempt)) ? Number(event.attempt) : 1,
                  max: Number.isFinite(Number(event.max)) ? Number(event.max) : 3,
                  at: Date.now(),
                });
              } else {
                setStreamPhase(event.phase === 'writing' ? 'writing' : 'thinking');
                setStreamRetry(null);
              }
            } else if (event.type === 'delta') {
              const piece = typeof event.text === 'string' ? event.text : '';
              if (piece.length > 0) {
                sawDelta = true;
                streamTextRef.current += piece;
                setStreamText(streamTextRef.current);
              }
            } else if (event.type === 'done') {
              if (event.payload && event.payload.stale === true) return normalizeRewritePayload(event.payload);
              if (!rewriteResponseMatches(activeRewriteRequestRef.current, event.payload)) throw staleResultError();
              return normalizeRewritePayload(event.payload);
            } else if (event.type === 'error') {
              throw new Error((event.failure && event.failure.hint) || event.message || t('failed'));
            }
          }
        }

        /** D06：POST /rewrite 超时/断线先抛出连接错误，由上层查询操作状态，禁止自动重发。 */
        async function runPlainRewrite(controller, requestBody, operationState) {
          let response;
          if (operationState) markOperationGenerationSent(operationState);
          try {
            response = await fetch(`${API}/rewrite`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(requestBody),
              signal: controller.signal,
            });
          } catch (cause) {
            if (cause && cause.name === 'AbortError') throw cause;
            throw Object.assign(new Error('plain_unreachable'), {
              name: 'PlainConnectionError',
              generationSent: true,
            });
          }
          let payload;
          try {
            payload = await response.json();
          } catch {
            throw Object.assign(new Error('plain_response_lost'), {
              name: 'PlainConnectionError',
              generationSent: true,
            });
          }
          if (payload && payload.error === 'access_denied') {
            const denied = new Error(policyDenyMessage(payload.reason));
            denied.name = 'AccessDenied';
            denied.reason = payload.reason;
            throw denied;
          }
          if (payload && payload.stale === true) return normalizeRewritePayload(payload);
          if (!payload || (payload.ok === false && payload.provider !== 'none')) {
            throw new Error((payload && payload.error) || t('failed'));
          }
          return normalizeRewritePayload(payload);
        }

        /** D06：能力预查（只在生成前调用，0 模型；失败/关闭时返回 null，直接走普通 /rewrite）。 */
        async function fetchRewriteCapabilities() {
          try {
            const response = await fetch(`${API}/rewrite/capabilities`, {
              headers: { accept: 'application/json' },
            });
            if (!response || !response.ok) return null;
            const value = await response.json().catch(() => null);
            return value && typeof value === 'object' ? value : null;
          } catch {
            return null;
          }
        }

        /** D06：查询同一 operationId 的进程内状态元数据（无正文，0 模型/0 写入）。 */
        async function fetchRewriteOperationStatus(operationId, sessionId) {
          try {
            const response = await fetch(
              `${API}/rewrite/operation?operationId=${encodeURIComponent(operationId)}&sessionId=${encodeURIComponent(sessionId)}`,
              { headers: { accept: 'application/json' } },
            );
            if (!response || !response.ok) return { status: 'unknown', queryFailed: true };
            const value = await response.json().catch(() => null);
            if (!value || typeof value !== 'object') return { status: 'unknown', queryFailed: true };
            const status = typeof value.status === 'string' ? value.status : 'unknown';
            return {
              status,
              queryFailed: false,
              found: value.found !== false && status !== 'not_found',
              resultAvailable: value.resultAvailable === true,
              resultId: typeof value.resultId === 'string' ? value.resultId : '',
              modelCalls: Number.isFinite(Number(value.modelCalls)) ? Number(value.modelCalls) : 0,
            };
          } catch {
            return { status: 'unknown', queryFailed: true };
          }
        }

        /** D06：流式无 open / 普通请求断线后的唯一处置入口：先查状态，按分支复用或明确报状态不明。 */
        async function resolveUncertainOperation(
          controller,
          requestBody,
          operationState,
          connectionUndelivered,
        ) {
          const operationId = operationState.operationId;
          let last = await fetchRewriteOperationStatus(operationId, WINDOW_SESSION_ID);
          let decision = resolveOperationFollowup(
            last.status,
            operationState.generationSent,
            connectionUndelivered === true,
          );
          for (let polls = 0; decision === 'poll' && polls < 4; polls += 1) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            last = await fetchRewriteOperationStatus(operationId, WINDOW_SESSION_ID);
            decision = resolveOperationFollowup(
              last.status,
              operationState.generationSent,
              connectionUndelivered === true,
            );
          }
          if (decision === 'poll') return { payload: null, errorKey: 'operationStillRunning' };
          if (decision === 'reuse_done') {
            if (
              last.resultAvailable === true &&
              persistenceAllowedRef.current !== false &&
              !windowTraceRef.current
            ) {
              // 同一 operationId 走既有幂等结果复用（persistAllowed 下 0 额外模型调用）
              try {
                const payload = await runPlainRewrite(controller, requestBody, operationState);
                return { payload };
              } catch (cause) {
                if (cause && (cause.name === 'StaleResult' || cause.name === 'AccessDenied')) throw cause;
                if (cause && cause.name === 'AbortError') throw cause;
                return { payload: null, errorKey: 'operationStatusUnknown' };
              }
            }
            return { payload: null, errorKey: 'operationDoneNotRetained' };
          }
          if (decision === 'retry_plain_once') {
            if (operationState.generationSent === true && connectionUndelivered !== true) {
              return { payload: null, errorKey: 'operationStatusUnknown' };
            }
            try {
              const payload = await runPlainRewrite(controller, requestBody, operationState);
              return { payload };
            } catch (cause) {
              if (cause && (cause.name === 'StaleResult' || cause.name === 'AccessDenied')) throw cause;
              if (cause && cause.name === 'AbortError') throw cause;
              return { payload: null, errorKey: 'operationStatusUnknown' };
            }
          }
          if (decision === 'failed_no_retry') return { payload: null, errorKey: 'operationFailedNoRetry' };
          return { payload: null, errorKey: 'operationStatusUnknown' };
        }

        /** 0.35：结果卡里的一句补充要求 → 以当前规格为新基线重生成；空输入不提交 */
        function submitRefine() {
          if (!policyAllowed) {
            setRewriteError(policyDenyMessage(policy && policy.reason));
            return;
          }
          const requirement = refineDraft.trim();
          if (requirement.length === 0 || rewriting) return;
          requestRewrite({ stage: 'refine', requirement });
        }

        /** 第二段：显式扩写；基线必须是第一段的 composedText。0.32 优先流式，探不到就回退。
         *  0.35 refine：以「当前结果」为当前规格，带原文和一句补充要求重生成，不重打原文。 */
        async function requestRewrite(options) {
          if (!policyAllowed) {
            setRewriteError(policyDenyMessage(policy && policy.reason));
            return;
          }
          const refine = Boolean(options && options.stage === 'refine');
          const requirement = refine && typeof options.requirement === 'string' ? options.requirement.trim() : '';
          const noticeBase = notice && typeof notice.composedText === 'string' ? notice.composedText.trim() : '';
          const resolvedSource =
            (notice && typeof notice.sourceText === 'string' ? notice.sourceText.trim() : '') ||
            (typeof refineSource === 'string' ? refineSource.trim() : '');
          const refineCurrent = (rewriteText || (rewrite && typeof rewrite.text === 'string' ? rewrite.text : '')).trim();
          if (refine) {
            if (requirement.length === 0) return;
            if (resolvedSource.length === 0 || refineCurrent.length === 0) {
              setError(t('refineNeedContext'));
              return;
            }
          }
          const base = refine ? refineCurrent : noticeBase;
          if (base.length === 0) {
            setError(t('baseMissing'));
            setTab('notice');
            return;
          }
          const sourceText = refine ? resolvedSource : typeof notice.sourceText === 'string' ? notice.sourceText : text;
          const constraintText = refine ? refineCurrent : typeof notice.constraintText === 'string' ? notice.constraintText : '';
          // D04：确认请求携带上轮待确认台账 + conflictResolutions；普通请求只带本轮增量入账，旧稿基线不整段入账。
          const incomingResolutions =
            options && Array.isArray(options.conflictResolutions) ? options.conflictResolutions.slice() : [];
          const isConflictResolution = incomingResolutions.length > 0;
          const ledgerBase =
            isConflictResolution && options && options.ledgerOverride
              ? cloneConstraintLedgerSafe(options.ledgerOverride)
              : cloneConstraintLedgerSafe(activeConstraintLedgerRef.current) ||
                createEmptyConstraintLedger(WINDOW_SESSION_ID);
          // D05：发起新请求前先 abort 旧请求，记录本次活跃请求三元组并带 requestId/draftVersionId/baseDraftHash。
          if (abortRef.current) {
            const previous = abortRef.current;
            abortRef.current = null;
            try {
              previous.abort();
            } catch {
              // 旧请求可能已结束
            }
          }
          activeRewriteRequestRef.current = null;
          const requestId = nextClientRequestId();
          const draftVersionId = nextDraftVersionId();
          draftVersionRef.current = draftVersionId;
          const baseDraftHash = clientContentHash(base);
          const requestBody = {
            ...(projectIdRef.current ? { projectId: projectIdRef.current } : {}),
            text: refine ? requirement : base,
            baseText: base,
            stage: refine ? 'refine' : 'expand',
            sourceText,
            constraintText,
            tier: OUTPUT_TIER,
            constraintLedgerVersion: 1,
            constraintLedger: ledgerBase,
            constraintIncrement: isConflictResolution ? '' : refine ? requirement : '',
            turnId: nextConstraintTurnId(),
            ...(isConflictResolution ? { conflictResolutions: incomingResolutions } : {}),
            requestId,
            draftVersionId,
            baseDraftHash,
            ...(adReviewEnabled ? { template: 'ad_review' } : {}),
            ...(listingFactEnabled ? { template: 'listing_fact_check' } : {}),
            ...(buyerReplyEnabled ? { template: 'buyer_reply_boundary' } : {}),
            sessionId: WINDOW_SESSION_ID,
          };
          activeRewriteRequestRef.current = {
            sessionId: WINDOW_SESSION_ID,
            requestId,
            draftVersionId,
            baseDraftHash,
          };
          const operationState = createRewriteOperationState(requestId);
          let controller = new AbortController();
          abortRef.current = controller;
          cancelRequestedRef.current = false;
          const startedAt = Date.now();
          announceLive('generate-start', t('liveGenerating'));
          setRewriting(true);
          setRewriteCancel(null);
          setStreamCancel(null);
          setStreamText('');
          setStreamPhase('thinking');
          setStreamRetry(null);
          streamTextRef.current = '';
          streamFollowRef.current = true;
          setRewriteError('');
          setError('');
          setErrorDetailOpen(false);
          setApplied(false);
          setFbDone(false);
          resetFeedbackDraft();
          setRewriteStartedAt(startedAt);
          setElapsed(0);
          setEditingRewrite(false);

          const acceptPayload = (payload) => {
            // D05：只有回显的 sessionId/draftVersionId/requestId 与当前活跃请求完全一致才接受；
            // 否则整包丢弃，不改当前稿、版本历史、delta 状态或用户编辑。
            if (!rewriteResponseMatches(activeRewriteRequestRef.current, payload) || (payload && payload.stale === true)) {
              const currentActive = activeRewriteRequestRef.current;
              const supersededByNewer = Boolean(
                currentActive &&
                  (currentActive.requestId !== requestId ||
                    currentActive.draftVersionId !== draftVersionId ||
                    currentActive.sessionId !== WINDOW_SESSION_ID),
              );
              if (!supersededByNewer) {
                setRewriteCancel(null);
                setStreamCancel(null);
                setStreamText('');
                streamTextRef.current = '';
                setStreamPhase('');
                setRewriteError(t('outcomeStaleResult'));
              }
              return false;
            }
            payload = normalizeRewritePayload(payload, refine ? { currentDraftText: constraintText } : undefined);
            if (
              payload &&
              payload.requiresConfirmation === true &&
              Array.isArray(payload.conflicts) &&
              payload.conflicts.length > 0
            ) {
              // D04：冲突并列展示，等用户明确选择 keep_old / use_new；不自动超时、不自动选边。
              const conflictLedger = cloneConstraintLedgerSafe(payload.constraintLedger) || ledgerBase;
              activeConstraintLedgerRef.current = cloneConstraintLedgerSafe(conflictLedger);
              setConstraintLedgerState(cloneConstraintLedgerSafe(conflictLedger));
              setPendingConflict({
                ledger: conflictLedger,
                conflicts: payload.conflicts.slice(),
                options: { stage: refine ? 'refine' : 'expand', requirement },
              });
              setRewriteCancel(null);
              setStreamCancel(null);
              setStreamText('');
              streamTextRef.current = '';
              setStreamPhase('');
              setRewriteError(t('conflictNeedsConfirm'));
              return true;
            }
            setPendingConflict(null);
            const responseLedger = cloneConstraintLedgerSafe(payload && payload.constraintLedger);
            if (responseLedger) {
              activeConstraintLedgerRef.current = responseLedger;
              setConstraintLedgerState(cloneConstraintLedgerSafe(responseLedger));
            }
            setRewriteCancel(null);
            setStreamCancel(null);
            setStreamText('');
            setRewrite(payload);
            setPoolDetailOpen(false);

            setRewriteAt(Date.now());
            setRewriteText(typeof payload.text === 'string' ? payload.text : '');
            recordInputBaseline('rewrite', typeof payload.id === 'string' ? payload.id : '');
            writeLockRef.current = false;
            // C07：>16KiB 不截断、不保存，保留本次生成文本并明确提示
            if (payload && (payload.persistError === 'result_too_large' || payload.code === 'result_too_large')) {
              setRewriteError(t('resultTooLargeUnsaved'));
            } else if (!windowTraceRef.current) {
              loadResults();
            }
            rewriteBaseRef.current = refine ? noticeBase : base;
            setRefineSource(sourceText);
            setRefineDraft('');
            setRewriteStale(false);
            setRewriteDraft('');
            setEditingRewrite(false);
            setEdited(false);
            setRestoredAt(0);
            setRestoredKind('');
            clearVersionUndo();
            setReviewOpen(false);
            setShowAllDefaults(false);
            setAnswerDrafts({});
            setOtherFor('');
            setFocusQuestion('');
            const version = buildRewriteVersion(payload, sourceText, Date.now());
            if (responseLedger && version.text.length > 0) {
              // D04：台账快照按版本唯一键存独立内存表，绝不写入版本对象/localStorage。
              constraintLedgerMemoryRef.current.set(
                rewriteVersionLedgerKey(version),
                cloneConstraintLedgerSafe(responseLedger),
              );
            }
            // C07/C09：trace、关闭持久化或无项目作用域时不写版本；按 projectId 命名空间存储
            if (version.text.length > 0 && !windowTraceRef.current && persistenceAllowedRef.current !== false && projectIdRef.current) {
              setVersions((previous) => {
                const next = [version, ...previous.filter((item) => item.text !== version.text)].slice(0, 5);
                writeRewriteVersions(projectIdRef.current, next, windowTraceRef.current, persistenceAllowedRef.current);
                return next;
              });
            } else if (windowTraceRef.current || persistenceAllowedRef.current === false) {
              setVersions([]);
            }
            announceLive('generate-done', t('liveGenerated'));
            return true;
          };

          const capabilities = await fetchRewriteCapabilities();
          const useStreaming = canUseRewriteCapabilities(capabilities);
          try {
            let payload = null;
            try {
              if (useStreaming) {
                payload = await runStreamRewrite(controller, requestBody, operationState);
              } else {
                payload = await runPlainRewrite(controller, requestBody, operationState);
              }
            } catch (cause) {
              const message = String((cause && cause.message) || cause);
              if (cause && cause.name === 'StaleResult') throw cause;
              const aborted = (cause && cause.name === 'AbortError') || /abort/i.test(message);
              if (cancelRequestedRef.current && aborted) throw cause;
              if (cause && cause.name === 'AccessDenied') throw cause;
              const uncertain =
                Boolean(cause) &&
                (cause.name === 'StreamProbeTimeout' ||
                  cause.name === 'StreamUnavailable' ||
                  cause.name === 'StreamConnectionError' ||
                  cause.name === 'PlainConnectionError');
              const partialInterrupted = Boolean(
                useStreaming &&
                  streamTextRef.current.length > 0 &&
                  cause &&
                  cause.name === 'StreamConnectionError' &&
                  cause.partialReceived === true,
              );
              if (!cancelRequestedRef.current && uncertain && !partialInterrupted) {
                // D06：不 abort、不自动回退/重发；先查同一 operationId 状态，再按分支复用或报状态不明。
                setStreamPhase('');
                const resolved = await resolveUncertainOperation(
                  controller,
                  requestBody,
                  operationState,
                  cause.connectionUndelivered === true,
                );
                if (resolved.payload) {
                  payload = resolved.payload;
                } else {
                  throw Object.assign(new Error(t(resolved.errorKey || 'operationStatusUnknown')), {
                    name: 'OperationUncertain',
                    errorKey: resolved.errorKey,
                  });
                }
              } else {
                throw cause;
              }
            }
            if (!acceptPayload(payload)) return;
          } catch (cause) {
            const message = String((cause && cause.message) || cause);
            if (cause && cause.name === 'StaleResult') {
              const currentActive = activeRewriteRequestRef.current;
              const supersededByNewer = Boolean(
                currentActive &&
                  (currentActive.requestId !== requestId ||
                    currentActive.draftVersionId !== draftVersionId ||
                    currentActive.sessionId !== WINDOW_SESSION_ID),
              );
              if (!supersededByNewer) {
                setRewriteCancel(null);
                setStreamCancel(null);
                setStreamText('');
                streamTextRef.current = '';
                setStreamPhase('');
                setRewriteError(t('outcomeStaleResult'));
              }
              return;
            }
            // D09：流式已收到至少一个 delta 后连接中断：半成品只能留在当前窗口内存区，按未完成草稿处理。
            const partialInterrupted = Boolean(
              useStreaming &&
                streamTextRef.current.length > 0 &&
                cause &&
                cause.name === 'StreamConnectionError' &&
                cause.partialReceived === true,
            );
            if (partialInterrupted) {
              const partial = streamTextRef.current;
              const durationMs = Math.max(0, Date.now() - startedAt);
              setRewriteCancel(null);
              setStreamCancel(
                buildIncompleteDraft({
                  at: Date.now(),
                  durationMs,
                  text: partial,
                  requestId,
                  draftVersionId,
                  reason: 'connection_lost',
                }),
              );
              setRewriteError('');
              announceLive('generate-failed', t('liveGenerateFailed'));
              return;
            }
            // 主动取消不是错误：保留已出的增量文本，不弹红字；不落盘由 host 保证。
            if ((cause && cause.name === 'AbortError') || /abort/i.test(message)) {
              if (cancelRequestedRef.current) {
                const partial = streamTextRef.current;
                const durationMs = Math.max(0, Date.now() - startedAt);
                if (useStreaming && partial.length > 0) {
                  // D09：仅流式收到过 delta 时保留半成品；独立内存区，不写 versions/localStorage/results/history。
                  setStreamCancel(
                    buildIncompleteDraft({
                      at: Date.now(),
                      durationMs,
                      text: partial,
                      requestId,
                      draftVersionId,
                      reason: 'user_cancel',
                    }),
                  );
                  setRewriteCancel(null);
                } else {
                  // 非流式取消或首段前取消：保留上一份完整稿，不伪造半成品草稿。
                  setRewriteCancel({ at: Date.now(), durationMs });
                }
                announceLive('generate-cancelled', t('liveGenerateCancelled'));
              }
              return;
            }
            setRewriteCancel(null);
            // 失败不得留半截文本：错误态与降级卡都按完整结果走
            setStreamCancel(null);
            setStreamText('');
            streamTextRef.current = '';
            setRewriteError(message);
            announceLive('generate-failed', t('liveGenerateFailed'));
          } finally {
            const active = activeRewriteRequestRef.current;
            const isActiveRequest = Boolean(
              active && active.requestId === requestId && active.draftVersionId === draftVersionId,
            );
            const ownsUi = abortRef.current === controller || abortRef.current === null;
            if (ownsUi) {
              setRewriting(false);
              setStreamPhase('');
              setStreamRetry(null);
              setStreamText('');
            }
            if (abortRef.current === controller) abortRef.current = null;
            if (isActiveRequest) activeRewriteRequestRef.current = null;
            if (ownsUi || isActiveRequest) cancelRequestedRef.current = false;
          }
        }

        /** D04：并列冲突的用户明确选择；带 conflictResolutions + 原台账发起确认请求（最多 1 次模型调用）。 */
        async function resolveConstraintConflict(conflictId, choice) {
          const pending = pendingConflict;
          if (!pending || !conflictId) return;
          if (choice !== 'keep_old' && choice !== 'use_new') return;
          const ledger = cloneConstraintLedgerSafe(pending.ledger);
          if (!ledger) return;
          const resume = pending.options && typeof pending.options === 'object' ? pending.options : { stage: 'expand' };
          setRewriteError('');
          const nextOptions =
            resume.stage === 'refine'
              ? {
                  stage: 'refine',
                  requirement: typeof resume.requirement === 'string' ? resume.requirement : '',
                  conflictResolutions: [{ conflictId, choice }],
                  ledgerOverride: ledger,
                }
              : {
                  stage: 'expand',
                  conflictResolutions: [{ conflictId, choice }],
                  ledgerOverride: ledger,
                };
          await requestRewrite(nextOptions);
        }

        function cancelRewrite() {
          const controller = abortRef.current;
          if (!controller) return;
          cancelRequestedRef.current = true;
          abortRef.current = null;
          activeRewriteRequestRef.current = null;
          try {
            controller.abort();
          } catch {
            // 已结束的请求忽略
          }
          announceLive('generate-cancelled', t('liveGenerateCancelled'));
          // D05：取消后提升本地草稿版本并 best-effort 公告，旧响应即使到达也因三元组不匹配被丢弃。
          const draftVersionId = nextDraftVersionId();
          draftVersionRef.current = draftVersionId;
          announceDraftVersion(draftVersionId, clientContentHash(activeDraftTextRef.current || ''));
        }

        /** partial=true：取消时已经流出正文，主文案要区别于「什么都没留下」 */
        function cancelNotice(partial) {
          const duration = formatDuration(partial ? streamCancel && streamCancel.durationMs : rewriteCancel && rewriteCancel.durationMs);
          return h(
            'div',
            {
              className: 'pe-note is-cancelled',
              key: partial ? 'rewrite-cancelled-partial' : 'rewrite-cancelled',
              'data-pe-cancel': 'true',
              'data-pe-cancel-partial': partial ? 'true' : 'false',
              role: 'status',
              'aria-live': 'polite',
            },
            h(
              'div',
              { className: 'pe-hrow' },
              h('span', null, `${partial ? t('cancelledPartial') : t('cancelled')} · ${duration}`),
              h('span', { className: 'pe-spacer' }),
              h(
                'span',
                { className: 'pe-hint' },
                partial ? t('cancelPartialKept') : rewrite ? t('cancelKeptLast') : t('cancelNoResult'),
              ),
            ),
          );
        }

        function autoDetect(confirmed) {
          const key = quickKey.trim();
          if (key.length === 0) {
            setQuickError(t('quickPlaceholder'));
            return;
          }
          // C05：权限先在本地拦截，未授权/受限白名单不发任何请求
          if (policy && (!policyAllowed || !policy.channels || !policy.channels.cloudEnabled || !policy.channels.ownKey)) {
            setAutoConfirmOpen(false);
            setQuickError(`${t('policyNotAllowedReason')}：${policyReasonLabel(policy.allowed === false ? policy.reason : 'channel_not_allowed')}`);
            return;
          }
          if (policy && policy.channels && policy.channels.profiles !== 'all') {
            setAutoConfirmOpen(false);
            setQuickError(t('policyAutoNeedsAll'));
            return;
          }
          // 必须点击确认后才真正发送 confirm:true
          if (confirmed !== true) {
            setQuickError('');
            setAutoConfirmOpen(true);
            return;
          }
          setAutoConfirmOpen(false);
          setQuickBusy(true);
          setQuickError('');
          fetch(`${API}/providers/auto`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ apiKey: key, confirm: true }),
          })
            .then((response) => response.json())
            .then((value) => {
              setQuickBusy(false);
              if (!value || value.ok === false) {
                setQuickError(value && value.error === 'confirmation_required' ? t('providerAutoConfirm') : policyDeniedForResponse(value));
                return;
              }
              setQuickKey('');
              setQuickOpen(false);
              loadProfiles();
              flash(
                t('quickOk')
                  .replace('{name}', value.vendor || value.item.name)
                  .replace('{model}', value.item.model),
              );
            })
            .catch((cause) => {
              setQuickBusy(false);
              setQuickError(String((cause && cause.message) || cause));
            });
        }

        function loadHealth() {
          fetch(`${API}/providers/health`, { headers: { accept: 'application/json' } })
            .then((response) => response.json())
            .then((value) => {
              if (value && value.ok && Array.isArray(value.items)) setProviderHealth(value.items);
            })
            .catch(() => {});
        }

        function loadProfiles() {
          fetch(`${API}/providers`, { headers: { accept: 'application/json' } })
            .then((response) => response.json())
            .then((value) => {
              if (value && value.ok) {
                setProfiles(Array.isArray(value.items) ? value.items : []);
                setActiveProfileId(value.activeId ?? null);
                const fallback = value.globalFallback;
                setGlobalFallback({
                  enabled: Boolean(fallback && fallback.enabled === true),
                  order: Array.isArray(fallback && fallback.order) ? fallback.order.filter((id) => typeof id === 'string') : [],
                });
                loadHealth();
              }
            })
            .catch(() => {});
        }

        function emptyDraft() {
          return {
            id: '',
            name: '',
            baseURL: 'https://api.deepseek.com',
            apiKey: '',
            model: 'deepseek-chat',
            modelPoolText: '',
            backupTimeoutSec: '',
            modelTimeoutsText: '',
            persisted: null,
          };
        }

        function parsePoolText(value) {
          const seen = new Set();
          return String(value || '')
            .split(/\r?\n/)
            .map((item) => item.trim())
            .filter((item) => {
              if (!item || seen.has(item)) return false;
              seen.add(item);
              return true;
            })
            .slice(0, 40);
        }

        function parseModelTimeoutText(value) {
          const out = {};
          for (const raw of String(value || '').split(/\r?\n/)) {
            const match = raw.trim().match(/^([^\s=]+)\s*=\s*(\d{1,3})$/);
            if (!match) continue;
            const seconds = Number(match[2]);
            if (!Number.isFinite(seconds) || seconds < 5 || seconds > 90) continue;
            out[match[1]] = Math.round(seconds * 1000);
          }
          return Object.keys(out).length > 0 ? out : null;
        }

        function setPoolModels(models) {
          if (!editing) return;
          setEditing({ ...editing, modelPoolText: models.join('\n') });
          setPoolTest(null);
        }

        function importChatModels() {
          if (!editing || poolSaving) return;
          const models = chatModelIds.slice(0, 40);
          if (models.length === 0) {
            setProviderError(t('providerPoolImportEmpty'));
            return;
          }
          const draft = { ...editing, modelPoolText: models.join('\n') };
          setEditing(draft);
          setPoolTest(null);
          setProviderError('');
          const baseline = editing.persisted;
          const unchanged =
            Boolean(editing.id && baseline) &&
            ['name', 'baseURL', 'model'].every(
              (field) => String(editing[field] || '').trim() === String(baseline[field] || '').trim(),
            );
          if (!unchanged) {
            flash(t('providerPoolNeedsSave').replace('{count}', String(models.length)));
            return;
          }
          // 导入即保存：只有“配置身份/地址/主模型”没变时才自动保存，避免把改名/换地址偷偷提交；
          // 失败时保留 textarea 与表单，不关闭编辑态。
          saveProfile({ auto: true, draft });
        }

        function movePoolModel(index, delta) {
          const models = parsePoolText(editing && editing.modelPoolText);
          const target = index + delta;
          if (target < 0 || target >= models.length) return;
          const next = [...models];
          const [item] = next.splice(index, 1);
          next.splice(target, 0, item);
          setPoolModels(next);
        }

        function testPoolPrefix() {
          if (!editing || poolTesting) return;
          const models = parsePoolText(editing.modelPoolText).slice(0, 3);
          if (models.length === 0) {
            setProviderError(t('providerPoolImportEmpty'));
            return;
          }
          const body = {
            ...(editing.id ? { id: editing.id } : {}),
            name: editing.name,
            baseURL: editing.baseURL,
            apiKey: editing.apiKey,
            model: editing.model,
          };
          setPoolTesting(true);
          setPoolTest(null);
          Promise.all(
            models.map((model) =>
              fetch(`${API}/providers/test`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ ...body, model }),
              })
                .then((response) => response.json())
                .then((value) => ({ model, ok: Boolean(value && value.ok), latencyMs: Number(value && value.latencyMs) || 0 }))
                .catch(() => ({ model, ok: false, latencyMs: 0 })),
            ),
          )
            .then((results) => {
              setPoolTest(results);
              setPoolTesting(false);
              flash(
                t('providerPoolTestResult')
                  .replace('{ok}', String(results.filter((item) => item.ok).length))
                  .replace('{total}', String(results.length)),
              );
            })
            .catch(() => setPoolTesting(false));
        }

        function resetModelHealth() {
          const profileId = activeProfileId || '';
          fetch(`${API}/providers/health/reset`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(profileId ? { profileId } : {}),
          })
            .then((response) => response.json())
            .then((value) => {
              if (!value || value.ok === false) {
                setProviderError((value && value.error) || t('failed'));
                return;
              }
              loadHealth();
              flash(t('healthReset'));
            })
            .catch((cause) => setProviderError(String((cause && cause.message) || cause)));
        }

        function saveProfile(options) {
          if (!editing || poolSaving) return;
          const auto = Boolean(options && options.auto);
          const draft = options && options.draft ? options.draft : editing;
          setProviderError('');
          setPoolSaving(true);
          fetch(`${API}/providers`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              id: draft.id || undefined,
              name: draft.name,
              baseURL: draft.baseURL,
              apiKey: draft.apiKey,
              model: draft.model,
              modelPool: parsePoolText(draft.modelPoolText),
              // 空 = 清除，回到默认 20s；服务端把 null 当显式清除
              backupTimeoutMs: String(draft.backupTimeoutSec || '').trim() === ''
                ? null
                : Math.round(Number(draft.backupTimeoutSec) * 1000),
              // 0.48：per-model 覆盖；空 = 全部继承 profile 级备用超时
              modelTimeouts: parseModelTimeoutText(draft.modelTimeoutsText),
            }),
          })
            .then((response) => response.json())
            .then((value) => {
              if (!value || value.ok === false) {
                setProviderError((value && value.error) || t('failed'));
                return;
              }
              if (auto) {
                // 请求飞行期间用户可能又改了表单；只把仍与提交快照一致的编辑态标记为已保存。
                const savedItem = value.item || {};
                setEditing((prev) => {
                  if (!prev || prev.id !== draft.id) return prev;
                  const stillSame =
                    prev.name === draft.name &&
                    prev.baseURL === draft.baseURL &&
                    prev.model === draft.model &&
                    prev.modelPoolText === draft.modelPoolText &&
                    prev.backupTimeoutSec === draft.backupTimeoutSec &&
                    prev.modelTimeoutsText === draft.modelTimeoutsText &&
                    prev.apiKey === draft.apiKey;
                  if (!stillSame) return prev;
                  return {
                    ...prev,
                    persisted: {
                      ...(prev.persisted || {}),
                      name: savedItem.name ?? prev.name,
                      baseURL: savedItem.baseURL ?? prev.baseURL,
                      model: savedItem.model ?? prev.model,
                    },
                    autoSavedAt: Date.now(),
                  };
                });
                loadProfiles();
                flash(
                  value.formatOnly === true
                    ? t('providerPoolSavedFormatOnly').replace('{count}', String(parsePoolText(draft.modelPoolText).length))
                    : t('providerPoolSaved').replace('{count}', String(parsePoolText(draft.modelPoolText).length)),
                );
                return;
              }
              setEditing(null);
              setProviderError('');
              setQuickOpen(false);
              loadProfiles();
              flash(value.formatOnly === true ? t('providerSavedFormatOnly') : t('providerSaved'));
            })
            .catch((cause) => setProviderError(String((cause && cause.message) || cause)))
            .finally(() => setPoolSaving(false));
        }

        function activateProfile(id) {
          setProviderError('');
          fetch(`${API}/providers/active`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id }),
          })
            .then((response) => response.json())
            .then((value) => {
              if (value && value.ok) {
                setActiveProfileId(value.activeId ?? null);
                setClearActiveArmed(false);
                loadProfiles();
                const activated = id === null ? t('activeCleared') : t('providerActivated');
                flash(value.notice ? `${activated} · ${value.notice}` : activated);
              }
            })
            .catch((cause) => setProviderError(String((cause && cause.message) || cause)));
        }

        function saveGlobalFallback(next) {
          setProviderError('');
          fetch(`${API}/providers/fallback`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: next.enabled === true, order: next.order || [] }),
          })
            .then((response) => response.json())
            .then((value) => {
              if (!value || value.ok === false) {
                setProviderError((value && value.error) || t('failed'));
                return;
              }
              setGlobalFallback(value.globalFallback || { enabled: false, order: [] });
              flash(value.notice ? `${t('globalFallbackSaved')} · ${value.notice}` : t('globalFallbackSaved'));
            })
            .catch((cause) => setProviderError(String((cause && cause.message) || cause)));
        }

        function toggleGlobalFallback() {
          if (globalFallback.enabled) {
            saveGlobalFallback({ enabled: false, order: globalFallback.order });
            return;
          }
          const candidates = profiles.filter((item) => item.id !== activeProfileId).slice(0, 3).map((item) => item.id);
          const order = globalFallback.order.length > 0 ? globalFallback.order : candidates;
          if (order.length === 0) {
            setProviderError(t('globalFallbackNeedTwo'));
            return;
          }
          setProviderError('');
          setFallbackConfirmOpen(true);
        }

        function toggleFallbackOrder(id) {
          const selected = globalFallback.order.includes(id);
          const nextOrder = selected
            ? globalFallback.order.filter((item) => item !== id)
            : [...globalFallback.order, id].slice(0, 3);
          if (globalFallback.enabled && nextOrder.length === 0) {
            setProviderError(t('globalFallbackNeedOrder'));
            return;
          }
          saveGlobalFallback({ enabled: globalFallback.enabled, order: nextOrder });
        }

        function activateFallback(target) {
          if (!target || fallbackSwitching) return;
          setFallbackSwitchError('');
          setFallbackSwitching(target.id);
          fetch(`${API}/providers/active`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: target.id }),
          })
            .then((response) => response.json())
            .then((value) => {
              if (!value || value.ok === false) {
                // 失败不落半状态：activeId 仍保持原值，卡片保留，只显示回滚提示。
                setFallbackSwitchError(t('fallbackSwitchFailed'));
                return;
              }
              setActiveProfileId(value.activeId ?? target.id);
              loadProfiles();
              setRewrite(null);
              setRewriteText('');
              setRewriteAt(0);
              setRewriteError('');
              setRewriteCancel(null);
              setFallbackDetailOpen(false);
              flash(
                value.notice
                  ? `${t('fallbackActivated').replace('{name}', target.name)} · ${value.notice}`
                  : t('fallbackActivated').replace('{name}', target.name),
              );
            })
            .catch(() => setFallbackSwitchError(t('fallbackSwitchFailed')))
            .finally(() => setFallbackSwitching(''));
        }

        function testProfile(target) {
          const key = target.id || 'draft';
          const checkedAt = Date.now();
          setTestingId(key);
          setProviderError('');
          const body = target.id
            ? { id: target.id }
            : { name: target.name, baseURL: target.baseURL, apiKey: target.apiKey, model: target.model };
          fetch(`${API}/providers/test`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
            .then((response) => response.json())
            .then((value) => {
              setTestingId('');
              const modelExists = value && value.modelExists === true ? true : value && value.modelExists === false ? false : null;
              const modelCount = value && Number.isFinite(Number(value.modelCount)) ? Number(value.modelCount) : null;
              if (value && value.ok) {
                // 只记在本次客户端会话；不新增后端字段，重启后回到「未检查」
                setProviderChecks((prev) => ({
                  ...prev,
                  [key]: { ok: true, at: checkedAt, latencyMs: Number(value.latencyMs ?? 0), modelExists, modelCount },
                }));
                const countText = modelCount ? ` · ${t('modelCountLabel').replace('{count}', String(modelCount))}` : '';
                flash(`${t('testOk').replace('{ms}', String(value.latencyMs ?? 0))}${countText}`);
              } else {
                const denied = value && (value.error === 'access_denied' || value.error === 'channel_not_allowed' || value.error === 'provider_not_allowed');
                const label = denied ? policyDeniedForResponse(value) : ((value && (value.errorLabel || value.error)) || t('failed'));
                const action = value && value.errorAction;
                const message = action ? `${label} · ${action}` : label;
                setProviderChecks((prev) => ({ ...prev, [key]: { ok: false, at: checkedAt, error: message, modelExists, modelCount } }));
                // 模型不在可见列表是信息，不是错误；不要再用红色错误条压住表单。
                if (modelExists !== false) setProviderError(message);
              }
            })
            .catch((cause) => {
              setTestingId('');
              const message = String((cause && cause.message) || cause);
              setProviderChecks((prev) => ({ ...prev, [key]: { ok: false, at: checkedAt, error: message, modelExists: null, modelCount: null } }));
              setProviderError(message);
            });
        }

        function canFetchModels() {
          return Boolean(editing && (editing.id || editing.apiKey.trim().length > 0));
        }

        function filteredModelOptions() {
          const current = String((editing && editing.model) || '').trim();
          if (current.length === 0 || modelOptions.includes(current)) return modelOptions;
          const query = current.toLowerCase();
          return modelOptions.filter((id) => id.toLowerCase().includes(query)).slice(0, 100);
        }

        function fetchModelOptions() {
          if (!editing || !canFetchModels()) {
            if (editing) setModelListError(t('modelKeyFirst'));
            return;
          }
          const requestId = modelRequestRef.current + 1;
          modelRequestRef.current = requestId;
          if (modelAbortRef.current) modelAbortRef.current.abort();
          const controller = new AbortController();
          modelAbortRef.current = controller;
          setModelLoading(true);
          setModelListError('');
          setModelOptions([]);
          setChatModelIds([]);
          setModelListOpen(false);
          setModelRecommended('');
          setModelListCount(null);
          fetch(`${API}/providers/models`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              id: editing.id || undefined,
              baseURL: editing.baseURL,
              apiKey: editing.apiKey,
            }),
          })
            .then((response) => response.json())
            .then((value) => {
              if (requestId !== modelRequestRef.current) return;
              setModelLoading(false);
              modelAbortRef.current = null;
              if (!value || value.ok === false) {
                setModelOptions([]);
                setChatModelIds([]);
                setModelListOpen(false);
                setModelListCount(null);
                const denied = value && (value.error === 'access_denied' || value.error === 'channel_not_allowed' || value.error === 'provider_not_allowed');
                setModelListError(denied ? policyDeniedForResponse(value) : ((value && value.error) || t('failed')));
                return;
              }
              const ids = Array.isArray(value.items)
                ? value.items.map((item) => String((item && item.id) || '')).filter((id) => id.length > 0).slice(0, 100)
                : [];
              const chatIds = Array.isArray(value.items)
                ? value.items
                    .filter((item) => item && item.chat === true)
                    .map((item) => String(item.id || ''))
                    .filter((id) => id.length > 0)
                : [];
              const recommended = typeof value.recommended === 'string' ? value.recommended : '';
              setModelOptions(ids);
              setChatModelIds(chatIds);
              setModelRecommended(recommended);
              setModelListCount(Number.isFinite(Number(value.count)) ? Number(value.count) : ids.length);
              setModelListError('');
              setModelListOpen(ids.length > 0);
              if (ids.length > 0) {
                setEditing((prev) => {
                  if (!prev) return prev;
                  const current = String(prev.model || '').trim();
                  if (recommended && (!current || !ids.includes(current))) return { ...prev, model: recommended };
                  return prev;
                });
              }
            })
            .catch((cause) => {
              if (requestId !== modelRequestRef.current) return;
              if ((cause && cause.name) === 'AbortError') return;
              setModelLoading(false);
              modelAbortRef.current = null;
              setModelOptions([]);
              setChatModelIds([]);
              setModelListOpen(false);
              setModelListCount(null);
              setModelListError(String((cause && cause.message) || cause));
            });
        }

        /**
         * 上次使用：results.jsonl 只记 provider + model，不记配置 id。
         * profile 通道的结果按 model 回配到具体配置；能直接匹配 id/名称的结果也兼容。
         */
        const taRef = React.useRef(null);

        // E01：源输入框折叠时，先展开并在渲染后聚焦/选中待定位的 quote 范围。
        React.useEffect(() => {
          const pending = keyReqJumpRef.current;
          if (!pending) return;
          const el = taRef.current;
          if (!el) return;
          const range = locateClientKeyQuoteRange(text, pending);
          if (!range) {
            keyReqJumpRef.current = null;
            return;
          }
          keyReqJumpRef.current = null;
          if (typeof el.focus === 'function') el.focus();
          if (typeof el.setSelectionRange === 'function') el.setSelectionRange(range.start, range.end);
          if (typeof el.scrollIntoView === 'function') {
            try {
              el.scrollIntoView({ block: 'center' });
            } catch {
              // 测试环境无布局实现时忽略
            }
          }
        }, [sourceFoldOpen, text, rewrite]);

        function lastUsedAtForProfile(item) {
          let latest = 0;
          results.forEach((record) => {
            const byProfile = record.provider === 'profile' && record.model === item.model;
            const byIdentity = record.provider === item.id || record.provider === item.name;
            if (!byProfile && !byIdentity) return;
            const at = timestampValue(record.at);
            if (at > latest) latest = at;
          });
          return latest;
        }

        function createdAtForProfile(item) {
          const parsed = Date.parse(String(item.createdAt || ''));
          return Number.isFinite(parsed) ? parsed : 0;
        }

        function healthEntryFor(item) {
          if (!item) return null;
          return providerHealth.find((entry) => entry.profileId === item.id && entry.model === item.model) || null;
        }

        function healthLabel(entry) {
          if (!entry) return '';
          if (entry.status === 'ok') return t('providerHealthOk');
          if (entry.status === 'quota') return t('providerHealthQuota');
          if (entry.status === 'rate') return t('providerHealthRate');
          return t('providerHealthError');
        }

        function fallbackCount(item) {
          if (Array.isArray(item.modelPool)) return item.modelPool.length;
          return item.fallbackModel ? 1 : 0;
        }

        function formatRetryTime(value) {
          const parsed = Date.parse(String(value || ''));
          if (!Number.isFinite(parsed)) return '—';
          return new Date(parsed).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        }

        function modelFallbackText(fallback, modelSource) {
          const sourceText = modelSourceFallbackBannerText(fallback, modelSource, t);
          if (sourceText) return sourceText;
          const index = Number.isFinite(Number(fallback && fallback.index)) ? Number(fallback.index) : 2;
          const key = fallback && fallback.reason === 'quota' ? 'modelFallbackBanner' : 'modelFallbackUnavailable';
          const target =
            fallback && fallback.scope === 'provider' && fallback.toProviderName
              ? `${fallback.toProviderName} · ${fallback.to}`
              : String(fallback && fallback.to ? fallback.to : '');
          return t(key)
            .replace('{to}', target)
            .replace('{index}', String(index));
        }

        /** 当前置顶；其余按上次使用倒序；从未使用按创建时间倒序。只在前端排。 */
        function orderedProfiles() {
          const lastUsed = new Map(profiles.map((item) => [item.id, lastUsedAtForProfile(item)]));
          return [...profiles].sort((a, b) => {
            if (a.id === activeProfileId) return -1;
            if (b.id === activeProfileId) return 1;
            const usedA = lastUsed.get(a.id) || 0;
            const usedB = lastUsed.get(b.id) || 0;
            if (usedA !== usedB) return usedB - usedA;
            return createdAtForProfile(b) - createdAtForProfile(a);
          });
        }

        function tierName(key) {
          if (key === 'light') return t('tierLean');
          if (key === 'deep') return t('tierDeep');
          return t('tierStandard');
        }

        /** 关闭抽屉并把焦点还给 dock 触发器，键盘用户不会掉到文档开头 */
        function closePanel() {
          if (leaveGuard || restoreCandidate) return;
          if (draftIsDirty()) {
            requestLeave('close');
            return;
          }
          commitClose();
        }

        /** 从子视图返回段视图，焦点回 ⋯ */
        function backToSection() {
          setOverlay(null);
          setMenuOpen(false);
          setEditing(null);
          setProviderError('');
          setClearActiveArmed(false);
          setQuickOpen(false);
          setQuickError('');
          if (menuBtnRef.current) menuBtnRef.current.focus();
        }

        /** 唯一生成入口：按当前页签决定走第一段还是第二段 */
        function generateCurrent() {
          if (!policyAllowed) {
            if (tab === 'full') setRewriteError(policyDenyMessage(policy && policy.reason));
            else setError(policyDenyMessage(policy && policy.reason));
            return;
          }
          if (tab === 'full') {
            // 过期不是错误：旧基底不能继续扩写，先回第一段按当前文本重生成约束
            if (stale) {
              setError('');
              setErrorDetailOpen(false);
              setTab('notice');
              void requestConstraints(text);
              return;
            }
            void requestRewrite();
            return;
          }
          void requestConstraints(text);
        }

        /**
         * 抽屉级键位。挂 drawer 而不是 window：抽屉外的按键插件一概看不到，
         * 宿主输入框里的 Cmd+Enter 发送因此不会被吃掉。
         */
        function onDrawerKey(event) {
          // E05：IME 组合期间（含 compositionend 后同一次 Enter）不触发送出/关闭/导航快捷键。
          if (compositionShortcutBlocked(event)) return;
          if (event.key === 'Escape') {
            event.stopPropagation();
            if (writeGuardRef.current) {
              cancelWriteGuard();
              return;
            }
            if (restoreCandidate) {
              cancelRestore();
              return;
            }
            if (leaveGuard) {
              cancelLeave();
              return;
            }
            if (menuOpen) {
              setMenuOpen(false);
              const menuTrigger = menuBtnRef.current;
              if (menuTrigger && isVisibleFocusableElement(menuTrigger)) focusElementSafely(menuTrigger);
              return;
            }
            if (clearResultsArmed) {
              cancelClearResultsArmed();
              return;
            }
            if (overlay === 'history' && resultDetail) {
              closeResultDetail();
              return;
            }
            if (editingRewrite) {
              cancelRewriteEdit();
              return;
            }
            closePanel();
            return;
          }
          if (event.altKey && event.key === 'ArrowLeft') {
            event.preventDefault();
            if (overlay === 'history' && resultDetail) {
              closeResultDetail();
              return;
            }
            backToSection();
            return;
          }
          // 与宿主零重叠的兜底键
          if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key === 'Enter') {
            event.preventDefault();
            generateCurrent();
            return;
          }
          // 只在焦点位于抽屉内 textarea 时接管，并只提示一次
          if (
            (event.metaKey || event.ctrlKey) &&
            !event.shiftKey &&
            event.key === 'Enter' &&
            event.target &&
            event.target.tagName === 'TEXTAREA'
          ) {
            event.preventDefault();
            event.stopPropagation();
            // 编辑框里的 Ctrl/⌘+Enter 是保存，不应误触发生成
            if (editingRewrite) {
              saveRewriteEdit();
              return;
            }
            if (!hintShown.current) {
              hintShown.current = true;
              flash(t('ctrlEnterHint'));
            }
            generateCurrent();
          }
        }

        /** 分隔条键盘：±8 / Shift±40 / Home 320 / End 560 */
        function onGripKey(event) {
          const step = event.shiftKey ? 40 : 8;
          if (event.key === 'ArrowLeft') setWidth((w) => Math.min(MAX_W, w + step));
          else if (event.key === 'ArrowRight') setWidth((w) => Math.max(MIN_W, w - step));
          else if (event.key === 'Home') setWidth(MIN_W);
          else if (event.key === 'End') setWidth(MAX_W);
          else return;
          event.preventDefault();
          commitWidth();
        }

        function requestRemove(id) {
          setConfirmingId(id);
        }

        function cancelClearResultsArmed() {
          setClearResultsArmed(false);
          pendingFocusIntentRef.current = 'clear-results-or-body';
        }

        /** 结果列表只拿摘要；点开时再取全文，避免一次渲染 16KB × 20。 */
        function openResultDetail(item) {
          if (!item || typeof item.id !== 'string') return;
          // C3-fix-1 D3：trace 窗口早退，不发详情请求；服务端同样按 viewerSessionId/sessionId 阻断
          if (windowTraceRef.current) {
            setResultDetail(null);
            setResultDetailLoading(false);
            return;
          }
          resultDetailReturnIdRef.current = item.id;
          setResultDetail(null);
          setResultDetailView('sections');
          setResultDetailLoading(true);
          setResultsError('');
          fetch(
            `${API}/results/${encodeURIComponent(item.id)}?viewerSessionId=${encodeURIComponent(WINDOW_SESSION_ID)}`,
            { headers: { accept: 'application/json' } },
          )
            .then((response) => response.json())
            .then((value) => {
              if (value && value.ok && value.item) setResultDetail(value.item);
              else setResultsError(t('resultsLoadFailed'));
            })
            .catch(() => setResultsError(t('resultsLoadFailed')))
            .finally(() => setResultDetailLoading(false));
        }

        function closeResultDetail() {
          const hadDetail = Boolean(resultDetail);
          setResultDetail(null);
          setResultDetailView('sections');
          setResultDetailLoading(false);
          if (hadDetail) pendingFocusIntentRef.current = 'result-detail-or-body';
        }

        function clearResultsNow() {
          setClearingResults(true);
          setResultsError('');
          fetch(`${API}/results`, { method: 'DELETE' })
            .then((response) => response.json())
            .then((value) => {
              if (value && value.ok) {
                setResults([]);
                setResultDetail(null);
                setClearResultsArmed(false);
                flash(t('clearResultsDone'));
              } else {
                setResultsError(t('clearResultsFailed'));
              }
            })
            .catch(() => setResultsError(t('clearResultsFailed')))
            .finally(() => setClearingResults(false));
        }

        function resultProviderLabel(provider) {
          if (provider === 'host-llm') return t('rewriteCloud');
          if (provider === 'deepseek-api') return t('rewriteDirect');
          if (provider === 'profile') return t('models');
          if (provider === 'local-template' || provider === '') return t('rewriteLocal');
          return provider;
        }

        /** C08：打开确认框并拉取清理范围预览（只读）。 */
        function armCleanup() {
          setCleanupArmed(true);
          setCleanupError('');
          setCleanupPreview(null);
          setCleanupPreviewError(false);
          fetch(`${API}/cleanup`, { headers: { accept: 'application/json' } })
            .then((response) => response.json())
            .then((value) => {
              if (value && value.ok === true && Array.isArray(value.layers)) setCleanupPreview(value);
              else setCleanupPreviewError(true);
            })
            .catch(() => setCleanupPreviewError(true));
        }

        /** C08：POST /cleanup 逐层回执；客户端版本层由本窗口清理后合并；部分失败不宣称全部清空。 */
        async function runCleanupNow() {
          if (cleanupBusy) return;
          setCleanupBusy(true);
          setCleanupError('');
          try {
            const response = await fetch(`${API}/cleanup`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({ scope: 'all_text', confirm: true }),
            });
            const payload = await response.json().catch(() => null);
            if (!response.ok || !payload || !Array.isArray(payload.layers)) {
              setCleanupError(t('cleanupFailed'));
              return;
            }
            if (payload.error === 'cleanup_epoch_failed') {
              setCleanupReceipt(payload);
              setCleanupError(t('cleanupEpochFailed'));
              return;
            }
            const clientOutcome = clearClientRewriteVersions(
              windowTraceRef.current,
              persistenceAllowedRef.current,
            );
            const merged = mergeClientCleanupReceipt(payload, clientOutcome);
            setCleanupReceipt(merged);
            // C4-fix-1：客户端版本层已清空时，即使服务端其他层部分失败，也立即同步清空本窗口内存版本与 undo；
            // 其余历史/结果/详情/关闭确认框/全清提示仍严格走 merged.ok===true && merged.partial!==true。
            if (clientOutcome.status === 'cleared') {
              setVersions([]);
              clearVersionUndo();
              constraintLedgerMemoryRef.current.clear();
              activeConstraintLedgerRef.current = null;
              setConstraintLedgerState(null);
              setPendingConflict(null);
              clearInputBaselines();
              cancelWriteGuard();
              // E6a/A-94：清理删除 pe.scenarioPrefs.* 后同步重置内存场景选择
              setAdReviewEnabled(false);
              setListingFactEnabled(false);
              setBuyerReplyEnabled(false);
              setScenarioPrefSaved('');
            }
            if (merged.ok === true && merged.partial !== true) {
              setVersions([]);
              setHistory([]);
              setResults([]);
              setResultCounts({ matched: 0, total: 0 });
              setResultDetail(null);
              setResultDetailView('sections');
              setFull(null);
              setRewrite(null);
              setNotice(null);
              clearVersionUndo();
              setUndo(null);
              setCleanupArmed(false);
              flash(t('cleanupDone'));
              void loadState();
            } else {
              setCleanupError(t('cleanupPartialFailed'));
            }
          } catch {
            setCleanupError(t('cleanupFailed'));
          } finally {
            setCleanupBusy(false);
          }
        }

        function confirmRemove(id) {
          setConfirmingId(null);
          setProviderError('');
          fetch(`${API}/providers?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
            .then((response) => response.json())
            .then((value) => {
              if (value && value.ok) {
                loadProfiles();
                flash(t('providerRemoved'));
              } else {
                setProviderError((value && value.error) || t('failed'));
              }
            })
            .catch((cause) => setProviderError(String((cause && cause.message) || cause)));
        }

        function switchSource(next) {
          // 0.12 起第二段固定走扩写引擎；保留函数只为旧调用点不报错，不再切换或请求。
          // 0.19 仍然守住这条离开路径：dirty 时先确认，确认后才清空编辑态。
          if (requestLeave('source', next)) return;
        }

        /** 恢复某个历史改写版本：只换面板内容，不重新请求，也不写聊天框 */
        function useRewriteVersion(item) {
          if (!item || typeof item.text !== 'string') return;
          // D05：恢复/切换历史版本立即废弃在途请求并公告更高草稿版本。
          invalidateRewriteForDraftChange(item.text);
          // D04：从独立内存表按版本唯一键恢复对应台账快照；缺失则空/未验证，绝不推断不补造。
          const previousLedger = cloneConstraintLedgerSafe(activeConstraintLedgerRef.current);
          const restoredLedger = cloneConstraintLedgerSafe(
            constraintLedgerMemoryRef.current.get(rewriteVersionLedgerKey(item)),
          );
          const at = timestampValue(item.at);
          const origin = item.origin === 'result' ? 'result' : 'version';
          setVersionUndo({
            tab,
            rewrite,
            rewriteText,
            rewriteAt,
            edited,
            restoredAt,
            restoredKind,
            constraintLedger: previousLedger,
          });
          activeConstraintLedgerRef.current = restoredLedger;
          setConstraintLedgerState(restoredLedger ? cloneConstraintLedgerSafe(restoredLedger) : null);
          setPendingConflict(null);
          setOverlay(null);
          setResultDetail(null);
          setTab('full');
          setSource('deep');
          setLeaveGuard(null);
          setRestoreCandidate(null);
          const restoredRewrite = buildRestoredRewrite(item, origin);
          if (restoredLedger) restoredRewrite.constraintLedger = cloneConstraintLedgerSafe(restoredLedger);
          setRewrite(restoredRewrite);
          setRewriteAt(at);
          setRestoredAt(at);
          setRestoredKind(origin);
          setRewriteText(item.text);
          recordInputBaseline('history', typeof item.id === 'string' ? item.id : '');
          writeLockRef.current = false;
          setRefineSource(typeof item.sourceText === 'string' ? item.sourceText : '');
          setRefineDraft('');
          setRewriteDraft('');
          setEditingRewrite(false);
          setEdited(false);
          setApplied(false);
          setReviewOpen(false);
          setShowAllDefaults(false);
          setAnswerDrafts({});
          setOtherFor('');
          setFocusQuestion('');
          setShowOriginal(false);
          const message =
            origin === 'result'
              ? t('resultRestored').replace('{time}', formatHistoryTimestamp(at))
              : t('versionRestored').replace('{time}', formatClockTime(at));
          flashVersionUndo(message);
        }

        /** 补齐一个待确认项：同一主题的所有占位一起替换，不动服务端结果 */
        function applyTodo(question, value) {
          if (!question || typeof value !== 'string' || value.trim().length === 0) return;
          const raws = Array.isArray(question.raws) && question.raws.length > 0 ? question.raws : [question.raw];
          const current = rewriteText || (rewrite && rewrite.text) || '';
          let next = current;
          for (const raw of raws) {
            if (typeof raw === 'string' && raw.length > 0) next = next.split(raw).join(value);
          }
          if (next === current) return;
          setRewriteText(next);
          setEditingRewrite(false);
          setEdited(true);
          setAnswerDrafts((prev) => {
            const copy = { ...prev };
            delete copy[question.id];
            return copy;
          });
          setOtherFor('');
          setFocusQuestion('');
          flash(`${t('todoFilled')}：${value}`);
        }

        function applyAllDefaults() {
          if (!rewrite || !Array.isArray(rewrite.assumptions) || rewrite.assumptions.length === 0) return;
          const current = rewriteText || rewrite.text || '';
          const result = applyAllDefaultsFor(rewrite, current);
          const next = result.text;
          const applied = result.applied;
          if (applied === 0) {
            flash(t('reviewAnswered'));
            return;
          }
          setRewriteText(next);
          setReviewOpen(true);
          setShowAllDefaults(false);
          setEdited(true);
          flash(`${t('todoFilled')}：${applied}`);
        }

        /** 复制/写入前的最终文本：已答的保留；未答的可默认项自动补默认值 */
        function resolveRewriteText() {
          if (!rewrite) return activeRewriteText;
          const current = rewriteText || rewrite.text || '';
          return resolveRewriteTextFor(rewrite, current);
        }

        function restoreRewriteText() {
          if (!rewrite || typeof rewrite.text !== 'string') return;
          setRewriteText(rewrite.text);
          setRewriteDraft('');
          setEditingRewrite(false);
          setEdited(false);
          flash(t('todoRestore'));
        }

        /** 把建议模板插到输入框末尾：只加占位，不改用户已写的内容 */
        function insertSuggestion(template) {
          const base = text.trim().length > 0 ? text.replace(/\s+$/, '') : '';
          onSourceChange(base.length > 0 ? `${base}\n${template}` : template);
          flash(t('insertSuggestion'));
        }

        /** 当前文本仍是第一段的合法输入：原文本身，或回填的组合提示词 */
        function isNoticeBasis(value) {
          const next = normalizeBasis(value);
          if (next.length === 0) return false;
          const basis = noticeBasisRef.current;
          return next === basis.source || next === basis.composed;
        }

        function onSourceChange(value) {
          setText(value);
          setApplied(false);
          setError('');
          if (notice) setStale(!isNoticeBasis(value));
          if (rewrite) setRewriteStale(true);
        }

        /** 高度手柄：拖动只改界面高度，不触发任何生成请求 */
        function applySourceHeight(next, persist) {
          const height = clampSourceHeight(next);
          sourceHeightRef.current = height;
          sourceAutoFoldRef.current = height <= SOURCE_DEFAULT_H;
          setSourceHeight(height);
          if (!persist) return;
          try {
            window.localStorage.setItem('pe.sourceHeight', String(height));
          } catch {
            // 存不了就只在本次会话生效
          }
        }

        function onSourceResizeDown(event) {
          if (typeof event.button === 'number' && event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          sourceDragRef.current = {
            startY: event.clientY,
            startH: sourceHeightRef.current,
            height: sourceHeightRef.current,
          };
          setSourceResizing(true);
          const previousCursor = document.body.style.cursor;
          const previousUserSelect = document.body.style.userSelect;
          document.body.style.cursor = 'ns-resize';
          document.body.style.userSelect = 'none';

          const move = (moveEvent) => {
            if (!sourceDragRef.current) return;
            if (moveEvent.cancelable) moveEvent.preventDefault();
            const delta = moveEvent.clientY - sourceDragRef.current.startY;
            const next = clampSourceHeight(sourceDragRef.current.startH + delta);
            sourceDragRef.current.height = next;
            sourceHeightRef.current = next;
            setSourceHeight(next);
          };
          const finish = () => {
            if (sourceResizeCleanup.current) sourceResizeCleanup.current();
            const finalHeight = sourceDragRef.current ? sourceDragRef.current.height : sourceHeightRef.current;
            sourceDragRef.current = null;
            setSourceResizing(false);
            applySourceHeight(finalHeight, true);
          };
          const cleanup = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', finish);
            window.removeEventListener('pointercancel', finish);
            document.body.style.cursor = previousCursor;
            document.body.style.userSelect = previousUserSelect;
            sourceResizeCleanup.current = null;
          };
          sourceResizeCleanup.current = cleanup;
          window.addEventListener('pointermove', move, { passive: false });
          window.addEventListener('pointerup', finish);
          window.addEventListener('pointercancel', finish);
        }

        function onSourceResizeKey(event) {
          const step = event.shiftKey ? 48 : 16;
          let next = null;
          if (event.key === 'ArrowUp') next = sourceHeightRef.current - step;
          else if (event.key === 'ArrowDown') next = sourceHeightRef.current + step;
          else if (event.key === 'Home') next = SOURCE_DEFAULT_H;
          else if (event.key === 'End') next = sourceHeightMax();
          if (next === null) return;
          event.preventDefault();
          applySourceHeight(next, true);
        }

        function resetSourceHeight() {
          applySourceHeight(SOURCE_DEFAULT_H, true);
        }

        function toggleSourceFold() {
          sourceFoldRestoreRef.current = bodyRef.current ? bodyRef.current.scrollTop : 0;
          setSourceFoldOpen((prev) => !prev);
        }

        function activateKeyRequirement(section, item) {
          const expandedId = `${section}:${item && item.id ? item.id : ''}`;
          const range = locateClientKeyQuoteRange(text, item);
          if (range) {
            setKeyReqExpanded(expandedId);
            const el = taRef.current;
            if (el) {
              if (typeof el.focus === 'function') el.focus();
              if (typeof el.setSelectionRange === 'function') el.setSelectionRange(range.start, range.end);
              if (typeof el.scrollIntoView === 'function') {
                try {
                  el.scrollIntoView({ block: 'center' });
                } catch {
                  // 测试环境无布局实现时忽略
                }
              }
            } else {
              keyReqJumpRef.current = item;
              setSourceFoldOpen(true);
            }
            return;
          }
          // 无法定位（constraint / 旧响应 / quote 缺失）：只展开或收起引用，不伪造跳转。
          setKeyReqExpanded((prev) => (prev === expandedId ? null : expandedId));
        }

        function renderKeyRequirementItem(section, item) {
          const expandedId = `${section}:${item.id}`;
          const open = keyReqExpanded === expandedId;
          const quote = typeof item.quote === 'string' && item.quote.length > 0 ? item.quote : null;
          const range = locateClientKeyQuoteRange(text, item);
          const jumpable = Boolean(range);
          const sourceKey = clientKeyRequirementSourceKey(item, section);
          const autoAdded = item.autoAdded === true;
          const verified = clientKeyRequirementVerified(item);
          const mainText =
            section === 'goal'
              ? item.text || ''
              : section === 'suggestions'
                ? `${item.label || ''}${item.hint ? `：${item.hint}` : ''}`
                : item.label || item.text || '';
          const hint = jumpable ? t('keyReqJumpHint') : quote ? t('keyReqNoLocate') : t('keyReqQuoteMissing');
          const metaLabel = [
            t(sourceKey),
            ...(autoAdded ? [t('keyReqAuto')] : []),
            verified ? t('keyReqVerified') : t('keyReqUnverified'),
          ].join(' · ');
          return h(
            'button',
            {
              type: 'button',
              key: expandedId,
              className: `pe-keyreq-item${jumpable ? ' is-jump' : ''}`,
              'data-pe-key-id': item.id,
              'data-pe-key-source': item.source || 'original',
              'data-pe-key-auto': autoAdded ? 'true' : 'false',
              'data-pe-key-verified': verified ? 'true' : 'false',
              'data-pe-key-action': jumpable ? 'jump' : 'quote',
              'aria-expanded': open ? 'true' : 'false',
              'aria-label': `${mainText} · ${metaLabel} · ${hint}`,
              onClick: () => activateKeyRequirement(section, item),
            },
            h('span', { className: 'pe-keyreq-item-main' }, mainText),
            h(
              'span',
              { className: 'pe-keyreq-meta' },
              h('span', { className: 'pe-keyreq-badge', 'data-pe-key-source-label': 'true' }, t(sourceKey)),
              autoAdded
                ? h('span', { className: 'pe-keyreq-badge', 'data-pe-key-auto-label': 'true' }, t('keyReqAuto'))
                : null,
              h(
                'span',
                { className: 'pe-keyreq-badge', 'data-pe-key-verified-label': 'true' },
                verified ? t('keyReqVerified') : t('keyReqUnverified'),
              ),
              h('span', { className: 'pe-keyreq-hint' }, hint),
            ),
            section === 'suggestions' && item.template
              ? h('span', { className: 'pe-keyreq-template', 'data-pe-key-template': 'true' }, item.template)
              : null,
            open
              ? h(
                  'span',
                  { className: 'pe-keyreq-quote', 'data-pe-key-quote': 'true' },
                  `${t('keyReqQuoteLabel')}${quote || t('keyReqQuoteMissing')}`,
                )
              : null,
          );
        }

        function renderKeyRequirementsPanel() {
          const normalized = normalizeClientKeyRequirements(rewrite && rewrite.keyRequirements);
          const missing = !normalized;
          const sections = [
            { key: 'goal', title: t('keyReqGoal'), items: missing ? [] : [normalized.goal] },
            { key: 'hard', title: t('keyReqHard'), items: missing ? [] : normalized.hardRequirements },
            { key: 'pending', title: t('keyReqPending'), items: missing ? [] : normalized.pendingQuestions },
            { key: 'suggestions', title: t('keyReqSuggestions'), items: missing ? [] : normalized.suggestions },
          ];
          return h(
            'section',
            {
              className: 'pe-keyreq',
              key: 'key-requirements',
              'data-pe-key-requirements': 'true',
              ...(missing ? { 'data-pe-key-missing': 'true' } : {}),
              'aria-label': t('keyReqTitle'),
            },
            h('div', { className: 'pe-keyreq-head' }, h('span', null, t('keyReqTitle'))),
            missing
              ? h(
                  'div',
                  { className: 'pe-keyreq-missing', 'data-pe-key-missing-banner': 'true' },
                  `${t('keyReqMissing')} · ${t('keyReqMissingHint')}`,
                )
              : null,
            sections.map((section) =>
              h(
                'div',
                {
                  className: 'pe-keyreq-section',
                  key: section.key,
                  'data-pe-key-section': section.key,
                  'data-pe-key-count': String(section.items.length),
                },
                h('div', { className: 'pe-keyreq-section-title' }, `${section.title} (${section.items.length})`),
                missing
                  ? h(
                      'div',
                      { className: 'pe-keyreq-missing', 'data-pe-key-section-missing': 'true' },
                      t('keyReqMissing'),
                    )
                  : section.items.length === 0
                    ? h('div', { className: 'pe-keyreq-empty' }, t('keyReqEmpty'))
                    : h(
                        'div',
                        { className: 'pe-keyreq-list' },
                        section.items.map((item) => renderKeyRequirementItem(section.key, item)),
                      ),
              ),
            ),
          );
        }

        function activateTaskBookView(nextView) {
          const normalized = normalizeClientTaskBookView(nextView);
          setTaskBookViewKey(rewriteIdentity);
          setTaskBookView(normalized);
        }

        function copyTaskBookCurrentView() {
          if (!taskBookNormalized) return;
          const view = taskBookEffectiveView || taskBookNormalized.defaultView;
          copy(clientTaskBookTextForView(taskBookNormalized, view), t('copied'));
        }

        function renderTaskBookPanel() {
          if (!taskBookNormalized) {
            return h(
              'section',
              {
                className: 'pe-taskbook is-missing',
                key: 'task-book',
                'data-pe-task-book': 'true',
                'data-pe-task-book-view': 'none',
                'data-pe-task-book-missing': 'true',
                'aria-label': t('taskBookTitle'),
              },
              h('div', { className: 'pe-taskbook-head' }, h('span', null, t('taskBookTitle'))),
              h(
                'div',
                { className: 'pe-taskbook-missing', 'data-pe-taskbook-missing-banner': 'true' },
                `${t('taskBookMissing')} · ${t('taskBookMissingHint')}`,
              ),
            );
          }
          const view = taskBookEffectiveView || taskBookNormalized.defaultView;
          const text = clientTaskBookTextForView(taskBookNormalized, view);
          const sourceKey = view === 'full' ? 'taskBookSourceResult' : 'taskBookSourceLocal';
          return h(
            'section',
            {
              className: 'pe-taskbook',
              key: 'task-book',
              'data-pe-task-book': 'true',
              'data-pe-task-book-view': view,
              'data-pe-task-book-default': taskBookNormalized.defaultView,
              'data-pe-task-book-complex': String(taskBookNormalized.complexStructure),
              'aria-label': t('taskBookTitle'),
            },
            h(
              'div',
              { className: 'pe-taskbook-head' },
              h('span', null, t('taskBookTitle')),
              h('span', { className: 'pe-spacer' }),
              h(
                'span',
                {
                  className: 'pe-taskbook-meta',
                  'data-pe-taskbook-source': view === 'full' ? 'result' : 'local',
                },
                `${t(sourceKey)} · ${t('taskBookCharCount').replace('{n}', String(text.length))}`,
              ),
            ),
            h(
              'div',
              { className: 'pe-taskbook-tabs', role: 'tablist', 'aria-label': t('taskBookTitle') },
              h(
                'button',
                {
                  type: 'button',
                  className: `pe-taskbook-tab${view === 'short' ? ' is-active' : ''}`,
                  role: 'tab',
                  'aria-selected': view === 'short' ? 'true' : 'false',
                  'data-pe-taskbook-tab': 'short',
                  'data-pe-action': 'taskbook-short',
                  onClick: () => activateTaskBookView('short'),
                },
                t('taskBookShort'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: `pe-taskbook-tab${view === 'full' ? ' is-active' : ''}`,
                  role: 'tab',
                  'aria-selected': view === 'full' ? 'true' : 'false',
                  'data-pe-taskbook-tab': 'full',
                  'data-pe-action': 'taskbook-full',
                  onClick: () => activateTaskBookView('full'),
                },
                t('taskBookFull'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'pe-btn pe-btn-ghost pe-btn-xs',
                  'data-pe-action': 'taskbook-copy',
                  'aria-label': t('taskBookCopyCurrent'),
                  onClick: copyTaskBookCurrentView,
                },
                t('taskBookCopyCurrent'),
              ),
            ),
            h(
              'div',
              { className: 'pe-taskbook-meta', 'data-pe-taskbook-default-note': 'true' },
              taskBookNormalized.defaultView === 'full' ? t('taskBookDefaultFull') : t('taskBookDefaultShort'),
            ),
            h(
              'div',
              {
                className: 'pe-taskbook-text',
                'data-pe-taskbook-text': 'true',
                'data-pe-taskbook-text-source': view === 'full' ? 'result' : 'local',
                tabIndex: 0,
                'aria-label': view === 'full' ? t('taskBookFull') : t('taskBookShort'),
              },
              text,
            ),
          );
        }

        function activateMeaningfulDiffView(nextView) {
          const normalized = normalizeClientMeaningfulDiffView(nextView);
          setMeaningfulDiffViewKey(rewriteIdentity);
          setMeaningfulDiffView(normalized);
        }

        function renderDiffRiskItem(item, index) {
          const classKey = clientMeaningfulDiffClassKey(item.class);
          return h(
            'article',
            {
              className: 'pe-meandiff-item',
              key: item.id || `risk-${index}`,
              'data-pe-diff-risk-id': item.id,
              'data-pe-diff-risk-class': item.class,
              'data-pe-diff-risk-verified': item.verified ? 'true' : 'false',
              tabIndex: 0,
              'aria-label': `${t(classKey)} · ${item.title}`,
            },
            h(
              'div',
              { className: 'pe-meandiff-item-meta' },
              h('span', { className: 'pe-meandiff-badge' }, t(classKey)),
              h('span', { className: 'pe-meandiff-badge' }, t('diffRiskSourceSemantic')),
              h('span', { className: 'pe-meandiff-badge' }, item.verified ? t('keyReqVerified') : t('keyReqUnverified')),
            ),
            h('div', { className: 'pe-meandiff-item-main' }, item.title),
            h(
              'div',
              { className: 'pe-meandiff-item-meta' },
              `${t('diffBefore')}：${item.before} → ${t('diffAfter')}：${item.after}`,
            ),
            h(
              'div',
              { className: 'pe-meandiff-quote', 'data-pe-diff-before-quote': 'true' },
              `${t('diffBeforeQuote')}：${item.evidence.beforeQuote}`,
            ),
            h(
              'div',
              { className: 'pe-meandiff-quote', 'data-pe-diff-after-quote': 'true' },
              `${t('diffAfterQuote')}：${item.evidence.afterQuote}`,
            ),
            item.evidence.requirementId
              ? h(
                  'div',
                  { className: 'pe-meandiff-item-meta', 'data-pe-diff-requirement-id': item.evidence.requirementId },
                  `${t('diffEvidence')}：${item.evidence.requirementId}`,
                )
              : null,
          );
        }

        function renderDiffGuardedItem(item, index) {
          const sourceKey = clientMeaningfulDiffGuardSourceKey(item.source);
          return h(
            'article',
            {
              className: 'pe-meandiff-item',
              key: item.id || `guard-${index}`,
              'data-pe-diff-guard-id': item.id,
              'data-pe-diff-guard-source': item.source,
              'data-pe-diff-guard-kind': item.kind,
              tabIndex: 0,
              'aria-label': `${t(sourceKey)} · ${item.title}`,
            },
            h(
              'div',
              { className: 'pe-meandiff-item-meta' },
              h('span', { className: 'pe-meandiff-badge' }, t(sourceKey)),
              h('span', { className: 'pe-meandiff-badge' }, item.kind || '-'),
              h('span', { className: 'pe-meandiff-badge' }, item.verified ? t('keyReqVerified') : t('keyReqUnverified')),
            ),
            h('div', { className: 'pe-meandiff-item-main' }, item.title),
            h(
              'div',
              { className: 'pe-meandiff-quote', 'data-pe-diff-guard-evidence': 'true' },
              `${t('diffEvidence')}：${item.evidence}`,
            ),
            item.detail ? h('div', { className: 'pe-meandiff-item-meta' }, item.detail) : null,
          );
        }

        function renderDiffSegments(segments, fallbackText) {
          if (!Array.isArray(segments) || segments.length === 0) return fallbackText;
          return segments.map((segment, index) =>
            segment && segment.changed === true
              ? h('mark', { className: 'pe-meandiff-mark', key: index }, String(segment.text ?? ''))
              : h('span', { key: index }, String(segment?.text ?? '')),
          );
        }

        function renderMeaningfulDiffSentence(item, index) {
          const opKey =
            item.op === 'replace'
              ? 'diffOpReplace'
              : item.op === 'add'
                ? 'diffOpAdd'
                : item.op === 'remove'
                  ? 'diffOpRemove'
                  : 'diffOpEqual';
          const hasRisk = item.riskIds.length > 0 || item.riskClasses.length > 0;
          const beforeSegments = item.segments && Array.isArray(item.segments.before) ? item.segments.before : null;
          const afterSegments = item.segments && Array.isArray(item.segments.after) ? item.segments.after : null;
          return h(
            'article',
            {
              className: `pe-meandiff-sentence is-${item.op}${hasRisk ? ' has-risk' : ''}`,
              key: item.id || `sentence-${index}`,
              'data-pe-diff-sentence': 'true',
              'data-pe-diff-op': item.op,
              'data-pe-diff-has-risk': hasRisk ? 'true' : 'false',
              'data-pe-diff-risk-ids': item.riskIds.join(','),
              'data-pe-diff-risk-classes': item.riskClasses.join(','),
              'data-pe-diff-sentence-verified': item.verified ? 'true' : 'false',
              tabIndex: 0,
              'aria-label': `${t(opKey)}${hasRisk ? ` · ${t('diffRiskMark')}` : ''}`,
            },
            h(
              'div',
              { className: 'pe-meandiff-item-meta' },
              h('span', { className: 'pe-meandiff-badge' }, t(opKey)),
              ...item.riskClasses.map((cls, clsIndex) =>
                h(
                  'span',
                  { className: 'pe-meandiff-badge', key: `risk-cls-${clsIndex}`, 'data-pe-diff-risk-mark': cls },
                  `${t('diffRiskMark')} · ${t(clientMeaningfulDiffClassKey(cls))}`,
                ),
              ),
              hasRisk ? null : h('span', { className: 'pe-meandiff-badge' }, t('keyReqVerified')),
            ),
            item.op === 'equal'
              ? h('div', { className: 'pe-meandiff-main' }, item.after ?? item.before ?? '')
              : [
                  item.op === 'replace' || item.op === 'remove'
                    ? h(
                        'div',
                        { className: 'pe-meandiff-route', key: 'before' },
                        h('span', { className: 'pe-meandiff-badge' }, t('diffBefore')),
                        ' ',
                        item.before ? renderDiffSegments(beforeSegments, item.before) : '',
                      )
                    : null,
                  item.op === 'replace' || item.op === 'add'
                    ? h(
                        'div',
                        { className: 'pe-meandiff-route', key: 'after' },
                        h('span', { className: 'pe-meandiff-badge' }, t('diffAfter')),
                        ' ',
                        item.after ? renderDiffSegments(afterSegments, item.after) : '',
                      )
                    : null,
                ],
          );
        }

        function renderMeaningfulDiffPanel() {
          if (!meaningfulDiffNormalized) {
            return h(
              'section',
              {
                className: 'pe-meandiff is-missing',
                key: 'meaningful-diff',
                'data-pe-meaningful-diff': 'true',
                'data-pe-diff-view': 'risks',
                'data-pe-diff-missing': 'true',
                'aria-label': t('diffTitle'),
              },
              h('div', { className: 'pe-meandiff-head' }, h('span', null, t('diffTitle'))),
              h(
                'div',
                { className: 'pe-meandiff-missing', 'data-pe-diff-missing-banner': 'true' },
                `${t('diffMissing')} · ${t('diffMissingHint')}`,
              ),
            );
          }
          const view = meaningfulDiffEffectiveView || 'risks';
          const compareKey = clientMeaningfulDiffCompareKey(meaningfulDiffNormalized.compareBase);
          let body = null;
          if (view === 'risks') {
            body = [
              h(
                'div',
                { className: 'pe-meandiff-note', key: 'priority', 'data-pe-diff-priority': 'true' },
                t('diffPriority'),
              ),
              h(
                'div',
                { className: 'pe-meandiff-section-title', key: 'risk-title' },
                `${t('diffTitle')} · ${meaningfulDiffNormalized.riskItems.length}`,
              ),
              meaningfulDiffNormalized.riskItems.length === 0
                ? h(
                    'div',
                    { className: 'pe-meandiff-empty', key: 'risk-empty', 'data-pe-diff-no-risks': 'true' },
                    t('diffNoRisks'),
                  )
                : h(
                    'div',
                    { className: 'pe-meandiff-list', key: 'risk-list', 'data-pe-diff-risk-list': 'true' },
                    ...meaningfulDiffNormalized.riskItems.map((item, index) => renderDiffRiskItem(item, index)),
                  ),
              h(
                'div',
                { className: 'pe-meandiff-section-title', key: 'guard-title', 'data-pe-diff-guard-title': 'true' },
                t('diffGuardedTitle'),
              ),
              meaningfulDiffNormalized.guardedItems.length === 0
                ? h('div', { className: 'pe-meandiff-empty', key: 'guard-empty' }, t('diffGuardedEmpty'))
                : h(
                    'div',
                    { className: 'pe-meandiff-list', key: 'guard-list', 'data-pe-diff-guard-list': 'true' },
                    ...meaningfulDiffNormalized.guardedItems.map((item, index) => renderDiffGuardedItem(item, index)),
                  ),
            ];
          } else if (view === 'all') {
            body = [
              h(
                'div',
                { className: 'pe-meandiff-section-title', key: 'sentence-title' },
                `${t('diffSentenceChanges')} · ${meaningfulDiffNormalized.sentenceChanges.length}`,
              ),
              meaningfulDiffNormalized.sentenceChanges.length === 0
                ? h(
                    'div',
                    { className: 'pe-meandiff-empty', key: 'sentence-empty', 'data-pe-diff-no-sentences': 'true' },
                    t('diffNoSentenceChanges'),
                  )
                : h(
                    'div',
                    { className: 'pe-meandiff-list', key: 'sentence-list', 'data-pe-diff-sentence-list': 'true' },
                    ...meaningfulDiffNormalized.sentenceChanges.map((item, index) =>
                      renderMeaningfulDiffSentence(item, index),
                    ),
                  ),
            ];
          } else {
            body = h(
              'div',
              {
                className: 'pe-meandiff-original',
                key: 'original-text',
                'data-pe-diff-original': 'true',
                tabIndex: 0,
              },
              meaningfulDiffNormalized.originalText.length > 0
                ? meaningfulDiffNormalized.originalText
                : t('diffOriginalEmpty'),
            );
          }
          return h(
            'section',
            {
              className: 'pe-meandiff',
              key: 'meaningful-diff',
              'data-pe-meaningful-diff': 'true',
              'data-pe-diff-view': view,
              'data-pe-diff-compare-base': meaningfulDiffNormalized.compareBase,
              'data-pe-diff-unverified': String(meaningfulDiffNormalized.unverified),
              'aria-label': t('diffTitle'),
            },
            h(
              'div',
              { className: 'pe-meandiff-head' },
              h('span', null, t('diffTitle')),
              h('span', { className: 'pe-spacer' }),
              h(
                'span',
                { className: 'pe-meandiff-badge', 'data-pe-diff-compare-label': 'true' },
                t(compareKey),
              ),
            ),
            h(
              'div',
              { className: 'pe-meandiff-tabs', role: 'tablist', 'aria-label': t('diffTitle') },
              [
                { key: 'risks', action: 'diff-risks', label: t('diffViewRisks') },
                { key: 'all', action: 'diff-all', label: t('diffViewAll') },
                { key: 'original', action: 'diff-original', label: t('diffViewOriginal') },
              ].map((tab) =>
                h(
                  'button',
                  {
                    type: 'button',
                    key: tab.key,
                    className: `pe-meandiff-tab${view === tab.key ? ' is-active' : ''}`,
                    role: 'tab',
                    'aria-selected': view === tab.key ? 'true' : 'false',
                    'data-pe-diff-tab': tab.key,
                    'data-pe-action': tab.action,
                    onClick: () => activateMeaningfulDiffView(tab.key),
                  },
                  tab.label,
                ),
              ),
            ),
            view === 'original'
              ? h('div', { className: 'pe-meandiff-note', 'data-pe-diff-original-title': 'true' }, t('diffOriginalTitle'))
              : h('div', { className: 'pe-meandiff-note', 'data-pe-diff-compare-note': 'true' }, t(compareKey)),
            h('div', { className: 'pe-meandiff-body', 'data-pe-diff-body': 'true', tabIndex: 0 }, body),
          );
        }

        function revert() {
          const snapshot = undoRef.current;
          if (!snapshot || !inputActions || typeof inputActions.setDraft !== 'function') return;
          if (revertLockRef.current) return;
          const current = readCurrentInputSnapshot();
          if (current.draft !== snapshot.value) {
            // 撤销前手改/替换：拒绝覆盖当前输入，清理失效 undo；不改版本/ledger、不发请求。
            undoRef.current = null;
            setUndo(null);
            setApplied(false);
            flash(t('undoUnavailable'));
            return;
          }
          revertLockRef.current = true;
          try {
            const recordId = typeof snapshot.recordId === 'string' ? snapshot.recordId : '';
            inputActions.setDraft(snapshot.text);
            let selectionRestored = false;
            if (
              snapshot.selectionVerified === true &&
              snapshot.previousSelection &&
              typeof inputActions.setSelection === 'function'
            ) {
              try {
                inputActions.setSelection({
                  start: snapshot.previousSelection.start,
                  end: snapshot.previousSelection.end,
                });
                selectionRestored = true;
              } catch {
                selectionRestored = false;
              }
            }
            // D05：撤销使旧在途请求失效并推进/公告草稿版本。
            invalidateRewriteForDraftChange(snapshot.text);
            // D04：恢复写回前保存的台账内存快照（若写回时清空过）；仅本地内存。
            const restoredLedger = cloneConstraintLedgerSafe(snapshot.previousLedgerSnapshot);
            activeConstraintLedgerRef.current = restoredLedger;
            setConstraintLedgerState(restoredLedger ? cloneConstraintLedgerSafe(restoredLedger) : null);
            setPendingConflict(null);
            undoRef.current = null;
            setUndo(null);
            setApplied(false);
            flash(selectionRestored ? t('undo') : `${t('undo')} · ${t('selectionNotRestored')}`);
            writeLockRef.current = false;
            if (recordId.length > 0 && !windowTraceRef.current) {
              if (persistenceAllowedRef.current === false) return;
              // 撤销不只改本地按钮：把结果记录同步回“未写入”，否则记录页会继续显示旧徽标；trace 窗口不发写标记请求。
              fetch(
                `${API}/results/${encodeURIComponent(recordId)}/applied?viewerSessionId=${encodeURIComponent(WINDOW_SESSION_ID)}`,
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ applied: false }),
                },
              )
                .then((response) => response.json())
                .then((payload) => {
                  if (payload && payload.ok) {
                    setResults((items) =>
                      items.map((item) => (item.id === recordId ? { ...item, applied: false } : item)),
                    );
                    setResultDetail((item) => (item && item.id === recordId ? { ...item, applied: false } : item));
                  }
                })
                .catch((cause) => {
                  // 撤销已经本地完成；网络失败只影响记录页徽标，不能让撤销回滚或卡住。
                  console.warn('[prompt-enhancer] 撤销写入同步失败', cause);
                });
            }
          } finally {
            revertLockRef.current = false;
          }
        }

        function sendFeedback(verdict, extra) {
          const source = tab === 'full' ? rewrite : notice;
          const extras = extra && typeof extra === 'object' ? extra : {};
          const reasonList = Array.isArray(extras.reasons)
            ? FEEDBACK_REASON_CODES.filter((code) => extras.reasons.indexOf(code) >= 0)
            : [];
          const shareEligible =
            extras.shareOriginal === true &&
            typeof extras.sharedText === 'string' &&
            extras.sharedText.trim().length > 0 &&
            extras.sharedText.length <= 20000;
          return fetch(`${API}/feedback`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              verdict,
              id: source && source.id,
              intent: source && source.intent,
              tier: source && source.appliedTier,
              noop: Boolean(source && source.noop),
              sessionId: WINDOW_SESSION_ID,
              ...(projectIdRef.current ? { projectId: projectIdRef.current } : {}),
              ...(reasonList.length > 0 ? { reasons: reasonList } : {}),
              ...(shareEligible ? { shareOriginal: true, sharedText: extras.sharedText } : {}),
            }),
          })
            .then((response) => response.json())
            .then((value) => {
              if (value && value.ok) {
                setRuntime((currentRuntime) =>
                  currentRuntime ? { ...currentRuntime, feedback: value.feedback } : currentRuntime,
                );
                flash(verdict === 'up' ? t('fbThanksUp') : t('fbThanksDown'));
                return true;
              }
              return false;
            })
            .catch(() => false);
        }

        function resetFeedbackDraft() {
          setFbDownOpen(false);
          setFbReasons([]);
          setFbShareOriginal(false);
          setFbSubmitting(false);
        }

        function cancelDownFeedback() {
          resetFeedbackDraft();
        }

        function submitDownFeedback() {
          const reasons = FEEDBACK_REASON_CODES.filter((code) => fbReasons.indexOf(code) >= 0);
          const extra = {};
          if (reasons.length > 0) extra.reasons = reasons;
          if (fbShareOriginal === true && feedbackShareAvailable) {
            extra.shareOriginal = true;
            extra.sharedText = feedbackOriginalText;
          }
          setFbSubmitting(true);
          sendFeedback('down', extra).then((ok) => {
            setFbSubmitting(false);
            if (ok) {
              setFbDone(true);
              resetFeedbackDraft();
            } else {
              flash(t('fbSubmitFailed'));
            }
          });
        }

        function saveScenarioPreference() {
          const template = adReviewEnabled
            ? 'ad_review'
            : listingFactEnabled
              ? 'listing_fact_check'
              : buyerReplyEnabled
                ? 'buyer_reply_boundary'
                : 'none';
          const saved = writeProjectScenarioPreference(
            projectIdRef.current,
            template,
            windowTraceRef.current,
            persistenceAllowedRef.current,
          );
          setScenarioPrefSaved(saved ? 'saved' : 'local_only');
        }

        function clearScenarioPreference() {
          const cleared = clearProjectScenarioPreference(
            projectIdRef.current,
            windowTraceRef.current,
            persistenceAllowedRef.current,
          );
          setAdReviewEnabled(false);
          setListingFactEnabled(false);
          setBuyerReplyEnabled(false);
          setScenarioPrefSaved(cleared ? '' : 'local_only');
        }

        function requestHistoryItem(item) {
          if (!item) return;
          if (draftIsDirty()) {
            setRestoreCandidate(null);
            setLeaveGuard({ kind: 'history', next: item });
            return;
          }
          useHistoryItem(item);
        }

        function useHistoryItem(item) {
          setOverlay(null);
          setTab('notice');
          setAdReviewEnabled(false);
          setListingFactEnabled(false);
          setBuyerReplyEnabled(false);
          setScenarioPrefSaved('');
          resetFeedbackDraft();
          setText(item.text || '');
          setNotice(null);
          setFull(null);
          setRewrite(null);
          clearInputBaselines();
          cancelWriteGuard();
          writeLockRef.current = false;
          noticeBasisRef.current = { source: '', composed: '' };
          rewriteBaseRef.current = '';
          setStale(false);
          setRewriteStale(false);
          setApplied(false);
          setError('');
          setEditingRewrite(false);
          setRewriteDraft('');
          setEdited(false);
          setRestoredAt(0);
          setRestoredKind('');
          setLeaveGuard(null);
          setRestoreCandidate(null);
          clearVersionUndo();
          pendingFocusIntentRef.current = 'body';
          // 历史只回填文本；是否重新生成由用户点按钮决定
        }

        function onGripDown(event) {
          if (typeof event.button === 'number' && event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          dragRef.current = { startX: event.clientX, startW: widthRef.current, width: widthRef.current };
          setDragging(true);
          const previousCursor = document.body.style.cursor;
          const previousUserSelect = document.body.style.userSelect;
          document.body.style.cursor = 'col-resize';
          document.body.style.userSelect = 'none';

          const move = (moveEvent) => {
            if (!dragRef.current) return;
            if (moveEvent.cancelable) moveEvent.preventDefault();
            const delta = dragRef.current.startX - moveEvent.clientX;
            const next = Math.min(MAX_W, Math.max(MIN_W, dragRef.current.startW + delta));
            dragRef.current.width = next;
            setWidth(next);
          };
          const finish = () => {
            if (gripCleanup.current) gripCleanup.current();
            onGripUp();
          };
          const cleanup = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', finish);
            window.removeEventListener('pointercancel', finish);
            document.body.style.cursor = previousCursor;
            document.body.style.userSelect = previousUserSelect;
            gripCleanup.current = null;
          };
          gripCleanup.current = cleanup;
          window.addEventListener('pointermove', move, { passive: false });
          window.addEventListener('pointerup', finish);
          window.addEventListener('pointercancel', finish);
        }

        function onGripMove(event) {
          // React 事件通道保留为空：实际拖动由 onGripDown 挂到 window 的监听器处理，
          // 这样指针离开 8px 命中区、跨到聊天区甚至窗口边缘也不会中断。
          if (!dragRef.current || !event) return;
        }

        function onGripUp() {
          if (!dragRef.current) return;
          const finalWidth = dragRef.current.width || widthRef.current;
          dragRef.current = null;
          setDragging(false);
          try {
            window.localStorage.setItem('pe.drawerWidth', String(finalWidth));
          } catch {
            // 存不了就只在本次会话生效
          }
        }

        function resetWidth() {
          setWidth(DEFAULT_W);
          try {
            window.localStorage.setItem('pe.drawerWidth', String(DEFAULT_W));
          } catch {
            // 同上
          }
        }

        /** 键盘 / 双击调整宽度后也要落盘：否则刷新会回弹到上次拖动的宽度 */
        function commitWidth() {
          if (widthTimer.current) clearTimeout(widthTimer.current);
          widthTimer.current = setTimeout(() => {
            try {
              window.localStorage.setItem('pe.drawerWidth', String(widthRef.current));
            } catch {
              // 存不了就只在本次会话生效
            }
          }, 200);
        }

        /** 流式增量期间，只有用户停在底部时才跟随；上滚即脱离 */
        function onBodyScroll() {
          const el = bodyRef.current;
          if (!el || !rewriting) return;
          const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
          streamFollowRef.current = gap <= 24;
        }

        function onBodyKeyDown(event) {
          const el = bodyRef.current;
          if (!el) return;
          // 只有 body 自己拿焦点时才处理：否则 textarea 里打不出空格、按钮空格不激活
          if (event.target !== el) return;
          const page = Math.max(80, el.clientHeight * 0.9);
          // 空格分支已删除：PageUp/Down/Home/End 覆盖同一需求，零回归面
          if (event.key === 'PageDown') {
            el.scrollTop += page;
            event.preventDefault();
          } else if (event.key === 'PageUp') {
            el.scrollTop -= page;
            event.preventDefault();
          } else if (event.key === 'Home') {
            el.scrollTop = 0;
            event.preventDefault();
          } else if (event.key === 'End') {
            el.scrollTop = el.scrollHeight;
            event.preventDefault();
          }
        }

        /**
         * 结果正文：按「目标 / 功能 / 验收」切段，段内再分标题、列表、段落。
         * 默认全部展开——规格说明是给人审阅的，不靠折叠藏内容。
         */
        function renderRewriteBody(value) {
          const todoLabels = new Map();
          activeQuestions.forEach((question) => {
            questionRaws(question).forEach((raw) => {
              if (raw && question.label) todoLabels.set(raw, question.label);
            });
          });
          const sections = splitSections(value);
          if (sections.length === 0) return renderBlocks(value, 'rw', todoLabels);
          const nodes = [];
          sections.forEach((section, index) => {
            if (section.title.length > 0) {
              nodes.push(h('div', { className: 'pe-rich-h', key: `sec-h-${index}` }, section.title));
            }
            const bodyText = section.body.join('\n').trim();
            if (bodyText.length > 0) {
              nodes.push(
                h('div', { className: 'pe-sec-body', key: `sec-b-${index}` }, ...renderBlocks(bodyText, `sec-${index}`, todoLabels)),
              );
            }
          });
          return nodes;
        }

        /**
         * 记录详情：与主结果同一套分节 + 块级渲染。
         * 0.20 的旧记录可能没有可识别的小节标题，此时退化为段落渲染，不能空屏。
         */
        function renderResultDetailBody(value) {
          const text = String(value || '');
          const todoLabels = new Map();
          extractTodos(text).forEach((question) => {
            questionRaws(question).forEach((raw) => {
              if (raw) todoLabels.set(raw, question.label || '待补充');
            });
          });
          const sections = splitSections(text);
          if (sections.length === 0) return renderRich(text, 'detail', todoLabels);
          const untitled = sections.length === 1 && sections[0].title.length === 0;
          if (untitled) return renderRich(sections[0].body.join('\n'), 'detail', todoLabels);
          const nodes = [];
          sections.forEach((section, index) => {
            const sectionNodes = [];
            if (section.title.length > 0) {
              sectionNodes.push(h('div', { className: 'pe-rich-h', key: `detail-h-${index}` }, section.title));
            }
            const bodyText = section.body.join('\n').trim();
            if (bodyText.length > 0) {
              sectionNodes.push(
                h(
                  'div',
                  { className: 'pe-sec-body', key: `detail-b-${index}` },
                  ...renderRich(bodyText, `detail-${index}`, todoLabels),
                ),
              );
            }
            if (sectionNodes.length > 0) {
              nodes.push(
                h(
                  'div',
                  { className: 'pe-result-section', key: `detail-s-${index}`, 'data-pe-section': 'true' },
                  ...sectionNodes,
                ),
              );
            }
          });
          return nodes;
        }

        const mode = runtime && runtime.mode ? runtime.mode : '';
        const version = runtime && runtime.version ? runtime.version : '';
        const buildVersion = runtime && runtime.buildVersion ? runtime.buildVersion : '';
        const apiDown = apiReady === false;
        const activeRewriteText = rewriteText || (rewrite && typeof rewrite.text === 'string' ? rewrite.text : '');
        const rewriteIdentity = rewrite && typeof rewrite.id === 'string' ? rewrite.id : '';
        const taskBookNormalized = rewrite ? normalizeClientTaskBook(rewrite.taskBook) : null;
        const taskBookEffectiveView = resolveClientTaskBookView(
          taskBookNormalized,
          taskBookView,
          taskBookViewKey,
          rewriteIdentity,
        );
        const meaningfulDiffNormalized = rewrite ? normalizeClientMeaningfulDiff(rewrite.meaningfulDiff) : null;
        const meaningfulDiffEffectiveView = resolveClientMeaningfulDiffView(
          meaningfulDiffNormalized,
          meaningfulDiffView,
          meaningfulDiffViewKey,
          rewriteIdentity,
        );
        const structuredQuestions = rewrite && Array.isArray(rewrite.questions) ? rewrite.questions : null;
        const activeQuestions =
          structuredQuestions !== null
            ? structuredQuestions
            : rewrite
              ? extractTodos(activeRewriteText).map((item, index) => ({ ...item, id: item.id || `legacy_${index}` }))
              : [];
        const reviewState = reviewStateFor(activeQuestions, activeRewriteText);
        const { openQuestions, blockingOpen, defaultOpen, answeredCount } = reviewState;
        const rewriteDirty = Boolean(rewrite && activeRewriteText !== rewrite.text);
        const deliveryState = tab === 'full' ? deliveryStateOf(rewrite, activeRewriteText) : deliveryStateOf(null);
        const draftDirty = Boolean(rewrite && editingRewrite && rewriteDraft !== activeRewriteText);
        const current = tab === 'full' ? rewrite : notice;
        const displayError = error || (tab === 'full' ? rewriteError : '');
        const currentAt = tab === 'full' ? rewriteAt : noticeAt;
        // 渲染层唯一状态判定：error > busy > stale > ready > empty > idle。
        // 新增条件只能插在既定顺序里，不能再各自在区块内另判一套。
        const tabStale = tab === 'full' ? rewriteStale || stale : stale;
        const tabBusy = tab === 'full' ? rewriting || busy : busy;
        const viewState = displayError
          ? 'error'
          : tabBusy
            ? 'busy'
            : current && tabStale
              ? 'stale'
              : current
                ? 'ready'
                : tab === 'full' && notice
                  ? 'empty'
                  : 'idle';
        const rewriteHead = tab === 'full' && rewrite && viewState === 'ready' && (rewrite.provider !== 'none' || activeRewriteText.trim().length > 0)
          ? t(rewrite.stage === 'constraint' ? 'constraintResultTitle' : 'resultReady')
          : '';
        // 0.35：只有同时拿得到「原文 + 当前规格」时才允许 refine；历史结果没存原文就不显示入口。
        const refineContextSource =
          (typeof refineSource === 'string' && refineSource.trim()) ||
          (!rewrite?.restored && notice && typeof notice.sourceText === 'string' ? notice.sourceText.trim() : '');
        // E6a/A-94：纠错反馈分享的稳定原文与 refineContextSource 同源，但不使用 rewrite/notice 输出文本
        const feedbackOriginalText =
          tab === 'notice'
            ? notice && typeof notice.sourceText === 'string'
              ? notice.sourceText
              : ''
            : typeof refineSource === 'string' && refineSource.trim().length > 0
              ? refineSource
              : !rewrite?.restored && notice && typeof notice.sourceText === 'string'
                ? notice.sourceText
                : '';
        const feedbackShareAvailable =
          feedbackOriginalText.trim().length > 0 && feedbackOriginalText.length <= 20000;
        const refineAvailable = Boolean(
          rewrite && refineContextSource && activeRewriteText.trim() && viewState === 'ready' && !editingRewrite,
        );
        const refinePlaceholder = `${t('refinePlaceholderShort')} / ${t('refinePlaceholderDrop')}`;
        const lastTag = current
          ? tabStale
            ? t('staleResultTag').replace('{time}', formatClockTime(currentAt))
            : displayError
              ? t('lastResultTag').replace('{time}', formatClockTime(currentAt))
              : ''
          : '';
        const showVersionTag = tab === 'full' && rewrite && restoredAt > 0 && viewState === 'ready';
        const versionTagText = showVersionTag
          ? (restoredKind === 'result' ? t('historyResultTag') : t('historyVersionTag')).replace(
              '{time}',
              restoredKind === 'result' ? formatHistoryTimestamp(restoredAt) : formatClockTime(restoredAt),
            )
          : '';
        const showEditedTag = tab === 'full' && rewrite && edited && viewState === 'ready' && !draftDirty;
        const parsed = notice && notice.noticeText ? parseNotice(notice.noticeText) : { head: '', items: [] };
        const decided = notice !== null;
        const feedback = (runtime && runtime.feedback) || { up: 0, down: 0 };
        // 来源 + 模型 + 耗时：出问题时能一眼看出走的是哪家
        const rewriteSourceLabel = (() => {
          if (!rewrite) return '';
          const provider =
            rewrite.provider === 'host-llm'
              ? t('rewriteCloud')
              : rewrite.provider === 'deepseek-api'
                ? t('rewriteDirect')
                : rewrite.provider === 'profile'
                  ? rewrite.profileName || 'Profile'
                  : rewrite.provider === 'none'
                    ? t('rewriteNone')
                    : t('rewriteLocal');
          const model = rewrite.model ? ` · ${rewrite.model}` : ` · ${t('modelUnknown')}`;
          const time = formatDuration(rewrite.durationMs);
          return `${provider}${model}${time ? ` · ${time}` : ''}`;
        })();
        const rewriteModelSourceView = rewrite ? resolveModelSourceView(rewrite.modelSource, t) : null;
        const rewriteContentIssues = rewrite
          ? normalizeClientContentIssues(
              rewrite.contentIssues !== undefined ? rewrite.contentIssues : rewrite.expandHardening && rewrite.expandHardening.issues,
            )
          : [];
        const rewriteOutcomeView = rewrite
          ? outcomeStatusView(resolveClientOutcome(rewrite.outcome, rewrite), t, rewriteContentIssues)
          : null;
        const rewriteDraftEdited = Boolean(
          rewrite && ((typeof rewrite.text === 'string' && typeof rewriteText === 'string' && rewrite.text.length > 0 && rewriteText !== rewrite.text) || edited),
        );
        const rewriteDeltaView = rewrite
          ? deltaStatusView(rewrite.delta, t, {
              finalText: typeof rewriteText === 'string' && rewriteText.length > 0 ? rewriteText : rewrite.text,
              edited: rewriteDraftEdited,
            })
          : null;
        const fallbackView = resolveFallbackView(rewrite, t);
        const fallbackCandidates = profiles.filter((item) => item && item.hasApiKey === true && item.id !== activeProfileId);
        const fallbackCandidate =
          rewrite && (rewrite.provider === 'local-template' || rewrite.provider === 'none')
            ? fallbackCandidates[0] || null
            : null;
        const fallbackRaw = rewrite && typeof rewrite.fallbackReason === 'string' ? rewrite.fallbackReason : '';

        // 摘要读作「会追加 6 条」：档位固定详细，只在结果卡 meta 出现一次
        const summary = apiDown
          ? t('apiNotReady')
          : rewriteHead
            ? rewriteHead
            : decided
              ? notice.decision.inject
                ? t('injectedCount').replace('{n}', String(parsed.items.length))
                : `${t('skipped')}：${reasonLabel(t, notice.decision.reason)}`
              : t('entry');
        const dotState = apiDown
          ? ' is-skip'
          : viewState === 'error'
            ? ' is-error'
            : viewState === 'busy'
              ? ' is-busy'
              : decided && !notice.decision.inject
                ? ' is-skip'
                : '';
        // 头部状态胶囊：与 dock 同源同词，避免两处口径不一致。
        // error 的主表达只在错误条，头部只保留状态点，不再复述失败文案。
        const headStatus = apiDown
          ? t('apiNotReady')
          : viewState === 'error' || viewState === 'busy'
            ? ''
            : rewriteHead ||
                (decided
                  ? notice.decision.inject
                    ? t('injectedCount').replace('{n}', String(parsed.items.length))
                    : t('skipped')
                  : '');

        const renderQuestion = (item) => {
          const answered = !questionOpen(item, activeRewriteText);
          const draft = answerDrafts[item.id] || '';
          const opts = (Array.isArray(item.options) ? item.options : []).map((option) =>
            typeof option === 'string' ? { value: option, label: option, recommended: false } : option,
          );
          const isText = item.kind === 'text' || otherFor === item.id;
          const optionsNode =
            !answered && !isText && opts.length > 0
              ? h(
                  'div',
                  { className: 'pe-q-opts' },
                  ...opts.map((option) =>
                    h(
                      'button',
                      {
                        type: 'button',
                        className: `pe-q-opt${option.recommended ? ' is-recommended' : ''}`,
                        key: `${item.id}-${option.value}`,
                        onClick: () => applyTodo(item, option.value),
                      },
                      option.label,
                    ),
                  ),
                  item.allowOther
                    ? h(
                        'button',
                        { type: 'button', className: 'pe-q-opt is-other', onClick: () => setOtherFor(item.id) },
                        t('reviewOther'),
                      )
                    : null,
                )
              : null;
          const inputNode =
            !answered && isText
              ? h(
                  'div',
                  { className: 'pe-q-inputrow' },
                  h('input', {
                    className: 'pe-q-input',
                    value: draft,
                    placeholder: item.default ? `${t('reviewDefaultChip')}：${item.default}` : t('reviewInputPlaceholder'),
                    onChange: (event) =>
                      setAnswerDrafts((prev) => ({ ...prev, [item.id]: event.target.value })),
                    onCompositionStart: handleCompositionStart,
                    onCompositionEnd: handleCompositionEnd,
                    onKeyDown: (event) => {
                      if (compositionShortcutBlocked(event)) return;
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        applyTodo(item, draft.trim() || item.default || '');
                      }
                    },
                  }),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pe-q-fill',
                      onClick: () => applyTodo(item, draft.trim() || item.default || ''),
                    },
                    t('reviewFill'),
                  ),
                  item.default && otherFor !== item.id
                    ? h(
                        'button',
                        { type: 'button', className: 'pe-q-default', onClick: () => applyTodo(item, item.default) },
                        t('reviewDefaultChip'),
                      )
                    : null,
                )
              : null;
          return h(
            'div',
            {
              className: `pe-q${answered ? ' is-answered' : ''}${focusQuestion === item.id ? ' is-focus' : ''}`,
              key: item.id,
            },
            h(
              'div',
              { className: 'pe-q-line' },
              h('span', { className: 'pe-q-label' }, item.label || t('gapTag')),
              item.priority === 'blocking'
                ? h('span', { className: 'pe-q-badge' }, t('reviewBlocking'))
                : null,
              h('span', { className: 'pe-spacer' }),
              answered ? h('span', { className: 'pe-q-done' }, `✓ ${t('reviewAnswered')}`) : null,
            ),
            !answered && item.default && !isText
              ? h(
                  'div',
                  { className: 'pe-q-defaultline' },
                  h(
                    'button',
                    { type: 'button', className: 'pe-q-default', onClick: () => applyTodo(item, item.default) },
                    `${t('reviewDefaultChip')}：${item.default}`,
                  ),
                )
              : null,
            optionsNode,
            inputNode,
          );
        };

        const reviewSummaryText = reviewSummaryFor(reviewState, t);

        const dock = h(
          'div',
          { className: 'pe-dock', ref: dockRef, 'data-pe-mount': apiDown ? 'down' : 'ready' },
          h(
            'button',
            {
              type: 'button',
              className: 'pe-dock-main',
              ref: dockMainRef,
              'aria-expanded': open ? 'true' : 'false',
              onClick: () => (open ? closePanel() : openPanel('notice')),
            },
            h('img', { className: 'pe-logo pe-logo-sm', src: LOGO_DATA_URL, alt: '', 'aria-hidden': 'true' }),
            h('span', { className: `pe-dot${dotState}`, 'aria-hidden': 'true' }),
            h('span', { className: 'pe-text', title: summary }, summary),
          ),
          h('span', { className: 'pe-spacer' }),
          h(
            'button',
            {
              type: 'button',
              className: 'pe-btn-ghost',
              'data-pe-action': apiDown ? 'retry-mount' : open ? 'close-panel' : 'open-panel',
              disabled: apiDown && mountRetrying,
              onClick: () =>
                apiDown ? retryMount() : open ? closePanel() : openPanel('notice'),
            },
            apiDown ? (mountRetrying ? t('retryingMount') : t('retryMount')) : open ? t('close') : t('preview'),
          ),
        );

        if (!open) {
          return h('div', { className: 'pe-root' }, h('style', null, STYLE), dock);
        }

        const body = [];
        const adReviewFieldKeys = [
          'site',
          'period',
          'currency',
          'campaignLevel',
          'inventoryFlag',
          'recommendationPermission',
        ];
        const adReviewFieldLabel = (key) => {
          const map = {
            site: 'adReviewFieldSite',
            period: 'adReviewFieldPeriod',
            currency: 'adReviewFieldCurrency',
            campaignLevel: 'adReviewFieldCampaignLevel',
            inventoryFlag: 'adReviewFieldInventoryFlag',
            recommendationPermission: 'adReviewFieldRecommendationPermission',
            amount: 'adReviewFieldAmount',
            threshold: 'adReviewFieldThreshold',
          };
          return map[key] ? t(map[key]) : String(key);
        };
        const adReviewFieldText = (key, field) => {
          if (!field || field.status === 'missing') return t('adReviewMissing');
          if (field.status === 'ambiguous') {
            return `${field.value ? `${field.value} · ` : ''}${t('adReviewAmbiguous')}`;
          }
          if (key === 'recommendationPermission') {
            if (field.value === 'allowed') return t('adReviewAllowed');
            if (field.value === 'forbidden') return t('adReviewForbidden');
          }
          return typeof field.value === 'string' && field.value.length > 0 ? field.value : t('adReviewMissing');
        };
        const renderAdReviewCard = (adReview) => {
          if (!adReview || typeof adReview !== 'object') return null;
          const fields = adReview.fields && typeof adReview.fields === 'object' ? adReview.fields : {};
          const gaps = Array.isArray(adReview.gaps) ? adReview.gaps : [];
          const numericGuard =
            adReview.numericGuard && typeof adReview.numericGuard === 'object' ? adReview.numericGuard : null;
          return h(
            'div',
            {
              className: 'pe-card pe-ad-review-card',
              key: 'ad-review-card',
              'data-pe-ad-review': 'true',
            },
            h('div', { className: 'pe-card-head', key: 'ad-review-head' }, h('span', { className: 'pe-card-title' }, t('adReviewTitle'))),
            h(
              'div',
              { className: 'pe-ad-review-grid', key: 'ad-review-grid' },
              ...adReviewFieldKeys.map((key) => {
                const field = fields[key] || null;
                const missing = !field || field.status === 'missing';
                const text = adReviewFieldText(key, field);
                return h(
                  'div',
                  {
                    className: 'pe-ad-review-row',
                    key: `ad-review-${key}`,
                    'data-pe-ad-review-field': key,
                    'data-pe-ad-review-status': missing ? 'missing' : field.status || 'explicit',
                  },
                  h('span', { className: 'pe-ad-review-key' }, `${adReviewFieldLabel(key)}：`),
                  h('span', { className: 'pe-ad-review-val' }, text),
                );
              }),
            ),
            h(
              'div',
              { className: 'pe-ad-review-row', key: 'ad-review-gaps-row', 'data-pe-ad-review-gaps-row': 'true' },
              h('span', { className: 'pe-ad-review-key' }, `${t('adReviewGaps')}：`),
              gaps.length > 0
                ? h(
                    'ul',
                    { className: 'pe-ad-review-gaps', key: 'ad-review-gaps' },
                    ...gaps.map((gap) =>
                      h(
                        'li',
                        {
                          key: `ad-review-gap-${gap.field}`,
                          'data-pe-ad-review-gap': gap.field,
                          'data-pe-ad-review-gap-code': gap.code,
                        },
                        `${adReviewFieldLabel(gap.field)}：${gap.code === 'ambiguous' ? t('adReviewGapCodeAmbiguous') : t('adReviewGapCodeMissing')}`,
                      ),
                    ),
                  )
                : h('span', { className: 'pe-ad-review-val', key: 'ad-review-no-gaps' }, t('adReviewNoGaps')),
            ),
            h(
              'div',
              { className: 'pe-ad-review-row', key: 'ad-review-numeric-row', 'data-pe-ad-review-numeric': numericGuard ? String(numericGuard.passed === true) : 'missing' },
              h('span', { className: 'pe-ad-review-key' }, `${t('adReviewNumericGuard')}：`),
              h(
                'span',
                { className: 'pe-ad-review-val' },
                numericGuard ? (numericGuard.passed === true ? t('adReviewNumericPassed') : t('adReviewNumericFailed')) : t('adReviewMissing'),
              ),
            ),
          );
        };
        const listingAttributeLabel = (attribute) => {
          const map = {
            quantity: 'listingFactAttributeQuantity',
            dimensions: 'listingFactAttributeDimensions',
            material: 'listingFactAttributeMaterial',
            color: 'listingFactAttributeColor',
          };
          return map[attribute] ? t(map[attribute]) : String(attribute || '');
        };
        const listingUnknownReasonLabel = (reason) => {
          if (reason === 'ambiguous_unit') return t('listingFactAmbiguous');
          if (reason === 'conflict') return t('listingFactConflict');
          return t('listingFactMissing');
        };
        const renderListingFactCard = (listingFact) => {
          if (!listingFact || typeof listingFact !== 'object') return null;
          const confirmed = Array.isArray(listingFact.confirmed) ? listingFact.confirmed : [];
          const unknown = Array.isArray(listingFact.unknown) ? listingFact.unknown : [];
          const forbidden = Array.isArray(listingFact.forbiddenExpressions)
            ? listingFact.forbiddenExpressions
            : [];
          return h(
            'div',
            {
              className: 'pe-card pe-listing-fact-card',
              key: 'listing-fact-card',
              'data-pe-listing-fact': 'true',
            },
            h(
              'div',
              { className: 'pe-card-head', key: 'listing-fact-head' },
              h('span', { className: 'pe-card-title' }, t('listingFactTitle')),
            ),
            h(
              'div',
              { className: 'pe-listing-fact-section', key: 'listing-fact-confirmed', 'data-pe-listing-fact-section': 'confirmed' },
              h('div', { className: 'pe-listing-fact-key' }, t('listingFactConfirmed')),
              confirmed.length > 0
                ? h(
                    'ul',
                    { className: 'pe-listing-fact-list', key: 'listing-fact-confirmed-list' },
                    ...confirmed.map((item, index) =>
                      h(
                        'li',
                        {
                          key: `listing-fact-confirmed-${index}`,
                          className: 'pe-listing-fact-row',
                          'data-pe-listing-fact-item': 'confirmed',
                          'data-pe-listing-fact-attribute': item.attribute || '',
                        },
                        h('span', { className: 'pe-listing-fact-key' }, `${listingAttributeLabel(item.attribute)}：`),
                        h(
                          'span',
                          { className: 'pe-listing-fact-val' },
                          `${item.value}${item.unit ? ` ${item.unit}` : ''}｜${t('listingFactQuote')}：${item.quote}｜${t('listingFactSourceField')}：${item.sourceField}`,
                        ),
                      ),
                    ),
                  )
                : h('span', { className: 'pe-listing-fact-val', key: 'listing-fact-no-confirmed' }, t('listingFactNoConfirmed')),
            ),
            h(
              'div',
              { className: 'pe-listing-fact-section', key: 'listing-fact-unknown', 'data-pe-listing-fact-section': 'unknown' },
              h('div', { className: 'pe-listing-fact-key' }, t('listingFactUnknown')),
              unknown.length > 0
                ? h(
                    'ul',
                    { className: 'pe-listing-fact-list', key: 'listing-fact-unknown-list' },
                    ...unknown.map((gap, index) =>
                      h(
                        'li',
                        {
                          key: `listing-fact-unknown-${index}`,
                          className: 'pe-listing-fact-row',
                          'data-pe-listing-fact-item': 'unknown',
                          'data-pe-listing-fact-attribute': gap.attribute || '',
                          'data-pe-listing-fact-reason': gap.reason || 'missing',
                        },
                        `${listingAttributeLabel(gap.attribute)}：${listingUnknownReasonLabel(gap.reason)}${gap.detail ? `（${gap.detail}）` : ''}`,
                      ),
                    ),
                  )
                : h('span', { className: 'pe-listing-fact-val', key: 'listing-fact-no-unknown' }, t('listingFactNoUnknown')),
            ),
            h(
              'div',
              { className: 'pe-listing-fact-section', key: 'listing-fact-forbidden', 'data-pe-listing-fact-section': 'forbidden' },
              h('div', { className: 'pe-listing-fact-key' }, t('listingFactForbidden')),
              forbidden.length > 0
                ? h(
                    'ul',
                    { className: 'pe-listing-fact-list', key: 'listing-fact-forbidden-list' },
                    ...forbidden.map((item, index) =>
                      h(
                        'li',
                        {
                          key: `listing-fact-forbidden-${index}`,
                          className: 'pe-listing-fact-row',
                          'data-pe-listing-fact-item': 'forbidden',
                          'data-pe-listing-fact-forbidden-source': item.source || '',
                        },
                        `${item.text}（${t('listingFactReason')}：${item.reason}${item.quote ? `；${t('listingFactQuote')}：${item.quote}` : ''}）`,
                      ),
                    ),
                  )
                : h('span', { className: 'pe-listing-fact-val', key: 'listing-fact-no-forbidden' }, t('listingFactNoForbidden')),
            ),
            confirmed.length > 0
              ? h(
                  'div',
                  { className: 'pe-listing-fact-section', key: 'listing-fact-trace', 'data-pe-listing-fact-section': 'trace' },
                  h('div', { className: 'pe-listing-fact-key' }, t('listingFactTraceTitle')),
                  h(
                    'ul',
                    { className: 'pe-listing-fact-list', key: 'listing-fact-trace-list' },
                    ...confirmed.map((item, index) =>
                      h(
                        'li',
                        {
                          key: `listing-fact-trace-${index}`,
                          className: 'pe-listing-fact-row',
                          'data-pe-listing-fact-item': 'trace',
                        },
                        `${listingAttributeLabel(item.attribute)}：${item.value}${item.unit ? ` ${item.unit}` : ''} [依据: ${item.quote}, ${item.sourceField}]`,
                      ),
                    ),
                  ),
                )
              : null,
          );
        };
        const buyerReplyFieldLabel = (field) => {
          const map = {
            recipient: 'buyerReplyRecipient',
            facts: 'buyerReplyFacts',
            allowedOptions: 'buyerReplyAllowedOptions',
            forbiddenPromises: 'buyerReplyForbiddenPromises',
            language: 'buyerReplyLanguage',
            wordLimit: 'buyerReplyWordLimit',
          };
          return map[field] ? t(map[field]) : String(field || '');
        };
        const buyerReplyGapCodeLabel = (code) => {
          if (code === 'ambiguous') return t('buyerReplyGapCodeAmbiguous');
          if (code === 'conflict') return t('buyerReplyGapCodeConflict');
          return t('buyerReplyGapCodeMissing');
        };
        const buyerReplyWordUnitLabel = (unit) => {
          if (unit === 'word') return t('buyerReplyWordUnitWord');
          if (unit === 'character') return t('buyerReplyWordUnitCharacter');
          return t('buyerReplyWordUnitHanzi');
        };
        const buyerReplyTrace = (quote, sourceField) =>
          `${t('buyerReplyQuote')}：${typeof quote === 'string' ? quote : ''}｜${t('buyerReplySourceField')}：${typeof sourceField === 'string' ? sourceField : ''}`;
        const buyerReplyMissingValue = (field) =>
          h('span', { className: 'pe-buyer-reply-val', 'data-pe-buyer-reply-missing': field }, t('buyerReplyMissing'));
        const renderBuyerReplyCard = (boundary) => {
          if (!boundary || typeof boundary !== 'object') return null;
          const recipient =
            boundary.recipient && typeof boundary.recipient === 'object' ? boundary.recipient : null;
          const facts = Array.isArray(boundary.facts) ? boundary.facts : [];
          const allowedOptions = Array.isArray(boundary.allowedOptions) ? boundary.allowedOptions : [];
          const forbiddenPromises = Array.isArray(boundary.forbiddenPromises) ? boundary.forbiddenPromises : [];
          const language = boundary.language && typeof boundary.language === 'object' ? boundary.language : null;
          const wordLimit = boundary.wordLimit && typeof boundary.wordLimit === 'object' ? boundary.wordLimit : null;
          const gaps = Array.isArray(boundary.gaps) ? boundary.gaps : [];
          const listOrMissing = (field, items, renderItem) =>
            items.length > 0
              ? h(
                  'ul',
                  { className: 'pe-buyer-reply-list', key: `buyer-reply-${field}-list` },
                  ...items.map((item, index) => renderItem(item, index)),
                )
              : buyerReplyMissingValue(field);
          const section = (field, key, label, content) =>
            h(
              'div',
              {
                className: 'pe-buyer-reply-section',
                key: `buyer-reply-section-${key}`,
                'data-pe-buyer-reply-section': key,
              },
              h('div', { className: 'pe-buyer-reply-key' }, label),
              content,
            );
          return h(
            'div',
            {
              className: 'pe-card pe-buyer-reply-card',
              key: 'buyer-reply-card',
              'data-pe-buyer-reply': 'true',
            },
            h(
              'div',
              { className: 'pe-card-head', key: 'buyer-reply-head' },
              h('span', { className: 'pe-card-title' }, t('buyerReplyTitle')),
            ),
            section(
              'recipient',
              'recipient',
              `${buyerReplyFieldLabel('recipient')}：`,
              recipient && typeof recipient.value === 'string' && recipient.value.length > 0
                ? h(
                    'div',
                    { className: 'pe-buyer-reply-row', key: 'buyer-reply-recipient-row', 'data-pe-buyer-reply-item': 'recipient' },
                    h(
                      'span',
                      { className: 'pe-buyer-reply-val' },
                      `${recipient.value}｜${buyerReplyTrace(recipient.quote, recipient.sourceField)}`,
                    ),
                  )
                : buyerReplyMissingValue('recipient'),
            ),
            section(
              'facts',
              'facts',
              `${buyerReplyFieldLabel('facts')}：`,
              listOrMissing('facts', facts, (item, index) =>
                h(
                  'li',
                  {
                    key: `buyer-reply-fact-${index}`,
                    className: 'pe-buyer-reply-row',
                    'data-pe-buyer-reply-item': 'facts',
                  },
                  h(
                    'span',
                    { className: 'pe-buyer-reply-val' },
                    `${item.text}｜${buyerReplyTrace(item.quote, item.sourceField)}`,
                  ),
                ),
              ),
            ),
            section(
              'allowedOptions',
              'allowedOptions',
              `${buyerReplyFieldLabel('allowedOptions')}（${t('buyerReplyAllowedOptionsNote')}）：`,
              listOrMissing('allowedOptions', allowedOptions, (item, index) =>
                h(
                  'li',
                  {
                    key: `buyer-reply-option-${index}`,
                    className: 'pe-buyer-reply-row',
                    'data-pe-buyer-reply-item': 'allowedOptions',
                    'data-pe-buyer-reply-semantics': 'discussable_unexecuted',
                  },
                  h(
                    'span',
                    { className: 'pe-buyer-reply-val' },
                    `${item.text}（${t('buyerReplyAllowedOptionsNote')}）｜${buyerReplyTrace(item.quote, item.sourceField)}`,
                  ),
                ),
              ),
            ),
            section(
              'forbiddenPromises',
              'forbiddenPromises',
              `${buyerReplyFieldLabel('forbiddenPromises')}：`,
              listOrMissing('forbiddenPromises', forbiddenPromises, (item, index) =>
                h(
                  'li',
                  {
                    key: `buyer-reply-forbidden-${index}`,
                    className: 'pe-buyer-reply-row',
                    'data-pe-buyer-reply-item': 'forbiddenPromises',
                  },
                  h(
                    'span',
                    { className: 'pe-buyer-reply-val' },
                    `${item.text}｜${buyerReplyTrace(item.quote, item.sourceField)}`,
                  ),
                ),
              ),
            ),
            section(
              'language',
              'language',
              `${buyerReplyFieldLabel('language')}：`,
              language && typeof language.value === 'string' && language.value.length > 0
                ? h(
                    'div',
                    { className: 'pe-buyer-reply-row', key: 'buyer-reply-language-row', 'data-pe-buyer-reply-item': 'language' },
                    h(
                      'span',
                      { className: 'pe-buyer-reply-val' },
                      `${language.value}｜${buyerReplyTrace(language.quote, language.sourceField)}`,
                    ),
                  )
                : buyerReplyMissingValue('language'),
            ),
            section(
              'wordLimit',
              'wordLimit',
              `${buyerReplyFieldLabel('wordLimit')}：`,
              wordLimit && Number.isFinite(Number(wordLimit.value))
                ? h(
                    'div',
                    { className: 'pe-buyer-reply-row', key: 'buyer-reply-wordlimit-row', 'data-pe-buyer-reply-item': 'wordLimit' },
                    h(
                      'span',
                      { className: 'pe-buyer-reply-val' },
                      `${wordLimit.value} ${buyerReplyWordUnitLabel(wordLimit.unit)}｜${wordLimit.raw}｜${buyerReplyTrace(wordLimit.quote, wordLimit.sourceField)}`,
                    ),
                  )
                : buyerReplyMissingValue('wordLimit'),
            ),
            section(
              'gaps',
              'gaps',
              `${t('buyerReplyGaps')}：`,
              gaps.length > 0
                ? h(
                    'ul',
                    { className: 'pe-buyer-reply-list', key: 'buyer-reply-gaps-list' },
                    ...gaps.map((gap, index) =>
                      h(
                        'li',
                        {
                          key: `buyer-reply-gap-${index}`,
                          className: 'pe-buyer-reply-row',
                          'data-pe-buyer-reply-gap': gap.field,
                          'data-pe-buyer-reply-gap-code': gap.code,
                        },
                        h(
                          'span',
                          { className: 'pe-buyer-reply-val' },
                          `${buyerReplyFieldLabel(gap.field)}：${buyerReplyGapCodeLabel(gap.code)}${gap.message ? ` · ${gap.message}` : ''}`,
                        ),
                      ),
                    ),
                  )
                : h('span', { className: 'pe-buyer-reply-val', key: 'buyer-reply-no-gaps' }, t('buyerReplyNoGaps')),
            ),
          );
        };
        const templateChoiceChanged = Boolean(
          (notice && Boolean(notice.adReview) !== adReviewEnabled) ||
            (rewrite && Boolean(rewrite.adReview) !== adReviewEnabled) ||
            (full && Boolean(full.adReview) !== adReviewEnabled),
        );
        const listingFactChoiceChanged = Boolean(
          (notice && Boolean(notice.listingFactCheck) !== listingFactEnabled) ||
            (rewrite && Boolean(rewrite.listingFactCheck) !== listingFactEnabled) ||
            (full && Boolean(full.listingFactCheck) !== listingFactEnabled),
        );
        const buyerReplyChoiceChanged = Boolean(
          (notice && Boolean(notice.buyerReplyBoundary) !== buyerReplyEnabled) ||
            (rewrite && Boolean(rewrite.buyerReplyBoundary) !== buyerReplyEnabled) ||
            (full && Boolean(full.buyerReplyBoundary) !== buyerReplyEnabled),
        );
        body.push(
          h(
            'div',
            { className: 'pe-ad-review-option', key: 'ad-review-option' },
            h(
              'label',
              { className: 'pe-ad-review-toggle' },
              h('input', {
                type: 'checkbox',
                'data-pe-action': 'ad-review-toggle',
                checked: adReviewEnabled,
                'aria-label': t('adReviewToggle'),
                onChange: (event) => {
                  const checked = Boolean(event && event.target && event.target.checked);
                  setAdReviewEnabled(checked);
                  if (checked) setListingFactEnabled(false);
                  if (checked) setBuyerReplyEnabled(false);
                  setScenarioPrefSaved('local_only');
                },
              }),
              h('span', null, t('adReviewToggle')),
            ),
            templateChoiceChanged
              ? h(
                  'span',
                  {
                    className: 'pe-hint pe-ad-review-hint',
                    key: 'ad-review-hint',
                    'data-pe-ad-review-hint': 'true',
                    role: 'status',
                  },
                  t('adReviewChangedHint'),
                )
              : null,
            h(
              'label',
              { className: 'pe-listing-fact-toggle' },
              h('input', {
                type: 'checkbox',
                'data-pe-action': 'listing-fact-toggle',
                checked: listingFactEnabled,
                'aria-label': t('listingFactToggle'),
                onChange: (event) => {
                  const checked = Boolean(event && event.target && event.target.checked);
                  setListingFactEnabled(checked);
                  if (checked) setAdReviewEnabled(false);
                  if (checked) setBuyerReplyEnabled(false);
                  setScenarioPrefSaved('local_only');
                },
              }),
              h('span', null, t('listingFactToggle')),
            ),
            listingFactChoiceChanged
              ? h(
                  'span',
                  {
                    className: 'pe-hint pe-listing-fact-hint',
                    key: 'listing-fact-hint',
                    'data-pe-listing-fact-hint': 'true',
                    role: 'status',
                  },
                  t('listingFactChangedHint'),
                )
              : null,
            h(
              'label',
              { className: 'pe-buyer-reply-toggle' },
              h('input', {
                type: 'checkbox',
                'data-pe-action': 'buyer-reply-toggle',
                checked: buyerReplyEnabled,
                'aria-label': t('buyerReplyToggle'),
                onChange: (event) => {
                  const checked = Boolean(event && event.target && event.target.checked);
                  setBuyerReplyEnabled(checked);
                  if (checked) setAdReviewEnabled(false);
                  if (checked) setListingFactEnabled(false);
                  setScenarioPrefSaved('local_only');
                },
              }),
              h('span', null, t('buyerReplyToggle')),
            ),
            buyerReplyChoiceChanged
              ? h(
                  'span',
                  {
                    className: 'pe-hint pe-buyer-reply-hint',
                    key: 'buyer-reply-hint',
                    'data-pe-buyer-reply-hint': 'true',
                    role: 'status',
                  },
                  t('buyerReplyChangedHint'),
                )
              : null,
            h(
              'div',
              { className: 'pe-scenario-pref', key: 'scenario-pref' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'pe-btn pe-btn-ghost pe-btn-sm',
                  'data-pe-action': 'scenario-pref-save',
                  onClick: saveScenarioPreference,
                },
                t('scenarioPrefSave'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'pe-btn pe-btn-ghost pe-btn-sm',
                  'data-pe-action': 'scenario-pref-clear',
                  onClick: clearScenarioPreference,
                },
                t('scenarioPrefClear'),
              ),
              scenarioPrefSaved
                ? h(
                    'span',
                    {
                      className: 'pe-hint pe-scenario-pref-status',
                      key: 'scenario-pref-status',
                      'data-pe-scenario-pref': scenarioPrefSaved === 'saved' ? 'saved' : 'local_only',
                      role: 'status',
                    },
                    scenarioPrefSaved === 'saved' ? t('scenarioPrefSaved') : t('scenarioPrefLocalOnly'),
                  )
                : null,
            ),
          ),
        );
        if (policy) {
          body.push(
            h(
              'div',
              {
                className: `pe-hint pe-policy-banner${policy.allowed === false ? ' is-warn' : ''}`,
                key: 'policy-banner',
                'data-pe-policy': policy.allowed === false ? 'denied' : 'allowed',
                'data-pe-policy-reason': policy.allowed === false ? String(policy.reason || '') : '',
                role: 'status',
              },
              policy.allowed === false
                ? t('policyBannerDenied')
                    .replace('{reason}', policyReasonLabel(policy.reason))
                    .replace('{channels}', policyChannelSummary())
                : t('policyBannerAllowed').replace('{channels}', policyChannelSummary()),
            ),
          );
        }

        body.push(
          h(
            'div',
            {
              className: `pe-hint pe-trace-bar${traceOn ? ' is-on' : ''}`,
              key: 'trace-bar',
              'data-pe-trace': traceOn ? 'on' : 'off',
              'data-pe-trace-host-bound': traceOn && traceHostBound ? 'true' : 'false',
            },
            h(
              'button',
              {
                type: 'button',
                className: 'pe-btn pe-btn-sm',
                'data-pe-action': 'toggle-trace',
                onClick: () => void toggleWindowTrace(!traceOn),
              },
              traceOn ? t('traceDisable') : t('traceEnable'),
            ),
            h(
              'span',
              { className: 'pe-trace-state' },
              traceOn ? (traceHostBound ? t('traceHostBound') : t('traceHostUnbound')) : t('traceOff'),
            ),
          ),
        );

        if (!retentionSeen) {
          const layers = retentionInfo && Array.isArray(retentionInfo.layers) ? retentionInfo.layers : [];
          const clearSummary = retentionInfo && Array.isArray(retentionInfo.clearSummary) ? retentionInfo.clearSummary : [];
          body.push(
            h(
              'div',
              { className: 'pe-card pe-retention-notice', key: 'retention-notice', 'data-pe-retention': 'notice' },
              h('div', { className: 'pe-card-head' }, h('span', { className: 'pe-tag' }, t('retentionTitle'))),
              retentionInfo
                ? h('div', { className: 'pe-hint' }, String(retentionInfo.notice || retentionInfo.firstUseNotice || ''))
                : null,
              layers.length > 0
                ? h(
                    'ul',
                    { className: 'pe-retention-layers' },
                    ...layers.map((layer) =>
                      h(
                        'li',
                        { key: String(layer.id) },
                        `${layer.name}：${layer.location} · ${layer.limit}`,
                      ),
                    ),
                  )
                : null,
              clearSummary.length > 0
                ? h(
                    'div',
                    { className: 'pe-hint' },
                    `${t('retentionClearTitle')}：${clearSummary.join('；')}`,
                  )
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'pe-btn pe-btn-primary pe-btn-sm',
                  'data-pe-action': 'retention-seen',
                  onClick: confirmRetentionNotice,
                },
                t('retentionConfirm'),
              ),
            ),
          );
        }

        function retryCurrent() {
          if (!policyAllowed) {
            if (tab === 'full') setRewriteError(policyDenyMessage(policy && policy.reason));
            else setError(policyDenyMessage(policy && policy.reason));
            return;
          }
          if (tab === 'full') {
            // 第二段的失败只重试第二段；第一段/文本过期则回第一段重生成约束
            if (!rewriteError && (stale || error)) {
              setTab('notice');
              setError('');
              setErrorDetailOpen(false);
              void requestConstraints(text);
              return;
            }
            void requestRewrite();
            return;
          }
          void requestConstraints(text);
        }

        const classifiedError = displayError ? classifyError(displayError, t) : null;
        const errorBar = classifiedError
          ? h(
              'div',
              {
                className: 'pe-errorbar',
                role: 'alert',
                'aria-live': 'assertive',
                key: 'error',
                'data-pe-error-kind': classifiedError.key,
              },
              h('span', { className: 'pe-errorbar-text' }, classifiedError.text),
              h(
                'button',
                {
                  type: 'button',
                  className: 'pe-btn-ghost pe-errorbar-toggle',
                  'aria-expanded': errorDetailOpen ? 'true' : 'false',
                  onClick: () => setErrorDetailOpen((prev) => !prev),
                },
                errorDetailOpen ? t('errorDetailsHide') : t('errorDetailsShow'),
              ),
              h(
                'button',
                { type: 'button', className: 'pe-btn-ghost pe-errorbar-retry', onClick: retryCurrent },
                t('retry'),
              ),
              errorDetailOpen
                ? h(
                    'div',
                    { className: 'pe-errorbar-detail' },
                    h('span', { className: 'pe-errorbar-detail-label' }, t('errorDetailLabel')),
                    h('span', { className: 'pe-errorbar-detail-text' }, classifiedError.raw || displayError),
                  )
                : null,
            )
          : null;

        // D04：冲突并列展示旧项/新项，由用户明确选择保留旧项或采用新项（不设自动超时/自动选择）
        const conflictPanels =
          pendingConflict && Array.isArray(pendingConflict.conflicts)
            ? pendingConflict.conflicts.map((conflict) =>
                h(
                  'div',
                  {
                    className: 'pe-note',
                    key: `conflict-${conflict.conflictId}`,
                    'data-pe-conflict': conflict.conflictId,
                    role: 'status',
                  },
                  h('div', { className: 'pe-hint' }, t('conflictNeedsConfirm')),
                  h('div', { className: 'pe-hint' }, `${t('conflictOldLabel')}：${conflict.oldText || ''}`),
                  h('div', { className: 'pe-hint' }, `${t('conflictNewLabel')}：${conflict.newText || ''}`),
                  h(
                    'div',
                    { className: 'pe-hrow' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'pe-btn pe-btn-secondary pe-btn-sm',
                        'data-pe-conflict-choice': 'keep_old',
                        disabled: rewriting,
                        onClick: () => resolveConstraintConflict(conflict.conflictId, 'keep_old'),
                      },
                      t('conflictKeepOld'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'pe-btn pe-btn-primary pe-btn-sm',
                        'data-pe-conflict-choice': 'use_new',
                        disabled: rewriting,
                        onClick: () => resolveConstraintConflict(conflict.conflictId, 'use_new'),
                      },
                      t('conflictUseNew'),
                    ),
                  ),
                ),
              )
            : [];
        const conflictBar =
          conflictPanels.length > 0
            ? h(
                'div',
                { className: 'pe-conflict-bar', 'data-pe-conflict-panel': 'true' },
                ...conflictPanels,
              )
            : null;

        function inlineError(key, message) {
          return h(
            'div',
            { className: 'pe-errorbar', role: 'alert', 'aria-live': 'assertive', key },
            h('span', { className: 'pe-errorbar-text' }, message),
          );
        }

        function quickCard() {
          return h(
            'div',
            { className: 'pe-card', key: 'quick' },
            h(
              'div',
              { className: 'pe-card-head' },
              h('span', { className: 'pe-tag' }, t('quickTitle')),
              h('span', { className: 'pe-spacer' }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'pe-btn pe-btn-ghost pe-btn-xs',
                  'data-pe-action': 'collapse-quick-start',
                  onClick: () => setQuickOpen(false),
                },
                t('close'),
              ),
            ),
            h('div', { className: 'pe-hint' }, t('quickHint')),
            h(
              'div',
              { className: 'pe-hrow' },
              h('input', {
                className: 'pe-input',
                type: 'password',
                value: quickKey,
                placeholder: t('quickPlaceholder'),
                onChange: (event) => setQuickKey(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') autoDetect();
                },
              }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'pe-btn pe-btn-primary pe-btn-sm',
                  disabled: quickBusy,
                  onClick: () => autoDetect(false),
                },
                quickBusy ? t('quickBusy') : t('quickAuto'),
              ),
            ),
            autoConfirmOpen
              ? h(
                  'div',
                  { className: 'pe-confirm pe-auto-confirm', 'data-pe-auto-confirm': 'open' },
                  h('span', { className: 'pe-confirm-text' }, t('providerAutoConfirm')),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pe-btn pe-btn-primary pe-btn-sm',
                      'data-pe-action': 'confirm-auto-detect',
                      disabled: quickBusy,
                      onClick: () => autoDetect(true),
                    },
                    quickBusy ? t('quickBusy') : t('providerAutoConfirmAction'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pe-btn pe-btn-sm pe-btn-ghost',
                      onClick: () => setAutoConfirmOpen(false),
                    },
                    t('cancel'),
                  ),
                )
              : null,
            h('div', { className: 'pe-hint', 'data-pe-action': 'auto-purpose' }, t('providerAutoPurpose')),
            quickError ? inlineError('quick-error', quickError) : null,
            h(
              'button',
              {
                type: 'button',
                className: 'pe-inline-link',
                'data-pe-action': 'manual-config',
                onClick: () => {
                  setQuickOpen(false);
                  setEditing(emptyDraft());
                  setProviderError('');
                },
              },
              t('manualConfig'),
            ),
          );
        }

        function quickFold() {
          return h(
            'button',
            {
              type: 'button',
              className: 'pe-quick-fold',
              key: 'quick-fold',
              'data-pe-action': 'toggle-quick-start',
              'aria-expanded': 'false',
              onClick: () => setQuickOpen(true),
            },
            h('span', { className: 'pe-quick-fold-label' }, t('quickTitle')),
            h('span', { className: 'pe-quick-fold-hint' }, t('quickExpandHint')),
            h('span', { className: 'pe-quick-fold-plus', 'aria-hidden': 'true' }, '+'),
          );
        }

        function providerForm() {
          if (!editing) return null;
          const canFetch = canFetchModels();
          const choices = filteredModelOptions();
          const poolModels = parsePoolText(editing.modelPoolText);
          const draftCheck = providerChecks.draft;
          const modelWarning = draftCheck && draftCheck.modelExists === false;
          return h(
            'div',
            { className: 'pe-card', key: 'prov-form' },
            h(
              'div',
              { className: 'pe-card-head' },
              h('span', { className: 'pe-tag' }, editing.id ? t('editProvider') : t('addProvider')),
            ),
            h(
              'div',
              { className: 'pe-hrow' },
              h('span', { className: 'pe-hint' }, t('presets')),
              ...SERVICE_PRESETS.map((preset) =>
                h(
                  'button',
                  {
                    type: 'button',
                    key: preset.name,
                    className: 'pe-btn pe-btn-sm',
                    onClick: () =>
                      setEditing({
                        ...editing,
                        name: editing.name || preset.name,
                        baseURL: preset.baseURL,
                        model: preset.model,
                      }),
                  },
                  preset.name,
                ),
              ),
            ),
            h(
              'div',
              { className: 'pe-field' },
              h('span', { className: 'pe-label' }, t('providerName')),
              h('input', {
                className: 'pe-input',
                value: editing.name,
                placeholder: 'DeepSeek 官方',
                onChange: (event) => setEditing({ ...editing, name: event.target.value }),
              }),
            ),
            h(
              'div',
              { className: 'pe-field' },
              h('span', { className: 'pe-label' }, t('providerBaseURL')),
              h('input', {
                className: 'pe-input',
                value: editing.baseURL,
                placeholder: 'https://api.deepseek.com',
                onChange: (event) => setEditing({ ...editing, baseURL: event.target.value }),
              }),
            ),
            h(
              'div',
              { className: 'pe-field', key: 'model-field' },
              h(
                'div',
                { className: 'pe-hrow pe-field-head' },
                h('span', { className: 'pe-label' }, t('providerModel')),
                h('span', { className: 'pe-spacer' }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'pe-btn pe-btn-sm pe-btn-ghost',
                    'data-pe-action': 'fetch-provider-models',
                    disabled: !canFetch || modelLoading,
                    title: t('providerModelsPurpose'),
                    onClick: fetchModelOptions,
                  },
                  modelLoading ? t('fetchingModels') : t('fetchModels'),
                ),
              ),
              h('div', { className: 'pe-hint', 'data-pe-purpose': 'models' }, t('providerModelsPurpose')),
              h(
                'div',
                {
                  className: 'pe-model-wrap',
                  'data-pe-model-mode': modelOptions.length > 0 ? 'list' : 'input',
                  'data-pe-model-count': modelListCount === null ? '' : String(modelListCount),
                },
                h('input', {
                  className: 'pe-input',
                  value: editing.model,
                  placeholder: 'deepseek-chat',
                  'data-pe-model-input': 'true',
                  role: 'combobox',
                  'aria-autocomplete': 'list',
                  'aria-expanded': modelListOpen ? 'true' : 'false',
                  'aria-controls': 'pe-model-options',
                  onFocus: () => {
                    if (modelOptions.length > 0) setModelListOpen(true);
                  },
                  onChange: (event) => {
                    setEditing({ ...editing, model: event.target.value });
                    if (modelOptions.length > 0) setModelListOpen(true);
                  },
                  onKeyDown: (event) => {
                    if (event.key === 'Escape') setModelListOpen(false);
                  },
                }),
                modelListOpen && modelOptions.length > 0
                  ? h(
                      'div',
                      { className: 'pe-model-pop', id: 'pe-model-options', role: 'listbox', 'data-pe-model-list': 'true' },
                      choices.length > 0
                        ? choices.map((id) =>
                            h(
                              'button',
                              {
                                type: 'button',
                                key: id,
                                className: 'pe-model-option',
                                role: 'option',
                                'aria-selected': editing.model === id ? 'true' : 'false',
                                'data-pe-model-option': id,
                                'data-pe-model-recommended': modelRecommended === id ? 'true' : 'false',
                                onMouseDown: (event) => event.preventDefault(),
                                onClick: () => {
                                  setEditing({ ...editing, model: id });
                                  setModelListOpen(false);
                                },
                              },
                              h('span', { className: 'pe-model-option-label' }, id),
                              modelRecommended === id
                                ? h('span', { className: 'pe-model-option-tag' }, t('modelRecommended'))
                                : null,
                            ),
                          )
                        : h('div', { className: 'pe-model-empty' }, t('modelFilterEmpty')),
                    )
                  : null,
              ),
              !canFetch
                ? h('div', { className: 'pe-hint', 'data-pe-model-key-hint': 'true' }, t('modelKeyFirst'))
                : null,
              modelListError
                ? h(
                    'div',
                    { className: 'pe-hint pe-model-error', 'data-pe-model-error': 'true' },
                    t('modelFetchFailed').replace('{error}', modelListError),
                  )
                : null,
              !modelListError && modelListCount !== null
                ? h(
                    'div',
                    { className: 'pe-hint', 'data-pe-model-count-text': 'true' },
                    modelListCount === 0
                      ? t('modelListEmpty')
                      : t('modelListAvailable').replace('{count}', String(modelListCount)),
                  )
                : null,
              modelWarning
                ? h(
                    'div',
                    { className: 'pe-hint pe-model-warning', 'data-pe-model-warning': 'true' },
                    t('modelNotInList').replace('{count}', String(draftCheck.modelCount ?? 0)),
                  )
                : null,
            ),
            h(
              'div',
              { className: 'pe-field', key: 'model-pool-field' },
              h('span', { className: 'pe-label' }, t('providerModelPool')),
              h('textarea', {
                className: 'pe-input pe-model-pool-input',
                rows: 4,
                value: editing.modelPoolText || '',
                placeholder: 'deepseek-chat\ndeepseek-reasoner',
                'data-pe-model-pool': 'true',
                onChange: (event) => {
                  setEditing({ ...editing, modelPoolText: event.target.value });
                  setPoolTest(null);
                },
              }),
              h('div', { className: 'pe-hrow pe-model-pool-actions' },
                h('button', {
                  type: 'button',
                  className: 'pe-btn pe-btn-sm',
                  'data-pe-action': 'import-chat-models',
                  onClick: importChatModels,
                }, t('providerPoolImport')),
                h('button', {
                  type: 'button',
                  className: 'pe-btn pe-btn-sm pe-btn-ghost',
                  'data-pe-action': 'clear-model-pool',
                  onClick: () => setPoolModels([]),
                }, t('providerPoolClear')),
                h('button', {
                  type: 'button',
                  className: 'pe-btn pe-btn-sm pe-btn-ghost',
                  'data-pe-action': 'test-model-pool',
                  disabled: poolTesting || parsePoolText(editing.modelPoolText).length === 0 || !canFetch,
                  onClick: testPoolPrefix,
                }, poolTesting ? t('providerPoolTesting') : t('providerPoolTest')),
              ),
              h('div', { className: 'pe-hint', 'data-pe-pool-hint': 'true' }, t('providerModelPoolHint')),
              poolModels.length > 0
                ? h(
                    'div',
                    { className: 'pe-model-pool-list', 'data-pe-pool-list': 'true' },
                    poolModels.map((model, index) =>
                      h(
                        'div',
                        { className: 'pe-model-pool-item', key: model, 'data-pe-pool-item': model },
                        h('span', { className: 'pe-model-pool-name' }, `${index + 2}. ${model}`),
                        h('span', { className: 'pe-spacer' }),
                        h('button', {
                          type: 'button',
                          className: 'pe-btn pe-btn-xs pe-btn-ghost',
                          'data-pe-action': 'move-model-up',
                          'data-pe-pool-index': String(index),
                          disabled: index === 0,
                          onClick: () => movePoolModel(index, -1),
                          'aria-label': `${t('moveModelUp')} ${model}`,
                        }, '↑'),
                        h('button', {
                          type: 'button',
                          className: 'pe-btn pe-btn-xs pe-btn-ghost',
                          'data-pe-action': 'move-model-down',
                          'data-pe-pool-index': String(index),
                          disabled: index === poolModels.length - 1,
                          onClick: () => movePoolModel(index, 1),
                          'aria-label': `${t('moveModelDown')} ${model}`,
                        }, '↓'),
                      ),
                    ),
                  )
                : null,
              poolTest
                ? h(
                    'div',
                    { className: 'pe-hint', 'data-pe-pool-test': 'true' },
                    poolTest.map((item) => `${item.model}: ${item.ok ? `✓ ${item.latencyMs}ms` : '✕'}`).join(' · '),
                  )
                : null,
            ),
            h(
              'div',
              { className: 'pe-field' },
              h('span', { className: 'pe-label' }, t('providerBackupTimeout')),
              h('input', {
                className: 'pe-input',
                type: 'number',
                min: 5,
                max: 90,
                step: 1,
                value: editing.backupTimeoutSec || '',
                placeholder: '20',
                'data-pe-backup-timeout': 'true',
                onChange: (event) => setEditing({ ...editing, backupTimeoutSec: event.target.value }),
              }),
              h('div', { className: 'pe-hint', 'data-pe-backup-timeout-hint': 'true' }, t('providerBackupTimeoutHint')),
            ),
            h(
              'div',
              { className: 'pe-field' },
              h('span', { className: 'pe-label' }, t('providerModelTimeouts')),
              h('textarea', {
                className: 'pe-input',
                rows: 3,
                value: editing.modelTimeoutsText || '',
                placeholder: 'deepseek-v4-pro-ga-260813=45\nkimi-k3-1-pro=30',
                'data-pe-model-timeouts': 'true',
                onChange: (event) => setEditing({ ...editing, modelTimeoutsText: event.target.value }),
              }),
              h('div', { className: 'pe-hint', 'data-pe-model-timeouts-hint': 'true' }, t('providerModelTimeoutsHint')),
            ),
            h(
              'div',
              { className: 'pe-field' },
              h('span', { className: 'pe-label' }, t('providerApiKey')),
              h('input', {
                className: 'pe-input',
                type: 'password',
                value: editing.apiKey,
                placeholder: editing.id ? t('keyKeepHint') : 'sk-...',
                onChange: (event) => setEditing({ ...editing, apiKey: event.target.value }),
              }),
            ),
            providerError ? inlineError('prov-form-error', providerError) : null,
            h(
              'div',
              { className: 'pe-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'pe-btn pe-btn-primary pe-btn-sm',
                  'data-pe-action': 'save-provider',
                  disabled: poolSaving,
                  onClick: saveProfile,
                },
                poolSaving ? t('saving') : t('saveProvider'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'pe-btn pe-btn-sm',
                  'data-pe-action': 'test-provider-draft',
                  title: t('providerTestPurpose'),
                  onClick: () => testProfile(editing),
                },
                testingId === 'draft' ? t('testingProvider') : t('testProvider'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'pe-btn pe-btn-ghost',
                  onClick: () => {
                    setEditing(null);
                    setProviderError('');
                  },
                },
                t('cancel'),
              ),
            ),
            h('div', { className: 'pe-hint', 'data-pe-purpose': 'save' }, t('providerSaveHint')),
            h('div', { className: 'pe-hint', 'data-pe-purpose': 'test' }, t('providerTestPurpose')),
          );
        }

        if (overlay === 'providers') {
          body.push(
            h(
              'div',
              { className: 'pe-hrow', key: 'prov-head' },
              h('span', { className: 'pe-label' }, t('providersTitle')),
              h('span', { className: 'pe-spacer' }),
              editing || profiles.length === 0
                ? null
                : h(
                    'button',
                    {
                      type: 'button',
                      className: 'pe-btn pe-btn-sm pe-btn-primary',
                      'data-pe-action': 'add-provider',
                      onClick: () => {
                        setEditing(null);
                        setProviderError('');
                        setQuickOpen(true);
                      },
                    },
                    t('addModel'),
                  ),
            ),
          );
          body.push(h('div', { className: 'pe-hint', key: 'prov-hint' }, t('providersHint')));
          if (providerError && !editing) body.push(inlineError('prov-top-error', providerError));

          if (editing) body.push(providerForm());

          if (profiles.length > 0) {
            body.push(h('div', { className: 'pe-label', key: 'prov-list-head' }, t('configuredModels')));
            orderedProfiles().forEach((item) => {
              const isActive = item.id === activeProfileId;
              const check = providerChecks[item.id];
              const lastUsed = lastUsedAtForProfile(item);
              const health = healthEntryFor(item);
              const backups = fallbackCount(item);
              const checkText = check
                ? `${check.ok ? t('checkOk') : t('checkFailed')}${check.modelCount ? ` · ${t('modelCountLabel').replace('{count}', String(check.modelCount))}` : ''} · ${formatHistoryTimestamp(check.at)}`
                : t('notChecked');
              body.push(
                h(
                  'div',
                  { className: 'pe-card', key: item.id, 'data-pe-provider': item.id, 'data-pe-active': isActive ? 'true' : 'false' },
                  h(
                    'div',
                    { className: 'pe-card-head' },
                    h('span', { className: 'pe-tag' }, isActive ? t('activeProvider') : item.model),
                    h('span', { className: 'pe-spacer' }),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'pe-btn pe-btn-ghost',
                        'data-pe-action': 'test-provider',
                        'data-pe-provider': item.id,
                        onClick: () => testProfile(item),
                      },
                      testingId === item.id ? t('testingProvider') : t('testProvider'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'pe-btn pe-btn-ghost',
                        'data-pe-action': 'edit-provider',
                        'data-pe-provider': item.id,
                        onClick: () =>
                          setEditing({
                            id: item.id,
                            name: item.name,
                            baseURL: item.baseURL,
                            apiKey: '',
                            model: item.model,
                            modelPoolText: (Array.isArray(item.modelPool) && item.modelPool.length > 0
                              ? item.modelPool
                              : item.fallbackModel
                                ? [item.fallbackModel]
                                : []
                            ).join('\n'),
                            backupTimeoutSec: Number.isFinite(item.backupTimeoutMs)
                              ? String(Math.round(item.backupTimeoutMs / 1000))
                              : '',
                            modelTimeoutsText: Object.entries(item.modelTimeouts || {})
                              .map(([model, ms]) => `${model}=${Math.round(Number(ms) / 1000)}`)
                              .join('\n'),
                            persisted: { name: item.name, baseURL: item.baseURL, model: item.model },
                          }),
                      },
                      t('editProvider'),
                    ),
                    confirmingId === item.id
                      ? h(
                          'span',
                          { className: 'pe-confirm' },
                          h('span', { className: 'pe-confirm-text' }, t('confirmRemoveProvider')),
                          h('button', { type: 'button', className: 'pe-btn-danger', onClick: () => confirmRemove(item.id) }, t('removeProvider')),
                          h('button', { type: 'button', className: 'pe-btn-ghost', onClick: () => setConfirmingId(null) }, t('cancel')),
                        )
                      : h(
                          'button',
                          { type: 'button', className: 'pe-btn-danger', onClick: () => requestRemove(item.id) },
                          t('removeProvider'),
                        ),
                  ),
                  h('div', { className: 'pe-item-text' }, item.name),
                  h('div', { className: 'pe-hint' }, `${item.baseURL} · ${item.model} · ${item.apiKeyMasked || '—'}`),
                  h(
                    'div',
                    { className: 'pe-hint pe-provider-pool', 'data-pe-provider-pool': item.id },
                    t('providerPoolSummary').replace('{count}', String(backups)),
                  ),
                  h(
                    'div',
                    { className: 'pe-provider-status' },
                    h('span', { className: 'pe-provider-check', 'data-pe-check': item.id }, checkText),
                    health
                      ? h(
                          'span',
                          {
                            className: `pe-provider-health is-${health.status}`,
                            'data-pe-health': item.id,
                            'data-pe-health-status': health.status,
                          },
                          `${healthLabel(health)}${health.cooling ? ` · ${formatRetryTime(health.until)}` : ''}`,
                        )
                      : null,
                    h(
                      'span',
                      { className: 'pe-provider-last-used', 'data-pe-last-used': item.id },
                      `${t('lastUsed')}：${lastUsed ? formatHistoryTimestamp(lastUsed) : '—'}`,
                    ),
                  ),
                  check && check.modelExists === false
                    ? h(
                        'div',
                        { className: 'pe-hint pe-model-warning', 'data-pe-model-warning': item.id },
                        t('modelNotInList').replace('{count}', String(check.modelCount ?? 0)),
                      )
                    : null,
                  isActive
                    ? null
                    : h(
                        'div',
                        { className: 'pe-actions' },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'pe-btn pe-btn-sm',
                            'data-pe-action': 'activate-provider',
                            'data-pe-provider': item.id,
                            onClick: () => activateProfile(item.id),
                          },
                          t('activateProvider'),
                        ),
                      ),
                ),
              );
            });
            body.push(
              h(
                'div',
                { className: 'pe-card pe-global-fallback', key: 'global-fallback', 'data-pe-global-fallback': globalFallback.enabled ? 'on' : 'off' },
                h(
                  'div',
                  { className: 'pe-card-head' },
                  h('span', { className: 'pe-label' }, t('globalFallbackTitle')),
                  h('span', { className: 'pe-spacer' }),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: globalFallback.enabled ? 'pe-btn pe-btn-sm pe-btn-primary' : 'pe-btn pe-btn-sm',
                      'data-pe-action': 'toggle-global-fallback',
                      'aria-pressed': globalFallback.enabled ? 'true' : 'false',
                      onClick: toggleGlobalFallback,
                    },
                    globalFallback.enabled ? t('globalFallbackOn') : t('globalFallbackOff'),
                  ),
                ),
                h('div', { className: 'pe-hint' }, t('globalFallbackHint')),
                fallbackConfirmOpen
                  ? h(
                      'div',
                      { className: 'pe-confirm pe-fallback-confirm', 'data-pe-fallback-confirm': 'open' },
                      h('span', { className: 'pe-confirm-text' }, t('globalFallbackConfirm')),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-sm pe-btn-primary',
                          'data-pe-action': 'confirm-global-fallback',
                          onClick: () => {
                            setFallbackConfirmOpen(false);
                            const candidates = profiles.filter((item) => item.id !== activeProfileId).slice(0, 3).map((item) => item.id);
                            saveGlobalFallback({
                              enabled: true,
                              order: globalFallback.order.length > 0 ? globalFallback.order : candidates,
                            });
                          },
                        },
                        t('globalFallbackConfirmAction'),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-sm pe-btn-ghost',
                          onClick: () => setFallbackConfirmOpen(false),
                        },
                        t('cancel'),
                      ),
                    )
                  : null,
                h(
                  'div',
                  { className: 'pe-fallback-order' },
                  profiles.map((item) => {
                    const index = globalFallback.order.indexOf(item.id);
                    const selected = index >= 0;
                    const isActive = item.id === activeProfileId;
                    return h(
                      'button',
                      {
                        type: 'button',
                        key: item.id,
                        className: selected ? 'pe-fallback-option is-selected' : 'pe-fallback-option',
                        'data-pe-action': 'toggle-global-fallback-order',
                        'data-pe-profile': item.id,
                        'data-pe-selected': selected ? 'true' : 'false',
                        disabled: isActive,
                        title: isActive ? t('globalFallbackActiveHint') : item.name,
                        onClick: () => toggleFallbackOrder(item.id),
                      },
                      h('span', { className: 'pe-fallback-option-index' }, selected ? String(index + 1) : '+'),
                      h('span', {}, item.name),
                      isActive ? h('span', { className: 'pe-hint' }, t('globalFallbackActiveHint')) : null,
                    );
                  }),
                ),
                h('div', { className: 'pe-hint' }, t('globalFallbackOrderHint')),
              ),
            );
            if (activeProfileId) {
              body.push(
                h(
                  'div',
                  { className: 'pe-hrow pe-clear-provider', key: 'prov-clear' },
                  clearActiveArmed
                    ? h(
                        'span',
                        { className: 'pe-confirm' },
                        h('span', { className: 'pe-confirm-text' }, t('unsetProviderConfirm')),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'pe-btn pe-btn-sm pe-btn-primary',
                            'data-pe-action': 'unset-provider-confirm',
                            onClick: () => {
                              setClearActiveArmed(false);
                              activateProfile(null);
                            },
                          },
                          t('unsetProviderAction'),
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'pe-btn pe-btn-ghost pe-btn-sm',
                            'data-pe-action': 'unset-provider-cancel',
                            onClick: () => setClearActiveArmed(false),
                          },
                          t('cancel'),
                        ),
                      )
                    : h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-sm pe-btn-ghost',
                          'data-pe-action': 'unset-provider',
                          onClick: () => setClearActiveArmed(true),
                        },
                        t('clearActive'),
                      ),
                ),
              );
            }
            if (!editing) body.push(quickOpen ? quickCard() : quickFold());
          } else if (!editing) {
            body.push(
              h(
                'div',
                { className: 'pe-empty', key: 'prov-empty', 'data-pe-empty': 'providers' },
                h('div', { className: 'pe-empty-title' }, t('noProvidersTitle')),
                h('div', { className: 'pe-empty-sub' }, t('noProviders')),
                quickOpen
                  ? null
                  : h(
                      'div',
                      { className: 'pe-empty-actions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-primary pe-btn-sm',
                          'data-pe-action': 'toggle-quick-start',
                          onClick: () => setQuickOpen(true),
                        },
                        t('quickTitle'),
                      ),
                    ),
              ),
            );
            if (quickOpen) body.push(quickCard());
          }
        } else if (overlay === 'history') {
          if (resultDetailLoading) {
            body.push(
              h(
                'div',
                { className: 'pe-empty', key: 'res-detail-loading', 'data-pe-empty': 'result-detail-loading' },
                h('div', { className: 'pe-empty-title' }, t('resultsLoading')),
              ),
            );
          } else if (resultDetail) {
            const detailStageLabel = resultDetail.stage === 'constraint' ? t('tabNotice') : t('tabFull');
            const detailIntentLabel = resultDetail.intent ? intentName(t, resultDetail.intent) : '';
            const detailTitle = detailIntentLabel ? `${detailStageLabel} · ${detailIntentLabel}` : detailStageLabel;
            const detailTime = formatHistoryTimestamp(resultDetail.at);
            const detailText = String(resultDetail.text || '').trim() || '—';
            const detailContentIssues = normalizeClientContentIssues(
              resultDetail.contentIssues !== undefined
                ? resultDetail.contentIssues
                : resultDetail.expandHardening && resultDetail.expandHardening.issues,
            );
            const detailOutcomeView = outcomeStatusView(resolveClientOutcome(resultDetail.outcome, resultDetail), t, detailContentIssues);
            const detailModelSourceView = resolveModelSourceView(resultDetail.modelSource, t);
            const detailDeltaView = deltaStatusView(resultDetail.delta, t, { finalText: String(resultDetail.text || '') });
            body.push(
              h(
                'div',
                { className: 'pe-result-detail', key: 'res-detail', 'data-pe-result-detail': resultDetail.id },
                h(
                  'div',
                  { className: 'pe-result-detail-head' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pe-back pe-result-detail-back',
                      'data-pe-action': 'result-back',
                      onClick: closeResultDetail,
                    },
                    `← ${t('history')}`,
                  ),
                  h(
                    'div',
                    {
                      className: 'pe-result-detail-title',
                      'data-pe-detail-title': 'true',
                      title: `${detailTitle} · ${detailTime}`,
                    },
                    h('span', { className: 'pe-result-detail-title-text' }, detailTitle),
                    h('span', { className: 'pe-result-detail-title-time' }, detailTime),
                  ),
                  h(
                    'div',
                    { className: 'pe-result-detail-tools' },
                    h(
                      'div',
                      { className: 'pe-result-detail-actions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-ghost pe-btn-sm',
                          'data-pe-action': 'result-copy',
                          title: t('resultDetailCopyHint'),
                          onClick: () => copy(resultDetail.text, t('copied')),
                        },
                        t('resultCopyFull'),
                      ),
                    ),
                    h(
                      'div',
                      { className: 'pe-segmented pe-result-viewseg', role: 'tablist', 'aria-label': t('resultDetailViewAria') },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: `pe-seg${resultDetailView === 'sections' ? ' is-on' : ''}`,
                          role: 'tab',
                          'aria-selected': resultDetailView === 'sections' ? 'true' : 'false',
                          'data-pe-action': 'result-view-sections',
                          onClick: () => setResultDetailView('sections'),
                        },
                        t('resultViewSections'),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: `pe-seg${resultDetailView === 'raw' ? ' is-on' : ''}`,
                          role: 'tab',
                          'aria-selected': resultDetailView === 'raw' ? 'true' : 'false',
                          'data-pe-action': 'result-view-raw',
                          onClick: () => setResultDetailView('raw'),
                        },
                        t('resultViewRaw'),
                      ),
                    ),
                  ),
                ),
                h(
                  'div',
                  { className: 'pe-result-detail-sub' },
                  h(
                    'div',
                    { className: 'pe-hist-meta pe-result-meta' },
                    h('span', null, resultProviderLabel(resultDetail.provider)),
                    h('span', null, resultDetail.model || t('modelUnknown')),
                    h('span', null, `${resultDetail.chars} ${t('chars')}`),
                    h('span', null, resultDetail.applied ? t('resultWritten') : t('resultUnwritten')),
                    h(
                      'span',
                      {
                        className: `pe-outcome-tag${detailOutcomeView.unverified ? ' pe-outcome-unverified' : ''}${detailOutcomeView.contentFailed ? ' pe-outcome-fail' : ''}`,
                        title: detailOutcomeView.detail,
                        ...outcomeDataAttributes(detailOutcomeView.outcome),
                        'data-pe-content-issues': detailContentIssues.map((issue) => issue.code).join(','),
                        'data-pe-outcome-fail': String(detailOutcomeView.contentFailed === true),
                      },
                      detailOutcomeView.label,
                    ),
                    h(
                      'span',
                      {
                        className: `pe-delta-tag${detailDeltaView.stale ? ' pe-delta-stale' : detailDeltaView.present ? '' : ' pe-delta-unverified'}`,
                        title: detailDeltaView.detail,
                        ...detailDeltaView.data,
                      },
                      detailDeltaView.label,
                    ),
                  ),
                ),
                h(
                  'div',
                  {
                    className: `pe-model-source${detailModelSourceView.verified ? '' : ' pe-model-source-unverified'}`,
                    key: 'detail-model-source',
                    'data-pe-model-source': detailModelSourceView.verified ? 'verified' : 'unverified',
                    'data-pe-model-source-requested': detailModelSourceView.requestedModel,
                    'data-pe-model-source-actual': detailModelSourceView.actualModel,
                    'data-pe-model-source-source': detailModelSourceView.source,
                    'data-pe-model-source-reason': detailModelSourceView.fallbackReason || '',
                  },
                  ...(detailModelSourceView.verified
                    ? detailModelSourceView.fields.map((part, index) =>
                        h('span', { className: 'pe-model-source-item', key: `detail-ms-${index}` }, part),
                      )
                    : [h('span', { className: 'pe-model-source-item', key: 'detail-ms-unverified' }, detailModelSourceView.text)]),
                ),
                resultDetail.truncated
                  ? h('div', { className: 'pe-result-warning' }, t('resultTruncated'))
                  : null,
                detailOutcomeView.contentFailed
                  ? h(
                      'div',
                      {
                        className: 'pe-result-warning pe-content-fail',
                        'data-pe-content-fail': 'true',
                        role: 'alert',
                      },
                      t('outcomeFailureSavedWarn'),
                      ...detailContentIssues.map((issue, index) =>
                        h(
                          'div',
                          { className: 'pe-content-issue', key: `detail-issue-${index}` },
                          `${t(`contentIssue_${issue.code}`)}${issue.details && issue.details.missing && issue.details.missing.length ? `: ${issue.details.missing.slice(0, 6).join(', ')}` : ''}`,
                        ),
                      ),
                    )
                  : null,
                detailContentIssues.length > 0 && !detailOutcomeView.contentFailed
                  ? h(
                      'div',
                      { className: 'pe-result-warning pe-content-warning', 'data-pe-content-warning': 'true' },
                      ...detailContentIssues.map((issue, index) =>
                        h(
                          'div',
                          { className: 'pe-content-issue', key: `detail-warn-${index}` },
                          t(`contentIssue_${issue.code}`),
                        ),
                      ),
                    )
                  : null,
                resultDetailView === 'raw'
                  ? h(
                      'pre',
                      {
                        className: 'pe-result-body pe-result-raw',
                        'data-pe-detail-body': 'raw',
                        'aria-label': t('resultDetailRawHint'),
                      },
                      detailText,
                    )
                  : h(
                      'div',
                      { className: 'pe-result-body pe-result-sections pe-rich', 'data-pe-detail-body': 'sections' },
                      ...renderResultDetailBody(detailText),
                    ),
              ),
            );
          } else {
            body.push(
              h(
                'div',
                { className: 'pe-hrow', key: 'res-head' },
                h('span', { className: 'pe-label' }, t('resultsSection')),
                h('span', { className: 'pe-spacer' }),
              ),
            );
            body.push(
              h(
                'div',
                { className: 'pe-filters', key: 'res-filters' },
                h('input', {
                  className: 'pe-input',
                  type: 'search',
                  value: resultQuery.q,
                  placeholder: t('resultsSearchPlaceholder'),
                  'data-pe-action': 'results-search',
                  onChange: (event) => applyResultQuery({ ...resultQuery, q: event.target.value }, false),
                }),
                h(
                  'div',
                  { className: 'pe-filter-row' },
                  h(
                    'select',
                    {
                      className: 'pe-select',
                      value: resultQuery.stage,
                      'data-pe-action': 'results-stage',
                      onChange: (event) => applyResultQuery({ ...resultQuery, stage: event.target.value }, true),
                    },
                    h('option', { value: 'all' }, t('resultsFilterStageAll')),
                    h('option', { value: 'constraint' }, t('resultsFilterStageConstraint')),
                    h('option', { value: 'expand' }, t('resultsFilterStageExpand')),
                  ),
                  h(
                    'select',
                    {
                      className: 'pe-select',
                      value: resultQuery.applied,
                      'data-pe-action': 'results-applied',
                      onChange: (event) => applyResultQuery({ ...resultQuery, applied: event.target.value }, true),
                    },
                    h('option', { value: 'all' }, t('resultsFilterAppliedAll')),
                    h('option', { value: 'yes' }, t('resultWritten')),
                    h('option', { value: 'no' }, t('resultUnwritten')),
                  ),
                  h('span', { className: 'pe-spacer' }),
                  resultFilterActive
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-ghost pe-btn-xs',
                          'data-pe-action': 'results-clear-filter',
                          onClick: clearResultFilters,
                        },
                        t('resultsClearFilter'),
                      )
                    : null,
                ),
                h(
                  'div',
                  { className: 'pe-hint', 'data-pe-results-count': String(resultCounts.matched) },
                  t('resultsCount').replace('{n}', String(resultCounts.matched)),
                ),
              ),
            );
            if (resultsError) {
              body.push(h('div', { className: 'pe-error-shelf', key: 'res-error' }, resultsError));
            }
            if (resultsLoading && results.length === 0) {
              body.push(
                h(
                  'div',
                  { className: 'pe-empty', key: 'res-loading', 'data-pe-empty': 'results-loading' },
                  h('div', { className: 'pe-empty-title' }, t('resultsLoading')),
                ),
              );
            } else if (results.length === 0) {
              body.push(
                h(
                  'div',
                  {
                    className: 'pe-empty',
                    key: 'res-empty',
                    'data-pe-empty': resultFilterActive ? 'results-no-match' : 'results',
                  },
                  h('div', { className: 'pe-empty-title' }, resultFilterActive ? t('resultsNoMatchTitle') : t('resultsEmptyTitle')),
                  h('div', { className: 'pe-empty-sub' }, resultFilterActive ? t('resultsNoMatchBody') : t('resultsEmptyBody')),
                  h(
                    'div',
                    { className: 'pe-empty-actions' },
                    resultFilterActive
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'pe-btn pe-btn-secondary pe-btn-sm',
                            'data-pe-action': 'results-clear-filter',
                            onClick: clearResultFilters,
                          },
                          t('resultsClearFilter'),
                        )
                      : h(
                          'button',
                          {
                            type: 'button',
                            className: 'pe-btn pe-btn-primary pe-btn-sm',
                            'data-pe-action': 'go-generate-results',
                            onClick: () => {
                              setOverlay(null);
                              setTab('notice');
                            },
                          },
                          t('goGenerate'),
                        ),
                  ),
                ),
              );
            } else {
              const grouped = [];
              results.forEach((item) => {
                const label = resultDayLabel(item.at);
                const last = grouped[grouped.length - 1];
                if (last && last.label === label) last.items.push(item);
                else grouped.push({ label, items: [item] });
              });
              body.push(
                h(
                  'div',
                  { className: 'pe-hist', key: 'res-list', 'data-pe-result-list': 'true' },
                  ...grouped.flatMap((group) => [
                    h('div', { className: 'pe-group-label', key: `day-${group.label}` }, group.label),
                    ...group.items.map((item) => {
                      const stageLabel = item.stage === 'constraint' ? t('tabNotice') : t('tabFull');
                      const intentLabel = item.intent ? intentName(t, item.intent) : '';
                      const itemContentIssues = normalizeClientContentIssues(
                        item.contentIssues !== undefined
                          ? item.contentIssues
                          : item.expandHardening && item.expandHardening.issues,
                      );
                      const itemOutcomeView = outcomeStatusView(resolveClientOutcome(item.outcome, item), t, itemContentIssues);
                      const itemModelSourceView = resolveModelSourceView(item.modelSource, t);
                      const itemDeltaView = item.delta !== undefined
                        ? deltaStatusView(item.delta, t, { finalText: typeof item.text === 'string' ? item.text : '' })
                        : null;
                      return h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-hist-item',
                          key: item.id,
                          'data-pe-result-id': item.id,
                          onClick: () => openResultDetail(item),
                          title: item.preview,
                        },
                        h('div', { className: 'pe-hist-title' }, intentLabel ? `${stageLabel} · ${intentLabel}` : stageLabel),
                        h(
                          'div',
                          { className: 'pe-hist-meta' },
                          h('span', null, formatHistoryTimestamp(item.at)),
                          h('span', null, resultProviderLabel(item.provider)),
                          h('span', null, item.model || t('modelUnknown')),
                          h(
                            'span',
                            {
                              className: `pe-model-source-inline${itemModelSourceView.verified ? '' : ' pe-model-source-unverified'}`,
                              'data-pe-model-source': itemModelSourceView.verified ? 'verified' : 'unverified',
                              'data-pe-model-source-requested': itemModelSourceView.requestedModel,
                              'data-pe-model-source-actual': itemModelSourceView.actualModel,
                              'data-pe-model-source-source': itemModelSourceView.source,
                              'data-pe-model-source-reason': itemModelSourceView.fallbackReason || '',
                            },
                            itemModelSourceView.text,
                          ),
                          h('span', null, `${item.chars} ${t('chars')}`),
                          h('span', null, item.applied ? t('resultWritten') : t('resultUnwritten')),
                          itemOutcomeView.unverified || itemOutcomeView.contentFailed || itemContentIssues.length > 0
                            ? h(
                                'span',
                                {
                                  className: `pe-outcome-tag${itemOutcomeView.unverified ? ' pe-outcome-unverified' : ''}${itemOutcomeView.contentFailed ? ' pe-outcome-fail' : ''}`,
                                  title: itemOutcomeView.detail,
                                  ...outcomeDataAttributes(itemOutcomeView.outcome),
                                  'data-pe-content-issues': itemContentIssues.map((issue) => issue.code).join(','),
                                  'data-pe-outcome-fail': String(itemOutcomeView.contentFailed === true),
                                },
                                itemOutcomeView.label,
                              )
                            : null,
                          itemDeltaView && (itemDeltaView.stale || itemDeltaView.present)
                            ? h(
                                'span',
                                {
                                  className: `pe-delta-tag${itemDeltaView.stale ? ' pe-delta-stale' : ''}`,
                                  title: itemDeltaView.detail,
                                  ...itemDeltaView.data,
                                },
                                itemDeltaView.label,
                              )
                            : null,
                        ),
                        h('div', { className: 'pe-hist-text' }, resultExcerpt(item.preview)),
                      );
                    }),
                  ]),
                ),
              );
            }

            if (versions.length > 0) {
              body.push(h('div', { className: 'pe-label pe-subhead', key: 'ver-head' }, t('rewriteVersions')));
              body.push(
                h(
                  'div',
                  { className: 'pe-hist', key: 'ver-list', 'data-pe-version-list': 'true' },
                  ...versions.map((item, index) =>
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'pe-hist-item',
                        key: `ver-${item.at}-${index}`,
                        onClick: () => requestRestore(item),
                        title: item.text,
                      },
                      h(
                        'div',
                        { className: 'pe-hist-meta' },
                        h('span', null, formatHistoryTimestamp(item.at)),
                        h('span', null, item.stage === 'refine' ? t('historyRefined') : t('historyRewritten')),
                        h('span', null, item.model || item.provider || 'local'),
                      ),
                      h('div', { className: 'pe-hist-text' }, displaySummaryFor(item.text, 120)),
                    ),
                  ),
                ),
              );
            }

            body.push(h('div', { className: 'pe-menu-sep', key: 'sections-sep' }));
            body.push(
              h(
                'div',
                { className: 'pe-hrow', key: 'hist-head' },
                h('span', { className: 'pe-label' }, t('previewSection')),
                h('span', { className: 'pe-spacer' }),
              ),
            );
            if (history.length === 0) {
              body.push(
                h(
                  'div',
                  { className: 'pe-empty', key: 'hist-empty', 'data-pe-empty': 'history' },
                  h('div', { className: 'pe-empty-title' }, t('historyEmptyTitle')),
                  h('div', { className: 'pe-empty-sub' }, t('historyEmptyBody')),
                  h(
                    'div',
                    { className: 'pe-empty-actions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'pe-btn pe-btn-primary pe-btn-sm',
                        'data-pe-action': 'go-generate',
                        onClick: () => {
                          setOverlay(null);
                          setTab('notice');
                        },
                      },
                      t('goGenerate'),
                    ),
                  ),
                ),
              );
            } else {
              body.push(
                h(
                  'div',
                  { className: 'pe-hist', key: 'hist-list' },
                  ...history.map((item) =>
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'pe-hist-item',
                        key: item.id,
                        onClick: () => requestHistoryItem(item),
                        title: item.text,
                      },
                      h(
                        'div',
                        { className: 'pe-hist-meta' },
                        h('span', null, formatHistoryTimestamp(item.at)),
                        h('span', null, item.intent || '—'),
                        h('span', null, item.tier ? tierName(item.tier) : '—'),
                        h(
                          'span',
                          null,
                          item.inject === true ? t('historyInjected') : item.inject === false ? t('historySkipped') : '—',
                        ),
                      ),
                      h('div', { className: 'pe-hist-text' }, displaySummaryFor(item.text, 120)),
                    ),
                  ),
                ),
              );
            }
            body.push(h('div', { className: 'pe-hint', key: 'hist-hint' }, t('historyHint')));
            body.push(h('div', { className: 'pe-menu-sep', key: 'clear-sep' }));
            body.push(h('div', { className: 'pe-hint', key: 'res-hint' }, t('resultsHint')));
            if (clearResultsArmed) {
              body.push(
                h(
                  'div',
                  { className: 'pe-clear-confirm', key: 'clear-confirm' },
                  h('div', { className: 'pe-empty-title' }, t('clearResultsConfirmTitle')),
                  h('div', { className: 'pe-empty-sub' }, t('clearResultsConfirmBody')),
                  h(
                    'div',
                    { className: 'pe-empty-actions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'pe-btn pe-btn-ghost pe-btn-sm',
                        'data-pe-action': 'clear-results-cancel',
                        onClick: cancelClearResultsArmed,
                      },
                      t('cancel'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'pe-btn pe-btn-secondary pe-btn-sm',
                        'data-pe-action': 'clear-results-confirm',
                        disabled: clearingResults,
                        onClick: clearResultsNow,
                      },
                      t('clearResultsConfirm'),
                    ),
                  ),
                ),
              );
            } else {
              body.push(
                h(
                  'div',
                  { className: 'pe-clear-row', key: 'clear-row' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pe-btn pe-btn-ghost pe-btn-sm',
                      'data-pe-action': 'clear-results',
                      disabled: results.length === 0 || clearingResults,
                      onClick: () => setClearResultsArmed(true),
                    },
                    t('clearResults'),
                  ),
                ),
              );
            }
          }
        } else if (overlay === 'diag') {
          const stats = (runtime && runtime.stats) || {};
          const skips = (runtime && runtime.skips) || {};
          const lastRewrite = runtime && runtime.lastRewrite ? runtime.lastRewrite : null;
          const lastFailure = runtime && runtime.lastFailure ? runtime.lastFailure : null;
          const channelText = lastRewrite
            ? `${lastRewrite.name ||
                (lastRewrite.provider === 'profile'
                  ? t('models')
                  : lastRewrite.provider === 'host-llm'
                    ? t('rewriteCloud')
                    : lastRewrite.provider === 'deepseek-api'
                      ? t('rewriteDirect')
                      : lastRewrite.provider === 'local-template'
                        ? t('rewriteLocal')
                        : lastRewrite.provider === 'none'
                          ? t('rewriteNone')
                          : lastRewrite.provider || '—')}${lastRewrite.model ? ` · ${lastRewrite.model}` : ''}`
            : '—';
          const lastFailureText = lastFailure
            ? `${lastFailure.primary || 'unknown'} · ${lastFailure.channel || '—'} · ${lastFailure.at ? formatClockSeconds(lastFailure.at).slice(0, 5) : '—'}`
            : t('diagNoFailure');
          const lastReason = String(stats.lastReason || '').trim();
          const degraded = lastReason.length > 0 && lastReason !== 'ok';
          const statusHint = degraded
            ? t('statusDegradedHint').replace('{reason}', reasonLabel(t, lastReason))
            : lastReason === 'ok'
              ? t('statusHealthyHint')
              : t('statusNoCalls');
          // 模型与基线：当前模型取配置，基线取静态登记，耗时由宿主从 results.jsonl 现算。
          const modelBlock = runtime && runtime.model ? runtime.model : null;
          const poolBlock = runtime && runtime.pool ? runtime.pool : null;
          const currentCandidate = poolBlock && Array.isArray(poolBlock.candidates)
            ? poolBlock.candidates.find((item) => item.model === (modelBlock && modelBlock.current ? modelBlock.current.model : undefined))
            : null;
          const thinkingMode = currentCandidate ? currentCandidate.thinking : null;
          const thinkingText = thinkingMode === 'disabled'
            ? t('diagThinkingDisabled')
            : thinkingMode === 'low'
              ? t('diagThinkingLow')
              : t('diagThinkingOff');
          const backupTimeoutMs = Math.round((Number(poolBlock && poolBlock.backupTimeoutMs) || 20000));
          const candidateTimeoutMs = currentCandidate && Number(currentCandidate.timeoutMs) > 0
            ? Number(currentCandidate.timeoutMs)
            : backupTimeoutMs;
          const backupTimeoutText = `${Math.round(candidateTimeoutMs / 1000)}s${
            currentCandidate && candidateTimeoutMs !== backupTimeoutMs ? `（${t('diagTimeoutOverride')}）` : `（${t('diagTimeoutInherited')}）`
          }`;
          const currentModelText =
            modelBlock && modelBlock.current
              ? `${modelBlock.current.name ? `${modelBlock.current.name} · ` : ''}${modelBlock.current.model || '—'}`
              : '—';
          const effectiveBaselineBlock =
            modelBlock && modelBlock.effective && modelBlock.effectiveBaseline
              ? modelBlock.effectiveBaseline
              : modelBlock && modelBlock.baseline
                ? modelBlock.baseline
                : null;
          const baselineModelText = effectiveBaselineBlock
            ? `${effectiveBaselineBlock.model}${effectiveBaselineBlock.at ? `（${String(effectiveBaselineBlock.at).slice(0, 10)}）` : ''}${
                effectiveBaselineBlock.samples
                  ? ` · ${effectiveBaselineBlock.samples} 条基线${effectiveBaselineBlock.p50Ms ? ` · P50 ${formatDuration(effectiveBaselineBlock.p50Ms)}` : ''}`
                  : ''
              }`
            : t('diagNoBaseline');
          const matchState =
            modelBlock && modelBlock.match
              ? modelBlock.match
              : 'untested';
          const matchText =
            matchState === 'match' ? t('diagMatchYes') : matchState === 'mismatch' ? t('diagMatchNo') : t('diagMatchUnknown');
          const latency = modelBlock && modelBlock.latency ? modelBlock.latency : null;
          const configuredTarget =
            latency && latency.configuredTargetP50 ? formatDuration(latency.configuredTargetP50) : '—';
          const effectiveModelText =
            modelBlock && modelBlock.effective
              ? `${modelBlock.effective.model || '—'}${modelBlock.effective.at ? `（${formatClockSeconds(modelBlock.effective.at).slice(0, 5)}）` : ''}${
                  lastRewrite && typeof lastRewrite.validSample === 'boolean'
                    ? ` · ${t(lastRewrite.validSample ? 'diagValidSample' : 'diagInvalidSample')}`
                    : ''
                }`
              : '—';
          const fallbackHint =
            modelBlock && modelBlock.fallbackActive
              ? t('diagFallbackHint')
                  .replace('{model}', String(modelBlock.effective?.model ?? '—'))
                  .replace('{baseline}', String(modelBlock.baseline?.model ?? '—'))
                  .replace('{target}', configuredTarget)
              : null;
          const latencyText =
            latency && latency.p50 !== null && latency.p90 !== null
              ? `P50 ${formatDuration(latency.p50)} · P90 ${formatDuration(latency.p90)}（n=${latency.sample}）${
                  latency.targetP50
                    ? ` · ${t('diagTarget')} ≤ ${formatDuration(latency.targetP50)}${
                        latency.targetHit === true ? ' ✓' : latency.targetHit === false ? ' ✗' : ''
                      }`
                    : ''
                }`
              : `${t('diagSampleLow')}（${latency ? latency.sample : 0}/${latency ? latency.minSample : 5}）`;
          const stageRows = modelBlock && Array.isArray(modelBlock.byStage) ? modelBlock.byStage : [];
          const stageText = stageRows.length
            ? stageRows
                .map((item) => {
                  const label = item.stage === 'constraint' ? t('diagLatencyConstraint') : t('diagLatencyExpand');
                  const value =
                    item.p50 !== null && item.p90 !== null
                      ? `P50 ${formatDuration(item.p50)} · P90 ${formatDuration(item.p90)}（n=${item.sample}）`
                      : `${t('diagSampleLow')}（${item.sample}/${item.minSample}）`;
                  return `${label} ${value}`;
                })
                .join(' · ')
            : '—';
          body.push(
            h(
              'div',
              { className: 'pe-diag-summary', key: 'diag-summary' },
              h(
                'div',
                { className: 'pe-diag-summary-main' },
                h(
                  'div',
                  {
                    className: `pe-diag-summary-title${degraded ? ' is-degraded' : ''}`,
                    'data-pe-diag-state': degraded ? 'degraded' : 'healthy',
                  },
                  h('span', { className: `pe-dot${degraded ? ' is-warn' : ''}`, 'aria-hidden': 'true' }),
                  h('span', null, degraded ? t('statusDegraded') : t('statusHealthy')),
                ),
                h('div', { className: 'pe-diag-summary-hint' }, statusHint),
              ),
              h(
                'div',
                { className: 'pe-diag-updated' },
                h(
                  'span',
                  { className: 'pe-diag-updated-text' },
                  t('statsUpdated').replace('{time}', runtimeAt ? formatClockSeconds(runtimeAt) : '—'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'pe-btn pe-btn-sm',
                    'data-pe-action': 'refresh-state',
                    disabled: stateRefreshing,
                    onClick: () => void refreshState(),
                  },
                  stateRefreshing ? t('refreshing') : t('refresh'),
                ),
              ),
            ),
          );
          body.push(
            h(
              'div',
              { className: 'pe-card', key: 'diag-runtime' },
              h('div', { className: 'pe-card-head' }, h('span', { className: 'pe-tag' }, t('runtimeInfo'))),
              h(
                'div',
                { className: 'pe-kv' },
                h('span', { className: 'pe-kv-key' }, t('version')),
                h('span', { className: 'pe-kv-val' }, version || '—'),
                h('span', { className: 'pe-kv-key' }, t('buildVersion')),
                h('span', { className: 'pe-kv-val', 'data-pe-diag-build-version': 'true' }, buildVersion || '—'),
                h('span', { className: 'pe-kv-key' }, t('mode')),
                h('span', { className: 'pe-kv-val' }, mode || '—'),
                h('span', { className: 'pe-kv-key' }, t('diagChannel')),
                h('span', { className: 'pe-kv-val', 'data-pe-diag-channel': 'true' }, channelText),
                h('span', { className: 'pe-kv-key' }, t('diagLastFailure')),
                h('span', { className: 'pe-kv-val', 'data-pe-diag-failure': 'true' }, lastFailureText),
                h('span', { className: 'pe-kv-key' }, t('diagThinking')),
                h('span', { className: 'pe-kv-val', 'data-pe-diag-thinking': thinkingMode || 'off' }, thinkingText),
                h('span', { className: 'pe-kv-key' }, t('diagBackupTimeout')),
                h('span', { className: 'pe-kv-val', 'data-pe-diag-backup-timeout': 'true' }, backupTimeoutText),
              ),
            ),
          );
          body.push(
            h(
              'div',
              { className: 'pe-card', key: 'diag-model' },
              h('div', { className: 'pe-card-head' }, h('span', { className: 'pe-tag' }, t('diagModelBlock'))),
              h(
                'div',
                { className: 'pe-kv' },
                h('span', { className: 'pe-kv-key' }, t('diagModelCurrent')),
                h('span', { className: 'pe-kv-val', 'data-pe-diag-model': 'true' }, currentModelText),
                h('span', { className: 'pe-kv-key' }, t('diagModelEffective')),
                h('span', { className: 'pe-kv-val', 'data-pe-diag-effective': 'true' }, effectiveModelText),
                h('span', { className: 'pe-kv-key' }, t('diagBaselineModel')),
                h('span', { className: 'pe-kv-val', 'data-pe-diag-baseline': 'true' }, baselineModelText),
                h('span', { className: 'pe-kv-key' }, t('diagModelMatch')),
                h('span', { className: 'pe-kv-val', 'data-pe-diag-match': matchState }, matchText),
                h('span', { className: 'pe-kv-key' }, t('diagLatency')),
                h('span', { className: 'pe-kv-val', 'data-pe-diag-latency': 'true' }, latencyText),
                h('span', { className: 'pe-kv-key' }, t('diagLastLatency')),
                h(
                  'span',
                  { className: 'pe-kv-val', 'data-pe-diag-last': 'true' },
                  latency && latency.last !== null ? formatDuration(latency.last) : t('diagNoLatency'),
                ),
                h('span', { className: 'pe-kv-key' }, t('diagLatencyStages')),
                h('span', { className: 'pe-kv-val', 'data-pe-diag-stages': 'true' }, stageText),
              ),
              fallbackHint
                ? h('div', { className: 'pe-hint', 'data-pe-diag-fallback': 'true' }, fallbackHint)
                : matchState === 'mismatch'
                  ? h('div', { className: 'pe-hint', 'data-pe-model-hint': 'true' }, t('diagNoBaselineHint'))
                  : null,
            ),
          );
          body.push(
            h(
              'div',
              { className: 'pe-card', key: 'diag-stats' },
              h('div', { className: 'pe-card-head' }, h('span', { className: 'pe-tag' }, t('coreStats'))),
              h(
                'div',
                { className: 'pe-kv' },
                h('span', { className: 'pe-kv-key' }, t('steps')),
                h('span', { className: 'pe-kv-val' }, String(stats.steps ?? 0)),
                h('span', { className: 'pe-kv-key' }, t('statsInjected')),
                h('span', { className: 'pe-kv-val' }, String(stats.injected ?? 0)),
                h('span', { className: 'pe-kv-key' }, t('repeatShort')),
                h('span', { className: 'pe-kv-val' }, String(stats.repeats ?? 0)),
                h('span', { className: 'pe-kv-key' }, t('fbStats')),
                h('span', { className: 'pe-kv-val' }, `${feedback.up} / ${feedback.down}`),
              ),
            ),
          );
          const entries = Object.keys(skips);
          body.push(
            h(
              'div',
              { className: 'pe-card', key: 'skips' },
              h('div', { className: 'pe-card-head' }, h('span', { className: 'pe-tag' }, t('skipDist'))),
              entries.length === 0
                ? h('div', { className: 'pe-hint' }, '—')
                : h(
                    'div',
                    { className: 'pe-kv' },
                    ...entries.flatMap((key) => [
                      h('span', { className: 'pe-kv-key', key: `${key}-k` }, reasonLabel(t, key)),
                      h('span', { className: 'pe-kv-val', key: `${key}-v` }, String(skips[key])),
                    ]),
                  ),
            ),
          );
          // C08：清除全部插件文本（与“清空记录”分离：逐层回执、保留服务配置与宿主数据）
          const cleanupChildren = [
            h('div', { className: 'pe-card-head', key: 'cleanup-head' }, h('span', { className: 'pe-tag' }, t('cleanupTitle'))),
            h('div', { className: 'pe-hint', key: 'cleanup-hint' }, t('cleanupHint')),
          ];
          if (cleanupArmed) {
            const previewLayers =
              cleanupPreview && Array.isArray(cleanupPreview.layers) && cleanupPreview.layers.length > 0
                ? cleanupPreview.layers.map((layer) => ({
                    id: layer.id,
                    label: cleanupLayerLabel(t, layer.id, layer.label),
                    willClear: layer.willClear !== false,
                  }))
                : CLEANUP_SCOPE_IDS.map((id) => ({ id, label: cleanupLayerLabel(t, id, id), willClear: true }));
            const clearRows = previewLayers.filter((layer) => CLEANUP_PRESERVED_IDS.indexOf(layer.id) < 0 && layer.willClear !== false);
            cleanupChildren.push(
              h(
                'div',
                { className: 'pe-clear-confirm', key: 'cleanup-confirm', 'data-pe-cleanup-confirm': 'true' },
                h('div', { className: 'pe-empty-title' }, t('cleanupConfirmTitle')),
                h('div', { className: 'pe-empty-sub' }, t('cleanupConfirmBody')),
                h(
                  'div',
                  { className: 'pe-hint', 'data-pe-cleanup-scope': 'true' },
                  clearRows.map((layer) => layer.label).join('、'),
                ),
                h(
                  'div',
                  { className: 'pe-hint', 'data-pe-cleanup-preserved': 'true' },
                  `${t('cleanupPreservedLabel')}${CLEANUP_PRESERVED_IDS.map((id) => cleanupLayerLabel(t, id, id)).join('、')}`,
                ),
                cleanupPreviewError
                  ? h('div', { className: 'pe-hint', key: 'cleanup-preview-error', 'data-pe-cleanup-preview-error': 'true' }, t('cleanupPreviewFailed'))
                  : null,
                h(
                  'div',
                  { className: 'pe-empty-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pe-btn pe-btn-ghost pe-btn-sm',
                      'data-pe-action': 'cleanup-cancel',
                      disabled: cleanupBusy,
                      onClick: () => setCleanupArmed(false),
                    },
                    t('cancel'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pe-btn pe-btn-secondary pe-btn-sm',
                      'data-pe-action': 'cleanup-confirm',
                      disabled: cleanupBusy,
                      onClick: runCleanupNow,
                    },
                    t('cleanupConfirm'),
                  ),
                ),
              ),
            );
          } else {
            cleanupChildren.push(
              h(
                'div',
                { className: 'pe-clear-row', key: 'cleanup-row' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'pe-btn pe-btn-ghost pe-btn-sm',
                    'data-pe-action': 'cleanup-all',
                    disabled: cleanupBusy,
                    onClick: armCleanup,
                  },
                  t('cleanupAllText'),
                ),
              ),
            );
          }
          if (cleanupError) {
            cleanupChildren.push(
              h('div', { className: 'pe-hint', key: 'cleanup-error', 'data-pe-cleanup-error': 'true', role: 'alert' }, cleanupError),
            );
          }
          if (cleanupReceipt) {
            const receiptRows = Array.isArray(cleanupReceipt.layers) ? cleanupReceipt.layers : [];
            const receiptSummary = cleanupReceipt.summary || {};
            cleanupChildren.push(
              h(
                'div',
                { className: 'pe-card', key: 'cleanup-receipt', 'data-pe-cleanup-receipt': 'true' },
                h('div', { className: 'pe-card-head' }, h('span', { className: 'pe-tag' }, t('cleanupReceiptTitle'))),
                h(
                  'div',
                  { className: 'pe-hint', 'data-pe-cleanup-summary': 'true' },
                  `✓ ${receiptSummary.cleared ?? 0} · ✗ ${receiptSummary.failed ?? 0} · – ${receiptSummary.skipped ?? 0} · ${t('cleanupPreservedLabel')}${receiptSummary.kept ?? 0}`,
                ),
                h(
                  'div',
                  { className: 'pe-kv' },
                  ...receiptRows.flatMap((layer) => [
                    h('span', { className: 'pe-kv-key', key: `${layer.id}-label` }, cleanupLayerLabel(t, layer.id, layer.label)),
                    h(
                      'span',
                      {
                        className: 'pe-kv-val',
                        key: `${layer.id}-status`,
                        'data-pe-cleanup-layer': layer.id,
                        'data-pe-cleanup-status': layer.status,
                      },
                      `${t(`cleanupStatus_${layer.status}`)}${
                        typeof layer.removed === 'number' ? ` · ${t('cleanupRemoved').replace('{n}', String(layer.removed))}` : ''
                      }${layer.errorCode ? ` · ${t('cleanupErrorCode').replace('{code}', layer.errorCode)}` : ''}`,
                    ),
                  ]),
                ),
                cleanupReceipt.ok !== true || cleanupReceipt.partial === true
                  ? h(
                      'div',
                      { className: 'pe-clear-row', key: 'cleanup-retry-row' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-secondary pe-btn-sm',
                          'data-pe-action': 'cleanup-retry',
                          disabled: cleanupBusy,
                          onClick: runCleanupNow,
                        },
                        t('cleanupRetry'),
                      ),
                    )
                  : null,
              ),
            );
          }
          body.push(h('div', { className: 'pe-card', key: 'cleanup-panel', 'data-pe-cleanup': 'true' }, ...cleanupChildren));
          body.push(h('div', { className: 'pe-hint', key: 'hint' }, t('diagHint')));
        } else {
          const sourceFolded = hasStageResult && !sourceFoldOpen && sourceAutoFoldRef.current;
          body.push(
            h(
              'div',
              { className: `pe-field${sourceFolded ? ' is-folded' : ''}`, key: 'text' },
              sourceFolded
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'pe-source-fold',
                      'aria-expanded': 'false',
                      title: t('sourceFold').replace('{n}', String(text.length)),
                      onClick: toggleSourceFold,
                    },
                    h('span', { className: 'pe-source-fold-label' }, t('sourceFold').replace('{n}', String(text.length))),
                  )
                : [
                    h(
                      'div',
                      { className: 'pe-label-row', key: 'source-label' },
                      h('span', { className: 'pe-label' }, t('sourceLabel')),
                      text.trim().length > 0
                        ? h(
                            'span',
                            { className: 'pe-count' },
                            `${text.length} ${t('chars')} · ${t('tokensEstimate').replace('{n}', String(estimateTokens(text)))}`,
                          )
                        : null,
                      h('span', { className: 'pe-spacer' }),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-ghost pe-btn-xs',
                          onClick: () => {
                            // 只读取聊天框，不自动生成；回填组合文本仍是合法基线
                            onSourceChange(draft || '');
                          },
                        },
                        t('useDraft'),
                      ),
                      hasStageResult
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'pe-btn pe-btn-ghost pe-btn-xs',
                              'aria-expanded': 'true',
                              onClick: toggleSourceFold,
                            },
                            t('sourceCollapse'),
                          )
                        : null,
                    ),
                    h(
                      'div',
                      {
                        className: 'pe-textarea-wrap',
                        key: 'textarea-wrap',
                        style: { '--pe-source-h': `${sourceHeight}px` },
                      },
                      h('textarea', {
                        className: 'pe-textarea',
                        ref: taRef,
                        value: text,
                        placeholder: t('placeholder'),
                        spellCheck: false,
                        autoCorrect: 'off',
                        autoCapitalize: 'off',
                        onChange: (event) => onSourceChange(event.target.value),
                        onCompositionStart: handleCompositionStart,
                        onCompositionEnd: handleCompositionEnd,
                        onKeyDown: (event) => {
                          compositionShortcutBlocked(event);
                        },
                      }),
                      h(
                        'div',
                        {
                          className: `pe-resize${sourceResizing ? ' is-dragging' : ''}`,
                          role: 'separator',
                          'aria-orientation': 'horizontal',
                          'aria-label': t('resizeHint'),
                          'aria-valuemin': SOURCE_MIN_H,
                          'aria-valuemax': sourceHeightMax(),
                          'aria-valuenow': sourceHeight,
                          tabIndex: 0,
                          title: t('resizeHint'),
                          onPointerDown: onSourceResizeDown,
                          onKeyDown: onSourceResizeKey,
                          onDoubleClick: resetSourceHeight,
                        },
                        h('span', { className: 'pe-resize-grip', 'aria-hidden': 'true' }),
                      ),
                    ),
                  ],
            ),
          );
          if (tab !== 'full') {
            body.push(
              h(
                'div',
                { className: 'pe-controls', key: 'controls' },
                h('span', { className: 'pe-hint' }, t('stageOneHint')),
                h('span', { className: 'pe-spacer' }),
                viewState === 'stale' || viewState === 'error'
                  ? null
                  : h(
                      'button',
                      {
                        type: 'button',
                        className: 'pe-btn pe-btn-primary',
                        'data-pe-action': 'generate-notice',
                        disabled: busy || !policyAllowed,
                        title: policyAllowed ? undefined : policyDenyMessage(policy && policy.reason),
                        onClick: generateCurrent,
                      },
                      t('generateNotice'),
                    ),
              ),
            );
          }

          if (tab === 'notice' && errorBar) body.push(errorBar);
          if (tab === 'notice' && conflictBar) body.push(conflictBar);

          if (busy && current === null) {
            body.push(
              h(
                'div',
                { className: 'pe-card', key: 'skeleton' },
                h('div', { className: 'pe-skeleton', style: { width: '70%', marginBottom: 8 } }),
                h('div', { className: 'pe-skeleton', style: { width: '90%', marginBottom: 8 } }),
                h('div', { className: 'pe-skeleton', style: { width: '55%' } }),
              ),
            );
          }

          if (tab === 'notice' && viewState === 'idle') {
            body.push(
              h(
                'div',
                { className: 'pe-empty', key: 'empty-notice' },
                h('div', { className: 'pe-empty-title' }, t('stageEmptyTitle')),
                h('div', { className: 'pe-empty-sub' }, t('stageEmptySub')),
              ),
            );
          }

          if (tab === 'notice' && notice !== null) {
            if (notice.decision && notice.decision.reason === 'need_detail') {
              const suggestions = Array.isArray(notice.suggestions) ? notice.suggestions : [];
              body.push(
                h(
                  'div',
                  { className: 'pe-note', key: 'need' },
                  h('span', { className: 'pe-note-title' }, t('needDetailTitle')),
                  h('span', { className: 'pe-hint' }, t('needDetailHint')),
                  suggestions.length > 0
                    ? h(
                        'div',
                        { className: 'pe-suggests' },
                        ...suggestions.map((item) =>
                          h(
                            'div',
                            { className: 'pe-suggest', key: item.slot },
                            h(
                              'div',
                              { className: 'pe-suggest-main' },
                              h('span', { className: 'pe-tag' }, item.label),
                              h('span', { className: 'pe-hint' }, item.hint),
                            ),
                            h(
                              'button',
                              { type: 'button', className: 'pe-btn pe-btn-sm', onClick: () => insertSuggestion(item.template) },
                              t('insertSuggestion'),
                            ),
                          ),
                        ),
                      )
                    : null,
                  h(
                    'div',
                    { className: 'pe-actions' },
                    h('button', { type: 'button', className: 'pe-btn pe-btn-sm', onClick: () => switchTab('full') }, t('actionSeeFull')),
                  ),
                ),
              );
            } else if (notice.decision && notice.decision.inject === false) {
              body.push(
                h(
                  'div',
                  { className: 'pe-note', key: 'skip' },
                  h('span', null, `${t('skipped')}：${reasonLabel(t, notice.decision.reason)}`),
                  h('span', { className: 'pe-hint' }, `${t('intent')} ${notice.intent}`),
                  h(
                    'div',
                    { className: 'pe-actions' },
                    h('button', { type: 'button', className: 'pe-btn pe-btn-sm', onClick: () => switchTab('full') }, t('actionSeeFull')),
                  ),
                ),
              );
            } else {
              body.push(
                h(
                  'div',
                  { className: 'pe-insertbar', key: 'head' },
                  h('span', { className: 'pe-insertbar-sign', 'aria-hidden': 'true' }, '↳'),
                  h('span', { className: 'pe-insertbar-label' }, t('insertBefore')),
                  h('span', { className: 'pe-sep', 'aria-hidden': 'true' }, '·'),
                  h('span', { className: 'pe-insertbar-count' }, `${parsed.items.length} ${t('itemsUnit')}`),
                  lastTag ? h('span', { className: 'pe-lasttag', 'data-pe-last-tag': 'true' }, lastTag) : null,
                  h('span', { className: 'pe-spacer' }),
                  parsed.head.length > 0
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-ghost pe-btn-xs',
                          'aria-expanded': rawOpen ? 'true' : 'false',
                          onClick: () => setRawOpen((prev) => !prev),
                        },
                        rawOpen ? t('hideRaw') : t('viewRaw'),
                      )
                    : null,
                ),
              );

              if (rawOpen && parsed.head.length > 0) {
                body.push(
                  h(
                    'div',
                    { className: 'pe-raw', key: 'raw' },
                    h('div', { className: 'pe-raw-head' }, t('rawTitle')),
                    h('pre', { className: 'pe-raw-body' }, parsed.head),
                  ),
                );
              }

              body.push(
                h(
                  'div',
                  { className: 'pe-meta-row', key: 'meta' },
                  h('span', { className: 'pe-meta-intent' }, intentName(t, notice.intent)),
                  h('span', { className: 'pe-sep', 'aria-hidden': 'true' }, '·'),
                  h(
                    'span',
                    { className: `pe-meta-guard${notice.guard && notice.guard.passed ? '' : ' is-fail'}` },
                    notice.guard && notice.guard.passed ? (lastTag ? t('guardPassLast') : t('guardPass')) : t('guardFail'),
                  ),
                ),
              );

              // 条目多时给过滤：按 tag + 关键词，纯前端，无网络
              if (parsed.items.length > FILTER_THRESHOLD) {
                const tagOptions = [
                  { key: 'all', label: t('filterAll') },
                  { key: 'boundary', label: t('boundaryTag') },
                  { key: 'rule', label: t('ruleTag') },
                  { key: 'spec', label: t('specTag') },
                  { key: 'assume', label: t('assumeTag') },
                  { key: 'gap', label: t('gapTag') },
                ];
                body.push(
                  h(
                    'div',
                    { className: 'pe-hrow', key: 'filter' },
                    ...tagOptions.map((option) =>
                      h(
                        'button',
                        {
                          type: 'button',
                          key: option.key,
                          className: `pe-btn pe-btn-sm${tag === option.key ? ' pe-btn-primary' : ''}`,
                          onClick: () => setTag(option.key),
                        },
                        option.label,
                      ),
                    ),
                    h('input', {
                      className: 'pe-input',
                      value: query,
                      placeholder: t('filterPlaceholder'),
                      onChange: (event) => setQuery(event.target.value),
                    }),
                  ),
                );
              }

              const visible = parsed.items.filter(
                (item) => (tag === 'all' || item.kind === tag) && (query.trim() === '' || item.body.includes(query.trim())),
              );
              if (visible.length === 0 && (tag !== 'all' || query.trim() !== '')) {
                body.push(h('div', { className: 'pe-hint', key: 'nomatch' }, t('noMatch')));
              }
              if (visible.length > 0) {
                const tagOf = (kind) =>
                  kind === 'role'
                    ? t('roleTag')
                    : kind === 'boundary'
                      ? t('boundaryTag')
                      : kind === 'spec'
                        ? t('specTag')
                        : kind === 'assume'
                          ? t('assumeTag')
                          : kind === 'gap'
                            ? t('gapTag')
                            : t('ruleTag');
                body.push(
                  h(
                    'div',
                    { className: 'pe-list', key: 'items' },
                    h(
                      'div',
                      { className: 'pe-list-head' },
                      h('span', { className: 'pe-label' }, `${visible.length} ${t('itemsUnit')}`),
                      h('span', { className: 'pe-spacer' }),
                      h(
                        'button',
                        { type: 'button', className: 'pe-btn pe-btn-ghost pe-btn-xs', onClick: () => copy(notice.noticeText) },
                        t('copyAll'),
                      ),
                    ),
                    ...visible.map((item, index) =>
                      h(
                        'div',
                        { className: 'pe-list-row', key: index },
                        h('span', { className: 'pe-tag' }, tagOf(item.kind)),
                        h('span', { className: 'pe-list-text' }, item.body),
                      ),
                    ),
                  ),
                );
              }

              if (typeof notice.composedText === 'string' && notice.composedText.length > 0) {
                body.push(
                  h(
                    'div',
                    { className: 'pe-card', key: 'composed' },
                    h(
                      'div',
                      { className: 'pe-card-head' },
                      h('span', { className: 'pe-card-title' }, t('composedTitle')),
                      h('span', { className: 'pe-spacer' }),
                      h('span', { className: 'pe-hint' }, `${notice.composedText.length} ${t('chars')}`),
                    ),
                    h('div', { className: 'pe-origin-text' }, notice.composedText),
                    h(
                      'div',
                      { className: 'pe-actions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-secondary pe-btn-sm',
                          onClick: () => copy(notice.composedText, t('copyComposed')),
                        },
                        t('copyComposed'),
                      ),
                    ),
                  ),
                );
              }
            }
            const review = Array.isArray(notice.review) ? notice.review : [];
            if (review.length > 0) {
              body.push(
                h(
                  'div',
                  { className: 'pe-card', key: 'review' },
                  h('div', { className: 'pe-card-head' }, h('span', { className: 'pe-tag' }, 'review')),
                  h('div', { className: 'pe-item-text' }, review.join('\n')),
                ),
              );
            }
          }

          if (tab === 'full') {
            if (notice) {
              body.push(
                h(
                  'div',
                  { className: 'pe-source-note', key: 'source-hint' },
                  h(
                    'span',
                    { className: 'pe-source-desc' },
                    `${t('baseLabel').replace('{n}', String(parsed.items.length || 0))}`,
                  ),
                  h('span', { className: 'pe-spacer' }),
                  parsed.items.length > 0
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-ghost pe-btn-xs',
                          'aria-expanded': showOriginal ? 'true' : 'false',
                          onClick: () => setShowOriginal((prev) => !prev),
                        },
                        showOriginal ? t('hideOriginal') : t('compareOriginal'),
                      )
                    : null,
                ),
              );
              if (showOriginal && typeof notice.composedText === 'string') {
                body.push(
                  h(
                    'div',
                    { className: 'pe-origin', key: 'origin' },
                    h('div', { className: 'pe-origin-head' }, t('baseSource')),
                    h('div', { className: 'pe-origin-text' }, notice.composedText),
                  ),
                );
              }
            }
            if (!notice && !rewriting && viewState !== 'error') {
              body.push(
                h(
                  'div',
                  { className: 'pe-empty', key: 'empty-full' },
                  h('div', { className: 'pe-empty-title' }, t('stageTwoNeedBase')),
                  h(
                    'div',
                    { className: 'pe-actions' },
                    h('button', { type: 'button', className: 'pe-btn pe-btn-primary pe-btn-sm', 'data-pe-action': 'generate-notice', onClick: () => switchTab('notice') }, t('generateNotice')),
                  ),
                ),
              );
            }

            if (source === 'deep') {
              if (rewriting) {
                // 0.32：1 秒内进入「思考中」，首段正文到达后切成「正在输出」并开始追加纯文本。
                // 0.34：限流退避单独一态，秒数本地倒数（服务端只发一次 retryIn）
                const retryLeft = streamRetry
                  ? Math.max(1, streamRetry.retryIn - Math.floor((Date.now() - streamRetry.at) / 1000))
                  : 0;
                const busyLabel =
                  streamPhase === 'retry_wait' && streamRetry
                    ? t('retryWait')
                        .replace('{s}', String(retryLeft))
                        .replace('{n}', String(streamRetry.attempt))
                        .replace('{max}', String(streamRetry.max))
                    : streamPhase === 'thinking'
                      ? t('thinking')
                      : streamPhase === 'writing'
                        ? t('streamingNow')
                        : t('rewriting');
                if (streamText.length === 0) {
                  body.push(
                    h(
                      'div',
                      { className: 'pe-card', key: 'rewrite-skeleton' },
                      h('div', { className: 'pe-skeleton', style: { width: '60%', marginBottom: 8 } }),
                      h('div', { className: 'pe-skeleton', style: { width: '85%', marginBottom: 8 } }),
                      h('div', { className: 'pe-skeleton', style: { width: '45%' } }),
                    ),
                  );
                }
                body.push(
                  h(
                    'div',
                    { className: 'pe-note', key: 'rewrite-busy', 'data-pe-stream-phase': streamPhase || 'waiting', 'data-pe-retry': streamPhase === 'retry_wait' ? 'true' : 'false' },
                    h(
                      'div',
                      { className: 'pe-hrow' },
                      h('span', null, `${busyLabel} ${formatDuration(elapsed)}`),
                      h('span', { className: 'pe-hint' }, elapsed < 500 ? t('stageConnect') : elapsed < 2500 ? t('stageOutline') : t('stagePolish')),
                      h('span', { className: 'pe-spacer' }),
                      elapsed >= 3000 || streamPhase === 'retry_wait'
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'pe-btn pe-btn-sm',
                              'data-pe-action': 'cancel-rewrite',
                              onClick: cancelRewrite,
                            },
                            t('cancel'),
                          )
                        : null,
                    ),
                  ),
                );
                if (streamText.length > 0) {
                  // 增量期只渲染纯文本：半截内容跑 splitSections 会把正文误判成小节
                  body.push(
                    h(
                      'div',
                      { className: 'pe-card pe-streaming', key: 'rewrite-stream', 'data-pe-streaming': 'true' },
                      h(
                        'div',
                        { className: 'pe-card-head' },
                        h('span', { className: 'pe-card-title' }, t('resultTitle')),
                        h('span', { className: 'pe-lasttag', 'data-pe-stream-tag': 'true' }, t('streamingNow')),
                      ),
                      h(
                        'div',
                        { className: 'pe-rich pe-stream-body', 'data-pe-stream': 'true' },
                        streamText,
                        h('span', { className: 'pe-cursor', 'aria-hidden': 'true' }, '▍'),
                      ),
                    ),
                  );
                }
              } else if (streamCancel) {
                // 取消/断流时已有增量：半成品只留在当前窗口内存，不写记录、不产生 error 条。
                const partialInterruptedUi = streamCancel.reason === 'connection_lost';
                if (partialInterruptedUi) {
                  body.push(
                    h(
                      'div',
                      {
                        className: 'pe-note is-cancelled is-incomplete',
                        key: 'rewrite-incomplete-notice',
                        'data-pe-incomplete-notice': 'true',
                        role: 'status',
                        'aria-live': 'polite',
                      },
                      h(
                        'div',
                        { className: 'pe-hrow' },
                        h('span', null, t('connectionInterrupted')),
                        h('span', { className: 'pe-spacer' }),
                        h('span', { className: 'pe-hint' }, t('incompleteDraftConnection')),
                      ),
                    ),
                  );
                } else {
                  body.push(cancelNotice(true));
                }
                body.push(
                  h(
                    'div',
                    {
                      className: 'pe-card pe-partial',
                      key: 'rewrite-partial',
                      'data-pe-partial': 'true',
                      'data-pe-incomplete': 'true',
                      'data-pe-incomplete-reason': partialInterruptedUi ? 'connection_lost' : 'user_cancel',
                    },
                    h(
                      'div',
                      { className: 'pe-card-head' },
                      h('span', { className: 'pe-card-title' }, t('incompleteDraft')),
                      h(
                        'span',
                        { className: 'pe-lasttag', 'data-pe-incomplete-tag': 'true' },
                        partialInterruptedUi ? t('connectionInterrupted') : t('cancelledPartial'),
                      ),
                      h('span', { className: 'pe-spacer' }),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-ghost pe-btn-xs',
                          'data-pe-action': 'discard-incomplete',
                          onClick: () => {
                            setStreamCancel(null);
                            setStreamText('');
                            streamTextRef.current = '';
                            setRewriteError('');
                          },
                        },
                        t('discardIncomplete'),
                      ),
                    ),
                    h('div', { className: 'pe-rich pe-stream-body', 'data-pe-incomplete-text': 'true' }, streamCancel.text),
                  ),
                );
              } else if (rewrite) {
                if (rewriteCancel) body.push(cancelNotice(false));
                body.push(
                  h(
                    'div',
                    { className: 'pe-card pe-result', key: 'rewrite' },
                    h(
                      'div',
                      { className: 'pe-card-head' },
                      h('span', { className: 'pe-card-title' }, t(rewrite.stage === 'constraint' ? 'constraintResultTitle' : 'resultTitle')),
                      showVersionTag
                        ? h('span', { className: 'pe-versiontag', 'data-pe-version-tag': 'true' }, versionTagText)
                        : null,
                      lastTag ? h('span', { className: 'pe-lasttag', 'data-pe-last-tag': 'true' }, lastTag) : null,
                      draftDirty ? h('span', { className: 'pe-dirty', 'data-pe-dirty': 'true' }, t('unsavedTag')) : null,
                      showEditedTag ? h('span', { className: 'pe-edited', 'data-pe-edited': 'true' }, t('editedTag')) : null,
                      h('span', { className: 'pe-spacer' }),
                      editingRewrite
                        ? [
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'pe-btn pe-btn-ghost pe-btn-xs',
                                key: 'edit-cancel',
                                'data-pe-action': 'edit-cancel',
                                onClick: cancelRewriteEdit,
                              },
                              t('cancelEdit'),
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'pe-btn pe-btn-secondary pe-btn-xs',
                                key: 'edit-save',
                                'data-pe-action': 'edit-save',
                                onClick: saveRewriteEdit,
                              },
                              t('saveEdit'),
                            ),
                          ]
                        : h(
                            'button',
                            {
                              type: 'button',
                              className: 'pe-btn pe-btn-ghost pe-btn-xs',
                              'data-pe-action': 'edit-start',
                              onClick: () => {
                                setRewriteDraft(activeRewriteText);
                                setEditingRewrite(true);
                              },
                            },
                            t('editResult'),
                          ),
                    ),
                    renderKeyRequirementsPanel(),
                    renderTaskBookPanel(),
                    renderMeaningfulDiffPanel(),
                    fallbackView.visible
                      ? h(
                          'div',
                          { className: 'pe-fallback', 'data-pe-fallback': 'true', 'data-pe-fallback-provider': rewrite.provider },
                          h(
                            'div',
                            { className: 'pe-fallback-main' },
                            h(
                              'div',
                              { className: 'pe-fallback-title' },
                              fallbackView.title,
                            ),
                            h(
                              'div',
                              { className: 'pe-fallback-sub' },
                              rewrite.provider === 'none' ? t('fallbackErrorBody') : t('fallbackNoModel'),
                            ),
                            h(
                              'div',
                              { className: 'pe-fallback-actions' },
                              fallbackCandidate
                                ? h(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'pe-btn pe-btn-primary pe-btn-xs',
                                      'data-pe-action': 'fallback-activate',
                                      disabled: Boolean(fallbackSwitching),
                                      onClick: () => activateFallback(fallbackCandidate),
                                    },
                                    t('fallbackActivate').replace('{name}', fallbackCandidate.name),
                                  )
                                : h(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'pe-btn pe-btn-secondary pe-btn-xs',
                                      'data-pe-action': 'fallback-settings',
                                      onClick: () => {
                                        setOverlay('providers');
                                        loadProfiles();
                                      },
                                    },
                                    t('fallbackSettings'),
                                  ),
                              fallbackRaw
                                ? h(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'pe-btn pe-btn-ghost pe-btn-xs',
                                      'data-pe-action': 'fallback-details',
                                      'aria-expanded': fallbackDetailOpen ? 'true' : 'false',
                                      onClick: () => setFallbackDetailOpen((prev) => !prev),
                                    },
                                    fallbackDetailOpen ? t('fallbackHideDetails') : t('fallbackDetails'),
                                  )
                                : null,
                            ),
                            fallbackSwitchError
                              ? h('div', { className: 'pe-fallback-error', role: 'alert' }, fallbackSwitchError)
                              : null,
                          ),
                          fallbackDetailOpen
                            ? h('div', { className: 'pe-fallback-detail', 'data-pe-fallback-detail': 'true' }, fallbackRaw)
                            : null,
                        )
                        : rewrite.stage === 'constraint'
                          ? null
                          : h('div', { className: 'pe-hint' }, t('rewriteHint')),
                    (rewrite.modelFallback && rewrite.modelFallback.to) ||
                    (rewriteModelSourceView && rewriteModelSourceView.verified && rewriteModelSourceView.fallbackReason)
                      ? h(
                          'div',
                          {
                            className: 'pe-model-fallback',
                            'data-pe-model-fallback': 'true',
                            'data-pe-model-fallback-reason':
                              (rewriteModelSourceView && rewriteModelSourceView.fallbackReason) ||
                              (rewrite.modelFallback && rewrite.modelFallback.reason) ||
                              '',
                          },
                          modelFallbackText(rewrite.modelFallback, rewrite.modelSource),
                        )
                      : null,
                    Array.isArray(rewrite.poolAttempts) && rewrite.poolAttempts.length > 0
                      ? h(
                          'div',
                          { className: 'pe-pool-attempts', 'data-pe-pool-attempts': String(rewrite.poolAttempts.length) },
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'pe-btn pe-btn-ghost pe-btn-xs',
                              'data-pe-action': 'toggle-pool-attempts',
                              'aria-expanded': poolDetailOpen ? 'true' : 'false',
                              onClick: () => setPoolDetailOpen((prev) => !prev),
                            },
                            t('poolAttemptsSummary').replace('{count}', String(rewrite.poolAttempts.length)),
                            poolDetailOpen ? ` · ${t('poolAttemptsHide')}` : '',
                          ),
                          poolDetailOpen
                            ? h(
                                'div',
                                { className: 'pe-pool-attempt-list', 'data-pe-pool-attempt-list': 'true' },
                                rewrite.poolAttempts.map((attempt, index) =>
                                  h(
                                    'div',
                                    { className: 'pe-pool-attempt-item', key: `${attempt.model}-${index}` },
                                    h('span', { className: 'pe-pool-attempt-model' }, attempt.model),
                                    attempt.providerName
                                      ? h('span', { className: 'pe-hint' }, attempt.providerName)
                                      : null,
                                    h(
                                      'span',
                                      { className: 'pe-hint' },
                                      attempt.skipped
                                        ? t('poolAttemptSkipped')
                                        : `${attempt.code}${attempt.latencyMs ? ` · ${formatDuration(attempt.latencyMs)}` : ''}`,
                                    ),
                                  ),
                                ),
                              )
                            : null,
                        )
                      : null,
                    rewrite.failure && rewrite.failure.poolExhausted
                      ? h(
                          'div',
                          { className: 'pe-model-pool-fail', 'data-pe-pool-fail': 'true', role: 'alert' },
                          h('div', { className: 'pe-model-pool-fail-title' }, t('poolExhaustedTitle')),
                          h(
                            'div',
                            { className: 'pe-hint' },
                            t('poolExhaustedRetry').replace('{time}', formatRetryTime(rewrite.failure.retryAt)),
                          ),
                          h(
                            'div',
                            { className: 'pe-fallback-actions' },
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'pe-btn pe-btn-primary pe-btn-xs',
                                'data-pe-action': 'reset-model-health',
                                onClick: resetModelHealth,
                              },
                              t('resetHealth'),
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'pe-btn pe-btn-secondary pe-btn-xs',
                                'data-pe-action': 'open-provider-settings',
                                onClick: () => {
                                  setOverlay('providers');
                                  loadProfiles();
                                },
                              },
                              t('openProviderSettings'),
                            ),
                          ),
                        )
                      : null,
                    h(
                      'div',
                      { className: 'pe-meta-row pe-result-meta' },
                      h('span', { className: 'pe-meta-intent' }, intentName(t, rewrite.intent)),
                      h('span', { className: 'pe-sep', 'aria-hidden': 'true' }, '·'),
                      h('span', null, t('fixedDetail')),
                      rewriteSourceLabel ? h('span', { className: 'pe-sep', 'aria-hidden': 'true' }, '·') : null,
                      rewriteSourceLabel ? h('span', { className: 'pe-result-source' }, rewriteSourceLabel) : null,
                      rewriteOutcomeView
                        ? [
                            h('span', { className: 'pe-sep', key: 'outcome-sep', 'aria-hidden': 'true' }, '·'),
                            h(
                              'span',
                              {
                                className: `pe-outcome-tag${rewriteOutcomeView.unverified ? ' pe-outcome-unverified' : ''}${rewriteOutcomeView.contentFailed ? ' pe-outcome-fail' : ''}`,
                                key: 'outcome-note',
                                title: rewriteOutcomeView.detail,
                                ...outcomeDataAttributes(rewriteOutcomeView.outcome),
                                'data-pe-content-issues': rewriteContentIssues.map((issue) => issue.code).join(','),
                                'data-pe-outcome-fail': String(rewriteOutcomeView.contentFailed === true),
                              },
                              rewriteOutcomeView.label,
                            ),
                          ]
                        : null,
                      rewriteDeltaView && (rewrite.stage === 'refine' || rewrite.delta !== undefined)
                        ? [
                            h('span', { className: 'pe-sep', key: 'delta-sep', 'aria-hidden': 'true' }, '·'),
                            h(
                              'span',
                              {
                                className: `pe-delta-tag${rewriteDeltaView.stale ? ' pe-delta-stale' : rewriteDeltaView.present ? '' : ' pe-delta-unverified'}`,
                                key: 'delta-note',
                                title: rewriteDeltaView.detail,
                                ...rewriteDeltaView.data,
                              },
                              rewriteDeltaView.label,
                            ),
                          ]
                        : null,
                      autoCompressLabel(t, rewrite)
                        ? [
                            h('span', { className: 'pe-sep', key: 'compress-sep', 'aria-hidden': 'true' }, '·'),
                            h(
                              'span',
                              {
                                className: 'pe-meta-compress',
                                key: 'compress-note',
                                'data-pe-auto-compress': rewrite.autoCompressed,
                                title: rewrite.autoCompressedReason || autoCompressLabel(t, rewrite),
                              },
                              autoCompressLabel(t, rewrite),
                            ),
                          ]
                        : null,
                      rewrite.partial
                        ? [
                            h('span', { className: 'pe-sep', key: 'partial-sep', 'aria-hidden': 'true' }, '·'),
                            h(
                              'span',
                              { className: 'pe-lasttag pe-partial-tag', key: 'partial-tag', 'data-pe-partial': 'true', title: t('partialHint') },
                              t('partialHint'),
                            ),
                          ]
                        : null,
                    ),
                    rewriteModelSourceView
                      ? h(
                          'div',
                          {
                            className: `pe-model-source${rewriteModelSourceView.verified ? '' : ' pe-model-source-unverified'}`,
                            key: 'rewrite-model-source',
                            'data-pe-model-source': rewriteModelSourceView.verified ? 'verified' : 'unverified',
                            'data-pe-model-source-requested': rewriteModelSourceView.requestedModel,
                            'data-pe-model-source-actual': rewriteModelSourceView.actualModel,
                            'data-pe-model-source-source': rewriteModelSourceView.source,
                            'data-pe-model-source-reason': rewriteModelSourceView.fallbackReason || '',
                          },
                          ...(rewriteModelSourceView.verified
                            ? rewriteModelSourceView.fields.map((part, index) =>
                                h('span', { className: 'pe-model-source-item', key: `rewrite-ms-${index}` }, part),
                              )
                            : [h('span', { className: 'pe-model-source-item', key: 'rewrite-ms-unverified' }, rewriteModelSourceView.text)]),
                        )
                      : null,
                    rewriteOutcomeView && (rewriteOutcomeView.contentFailed || rewriteContentIssues.length > 0)
                      ? h(
                          'div',
                          {
                            className: `pe-content-fail-banner${rewriteOutcomeView.contentFailed ? ' is-fail' : ' is-warn'}`,
                            key: 'content-issues',
                            'data-pe-content-fail': String(rewriteOutcomeView.contentFailed === true),
                            role: 'alert',
                          },
                          rewriteOutcomeView.contentFailed
                            ? h('div', { className: 'pe-content-fail-title' }, t('outcomeFailureSavedWarn'))
                            : null,
                          ...rewriteContentIssues.map((issue, index) =>
                            h(
                              'div',
                              { className: 'pe-content-issue', key: `rewrite-issue-${index}` },
                              `${t(`contentIssue_${issue.code}`)}${issue.details && issue.details.missing && issue.details.missing.length ? `: ${issue.details.missing.slice(0, 6).join(', ')}` : ''}`,
                            ),
                          ),
                        )
                      : null,
                    rewriteDeltaView &&
                    (rewrite.stage === 'refine' || rewrite.delta !== undefined) &&
                    rewriteDeltaView.stale
                      ? h(
                          'div',
                          {
                            className: 'pe-delta-banner pe-delta-stale',
                            key: 'delta-stale-banner',
                            ...rewriteDeltaView.data,
                            role: 'alert',
                          },
                          rewriteDeltaView.detail,
                        )
                      : null,
                    deliveryState.status !== 'pass' && !editingRewrite
                      ? h(
                          'div',
                          {
                            className: `pe-delivery pe-delivery-${deliveryState.status}`,
                            key: 'delivery-check',
                            'data-pe-delivery': deliveryState.status,
                            role: 'alert',
                          },
                          h(
                            'div',
                            { className: 'pe-delivery-title', key: 'delivery-title' },
                            deliveryState.blocked ? t('deliveryBlockedTitle') : t('deliveryManualTitle'),
                          ),
                          h(
                            'div',
                            { className: 'pe-delivery-hint', key: 'delivery-hint' },
                            deliveryState.blocked
                              ? t('deliveryBlockedHint').replace('{n}', String(deliveryState.failedItems.length))
                              : t('deliveryManualHint'),
                          ),
                          ...deliveryState.failedItems.slice(0, 6).map((item, index) =>
                            h(
                              'div',
                              { className: 'pe-delivery-item', key: `delivery-fail-${index}` },
                              `${t('deliveryFailedList')}：${item.object || item.requirementId || ''} — ${item.evidence || item.verdict}`,
                            ),
                          ),
                          ...deliveryState.ambiguousItems.slice(0, 4).map((item, index) =>
                            h(
                              'div',
                              { className: 'pe-delivery-item', key: `delivery-amb-${index}` },
                              `${t('deliveryManualList')}：${item.object || item.requirementId || ''} — ${item.evidence || item.verdict}`,
                            ),
                          ),
                        )
                      : null,
                    activeQuestions.length > 0 && !editingRewrite
                      ? [
                          h(
                            'div',
                            {
                              className: `pe-reviewbar${blockingOpen.length > 0 ? ' is-warn' : ''}${openQuestions.length === 0 ? ' is-done' : ''}`,
                              key: 'reviewbar',
                              role: 'button',
                              tabIndex: 0,
                              'aria-expanded': reviewOpen ? 'true' : 'false',
                              onClick: () => setReviewOpen((prev) => !prev),
                              onKeyDown: (event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault();
                                  setReviewOpen((prev) => !prev);
                                }
                              },
                            },
                            h('span', { className: 'pe-reviewbar-sign', 'aria-hidden': 'true' }, openQuestions.length === 0 ? '✓' : '!'),
                            h(
                              'span',
                              { className: 'pe-reviewbar-title' },
                              openQuestions.length === 0 ? t('reviewDone') : reviewSummaryText,
                            ),
                            h('span', { className: 'pe-spacer' }),
                            h(
                              'span',
                              { className: 'pe-reviewbar-progress' },
                              t('reviewProgress').replace('{a}', String(answeredCount)).replace('{n}', String(activeQuestions.length)),
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'pe-btn pe-btn-ghost pe-btn-xs',
                                onClick: (event) => {
                                  event.stopPropagation();
                                  setReviewOpen((prev) => !prev);
                                },
                              },
                              reviewOpen ? t('reviewHide') : t('reviewShow'),
                            ),
                          ),
                          reviewOpen
                            ? h(
                                'div',
                                { className: 'pe-review', key: 'review' },
                                h(
                                  'div',
                                  { className: 'pe-review-head' },
                                  h('span', { className: 'pe-label' }, t('reviewTitle')),
                                  h('span', { className: 'pe-spacer' }),
                                ),
                                blockingOpen.length === 0
                                  ? h('div', { className: 'pe-hint' }, t('reviewNoBlocking'))
                                  : [
                                      h('div', { className: 'pe-q-group-title', key: 'block-title' }, `${t('reviewBlocking')} · ${blockingOpen.length}`),
                                      ...blockingOpen.map(renderQuestion),
                                    ],
                                defaultOpen.length > 0
                                  ? h(
                                      'div',
                                      { className: 'pe-review-defaults', key: 'defaults' },
                                      h(
                                        'button',
                                        {
                                          type: 'button',
                                          className: 'pe-review-more',
                                          onClick: () => setShowAllDefaults((prev) => !prev),
                                          'aria-expanded': showAllDefaults ? 'true' : 'false',
                                        },
                                        `${t('reviewDefaultable')} · ${defaultOpen.length}`,
                                      ),
                                      h(
                                        'button',
                                        { type: 'button', className: 'pe-q-default', onClick: applyAllDefaults },
                                        t('reviewAllDefaults'),
                                      ),
                                    )
                                  : null,
                                showAllDefaults && defaultOpen.length > 0
                                  ? h('div', { className: 'pe-review-default-list', key: 'default-list' }, ...defaultOpen.map(renderQuestion))
                                  : null,
                                rewriteDirty
                                  ? h(
                                      'div',
                                      { className: 'pe-review-foot' },
                                      h(
                                        'button',
                                        { type: 'button', className: 'pe-btn pe-btn-ghost pe-btn-xs', onClick: restoreRewriteText },
                                        t('todoRestore'),
                                      ),
                                    )
                                  : null,
                              )
                            : null,
                        ]
                      : null,
                    editingRewrite
                      ? h('textarea', {
                          className: 'pe-edit-area',
                          value: rewriteDraft,
                          spellCheck: false,
                          autoCorrect: 'off',
                          autoCapitalize: 'off',
                          autoFocus: true,
                          onChange: (event) => setRewriteDraft(event.target.value),
                          onCompositionStart: handleCompositionStart,
                          onCompositionEnd: handleCompositionEnd,
                          onKeyDown: (event) => {
                            compositionShortcutBlocked(event);
                          },
                        })
                      : h('div', { className: 'pe-rich' }, ...renderRewriteBody(activeRewriteText)),
                    refineAvailable
                      ? h(
                          'div',
                          { className: 'pe-refine', 'data-pe-refine': 'true' },
                          h('input', {
                            className: 'pe-input pe-refine-input',
                            type: 'text',
                            value: refineDraft,
                            placeholder: refinePlaceholder,
                            maxLength: 200,
                            spellCheck: false,
                            'aria-label': t('refineLabel'),
                            disabled: rewriting || !policyAllowed,
                            onChange: (event) => setRefineDraft(event.target.value),
                            onCompositionStart: handleCompositionStart,
                            onCompositionEnd: handleCompositionEnd,
                            onKeyDown: (event) => {
                              if (event.key === 'Enter') {
                                if (compositionShortcutBlocked(event)) return;
                                event.preventDefault();
                                submitRefine();
                              }
                            },
                          }),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'pe-btn pe-btn-secondary pe-btn-sm',
                              'data-pe-action': 'refine-submit',
                              disabled: rewriting || !policyAllowed || refineDraft.trim().length === 0,
                              title: policyAllowed ? undefined : policyDenyMessage(policy && policy.reason),
                              onClick: submitRefine,
                            },
                            t('refineSubmit'),
                          ),
                        )
                      : null,
                  ),
                );
              } else if (rewriteCancel) {
                body.push(cancelNotice(false));
              }
            } else if (full !== null && full.noop) {
              body.push(
                h(
                  'div',
                  { className: 'pe-note', key: 'noop' },
                  h('span', null, t('noopHint')),
                  h(
                    'div',
                    { className: 'pe-actions' },
                    h('button', { type: 'button', className: 'pe-btn pe-btn-sm', onClick: () => switchTab('notice') }, t('actionBackNotice')),
                  ),
                ),
              );
            } else if (full !== null && full.enhancedText) {
              const diff = Array.isArray(full.diff) ? full.diff : [];
              const diffStats = full.diffStats || { added: 0, removed: 0, hidden: 0 };
              body.push(
                h(
                  'div',
                  { className: 'pe-hint', key: 'diffsum' },
                  t('diffSummary').replace('{add}', String(diffStats.added)).replace('{remove}', String(diffStats.removed)),
                ),
              );
              body.push(
                h(
                  'div',
                  { className: 'pe-card', key: 'diff' },
                  h(
                    'div',
                    { className: 'pe-card-head' },
                    h('span', { className: 'pe-card-title' }, t('resultTitle')),
                  ),
                  h(
                    'div',
                    { className: 'pe-diff' },
                    ...diff.map((line, index) => {
                      if (line.gap !== undefined) {
                        return h('div', { className: 'pe-diff-gap', key: index }, t('diffGap').replace('{n}', String(line.gap)));
                      }
                      const cls =
                        line.op === 'add' ? 'pe-dl is-add' : line.op === 'remove' ? 'pe-dl is-remove' : 'pe-dl';
                      const sign = line.op === 'add' ? '+ ' : line.op === 'remove' ? '- ' : '  ';
                      const content =
                        Array.isArray(line.segments) && line.segments.length > 0
                          ? line.segments.map((segment, segIndex) =>
                              segment.changed
                                ? h('mark', { className: 'pe-mark', key: segIndex }, segment.text)
                                : h('span', { key: segIndex }, segment.text),
                            )
                          : line.text;
                      return h(
                        'div',
                        { className: cls, key: index },
                        h('span', { className: 'pe-dl-sign' }, sign),
                        h('span', null, content),
                      );
                    }),
                  ),
                ),
              );
            }
            if (viewState === 'empty' && full === null) {
              // 已有基线但没有扩写结果：只提示下一步，不重复放主按钮
              body.push(
                h(
                  'div',
                  { className: 'pe-empty', key: 'emptyfull' },
                  h('span', { className: 'pe-empty-title' }, t('stageTwoEmptyTitle')),
                ),
              );
            }
          }
        }

        if (current && !displayError) {
          body.push(
            h(
              'div',
              { className: 'pe-feedback', key: 'feedback' },
              fbDone
                ? h('span', { className: 'pe-feedback-done' }, `${t('fbDone')} ✓`)
                : [
                    h('span', { className: 'pe-feedback-label', key: 'fb-l' }, t('fbLabel')),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'pe-btn-ghost',
                        key: 'fb-u',
                        'data-pe-action': 'feedback-up',
                        onClick: () => {
                          sendFeedback('up');
                          setFbDone(true);
                        },
                      },
                      t('fbUp'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'pe-btn-ghost',
                        key: 'fb-d',
                        'data-pe-action': 'feedback-down',
                        'aria-expanded': fbDownOpen ? 'true' : 'false',
                        onClick: () => {
                          setFbDownOpen(true);
                          setFbReasons([]);
                          setFbShareOriginal(false);
                        },
                      },
                      t('fbDown'),
                    ),
                    fbDownOpen
                      ? h(
                          'div',
                          {
                            className: 'pe-feedback-down-panel',
                            key: 'fb-down-panel',
                            role: 'group',
                            'aria-label': t('fbReasonTitle'),
                          },
                          h(
                            'span',
                            { className: 'pe-feedback-reason-title', key: 'fb-reason-title' },
                            t('fbReasonTitle'),
                          ),
                          h(
                            'div',
                            { className: 'pe-feedback-reasons', key: 'fb-reasons' },
                            ...FEEDBACK_REASON_CODES.map((code) =>
                              h(
                                'label',
                                { className: 'pe-feedback-reason', key: `fb-reason-${code}` },
                                h('input', {
                                  type: 'checkbox',
                                  'data-pe-action': 'feedback-reason',
                                  'data-pe-reason': code,
                                  checked: fbReasons.indexOf(code) >= 0,
                                  'aria-label': t(`fbReason_${code}`),
                                  onChange: (event) => {
                                    const checked = Boolean(event && event.target && event.target.checked);
                                    setFbReasons((previous) => {
                                      const next = checked
                                        ? previous.concat([code])
                                        : previous.filter((item) => item !== code);
                                      return FEEDBACK_REASON_CODES.filter(
                                        (candidate) => next.indexOf(candidate) >= 0,
                                      );
                                    });
                                  },
                                }),
                                h('span', null, t(`fbReason_${code}`)),
                              ),
                            ),
                          ),
                          h(
                            'label',
                            { className: 'pe-feedback-share', key: 'fb-share' },
                            h('input', {
                              type: 'checkbox',
                              'data-pe-action': 'feedback-share-original',
                              checked: Boolean(fbShareOriginal && feedbackShareAvailable),
                              disabled: !feedbackShareAvailable,
                              'aria-label': t('fbShareLabel'),
                              onChange: (event) => {
                                if (!feedbackShareAvailable) {
                                  setFbShareOriginal(false);
                                  return;
                                }
                                setFbShareOriginal(Boolean(event && event.target && event.target.checked));
                              },
                            }),
                            h('span', null, t('fbShareLabel')),
                          ),
                          h(
                            'span',
                            {
                              className: 'pe-hint pe-feedback-share-hint',
                              key: 'fb-share-hint',
                              ...(feedbackShareAvailable ? {} : { 'data-pe-feedback-share-disabled': 'true' }),
                            },
                            feedbackShareAvailable ? t('fbShareHint') : t('fbShareUnavailable'),
                          ),
                          h(
                            'div',
                            { className: 'pe-feedback-actions', key: 'fb-actions' },
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'pe-btn pe-btn-ghost pe-btn-sm',
                                key: 'fb-submit',
                                'data-pe-action': 'feedback-submit',
                                disabled: fbSubmitting,
                                onClick: submitDownFeedback,
                              },
                              t('fbSubmit'),
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'pe-btn pe-btn-ghost pe-btn-sm',
                                key: 'fb-cancel',
                                'data-pe-action': 'feedback-cancel',
                                onClick: cancelDownFeedback,
                              },
                              t('fbCancel'),
                            ),
                          ),
                        )
                      : null,
                  ],
            ),
          );
        }

        const activeAdReview = tab === 'full' ? rewrite && rewrite.adReview : notice && notice.adReview;
        if (activeAdReview) body.push(renderAdReviewCard(activeAdReview));
        const activeListingFact = tab === 'full' ? rewrite && rewrite.listingFactCheck : notice && notice.listingFactCheck;
        if (activeListingFact) body.push(renderListingFactCard(activeListingFact));
        const activeBuyerReply = tab === 'full' ? rewrite && rewrite.buyerReplyBoundary : notice && notice.buyerReplyBoundary;
        if (activeBuyerReply) body.push(renderBuyerReplyCard(activeBuyerReply));

        // 页脚状态机：一句状态说明 + ≤1 个实心 primary + 撤销
        const stageOnePending =
          tab === 'notice' &&
          notice !== null &&
          typeof notice.composedText === 'string' &&
          notice.composedText.length > 0 &&
          !busy;
        const stageTwoPending = tab === 'full' && rewrite !== null && !rewriting;
        const stageTwoDelivery = deliveryStateOf(stageTwoPending ? rewrite : null, stageTwoPending ? activeRewriteText : undefined);
        const canApply =
          viewState === 'ready' &&
          !applied &&
          !busy &&
          !rewriting &&
          !editingRewrite &&
          !(stageTwoPending && !stageTwoDelivery.canAutoAdopt) &&
          ((stageOnePending && !stale) || (stageTwoPending && !rewriteStale));
        const applyAction = stageOnePending
          ? () => applyText(notice.composedText, notice.id, 'notice')
          : stageTwoPending
            ? () => applyText(resolveRewriteText(), rewrite.id, 'rewrite')
            : null;
        const copyAction = stageOnePending
          ? () => copy(notice.composedText, t('copied'))
          : stageTwoPending
            ? () => copy(resolveRewriteText(), t('copied'))
            : null;

        let footNote = '';
        let footWarn = false;
        if (viewState === 'error') {
          footNote = t('notGenerated');
        } else if (viewState === 'busy') {
          footNote = streamPhase === 'thinking' ? t('thinking') : t('footBusy');
        } else if (streamCancel) {
          footNote = streamCancel.reason === 'connection_lost' ? t('incompleteDraftConnection') : t('cancelPartialKept');
        } else if (rewriteCancel && stageTwoPending) {
          footNote = t('cancelKeptLast');
        } else if (rewriteCancel) {
          footNote = t('cancelNoResult');
        } else if (editingRewrite) {
          footNote = t('footEditing');
        } else if (viewState === 'stale') {
          footNote = t('footStale');
          footWarn = true;
        } else if (stageTwoPending && stageTwoDelivery.blocked) {
          footNote = t('footDeliveryBlocked').replace('{n}', String(stageTwoDelivery.failedItems.length));
          footWarn = true;
        } else if (stageTwoPending && stageTwoDelivery.manualReview) {
          footNote = t('footDeliveryManual');
          footWarn = true;
        } else if (stageTwoPending && blockingOpen.length > 0) {
          footNote = t('footBlocking').replace('{n}', String(blockingOpen.length));
          footWarn = true;
        } else if (stageTwoPending && defaultOpen.length > 0) {
          footNote = t('footDefaults').replace('{n}', String(defaultOpen.length));
          footWarn = true;
        } else if (stageOnePending || stageTwoPending) {
          footNote = t('footPreviewApply');
        } else if (tab === 'full') {
          footNote = notice ? t('nextFull') : t('footAfterGen');
        } else if (!decided) {
          footNote = t('footAfterGen');
        } else if (notice.decision.inject) {
          footNote = t('injectedCount').replace('{n}', String(parsed.items.length));
        } else if (notice.decision.reason === 'need_detail') {
          footNote = t('footNeedMore');
        } else {
          footNote = `${t('skipped')}：${reasonLabel(t, notice.decision.reason)}`;
        }

        const foot =
          apiDown || overlay !== null || (!notice && !rewrite && !full && !busy && !rewriting && !undo && !displayError)
            ? null
            : h(
                'div',
                { className: 'pe-foot' },
                h('span', { className: `pe-foot-note${footWarn ? ' is-warn' : ''}` }, footNote),
                h(
                  'span',
                  { className: 'pe-foot-acts' },
                  tab === 'full' && viewState === 'empty'
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-primary pe-btn-sm',
                          'data-pe-action': 'generate-full',
                          disabled: !policyAllowed,
                          title: policyAllowed ? undefined : policyDenyMessage(policy && policy.reason),
                          onClick: generateCurrent,
                        },
                        t('generateFull'),
                      )
                    : null,
                  tab === 'full' && viewState === 'ready' && notice
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-ghost pe-btn-sm',
                          'data-pe-action': 'generate-full',
                          disabled: !policyAllowed,
                          title: policyAllowed ? undefined : policyDenyMessage(policy && policy.reason),
                          onClick: generateCurrent,
                        },
                        t('generateFull'),
                      )
                    : null,
                  copyAction && !applied && !editingRewrite
                    ? h(
                        'button',
                        { type: 'button', className: 'pe-btn pe-btn-secondary pe-btn-sm', onClick: copyAction },
                        lastTag ? t('copyLast') : t('copyResult'),
                      )
                    : null,
                  viewState === 'stale'
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'pe-btn pe-btn-primary pe-btn-sm',
                          'data-pe-action': tab === 'full' ? 'generate-full' : 'generate-notice',
                          disabled: !policyAllowed,
                          title: policyAllowed ? undefined : policyDenyMessage(policy && policy.reason),
                          onClick: retryCurrent,
                        },
                        t('retry'),
                      )
                    : null,
                  canApply && applyAction
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: `pe-btn pe-btn-primary pe-btn-sm${stageTwoPending && blockingOpen.length > 0 ? ' is-warn' : ''}`,
                          title: t('applyHint'),
                          onClick: applyAction,
                        },
                        t('apply'),
                      )
                    : null,
                  undo && viewState !== 'error'
                    ? h('button', { type: 'button', className: 'pe-btn-ghost', ref: undoButtonRef, onClick: revert }, t('undo'))
                    : null,
                ),
              );

        const errorShelf =
          tab === 'full' && (conflictBar || errorBar)
            ? h('div', { className: 'pe-error-shelf' }, conflictBar, errorBar)
            : null;

        // 0.19：确认条独立于页脚，历史 overlay 和编辑态都能看到
        let guardTitle = '';
        let guardBody = '';
        let guardKind = '';
        let guardActions = [];
        if (restoreCandidate) {
          const at = timestampValue(restoreCandidate.at);
          const isResult = restoreCandidate.origin === 'result';
          const channel = isResult
            ? [
                restoreCandidate.stage === 'constraint' ? t('tabNotice') : t('tabFull'),
                resultProviderLabel(restoreCandidate.provider),
                restoreCandidate.model || t('modelUnknown'),
              ].join(' · ')
            : restoreCandidate.model || restoreCandidate.provider || 'local';
          guardKind = 'restore';
          guardTitle = draftDirty
            ? t('discardEditsTitle')
            : isResult
              ? t('resultRestoreTitle')
              : t('restoreTitle');
          guardBody = (draftDirty ? t('restoreDirtyBody') : isResult ? t('resultRestoreBody') : t('restoreBody'))
            .replace('{time}', isResult ? formatHistoryTimestamp(at) : formatClockTime(at))
            .replace('{source}', channel);
          guardActions = [
            h(
              'button',
              {
                type: 'button',
                className: 'pe-btn pe-btn-ghost pe-btn-xs',
                key: 'restore-cancel',
                'data-pe-action': 'restore-cancel',
                onClick: cancelRestore,
              },
              t('keepEditing'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'pe-btn pe-btn-secondary pe-btn-xs',
                key: 'restore-confirm',
                'data-pe-action': 'restore-confirm',
                onClick: confirmRestore,
              },
              isResult ? t('resultRestore') : t('restoreVersion'),
            ),
          ];
        } else if (leaveGuard) {
          guardKind = 'leave';
          guardTitle = t('discardEditsTitle');
          guardBody = t('discardEditsBody');
          guardActions = [
            h(
              'button',
              {
                type: 'button',
                className: 'pe-btn pe-btn-ghost pe-btn-xs',
                key: 'stay-editing',
                'data-pe-action': 'stay-editing',
                onClick: cancelLeave,
              },
              t('keepEditing'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'pe-btn pe-btn-danger pe-btn-xs',
                key: 'discard-edits',
                'data-pe-action': 'discard-edits',
                onClick: confirmLeave,
              },
              t('discardEdits'),
            ),
          ];
        }
        const writeGuardBaseline = writeGuard ? writeGuard.baseline : null;
        const writeGuardShown = writeGuard ? writeGuard.shownSnapshot : null;
        const writeGuardUnavailable = t('writeGuardUnavailable');
        const writeCompareRow = (key, label, value, attr, wide) =>
          h(
            'div',
            { className: `pe-write-compare-row${wide ? ' is-wide' : ''}`, key },
            h('span', { className: 'pe-write-compare-label' }, label),
            h('pre', { className: 'pe-write-compare-value', [attr]: 'true' }, value),
          );
        const writeGuardNode = writeGuard
          ? h(
              'div',
              {
                className: 'pe-writeguard',
                key: 'write-guard',
                role: 'group',
                'aria-label': t('writeGuardTitle'),
                'aria-busy': writeBusy ? 'true' : 'false',
                'data-pe-write-guard': 'true',
                'data-pe-write-guard-reason': writeGuard.reason,
                onKeyDown: (event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    cancelWriteGuard();
                  }
                },
              },
              h(
                'div',
                { className: 'pe-writeguard-head' },
                h('span', null, t('writeGuardTitle')),
                h(
                  'span',
                  { className: 'pe-writeguard-reason', 'data-pe-write-guard-reason-label': 'true' },
                  `${t('writeGuardReasonLabel')}：${writeGuardReasonLabel(writeGuard.reason)}`,
                ),
              ),
              writeGuard.message
                ? h(
                    'div',
                    {
                      className: 'pe-writeguard-message',
                      'data-pe-write-guard-message': 'true',
                      role: 'alert',
                      'aria-live': 'assertive',
                    },
                    writeGuard.message,
                  )
                : null,
              h(
                'div',
                { className: 'pe-write-compare', 'data-pe-write-compare': 'true' },
                writeCompareRow(
                  'target',
                  t('writeGuardTarget'),
                  writeGuard.value,
                  'data-pe-write-compare-target',
                  true,
                ),
                writeCompareRow(
                  'base-draft',
                  t('writeGuardBaseDraft'),
                  writeGuardBaseline && typeof writeGuardBaseline.baseDraftText === 'string'
                    ? writeGuardBaseline.baseDraftText
                    : writeGuardUnavailable,
                  'data-pe-write-compare-base-draft',
                  true,
                ),
                writeCompareRow(
                  'current-draft',
                  t('writeGuardCurrentDraft'),
                  writeGuardShown && typeof writeGuardShown.draft === 'string'
                    ? writeGuardShown.draft
                    : writeGuardUnavailable,
                  'data-pe-write-compare-current-draft',
                  true,
                ),
                writeCompareRow(
                  'base-selection',
                  t('writeGuardBaseSelection'),
                  formatWriteGuardSelection(
                    writeGuardBaseline && writeGuardBaseline.baseSelection,
                    writeGuardBaseline && writeGuardBaseline.selectionVerified,
                  ),
                  'data-pe-write-compare-base-selection',
                  false,
                ),
                writeCompareRow(
                  'current-selection',
                  t('writeGuardCurrentSelection'),
                  formatWriteGuardSelection(
                    writeGuardShown && writeGuardShown.selection,
                    writeGuardShown && writeGuardShown.selectionVerified,
                  ),
                  'data-pe-write-compare-current-selection',
                  false,
                ),
                writeCompareRow(
                  'base-version',
                  t('writeGuardBaseVersion'),
                  writeGuardBaseline && writeGuardBaseline.baseDraftVersionId
                    ? writeGuardBaseline.baseDraftVersionId
                    : writeGuardUnavailable,
                  'data-pe-write-compare-base-version',
                  false,
                ),
                writeCompareRow(
                  'current-version',
                  t('writeGuardCurrentVersion'),
                  writeGuardShown && writeGuardShown.draftVersionId
                    ? writeGuardShown.draftVersionId
                    : writeGuardUnavailable,
                  'data-pe-write-compare-current-version',
                  false,
                ),
                writeCompareRow(
                  'base-hash',
                  t('writeGuardBaseHash'),
                  writeGuardBaseline && writeGuardBaseline.baseDraftHash
                    ? writeGuardBaseline.baseDraftHash
                    : writeGuardUnavailable,
                  'data-pe-write-compare-base-hash',
                  false,
                ),
                writeCompareRow(
                  'current-hash',
                  t('writeGuardCurrentHash'),
                  writeGuardShown && writeGuardShown.draftHash
                    ? writeGuardShown.draftHash
                    : writeGuardUnavailable,
                  'data-pe-write-compare-current-hash',
                  false,
                ),
              ),
              h(
                'div',
                { className: 'pe-writeguard-acts' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'pe-btn pe-btn-ghost pe-btn-xs',
                    ref: writeCancelRef,
                    autoFocus: true,
                    'data-pe-action': 'write-cancel',
                    onClick: cancelWriteGuard,
                  },
                  t('writeGuardCancel'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'pe-btn pe-btn-primary pe-btn-xs',
                    ref: writeConfirmRef,
                    'data-pe-action': 'write-confirm',
                    disabled: writeBusy,
                    onClick: confirmWriteGuard,
                    onKeyDown: (event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        event.stopPropagation();
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        cancelWriteGuard();
                      }
                    },
                  },
                  t('writeGuardConfirm'),
                ),
              ),
            )
          : null;

        const guardbar =
          guardKind === ''
            ? null
            : h(
                'div',
                {
                  className: 'pe-guardbar',
                  role: 'alert',
                  'aria-label': guardTitle,
                  'data-pe-guard': guardKind,
                  'aria-live': 'assertive',
                },
                h(
                  'div',
                  { className: 'pe-guardbar-copy' },
                  h('div', { className: 'pe-guardbar-title' }, guardTitle),
                  h('div', { className: 'pe-guardbar-body' }, guardBody),
                ),
                h('div', { className: 'pe-guardbar-acts' }, ...guardActions),
              );

        const drawerStyle = narrow ? undefined : { width: `${width}px`, top: `${topOffset}px` };
        const resultDetailOpen = overlay === 'history' && Boolean(resultDetail);
        const detailFoot = !apiDown && resultDetailOpen
          ? h(
              'div',
              { className: 'pe-result-detail-foot', 'data-pe-detail-foot': 'true' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'pe-btn pe-btn-primary pe-btn-sm',
                  'data-pe-action': 'result-restore',
                  onClick: () => requestRestore(resultDetail, 'result'),
                },
                t('resultRestore'),
              ),
            )
          : null;
        const bodyNodes = apiDown
          ? [
              h(
                'div',
                { className: 'pe-empty', key: 'mount-down', 'data-pe-empty': 'mount-down' },
                h('div', { className: 'pe-empty-title' }, t('apiNotReady')),
                h('div', { className: 'pe-empty-sub' }, t('apiNotReadyHint')),
                h(
                  'div',
                  { className: 'pe-empty-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pe-btn pe-btn-primary pe-btn-sm',
                      'data-pe-action': 'retry-mount',
                      disabled: mountRetrying,
                      onClick: retryMount,
                    },
                    mountRetrying ? t('retryingMount') : t('retryMount'),
                  ),
                ),
              ),
            ]
          : body;

        const drawer = h(
          'div',
          {
            className: `pe-drawer${!narrow && width < 460 ? ' is-compact' : ''}${width < 380 ? ' is-narrow' : ''}`,
            ref: drawerRef,
            role: 'complementary',
            'aria-labelledby': 'pe-drawer-title',
            'data-pe-state': viewState,
            'data-pe-tab': tab,
            'data-pe-source': source,
            onKeyDown: onDrawerKey,
            onCompositionStart: handleCompositionStart,
            onCompositionEnd: handleCompositionEnd,
            onFocus: handleDrawerFocus,
            onClick: (event) => {
              const target = event.target;
              if (!target || !target.classList || !target.classList.contains('pe-todo')) return;
              const raw = String(target.textContent || '');
              const found = activeQuestions.find((item) => questionRaws(item).includes(raw));
              if (found) {
                setReviewOpen(true);
                setFocusQuestion(found.id);
              }
            },
            style: drawerStyle,
          },
          narrow
            ? null
            : h('div', {
                className: `pe-grip${dragging ? ' is-dragging' : ''}`,
                role: 'separator',
                'aria-orientation': 'vertical',
                'aria-label': t('widthHint'),
                'aria-valuemin': MIN_W,
                'aria-valuemax': MAX_W,
                'aria-valuenow': width,
                tabIndex: 0,
                title: t('widthHint'),
                onKeyDown: onGripKey,
                onPointerDown: onGripDown,
                onPointerMove: onGripMove,
                onPointerUp: onGripUp,
                onPointerCancel: onGripUp,
                onDoubleClick: resetWidth,
              }),
          h(
            'div',
            { className: 'pe-head' },
            h('img', { className: 'pe-logo', src: LOGO_DATA_URL, alt: '', 'aria-hidden': 'true' }),
            h('span', { className: 'pe-title', id: 'pe-drawer-title' }, t('entry')),
            headStatus || dotState
              ? h(
                  'span',
                  { className: 'pe-status' },
                  h('span', { className: `pe-dot${dotState}`, 'aria-hidden': 'true' }),
                  headStatus ? h('span', null, headStatus) : null,
                )
              : null,
            h('span', { className: 'pe-spacer' }),
            h(
              'button',
              {
                type: 'button',
                className: 'pe-btn-icon',
                ref: menuBtnRef,
                'aria-haspopup': 'menu',
                'aria-expanded': menuOpen ? 'true' : 'false',
                'aria-label': t('more'),
                onClick: (event) => {
                  event.stopPropagation();
                  setMenuOpen((prev) => !prev);
                },
              },
              '⋯',
            ),
            h(
              'button',
              { type: 'button', className: 'pe-btn-icon', onClick: closePanel, 'aria-label': t('close') },
              '×',
            ),
            menuOpen
              ? h(
                  'div',
                  { className: 'pe-menu', role: 'menu', 'aria-label': t('more'), onClick: (event) => event.stopPropagation() },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pe-menu-item',
                      role: 'menuitem',
                      'aria-current': overlay === 'diag' ? 'true' : 'false',
                      onClick: () => {
                        setMenuOpen(false);
                        setOverlay('diag');
                        setEditing(null);
                        setProviderError('');
                      },
                    },
                    t('tabDiag'),
                    overlay === 'diag' ? h('span', { className: 'pe-menu-check' }, '✓') : null,
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pe-menu-item',
                      role: 'menuitem',
                      'aria-current': overlay === 'history' ? 'true' : 'false',
                      onClick: () => {
                        loadHistory();
                        loadResults();
                        setResultDetail(null);
                        setClearResultsArmed(false);
                        setMenuOpen(false);
                        setOverlay('history');
                        setEditing(null);
                        setProviderError('');
                      },
                    },
                    t('history'),
                    overlay === 'history' ? h('span', { className: 'pe-menu-check' }, '✓') : null,
                  ),
                  h('div', { className: 'pe-menu-sep', 'aria-hidden': 'true' }),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'pe-menu-item',
                      role: 'menuitem',
                      'aria-current': overlay === 'providers' ? 'true' : 'false',
                      onClick: () => {
                        loadProfiles();
                        loadResults();
                        setMenuOpen(false);
                        setOverlay('providers');
                        setEditing(null);
                        setProviderError('');
                        setClearActiveArmed(false);
                        setQuickOpen(false);
                        setQuickError('');
                      },
                    },
                    t('models'),
                    overlay === 'providers' ? h('span', { className: 'pe-menu-check' }, '✓') : null,
                  ),
                  h('div', { className: 'pe-menu-sep', 'aria-hidden': 'true' }),
                  h(
                    'div',
                    { className: 'pe-menu-meta' },
                    version ? `v${version} · ${t('pluginWord')}` : t('pluginWord'),
                  ),
                )
              : null,
          ),
          resultDetailOpen
            ? null
            : h(
                'div',
                { className: 'pe-head-row2' },
                overlay === null
                  ? h(
                      'div',
                      { className: 'pe-segmented', role: 'tablist' },
                      h(
                        'button',
                        {
                          type: 'button',
                          role: 'tab',
                          className: `pe-seg${tab === 'notice' ? ' is-on' : ''}`,
                          'aria-selected': tab === 'notice' ? 'true' : 'false',
                          onClick: () => switchTab('notice'),
                        },
                        t('tabNotice'),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          role: 'tab',
                          className: `pe-seg${tab === 'full' ? ' is-on' : ''}`,
                          'aria-selected': tab === 'full' ? 'true' : 'false',
                          onClick: () => switchTab('full'),
                        },
                        t('tabFull'),
                      ),
                    )
                  : [
                      h('button', { type: 'button', className: 'pe-back', key: 'back', onClick: backToSection }, `← ${t('back')}`),
                      h(
                        'span',
                        { className: 'pe-subview-name', key: 'name' },
                        overlay === 'diag' ? t('status') : overlay === 'history' ? t('history') : t('models'),
                      ),
                    ],
              ),
          h(
            'div',
            { className: 'pe-body', ref: bodyRef, tabIndex: 0, role: 'region', 'aria-label': t('entry'), 'data-pe-view': overlay || 'section', 'data-pe-mount': apiDown ? 'down' : 'ready', onKeyDown: onBodyKeyDown, onScroll: onBodyScroll },
            ...bodyNodes,
          ),
          detailFoot,
          errorShelf,
          writeGuardNode,
          guardbar,
          foot,
          // 常驻 live region：只播报离散状态；流式 token、计时秒数、滚动不进入
          h(
            'div',
            { className: 'pe-live', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true', 'data-pe-live': 'true' },
            liveMessage,
          ),
        );

        const toastNode = h(
          'div',
          {
            className: `pe-toast${toast ? ' is-on' : ''}${toastAction ? ' has-action' : ''}`,
            role: 'status',
            'aria-live': 'polite',
            'aria-atomic': 'true',
          },
          h('span', { className: 'pe-toast-text' }, toast),
          toastAction === 'version-undo'
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'pe-toast-action',
                  'data-pe-action': 'restore-undo',
                  onClick: undoRestore,
                },
                t('restoreUndoAction'),
              )
            : null,
        );

        // 有 react-dom 就 portal 到 body：绕开 composer 祖先的 transform 包含块。
        // 不再渲染遮罩：抽屉打开时对话区仍可阅读与复制，关闭靠 Esc / × / 状态条。
        const portalLayer = canPortal
          ? ReactDOM.createPortal(
              h(
                'div',
                { className: 'pe-overlay' },
                drawer,
                toastNode,
              ),
              document.body,
            )
          : h(
              'div',
              { className: 'pe-overlay pe-inline' },
              drawer,
              toastNode,
            );

        return h('div', { className: 'pe-root' }, h('style', null, STYLE), dock, portalLayer);
      };
    }

    return {
      inject: ['slots', 'locale'],
      __test: {
        buildRestoredRewrite,
        resolveFallbackView,
        reviewStateFor,
        reviewSummaryFor,
        applyAllDefaults: applyAllDefaultsFor,
        resolveRewriteText: resolveRewriteTextFor,
        deliveryStateOf,
        buildRewriteVersion,
        sliceGraphemes: sliceGraphemesClient,
        displaySummaryFor,
        traceRebindPlan,
        traceRebindOutcome,
        traceToggleOutcome,
        readRewriteVersions,
        writeRewriteVersions,
        normalizeRewriteVersionItems,
        sanitizeRewriteVersionItem,
        rewriteVersionLedgerKey,
        createEmptyConstraintLedger,
        cloneConstraintLedgerSafe,
        nextConstraintTurnId,
        canUseRewriteCapabilities,
        resolveOperationFollowup,
        createRewriteOperationState,
        markOperationGenerationSent,
        clearClientRewriteVersions,
        scenarioPreferenceKey,
        parseScenarioPreference,
        readProjectScenarioPreference,
        writeProjectScenarioPreference,
        clearProjectScenarioPreference,
        mergeClientCleanupReceipt,
        cleanupLayerLabel,
        normalizeRewritePayload,
        normalizeClientKeyRequirements,
        locateClientKeyQuoteRange,
        clientKeyRequirementVerified,
        clientKeyRequirementSourceKey,
        normalizeClientTaskBook,
        resolveClientTaskBookView,
        clientTaskBookTextForView,
        normalizeClientTaskBookView,
        normalizeClientMeaningfulDiff,
        resolveClientMeaningfulDiffView,
        normalizeClientMeaningfulDiffView,
        clientMeaningfulDiffClassKey,
        clientMeaningfulDiffGuardSourceKey,
        clientMeaningfulDiffCompareKey,
        resolveClientOutcome,
        normalizeClientModelSource,
        resolveModelSourceView,
        modelSourceFallbackBannerText,
        buildIncompleteDraft,
        isValidClientOutcome,
        legacyClientOutcome,
        outcomeStatusView,
        outcomeDataAttributes,
        clientContentHash,
        nextDraftVersionId,
        nextClientRequestId,
        draftVersionSeqOf,
        rewriteResponseMatches,
        makeDraftVersionAnnouncement,
        normalizeClientContentIssues,
        normalizeClientDelta,
        applyClientDeltaStaleness,
        deltaStatusView,
        normalizeClientDraftVersionId,
        normalizeClientInputSelection,
        normalizeClientInputSnapshot,
        selectClientInputDraft,
        selectClientInputVersionToken,
        selectClientInputSelectionToken,
        parseClientInputSelectionToken,
        sameClientInputSelection,
        clientInputSnapshotsEqual,
        compareClientInputToBaseline,
        createClientInputBaseline,
        buildClientUndoSnapshot,
      },
      apply(ctx) {
        ctx.effect(() => {
          const offZh = ctx.locale.register(NS, 'zh', ZH);
          const offEn = ctx.locale.register(NS, 'en', EN);
          return () => {
            offZh();
            offEn();
          };
        }, 'prompt-enhancer locale');

        const Dock = createDock(ctx);
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'prompt-enhancer-dock',
              order: 2,
              label: '提示词增强',
            },
            Dock,
          ),
        );
      },
    };
  },
});
