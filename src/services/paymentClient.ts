import { randomUUID } from 'node:crypto';
import { env } from '../config/env';
import {
  PaymentDeclinedError,
  ServiceUnavailableError,
} from '../middlewares/errorHandler';
import { CircuitBreaker, CircuitBreakerStats } from './circuitBreaker';

export interface PaymentChargeRequest {
  orderId: string;
  customerId: string;
  amountCents: number;
}

export interface PaymentChargeResult {
  paymentReference: string;
  provider: string;
}

export type PaymentTransport = (
  request: PaymentChargeRequest,
  signal: AbortSignal,
) => Promise<PaymentChargeResult>;

let timeoutMs = env.PAYMENT_TIMEOUT_MS;
let customTransport: PaymentTransport | null = null;

const paymentBreaker = new CircuitBreaker({
  name: 'payment-gateway',
  failureThreshold: env.CIRCUIT_BREAKER_FAILURE_THRESHOLD,
  resetTimeoutMs: env.CIRCUIT_BREAKER_RESET_TIMEOUT_MS,
  halfOpenSuccessThreshold: 1,
  // Business declines (card rejected / insufficient funds) are valid gateway responses
  // and must not trip the infrastructure circuit breaker.
  isFailure: (err) => !(err instanceof PaymentDeclinedError),
});

async function defaultHttpTransport(
  request: PaymentChargeRequest,
  signal: AbortSignal,
): Promise<PaymentChargeResult> {
  if (!env.PAYMENT_GATEWAY_URL) {
    return {
      paymentReference: `pay_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      provider: 'stockguard-local-simulator',
    };
  }

  let response: globalThis.Response;
  try {
    response = await fetch(`${env.PAYMENT_GATEWAY_URL}/charges`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      signal,
    });
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === 'AbortError';
    throw new ServiceUnavailableError(
      isTimeout
        ? `Payment gateway timed out after ${timeoutMs}ms`
        : 'Payment gateway network request failed',
      isTimeout ? 'PAYMENT_GATEWAY_TIMEOUT' : 'PAYMENT_GATEWAY_UNREACHABLE',
    );
  }

  if (response.status === 402) {
    const payload = (await response.json().catch(() => ({}))) as { reason?: string };
    throw new PaymentDeclinedError(payload.reason ?? 'Payment declined by issuing bank', {
      orderId: request.orderId,
    });
  }

  if (!response.ok) {
    throw new ServiceUnavailableError(
      `Payment gateway responded with HTTP ${response.status}`,
      'PAYMENT_GATEWAY_ERROR',
      { status: response.status },
    );
  }

  const data = (await response.json()) as {
    paymentReference?: string;
    provider?: string;
  };
  return {
    paymentReference: data.paymentReference ?? `pay_${randomUUID().slice(0, 12)}`,
    provider: data.provider ?? 'http-gateway',
  };
}

export const paymentClient = {
  async charge(request: PaymentChargeRequest): Promise<PaymentChargeResult> {
    return paymentBreaker.execute(async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const transport = customTransport ?? defaultHttpTransport;
        return await transport(request, controller.signal);
      } finally {
        clearTimeout(timer);
      }
    });
  },

  getCircuitStats(): CircuitBreakerStats {
    return paymentBreaker.getStats();
  },

  resetCircuit(): void {
    paymentBreaker.reset();
  },

  setTransport(transport: PaymentTransport | null): void {
    customTransport = transport;
  },

  configure(options: {
    timeoutMs?: number;
    failureThreshold?: number;
    resetTimeoutMs?: number;
  }): void {
    if (options.timeoutMs !== undefined) {
      timeoutMs = options.timeoutMs;
    }
    paymentBreaker.configure({
      failureThreshold: options.failureThreshold,
      resetTimeoutMs: options.resetTimeoutMs,
    });
  },
};
