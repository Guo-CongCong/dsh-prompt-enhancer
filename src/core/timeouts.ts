export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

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
): Promise<TimeoutResult<T>> {
  // D09：提前返回（已取消/非正预算）时仍为原 promise 挂拒绝处理，避免取消后迟到的拒绝成为 unhandledRejection。
  void promise.catch(() => undefined);
  // 外部 signal 已取消：立即结束，不进入计时器，也不把它当作普通超时。
  if (signal?.aborted) return { value: fallback(), timedOut: false, aborted: true };
  if (ms <= 0) return { value: fallback(), timedOut: true };

  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const result = await new Promise<TimeoutResult<T>>((resolve) => {
      let settled = false;
      const finish = (outcome: TimeoutResult<T>): void => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };
      timer = setTimeout(() => finish({ value: fallback(), timedOut: true }), ms);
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
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}
