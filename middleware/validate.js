import { ZodError } from 'zod';
import AppError from '../shared/errors/AppError.js';

export function validateBody(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      const err = result.error;
      return next(
        new AppError({
          statusCode: 422,
          code: 'VALIDATION_ERROR',
          message: err instanceof ZodError && err.issues?.[0]?.message ? err.issues[0].message : 'Invalid request payload',
          expose: true,
          details: err instanceof ZodError ? err.flatten() : undefined,
        })
      );
    }
    req.body = result.data;
    next();
  };
}

export function validateParams(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.params);
    if (!result.success) {
      return next(
        new AppError({
          statusCode: 400,
          code: 'INVALID_PARAMS',
          message: 'Invalid URL parameters',
          expose: true,
          details: result.error instanceof ZodError ? result.error.flatten() : undefined,
        })
      );
    }
    req.params = result.data;
    next();
  };
}
