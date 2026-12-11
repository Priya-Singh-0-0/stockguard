import { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { env, logger } from '../config/env';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;
  public readonly isOperational: boolean;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

export class BadRequestError extends AppError {
  constructor(message: string, code = 'BAD_REQUEST', details?: unknown) {
    super(400, code, message, details);
  }
}

export class PaymentDeclinedError extends AppError {
  constructor(message: string, details?: unknown) {
    super(402, 'PAYMENT_DECLINED', message, details);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string, code = 'NOT_FOUND', details?: unknown) {
    super(404, code, message, details);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, code = 'CONFLICT', details?: unknown) {
    super(409, code, message, details);
  }
}

export class InsufficientStockError extends AppError {
  constructor(message: string, details?: unknown) {
    super(409, 'INSUFFICIENT_STOCK', message, details);
  }
}

export class UnprocessableEntityError extends AppError {
  constructor(message: string, code = 'UNPROCESSABLE_ENTITY', details?: unknown) {
    super(422, code, message, details);
  }
}

export class TooManyRequestsError extends AppError {
  public readonly retryAfterSec: number;

  constructor(message: string, retryAfterSec: number, details?: unknown) {
    super(429, 'RATE_LIMIT_EXCEEDED', message, details);
    this.retryAfterSec = retryAfterSec;
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message: string, code = 'SERVICE_UNAVAILABLE', details?: unknown) {
    super(503, code, message, details);
  }
}

interface PgError extends Error {
  code?: string;
  constraint?: string;
  detail?: string;
}

function isPgError(err: unknown): err is PgError {
  return typeof err === 'object' && err !== null && 'code' in err;
}

export function notFoundHandler(req: Request, _res: Response, next: NextFunction): void {
  next(new NotFoundError(`Route ${req.method} ${req.originalUrl} not found`, 'ROUTE_NOT_FOUND'));
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const requestId = req.headers['x-request-id'];

  if (err instanceof ZodError) {
    logger.warn({ requestId, path: req.originalUrl, issues: err.issues }, 'Validation failed');
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details: err.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
        requestId,
      },
    });
    return;
  }

  if (err instanceof TooManyRequestsError) {
    res.setHeader('Retry-After', String(err.retryAfterSec));
  }

  if (err instanceof AppError) {
    const logMethod = err.statusCode >= 500 ? 'error' : 'warn';
    logger[logMethod](
      {
        requestId,
        statusCode: err.statusCode,
        code: err.code,
        path: req.originalUrl,
        details: err.details,
      },
      err.message,
    );

    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
        requestId,
      },
    });
    return;
  }

  if (isPgError(err)) {
    if (err.code === '23505') {
      logger.warn({ requestId, constraint: err.constraint }, 'PostgreSQL unique violation');
      res.status(409).json({
        error: {
          code: 'DUPLICATE_RESOURCE',
          message: 'A resource with the same unique identifier already exists',
          requestId,
        },
      });
      return;
    }
    if (err.code === '23514') {
      logger.warn({ requestId, constraint: err.constraint }, 'PostgreSQL check constraint violation');
      res.status(409).json({
        error: {
          code: 'CONSTRAINT_VIOLATION',
          message: 'Operation violates inventory or order state constraints',
          requestId,
        },
      });
      return;
    }
    if (err.code === '22P02') {
      res.status(400).json({
        error: {
          code: 'INVALID_IDENTIFIER',
          message: 'Malformed identifier format',
          requestId,
        },
      });
      return;
    }
    if (err.code === '40P01') {
      logger.warn({ requestId }, 'PostgreSQL deadlock detected');
      res.status(409).json({
        error: {
          code: 'TRANSACTION_CONFLICT',
          message: 'Concurrent transaction conflict, please retry',
          requestId,
        },
      });
      return;
    }
  }

  logger.error({ err, requestId, path: req.originalUrl }, 'Unhandled internal error');
  res.status(500).json({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message:
        env.NODE_ENV === 'production'
          ? 'An unexpected internal error occurred'
          : err instanceof Error
            ? err.message
            : 'Unknown error',
      requestId,
    },
  });
}
