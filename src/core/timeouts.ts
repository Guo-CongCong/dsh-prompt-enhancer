export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** 硬超时：超时返回兜底值，绝不让提交路径无限等待（§6.1 I3） */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  fallback: () => T,
): Promise<{ value: T; timedOut: boolean }> {
  if (ms <= 0) return { value: fallback(), timedOut: true };
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<{ value: T; timedOut: boolean }>((resolve) => {
      timer = setTimeout(() => resolve({ value: fallback(), timedOut: true }), ms);
    });
    const result = promise.then(
      (value): { value: T; timedOut: boolean } => ({ value, timedOut: false }),
      (): { value: T; timedOut: boolean } => ({ value: fallback(), timedOut: true }),
    );
    return await Promise.race([result, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
