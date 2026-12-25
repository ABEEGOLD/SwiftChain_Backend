export type RpcTimeoutKind = 'call_timeout' | 'cycle_budget_exhausted';

export class RpcTimeoutError extends Error {
  readonly retryable = true;

  constructor(
    message: string,
    readonly kind: RpcTimeoutKind,
    readonly operation: string,
  ) {
    super(message);
    this.name = 'RpcTimeoutError';
  }
}

export class RpcCycleBudget {
  private readonly startedAt: number;

  constructor(
    private readonly cycleBudgetMs: number,
    private readonly perCallTimeoutMs: number,
    private readonly clock: () => number = Date.now,
  ) {
    this.startedAt = clock();
  }

  get remainingMs(): number {
    return Math.max(0, this.cycleBudgetMs - (this.clock() - this.startedAt));
  }

  async run<T>(operation: string, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const remaining = this.remainingMs;
    if (remaining <= 0) {
      throw new RpcTimeoutError(
        `RPC cycle budget exhausted before ${operation}.`,
        'cycle_budget_exhausted',
        operation,
      );
    }

    const timeoutMs = Math.min(remaining, this.perCallTimeoutMs);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        const kind: RpcTimeoutKind = this.remainingMs <= 0 ? 'cycle_budget_exhausted' : 'call_timeout';
        reject(new RpcTimeoutError(`RPC ${operation} exceeded ${timeoutMs}ms.`, kind, operation));
      }, timeoutMs);
    });

    try {
      return await Promise.race([call(controller.signal), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
