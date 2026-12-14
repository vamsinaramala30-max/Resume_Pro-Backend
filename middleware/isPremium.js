import AppError from '../shared/errors/AppError.js';
import { users } from '../lib/db.js';
import { isActivePremium } from '../utils/premium.js';

export default async function isPremium(req, res, next) {
  try {
    const userId = req.user?.id;
    if (!userId) {
      throw new AppError({
        statusCode: 401,
        code: 'UNAUTHENTICATED',
        message: 'Authentication required',
        expose: true,
      });
    }

    const user = req.dbUser || (await users.findById(userId));
    if (!user) {
      throw new AppError({
        statusCode: 401,
        code: 'UNAUTHENTICATED',
        message: 'User not found',
        expose: true,
      });
    }

    if (isActivePremium(user)) {
      req.dbUser = user;
      return next();
    }

    return next(
      new AppError({
        statusCode: 403,
        code: 'PREMIUM_REQUIRED',
        message: 'Pro subscription required for this feature.',
        expose: true,
      })
    );
  } catch (err) {
    next(err);
  }
}
