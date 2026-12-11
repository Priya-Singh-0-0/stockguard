import { logger } from '../config/env';
import { ServiceUnavailableError } from '../middlewares/errorHandler';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerOptions {
  name: string;
  failureThreshold: number;
  resetTimeoutMs: number;
  halfOpenSuccessThreshold?: number;
  isFailure?: (err: unknown) => boolean;
}

export interface CircuitBreakerStats {
  name: string;
  state: CircuitState;
  failureCount: number;
  failureThreshold: number;
  resetTimeoutMs: number;
  nextAttemptAt: string | null;
}

export class CircuitBreakerOpenError extends ServiceUnavailableError {
  constructor(breakerName: string, nextAttemptAt: number) {
    super(
      `Circuit breaker "${breakerName}" is OPEN; downstream calls are temporarily bypassed`,
      'CIRCUIT_BREAKER_OPEN',
      {
        breaker: breakerName,
        state: 'OPEN',
        retryAt: new Date(nextAttemptAt).toISOString(),
      },
    );
  }
}

export class CircuitBreaker {
  private readonly name: string;
  private failureThreshold: number;
  private resetTimeoutMs: number;
  private readonly halfOpenSuccessThreshold: number;
  private readonly isFailure: (err: unknown) => boolean;

  private state: CircuitState = 'CLOSED';
  private failureCount = 0;
  private halfOpenSuccesses = 0;
  private nextAttemptAt = 0;
  private probeInFlight = false;

  constructor(options: CircuitBreakerOptions) {
    this.name = options.name;
    this.failureThreshold = options.failureThreshold;
    this.resetTimeoutMs = options.resetTimeoutMs;
    this.halfOpenSuccessThreshold = options.halfOpenSuccessThreshold ?? 1;
    this.isFailure = options.isFailure ?? (() => true);
  }

  public async execute<T>(fn: () => Promise<T>): Promise<T> {
    if (this.state === 'OPEN') {
      if (Date.now() < this.nextAttemptAt) {
        throw new CircuitBreakerOpenError(this.name, this.nextAttemptAt);
      }
      this.transitionTo('HALF_OPEN');
    }

    if (this.state === 'HALF_OPEN') {
      // Allow only a single probe in HALF_OPEN so a recovering downstream
      // is not overwhelmed by concurrent queued callers.
      if (this.probeInFlight) {
        throw new CircuitBreakerOpenError(this.name, this.nextAttemptAt);
      }
      this.probeInFlight = true;
    }

    try {
      const result = await fn();
      this.onSuccess();
      return result;
    } catch (err) {
      this.onError(err);
      throw err;
    } finally {
      if (this.state === 'HALF_OPEN') {
        this.probeInFlight = false;
      }
    }
  }

  public getStats(): CircuitBreakerStats {
    return {
      name: this.name,
      state: this.state,
      failureCount: this.failureCount,
      failureThreshold: this.failureThreshold,
      resetTimeoutMs: this.resetTimeoutMs,
      nextAttemptAt:
        this.state === 'OPEN' && this.nextAttemptAt > 0
          ? new Date(this.nextAttemptAt).toISOString()
          : null,
    };
  }

  public reset(): void {
    this.state = 'CLOSED';
    this.failureCount = 0;
    this.halfOpenSuccesses = 0;
    this.nextAttemptAt = 0;
    this.probeInFlight = false;
  }

  public configure(options: {
    failureThreshold?: number;
    resetTimeoutMs?: number;
  }): void {
    if (options.failureThreshold !== undefined) {
      this.failureThreshold = options.failureThreshold;
    }
    if (options.resetTimeoutMs !== undefined) {
      this.resetTimeoutMs = options.resetTimeoutMs;
    }
  }

  private onSuccess(): void {
    if (this.state === 'HALF_OPEN') {
      this.probeInFlight = false;
      this.halfOpenSuccesses += 1;
      if (this.halfOpenSuccesses >= this.halfOpenSuccessThreshold) {
        this.transitionTo('CLOSED');
      }
      return;
    }

    this.failureCount = 0;
  }

  private onError(err: unknown): void {
    if (this.state === 'HALF_OPEN') {
      this.probeInFlight = false;
    }

    if (!this.isFailure(err)) {
      return;
    }

    this.failureCount += 1;

    if (this.state === 'HALF_OPEN' || this.failureCount >= this.failureThreshold) {
      this.transitionTo('OPEN');
    }
  }

  private transitionTo(nextState: CircuitState): void {
    const previousState = this.state;
    this.state = nextState;

    if (nextState === 'OPEN') {
      this.nextAttemptAt = Date.now() + this.resetTimeoutMs;
      this.halfOpenSuccesses = 0;
      logger.warn(
        {
          breaker: this.name,
          previousState,
          failureCount: this.failureCount,
          nextAttemptAt: new Date(this.nextAttemptAt).toISOString(),
        },
        'Circuit breaker tripped to OPEN',
      );
    } else if (nextState === 'HALF_OPEN') {
      this.halfOpenSuccesses = 0;
      this.probeInFlight = false;
      logger.info({ breaker: this.name, previousState }, 'Circuit breaker entered HALF_OPEN');
    } else {
      this.failureCount = 0;
      this.halfOpenSuccesses = 0;
      this.nextAttemptAt = 0;
      this.probeInFlight = false;
      logger.info({ breaker: this.name, previousState }, 'Circuit breaker recovered to CLOSED');
    }
  }
}
