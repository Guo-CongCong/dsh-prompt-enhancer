/**
 * 通道失败的统一人类可读映射。
 *
 * 只负责「机器码 → 短标签 + 动作」，不拼接 request_id、路由数组或原始 JSON；
 * 原文由调用方放进 detail，界面默认折叠。host 与 client 的文案都从这里取，
 * 避免 providers/test 与改写降级各维护一套正则。
 */
import type { Language } from '../types.js';

export type FailurePrimary =
  | 'balance'
  | 'credential'
  | 'rate_limit'
  | 'quota'
  | 'model_not_open'
  | 'model_not_found'
  | 'not_api_endpoint'
  | 'auth'
  | 'network'
  | 'timeout'
  | 'no_config'
  | 'unknown';

/** D08：面向重试/切换决策的七类失败；与面向展示的 FailurePrimary 分开。 */
export type FailureClass =
  | 'auth'
  | 'quota'
  | 'rate_limit'
  | 'transient'
  | 'unreachable'
  | 'ambiguous'
  | 'config';

export interface RetryDisposition {
  class: FailureClass;
  /** 同候选是否允许限次退避重试（最多 3 次总尝试） */
  retrySameCandidate: boolean;
  /** 是否允许在 C04 授权范围内继续切下一模型/配置/通道 */
  allowFallbackSwitch: boolean;
  /** 同候选的最大总尝试次数 */
  maxAttempts: number;
}

export interface FailureExplanation {
  primary: FailurePrimary;
  label: string;
  action: string;
}

export interface FailureChannel {
  name: string;
  code: string;
  hint: string;
  detail?: string;
}

export interface FailureAttempt {
  model: string;
  code: string;
  hint: string;
  latencyMs?: number;
  /** 本次失败落到模型健康的哪一档；skipped 表示冷却中未发起调用 */
  health?: 'quota' | 'rate' | 'error' | 'ok';
  skipped?: boolean;
  /** 0.45：归属哪个 provider；active 与跨 provider 的尝试不能混在一起 */
  providerId?: string;
  providerName?: string;
  scope?: 'active' | 'global';
  /** 0.47：本次尝试实际使用的思考档位与超时，便于解释「切过去也超时」 */
  thinking?: 'disabled' | 'low' | 'off';
  timeoutMs?: number;
  /** 上游拒绝思考字段后去掉字段重试过一次 */
  thinkingFallback?: boolean;
}

export interface FailureReport {
  primary: FailurePrimary;
  /** D08：重试/切换分类，与 buildFailureReport 选出的主因同口径 */
  class?: FailureClass;
  channels: FailureChannel[];
  hint: string;
  /** 同一 provider 的模型池全部失败时为 true */
  poolExhausted?: boolean;
  /** 池全部失败时，最早一条冷却结束时间 */
  retryAt?: string;
  /** 按尝试顺序记录候选，不包含 prompt、key 或原始响应正文 */
  attempts?: FailureAttempt[];
}

const LABELS: Record<FailurePrimary, Record<'zh' | 'en', string>> = {
  balance: { zh: '模型余额不足', en: 'Model balance is insufficient' },
  credential: { zh: '宿主账号凭据未对插件开放', en: 'Host credentials are not exposed' },
  rate_limit: { zh: '触发限流', en: 'Rate limit reached' },
  quota: { zh: '额度上限', en: 'Quota exceeded' },
  model_not_open: { zh: '模型未开通', en: 'Model not activated' },
  model_not_found: { zh: '模型或接入点不存在', en: 'Model or endpoint not found' },
  not_api_endpoint: { zh: '这不是 API 端点', en: 'This is not an API endpoint' },
  auth: { zh: 'API key 无效', en: 'API key is invalid' },
  no_config: { zh: '未配置 API key', en: 'No API key configured' },
  timeout: { zh: '调用超时', en: 'Request timed out' },
  network: { zh: '网络连接失败', en: 'Network connection failed' },
  unknown: { zh: '调用失败', en: 'Request failed' },
};

