export interface AsturErrorOptions {
  /**
   * False when trying again cannot help: the agent process is gone, the
   * command is not supported, or an action may already have reached the app.
   * Waits and assertions stop at once on such an error instead of polling
   * until their deadline.
   */
  retryable?: boolean;
}

export class AsturError extends Error {
  readonly code: string;
  readonly details?: unknown;
  readonly retryable: boolean;

  constructor(code: string, message: string, details?: unknown, options: AsturErrorOptions = {}) {
    super(message);
    this.name = 'AsturError';
    this.code = code;
    this.details = details;
    this.retryable = options.retryable ?? true;
  }
}

export class TimeoutError extends AsturError {
  constructor(message: string, details?: unknown) {
    super('TIMEOUT', message, details);
    this.name = 'TimeoutError';
  }
}

/**
 * Whether polling again could turn this error into a result. Anything not
 * explicitly marked otherwise is treated as transient.
 */
export function isRetryableError(error: unknown): boolean {
  return !(typeof error === 'object' && error !== null && (error as { retryable?: unknown }).retryable === false);
}
