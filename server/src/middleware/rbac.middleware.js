import { ApiError } from './error.middleware.js';
import { prisma } from '../config/database.js';

export const requireOrgRole = (allowedRoles) => {
  return async (req, _res, next) => {
    try {
      const user = req.user;
      const userId = user?.userId || user?.id;
      const orgId = (req.params.orgId || req.body.orgId || req.query.orgId);

      if (!userId) {
        return next(new ApiError(401, 'Unauthorized'));
      }

      // Anything but a text would be read by the database as a condition.
      if (typeof orgId !== 'string' || !orgId) {
        return next(new ApiError(400, 'Bad Request: Organization ID is required for RBAC evaluation'));
      }

      const membership = await prisma.teamMember.findFirst({ where: { orgId, userId, status: 'active' } });

      if (!membership) {
        return next(new ApiError(403, 'Forbidden: You are not a member of this organization'));
      }

      if (!allowedRoles.includes(membership.role)) {
        return next(
          new ApiError(
            403,
            `Forbidden: Insufficient privileges. Required roles: [${allowedRoles.join(', ')}], actual: ${membership.role}`
          )
        );
      }

      req.membership = membership;
      next();
    } catch (error) {
      next(error);
    }
  };
};