const ACTIONS: Record<FailurePrimary, Record<'zh' | 'en', string>> = {
  balance: { zh: '充值或切换到其他配置', en: 'Top up or switch profile' },
  credential: { zh: '配置自己的 key', en: 'Add your own API key' },
  rate_limit: { zh: '稍后重试', en: 'Try again later' },
  quota: { zh: '切换模型或额度恢复后重试', en: 'Switch models or retry after quota resets' },
  model_not_open: { zh: '确认模型已开通；Ark 用户去方舟控制台', en: 'Check model activation; Ark users open it in the Ark console' },
  model_not_found: { zh: '检查模型名或接入点', en: 'Check the model name or endpoint' },
  not_api_endpoint: { zh: '检查 baseURL，通常以 /v1 结尾', en: 'Check the baseURL; it usually ends with /v1' },
  auth: { zh: '检查或更换 key', en: 'Check or replace the key' },
  no_config: { zh: '配置或启用 key', en: 'Add or activate a profile' },
  timeout: { zh: '重试或换通道', en: 'Retry or switch channel' },
  network: { zh: '检查网络后重试', en: 'Check network and retry' },
  unknown: { zh: '重试或换通道', en: 'Retry or switch channel' },
};

function bilingual(primary: FailurePrimary, language?: Language): { label: string; action: string } {
  const lang = language === 'en' ? 'en' : 'zh';
  return { label: LABELS[primary][lang], action: ACTIONS[primary][lang] };
}

/** 从错误消息里只提取机器码；原文另放 detail。 */
export function failureCode(message: string, fallback = 'UNKNOWN'): string {
  const raw = String(message || '').trim();
  if (raw.length === 0) return fallback;
  // 把官网/控制台地址当 API 端点时，404 返回的是 HTML 页面，不是 OpenAI 错误体。
  // 必须先于 HTTP_404 判断，否则会被裸状态码吃掉。
  if (/NOT_API_ENDPOINT/i.test(raw)) return 'NOT_API_ENDPOINT';
  if (/<!doctype\s+html|<html[\s>]/i.test(raw) || /content-type\s*:\s*text\/html/i.test(raw)) {
    return 'NOT_API_ENDPOINT';
  }
  // 方舟的 404 会同时带 HTTP_404 和业务码；先识别业务码，避免被 HTTP 正则吃掉。
  if (/\bModelNotOpen\b/i.test(raw)) return 'MODEL_NOT_OPEN';
  if (/\bInvalidEndpointOrModel(?:\.NotFound)?\b/i.test(raw)) return 'MODEL_NOT_FOUND';
  // OpenAI / DeepSeek 风格的模型不存在也会带 HTTP_404，同样要先认业务语义。
  if (/\bMODEL_NOT_FOUND\b|\bmodel[_\s-]?not[_\s-]?found\b|Model Not Exist|model.*does not exist|模型不存在/i.test(raw)) {
    return 'MODEL_NOT_FOUND';
  }
  // 额度上限与普通限流都是 429，必须先于 HTTP 正则识别，才能快速失败而不是退避 30s。
  if (
    /\bSetLimitExceeded\b|\bSafeExperienceMode\b|quota\s*(?:exceeded|exhausted|limit)|usage\s*limit|额度上限|用量上限|配额.*(?:上限|用尽|耗尽)/i.test(
      raw,
    )
  ) {
    return 'QUOTA_EXCEEDED';
  }
  const http = raw.match(/HTTP[_ ]?(\d{3})/i);
  if (http) return `HTTP_${http[1]}`;
  if (/\bMISSING_CREDENTIAL\b/i.test(raw)) return 'MISSING_CREDENTIAL';
  if (/\bNO_KEY\b|未配置\s*API\s*key|未配置\s*key/i.test(raw)) return 'NO_KEY';
  if (/\bNO_ACTIVE\b|未启用模型配置/i.test(raw)) return 'NO_ACTIVE';
  if (/\bREWRITE_TIMEOUT\b|调用超时|timed?\s*out|timeout|deadline exceeded/i.test(raw)) return 'TIMEOUT';
  if (/\bEMPTY_RESPONSE\b/i.test(raw)) return 'EMPTY_RESPONSE';
  if (
    /\bECONN|ENOTFOUND|EAI_AGAIN|fetch failed|network|连接失败|网络|terminated|other side closed|socket hang up|ECONNRESET|UND_ERR_|premature close/i.test(
      raw,
    )
  ) {
    return 'NETWORK';
  }
  if (/\bHTTP_429\b|rate\s*limit|too\s+many\s+requests|限流/i.test(raw)) return 'HTTP_429';
  if (/\bHTTP_401\b|\bHTTP_403\b|invalid.*(api\s*)?key|unauthorized|forbidden|鉴权|认证失败|密钥无效/i.test(raw)) {
    return 'HTTP_401';
  }
  return fallback;
}

