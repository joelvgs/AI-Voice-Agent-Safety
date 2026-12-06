export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly transient: boolean;

  constructor(
    message: string,
    code: string,
    statusCode = 400,
    transient = false
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
    this.transient = transient;
  }
}

export class ValidationError extends AppError {
  constructor(message: string) {
    super(message, 'VALIDATION_ERROR', 400, false);
    this.name = 'ValidationError';
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required') {
    super(message, 'UNAUTHORIZED', 401, false);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Insufficient permissions for this action') {
    super(message, 'FORBIDDEN', 403, false);
    this.name = 'ForbiddenError';
  }
}

export class NotFoundError extends AppError {
  constructor(message: string) {
    super(message, 'NOT_FOUND', 404, false);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super(message, 'CONFLICT', 409, false);
    this.name = 'ConflictError';
  }
}

export class QueueSaturatedError extends AppError {
  constructor(message = 'Evaluation queue capacity saturated; apply backpressure') {
    super(message, 'QUEUE_SATURATED', 429, true);
    this.name = 'QueueSaturatedError';
  }
}

export class InvariantViolationError extends AppError {
  constructor(message: string) {
    super(message, 'INVARIANT_VIOLATION', 500, false);
    this.name = 'InvariantViolationError';
  }
}

export class TransientProcessingError extends AppError {
  constructor(message: string) {
    super(message, 'TRANSIENT_PROCESSING_ERROR', 503, true);
    this.name = 'TransientProcessingError';
  }
}
