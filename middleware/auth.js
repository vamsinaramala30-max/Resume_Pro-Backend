import jwt from 'jsonwebtoken';
import AppError from '../shared/errors/AppError.js';
import { users } from '../lib/db.js';
import { isAccountActive, normalizeRole } from '../utils/premium.js';

function getSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new AppError({
      statusCode: 500,
      code: 'CONFIG_ERROR',
      message: 'JWT_SECRET is not configured',
    });
  }
  return secret;
}

/**
 * Create an Express authentication middleware that verifies access JWTs,
 * ensures the user exists and is active, and attaches fresh role/user context.
 */
export function createAuthMiddleware({ findUserById = (id) => users.findById(id) } = {}) {
  return async function authMiddleware(req, res, next) {
    try {
      const authHeader = req.headers.authorization;
      const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      if (!token) {
        throw new AppError({
          statusCode: 401,
          code: 'NO_TOKEN',
          message: 'Authentication required',
          expose: true,
        });
      }

      const decoded = jwt.verify(token, getSecret());
      if (decoded?.type === 'refresh') {
        throw new AppError({
          statusCode: 401,
          code: 'INVALID_TOKEN',
          message: 'Invalid access token',
          expose: true,
        });
      }

      const userId = decoded?.userId || decoded?.id;
      if (!userId) {
        throw new AppError({
          statusCode: 401,
          code: 'INVALID_TOKEN',
          message: 'Invalid token payload',
          expose: true,
        });
      }

      const user = await findUserById(userId);
      if (!user) {
        throw new AppError({
          statusCode: 401,
          code: 'USER_NOT_FOUND',
          message: 'User not found',
          expose: true,
        });
      }

      if (!isAccountActive(user)) {
        throw new AppError({
          statusCode: 403,
          code: 'ACCOUNT_SUSPENDED',
          message: 'Your account is suspended or inactive. Contact support for assistance.',
          expose: true,
        });
      }

      req.dbUser = user;
      req.user = {
        id: user.id,
        email: user.email,
        role: normalizeRole(user.role),
      };
      next();
    } catch (err) {
      if (err.name === 'TokenExpiredError') {
        return next(
          new AppError({
            statusCode: 401,
            code: 'TOKEN_EXPIRED',
            message: 'Session expired. Please refresh or login again.',
            expose: true,
          })
        );
      }
      return next(
        err.statusCode
          ? err
          : new AppError({
              statusCode: 401,
              code: 'INVALID_TOKEN',
              message: 'Invalid or expired token',
              expose: true,
            })
      );
    }
  };
}

export default createAuthMiddleware();