export function explainFailure(code: string, message = '', language?: Language): FailureExplanation {
  const raw = `${String(code || '')} ${String(message || '')}`.trim();
  let primary: FailurePrimary = 'unknown';
  // 业务码比 message 里的零散词更可信：先认 NOT_API_ENDPOINT / ModelNotOpen / InvalidEndpoint，
  // 避免 404 响应体里同时出现 rate limit 时被误归为限流。
  if (
    /NOT_API_ENDPOINT|not_api_endpoint|<!doctype\s+html|<html[\s>]|content-type\s*:\s*text\/html/i.test(raw)
  ) {
    primary = 'not_api_endpoint';
  } else if (/MODEL_NOT_OPEN|ModelNotOpen|模型未开通|模型.*未.*开通|未开通.*模型/i.test(raw)) {
    primary = 'model_not_open';
  } else if (
    /MODEL_NOT_FOUND|InvalidEndpointOrModel|model[_\s-]?not[_\s-]?found|Model Not Exist|model.*does not exist|模型或接入点不存在|接入点不存在|模型不存在/i.test(
      raw,
    )
  ) {
    primary = 'model_not_found';
  } else if (/402|insufficient.*(balance|quota|credit)|balance.*(low|empty)|余额不足|额度不足|欠费/i.test(raw)) {
    primary = 'balance';
  } else if (
    /QUOTA_EXCEEDED|SetLimitExceeded|SafeExperienceMode|quota\s*(?:exceeded|exhausted|limit)|usage\s*limit|额度上限|用量上限|配额.*(?:上限|用尽|耗尽)/i.test(
      raw,
    )
  ) {
    primary = 'quota';
  } else if (/MISSING_CREDENTIAL|宿主.*凭据|凭据.*未.*开放/i.test(raw)) {
    primary = 'credential';
  } else if (/429|rate\s*limit|too\s+many\s+requests|限流|请求过于频繁/i.test(raw)) {
    primary = 'rate_limit';
  } else if (/NO_KEY|NO_ACTIVE|未配置\s*API\s*key|未配置\s*key|缺少.*(api\s*)?key/i.test(raw)) {
    primary = 'no_config';
  } else if (/401|403|unauthorized|forbidden|invalid.*(api\s*)?key|authentication|auth\s*failed|鉴权|认证失败|密钥无效/i.test(raw)) {
    primary = 'auth';
  } else if (/timeout|timed?\s*out|deadline exceeded|调用超时|超时|aborted/i.test(raw)) {
    primary = 'timeout';
  } else if (/network|ECONN|ENOTFOUND|EAI_AGAIN|fetch\s*failed|failed\s*to\s*fetch|连接失败|网络不可达|断网/i.test(raw)) {
    primary = 'network';
  }
  return { primary, ...bilingual(primary, language) };
}

/** 只重试限流、服务端 5xx、网络瞬时故障与未知错误；额度上限/余额不足重试只会白等。 */
export function isRetryableFailureCode(code: string, detail = ''): boolean {
  const primary = explainFailure(code, detail).primary;
  if (primary === 'quota' || primary === 'balance') return false;
  if (primary === 'network') return true;
  if (code === 'UNKNOWN') return true;
  return code === 'HTTP_429' || /^HTTP_5\d\d$/.test(code);
}

/**
 * D08：按机器码/错误详情给出七类失败。
 *
 * 只看协议码与错误语义，不读 key、不依赖响应正文落盘：调用方只传已经提炼的
 * failureCode + 错误详情（可能含短响应片段），落盘字段只使用这里返回的枚举。
 */
