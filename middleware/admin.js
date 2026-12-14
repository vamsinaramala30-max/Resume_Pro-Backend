import { users } from '../lib/db.js';
import { isAdminRole } from '../utils/premium.js';
import AppError from '../shared/errors/AppError.js';

const admin = async (req, res, next) => {
  try {
    const user = req.dbUser || (req.user?.id ? await users.findById(req.user.id) : null);
    if (!user || !isAdminRole(user)) {
      return next(
        new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Admin access required',
          expose: true,
        })
      );
    }
    req.dbUser = user;
    next();
  } catch (err) {
    next(err);
  }
};

export default admin;
