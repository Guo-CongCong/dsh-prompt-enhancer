export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** D07：可注入定时器；返回句柄只暴露 cancel，避免测试/调用方直接碰真实 timer。 */
export type Schedule = (fn: () => void, ms: number) => { cancel(): void };

export const realSchedule: Schedule = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  return { cancel: () => clearTimeout(timer) };
};

/** D07：返回预留硬上限；注入只能调小不能放大。 */
export const DEFAULT_RETURN_RESERVE_MS = 500;
/** D07：任何用户动作至少保留的最小执行窗口；预算小于它时有效预留自适应为 0。 */
export const MIN_ACTION_WINDOW_MS = 1000;

/**
 * D07：有效返回预留 = min(配置值, 500ms 硬上限, max(0, 总预算 - 1000ms 最小动作窗口))。
 * 150ms 极小预算 → 0；5s/10s/180s → 500；注入 5000 → 500；注入 0 → 0。
 */
export function effectiveReturnReserveMs(configuredReserveMs: number | undefined, totalBudgetMs: number): number {
  const configured = Math.max(0, configuredReserveMs ?? DEFAULT_RETURN_RESERVE_MS);
  return Math.min(configured, DEFAULT_RETURN_RESERVE_MS, Math.max(0, totalBudgetMs - MIN_ACTION_WINDOW_MS));
}

/** D07：所有模型/候选/候补/直连/压缩/重试/退避/排队共享的统一剩余时间。 */
export function remainingModelMs(deadline: number, effectiveReserveMs: number, now: number): number {
  return deadline - effectiveReserveMs - now;
}

export interface TimeoutResult<T> {
  value: T;
  timedOut: boolean;
  /** D09：仅当外部 signal 取消等待时为 true；缺省行为不变，不把取消伪装成超时 */
  aborted?: boolean;
}

/** 硬超时：超时返回兜底值，绝不让提交路径无限等待（§6.1 I3） */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  fallback: () => T,
  signal?: AbortSignal,
  schedule: Schedule = realSchedule,
): Promise<TimeoutResult<T>> {
  // D09：提前返回（已取消/非正预算）时仍为原 promise 挂拒绝处理，避免取消后迟到的拒绝成为 unhandledRejection。
  void promise.catch(() => undefined);
  // 外部 signal 已取消：立即结束，不进入计时器，也不把它当作普通超时。
  if (signal?.aborted) return { value: fallback(), timedOut: false, aborted: true };
  if (ms <= 0) return { value: fallback(), timedOut: true };

  let timer: { cancel(): void } | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const result = await new Promise<TimeoutResult<T>>((resolve) => {
      let settled = false;
      const finish = (outcome: TimeoutResult<T>): void => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };
      timer = schedule(() => finish({ value: fallback(), timedOut: true }), ms);
      if (signal) {
        onAbort = () => finish({ value: fallback(), timedOut: false, aborted: true });
        signal.addEventListener('abort', onAbort, { once: true });
      }
      promise.then(
        (value) => finish({ value, timedOut: false }),
        () => finish({ value: fallback(), timedOut: true }),
      );
    });
    return result;
  } finally {
    timer?.cancel();
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}