export function classifyFailure(code: string, detail = ''): FailureClass {
  const rawCode = String(code || '').trim();
  const codeUpper = rawCode.toUpperCase();
  const rawDetail = String(detail || '').trim();
  const raw = `${rawCode} ${rawDetail}`.trim();

  // config：确定性配置/请求形态问题（404、模型不存在、非 API 端点、无 key、无候选等）。
  if (
    /^(?:HTTP_404|MODEL_NOT_FOUND|MODEL_NOT_OPEN|NOT_API_ENDPOINT|NO_KEY|NO_ACTIVE|NO_MODEL|NO_CHANNEL|NO_HOST_LLM|NO_HOST_LLM_ENDPOINT|NO_PROVIDER|NO_STREAM_METHOD|MISSING_CREDENTIAL|HTTP_400|INVALID_MESSAGE|INVALID_REQUEST_FORMAT|BAD_REQUEST|UNSUPPORTED|UNSUPPORTED_PARAMETER)$/.test(
      codeUpper,
    ) ||
    /^NO_[A-Z0-9_]+$/.test(codeUpper) ||
    /\b(?:MISSING_CREDENTIAL|INVALID_MESSAGE|INVALID_REQUEST_FORMAT|BAD_REQUEST|UNSUPPORTED(?:_PARAMETER)?|NO_KEY|NO_ACTIVE)\b/i.test(
      rawDetail,
    ) ||
    /NOT_API_ENDPOINT|not_api_endpoint|<!doctype\s+html|<html[\s>]|content-type\s*:\s*text\/html/i.test(raw) ||
    /\bMODEL_NOT_FOUND\b|\bMODEL_NOT_OPEN\b|model[_\s-]?not[_\s-]?found|Model Not Exist|model.*does not exist|模型不存在|模型未开通/i.test(
      raw,
    ) ||
    /未配置\s*API\s*key|未配置\s*key|未启用模型配置|没有可尝试的候选/i.test(raw)
  ) {
    return 'config';
  }

  // auth：401/403、AUTH_401、无效 key、鉴权失败；也包括宿主账号凭据未开放。
  if (
    /\b(?:HTTP_401|AUTH_401|HTTP_403|AUTH|AUTH_FAILED|AUTHENTICATION(?:_FAILED)?|UNAUTHORIZED|FORBIDDEN|INVALID_API_KEY)\b/.test(
      codeUpper,
    ) ||
    /\b(?:HTTP_401|AUTH_401|HTTP_403)\b/i.test(rawDetail) ||
    /\bAUTH(?:_FAILED)?\b|\bAUTHENTICATION(?:_FAILED)?\b|invalid\s+(?:api\s*)?key|invalid_api_key|unauthorized|forbidden|auth\s*failed|鉴权失败|鉴权|认证失败|密钥无效|api\s*key\s*(?:无效|错误)/i.test(
      rawDetail,
    )
  ) {
    return 'auth';
  }

  // quota：额度上限/余额不足优先于 429 限流（429 也可能带额度停用文案）。
  if (
    /\b(?:QUOTA_EXCEEDED|HTTP_402|BALANCE_402|INSUFFICIENT_BALANCE|INSUFFICIENT_QUOTA|SETLIMITEXCEEDED|SAFE_EXPERIENCEMODE)\b/.test(
      codeUpper,
    ) ||
    /\b(?:QUOTA_EXCEEDED|HTTP_402|BALANCE_402|SETLIMITEXCEEDED|SAFE_EXPERIENCEMODE)\b/i.test(rawDetail) ||
    /402|insufficient.*(?:balance|quota|credit)|balance.*(?:low|empty|insufficient)|余额不足|额度不足|欠费|quota\s*(?:exceeded|exhausted|limit)|usage\s*limit|额度上限|用量上限|配额.*(?:上限|用尽|耗尽)/i.test(
      raw,
    )
  ) {
    return 'quota';
  }

  // rate_limit：普通 429 限流（非额度上限）。
  if (
    /\b(?:HTTP_429|RATE_429|RATE_LIMIT|TOO_MANY_REQUESTS)\b/.test(codeUpper) ||
    /\b(?:HTTP_429|RATE_429)\b/i.test(rawDetail) ||
    /429|rate\s*limit|too\s+many\s+requests|限流|请求过于频繁/i.test(raw)
  ) {
    return 'rate_limit';
  }

  // unreachable：明确未建立连接的 DNS/连接拒绝；与传输层抖动分开。
  if (
    /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED)\b|connect(?:ion)?\s+refused|getaddrinfo|name or service not known|temporary failure in name resolution|dns\s*(?:lookup|failure|error|failed)?|无法解析域名|DNS\s*失败/i.test(
      raw,
    )
  ) {
    return 'unreachable';
  }

  // transient：HTTP 5xx 与 NETWORK 中的传输层抖动（A-82 兼容口径：仍需同候选限次重试）。
  if (
    /^HTTP_5\d\d$/.test(codeUpper) ||
    /\b(?:SERVER_ERROR|INTERNAL_SERVER_ERROR|SERVICE_UNAVAILABLE|BAD_GATEWAY|GATEWAY_TIMEOUT|OVERLOADED)\b/i.test(
      raw,
    ) ||
    /\b(?:NETWORK|TIMEOUT|REWRITE_TIMEOUT|ECONNRESET|ECONNABORTED|EPIPE|UND_ERR_[A-Z_]+)\b|terminated|other side closed|socket hang\s*up|premature close|连接重置|网络异常|传输中断/i.test(
      raw,
    ) ||
    codeUpper === 'TIMEOUT' ||
    codeUpper === 'REWRITE_TIMEOUT'
  ) {
    return 'transient';
  }

  // ambiguous：无网络特征的 UNKNOWN、JSON/响应解析/格式错误；不得自动重试或换通道。
  return 'ambiguous';
}

