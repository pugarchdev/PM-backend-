import type { NextFunction, Response } from 'express';
import type { AuthRequest } from '../auth.js';

declare global {
  namespace Express {
    interface Request {
      tenantId?: number;
    }
  }
}

/**
 * Restricts access strictly to the global platform SuperAdmin (companyId === null).
 */
export function requireSuperAdmin(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Unauthorized: Authentication required.' });
  }
  if (req.user.isSuperAdmin !== true || req.user.companyId !== null) {
    return res.status(403).json({ error: 'Forbidden: SuperAdmin access required.' });
  }
  return next();
}

/**
 * Enforces an active tenant company context for all company-scoped routes.
 * Populates req.tenantId from the verified session user's companyId.
 */
export function requireTenantContext(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Unauthorized: Authentication required.' });
  }
  if (req.user.isSuperAdmin) {
    return res.status(403).json({
      error: 'Forbidden: SuperAdmin accounts cannot access tenant-scoped endpoints directly.',
    });
  }
  if (
    typeof req.user.companyId !== 'number' ||
    !Number.isInteger(req.user.companyId) ||
    req.user.companyId <= 0 ||
    !req.user.company
  ) {
    return res.status(403).json({ error: 'Account is not linked to an active company.' });
  }
  if (req.user.company.status !== 'ACTIVE') {
    return res.status(403).json({
      error: 'Your company account is suspended. Contact platform support.',
    });
  }

  req.tenantId = req.user.companyId;
  return next();
}

/**
 * Enforces that the Employee Corner module is enabled for the tenant company.
 * Must run after requireTenantContext.
 */
export function requireEmployeeCornerEnabled(req: AuthRequest, res: Response, next: NextFunction) {
  if (req.user?.company?.employeeCornerEnabled !== true) {
    return res.status(403).json({
      error: 'Employee Corner is not enabled for your company.',
      code: 'FEATURE_DISABLED',
    });
  }
  return next();
}
