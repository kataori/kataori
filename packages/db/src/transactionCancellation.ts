/** Interruption of a managed transaction, including what the client knows about its writes. */
export class TransactionInterruptedError extends Error {
  constructor(
    readonly kind: "timeout" | "cancelled",
    readonly phase: "acquire" | "execute" | "commit",
    readonly outcome: "notStarted" | "rolledBack" | "unknown",
    cause: unknown,
  ) {
    super(`Transaction ${kind} during ${phase} (outcome: ${outcome})`, {
      cause,
    });
    this.name = "TransactionInterruptedError";
  }
}

export interface TransactionDeadlines {
  /** Maximum time to acquire the connection and receive BEGIN. */
  readonly acquireTimeoutMs?: number;
  /** Deadline from acquisition through the COMMIT acknowledgement. */
  readonly timeoutMs?: number;
}

export function transactionDeadline(
  options?: TransactionDeadlines & { signal?: AbortSignal },
) {
  const { acquireTimeoutMs, timeoutMs, signal } = options ?? {};
  if (signal !== undefined && !(signal instanceof AbortSignal))
    throw new TypeError("Invalid transaction signal");
  for (const value of [acquireTimeoutMs, timeoutMs]) {
    if (
      value !== undefined &&
      (!Number.isSafeInteger(value) || value <= 0 || value > 2147483647)
    )
      throw new RangeError(
        "Transaction timeout must be a positive 32-bit integer",
      );
  }
  if (!signal && acquireTimeoutMs === undefined && timeoutMs === undefined)
    return;
  const started = performance.now();
  const timeout = new Error("Transaction deadline exceeded");
  const controller = new AbortController();
  const combined = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  const interrupt = () => controller.abort(timeout);
  const acquireTimer =
    acquireTimeoutMs === undefined
      ? undefined
      : setTimeout(interrupt, acquireTimeoutMs);
  const totalTimer =
    timeoutMs === undefined ? undefined : setTimeout(interrupt, timeoutMs);
  return {
    signal: combined,
    acquired() {
      clearTimeout(acquireTimer);
      const elapsed = performance.now() - started;
      if (
        (acquireTimeoutMs !== undefined && elapsed >= acquireTimeoutMs) ||
        (timeoutMs !== undefined && elapsed >= timeoutMs)
      )
        interrupt();
    },
    check() {
      // A synchronous callback may return after the deadline but before the timer can fire.
      if (timeoutMs !== undefined && performance.now() - started >= timeoutMs)
        interrupt();
      combined.throwIfAborted();
    },
    error(
      phase: TransactionInterruptedError["phase"],
      outcome: TransactionInterruptedError["outcome"],
    ) {
      const cause = combined.reason;
      return new TransactionInterruptedError(
        cause === timeout ? "timeout" : "cancelled",
        phase,
        outcome,
        cause,
      );
    },
    close() {
      clearTimeout(acquireTimer);
      clearTimeout(totalTimer);
    },
  };
}

/** A reservation that arrives after cancellation still belongs to this waiter. */
export function interruptible<T>(
  work: Promise<T>,
  signal?: AbortSignal,
  releaseLate?: (value: T) => void | Promise<void>,
): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    let interrupted = false;
    const abort = () => {
      interrupted = true;
      reject(signal.reason);
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work
      .then(
        (value) => {
          signal.removeEventListener("abort", abort);
          if (!interrupted) resolve(value);
          else return releaseLate?.(value);
        },
        (error) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      )
      .catch(() =>
        process.emitWarning("Failed to release a late transaction connection"),
      );
  });
}