/**
 * 统一的重试/切换决策：
 * - 仅 rate_limit / transient / unreachable 允许同候选最多 3 次总尝试；
 * - ambiguous 禁止自动切下一模型/provider/通道；
 * - 其余（auth/quota/config）不重试同候选，但切换仍由各通道的 C04 许可清单约束。
 */
export function retryDisposition(code: string, detail = ''): RetryDisposition {
  const failureClass = classifyFailure(code, detail);
  const codeUpper = String(code || '').trim().toUpperCase();
  const retrySameCandidate =
    (failureClass === 'rate_limit' || failureClass === 'transient' || failureClass === 'unreachable') &&
    // D07：预算/调用超时走既有 TIMEOUT 收口，不在通道层重复撞 90s。
    codeUpper !== 'TIMEOUT' &&
    codeUpper !== 'REWRITE_TIMEOUT';
  return {
    class: failureClass,
    retrySameCandidate,
    allowFallbackSwitch: failureClass !== 'ambiguous',
    maxAttempts: retrySameCandidate ? 3 : 1,
  };
}

/** 当前通道顺序里的主因：有额度上限先归额度，否则第一个非网络错误。 */
export function buildFailureReport(
  channels: FailureChannel[],
  language?: Language,
  extras?: { poolExhausted?: boolean; retryAt?: string; attempts?: FailureAttempt[] },
): FailureReport | undefined {
  const usable = channels.filter((channel) => channel.code !== 'NO_ACTIVE');
  if (usable.length === 0) {
    if (channels.length === 0) return undefined;
    const primary: FailurePrimary = 'unknown';
    const source = channels.find((channel) => channel.code === 'NO_ACTIVE') ?? channels[0];
    const sourceCode = failureCode(source.code, source.code);
    const failureClass = classifyFailure(sourceCode, source.detail ?? '');
    return {
      primary,
      class: failureClass,
      channels,
      hint: bilingual(primary, language).label,
      ...(extras?.poolExhausted ? { poolExhausted: true } : {}),
      ...(extras?.retryAt ? { retryAt: extras.retryAt } : {}),
      ...(extras?.attempts ? { attempts: extras.attempts } : {}),
    };
  }
  const firstQuota = usable.find((channel) => {
    const code = failureCode(channel.code, channel.code);
    return explainFailure(code, channel.detail ?? '', language).primary === 'quota';
  });
  const firstNonNetwork = usable.find((channel) => {
    const code = failureCode(channel.code, channel.code);
    return explainFailure(code, channel.detail ?? '', language).primary !== 'network';
  });
  const picked = firstQuota ?? firstNonNetwork ?? usable[0];
  const pickedCode = failureCode(picked.code, picked.code);
  const explanation = explainFailure(picked.code, picked.detail ?? '', language);
  return {
    primary: explanation.primary,
    class: classifyFailure(pickedCode, picked.detail ?? ''),
    channels,
    hint: explanation.label,
    ...(extras?.poolExhausted ? { poolExhausted: true } : {}),
    ...(extras?.retryAt ? { retryAt: extras.retryAt } : {}),
    ...(extras?.attempts ? { attempts: extras.attempts } : {}),
  };
}
