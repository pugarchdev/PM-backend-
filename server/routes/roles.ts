import { Router, Response } from 'express';
import { prisma } from '../../lib/prisma.js';
import {
  AuthRequest,
  requireAuth,
  requireCanManageUsers,
  invalidateAuthCacheForCompany,
} from '../auth.js';
import { requireTenantContext } from '../middleware/tenant.js';
import { getUserHierarchyContext } from '../services/authorizationService.js';
import { canManageTargetRank, isUnrestrictedUser } from '../services/permissionService.js';

const router = Router();
router.use(requireTenantContext);

/**
 * GET /api/roles
 * Lists all configured roles ordered by hierarchy rank.
 * Supports ?assignableOnly=true to filter roles assignable by current user.
 */
router.get('/', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const roles = await prisma.role.findMany({
      where: { companyId: req.tenantId!, isSuperAdmin: false },
      orderBy: [{ rank: 'asc' }, { name: 'asc' }],
      include: {
        _count: {
          select: { users: true },
        },
      },
    });

    if (req.query.assignableOnly === 'true') {
      const isCallerUnrestricted = isUnrestrictedUser(req.user);
      const filtered = roles.filter((role) => {
        if (!role.isActive) return false;
        if (!canManageTargetRank(req.user!, role.rank)) return false;
        if (!isCallerUnrestricted && role.bypassPermissions) return false;
        return true;
      });
      return res.json(filtered);
    }

    res.json(roles);
  } catch (error: any) {
    console.error('Failed to retrieve roles:', error);
    res.status(500).json({ error: 'Failed to retrieve role hierarchy configuration' });
  }
});

/**
 * GET /api/roles/hierarchy
 * Returns the current organizational reporting hierarchy tree
 * Restricted to CEO only.
 */
router.get('/hierarchy', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    if (!isUnrestrictedUser(user) && !user.isExecutive) {
      return res.status(403).json({ error: 'Forbidden: Access to organizational hierarchy is restricted to executives.' });
    }

    const ctx = await getUserHierarchyContext(user.id);

    const roles = await prisma.role.findMany({
      where: { companyId: req.tenantId!, isSuperAdmin: false },
      orderBy: { rank: 'asc' },
    });

    const users = await prisma.user.findMany({
      where: { companyId: req.tenantId!, isSignupCompleted: true, deletedAt: null },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        roleId: true,
        managerId: true,
        department: true,
        avatarUrl: true,
        roleDefinition: {
          select: { id: true, name: true, rank: true, isExecutive: true },
        },
      },
      orderBy: [{ role: 'asc' }, { name: 'asc' }],
    });

    res.json({
      currentUserContext: {
        userId: ctx.userId,
        roleName: ctx.roleName,
        roleRank: ctx.roleRank,
        isExecutive: ctx.isExecutive,
        subordinatesCount: ctx.allSubordinateIds.length,
      },
      roles,
      users,
    });
  } catch (error: any) {
    console.error('Failed to retrieve hierarchy tree:', error);
    res.status(500).json({ error: 'Failed to retrieve hierarchy tree' });
  }
});

/**
 * POST /api/roles
 * Creates a new role in the hierarchy.
 * Restricted to executive / user managers.
 */
router.post('/', requireAuth, requireCanManageUsers, async (req: AuthRequest, res: Response) => {
  try {
    const { name, rank, isExecutive = false, canManageUsers = false, bypassPermissions = false } = req.body;

    if (!name || typeof name !== 'string' || name.trim().length < 2) {
      return res.status(400).json({ error: 'Role name is required (minimum 2 characters).' });
    }

    const parsedRank = parseInt(String(rank), 10);
    if (isNaN(parsedRank) || parsedRank < 1) {
      return res.status(400).json({ error: 'Rank must be a positive integer (e.g. 1 for Executive, 2, 3, etc.).' });
    }

    if (!canManageTargetRank(req.user!, parsedRank)) {
      return res.status(403).json({ error: 'Forbidden: Cannot create a role at or above your hierarchy rank.' });
    }

    if (!isUnrestrictedUser(req.user) && (Boolean(bypassPermissions) || Boolean(isExecutive) || Boolean(canManageUsers))) {
      return res.status(403).json({
        error: 'Forbidden: Only unrestricted administrators can grant executive, user-management, or permission-bypass privileges.',
      });
    }

    const cleanName = name.trim();

    const existing = await prisma.role.findUnique({
      where: {
        companyId_name: {
          companyId: req.tenantId!,
          name: cleanName,
        },
      },
    });

    if (existing) {
      return res.status(409).json({ error: `A role with name "${cleanName}" already exists.` });
    }

    const newRole = await prisma.role.create({
      data: {
        companyId: req.tenantId!,
        name: cleanName,
        rank: parsedRank,
        isSuperAdmin: false,
        isSystemRole: false,
        isExecutive: Boolean(isExecutive),
        canManageUsers: Boolean(canManageUsers),
        bypassPermissions: Boolean(bypassPermissions),
        isActive: true,
      },
    });

    res.status(201).json(newRole);
  } catch (error: any) {
    console.error('Failed to create role:', error);
    res.status(500).json({ error: 'Failed to create role' });
  }
});

/**
 * PATCH /api/roles/:id
 * Updates an existing role (rename, rank adjustment, toggle active).
 * Restricted to executive / user managers.
 */
router.patch('/:id', requireAuth, requireCanManageUsers, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { name, rank, isExecutive, canManageUsers, bypassPermissions, isActive } = req.body;

    const existing = await prisma.role.findFirst({
      where: { id, companyId: req.tenantId!, isSuperAdmin: false },
    });

    if (!existing) {
      return res.status(404).json({ error: 'Role not found' });
    }

    const callerUnrestricted = isUnrestrictedUser(req.user);
    if (!callerUnrestricted && (existing.bypassPermissions || existing.isExecutive)) {
      return res.status(403).json({ error: 'Forbidden: Cannot modify an executive or unrestricted role.' });
    }

    if (!canManageTargetRank(req.user!, existing.rank)) {
      return res.status(403).json({ error: 'Forbidden: Cannot modify a role at or above your hierarchy rank.' });
    }

    const updateData: any = {};

    if (name !== undefined) {
      const cleanName = String(name).trim();
      if (cleanName.length < 2) {
        return res.status(400).json({ error: 'Role name must be at least 2 characters.' });
      }
      if (cleanName !== existing.name) {
        const nameConflict = await prisma.role.findUnique({
          where: { companyId_name: { companyId: req.tenantId!, name: cleanName } },
        });
        if (nameConflict) {
          return res.status(409).json({ error: `A role with name "${cleanName}" already exists.` });
        }
        updateData.name = cleanName;
      }
    }

    if (rank !== undefined) {
      const parsedRank = parseInt(String(rank), 10);
      if (isNaN(parsedRank) || parsedRank < 1) {
        return res.status(400).json({ error: 'Rank must be a positive integer.' });
      }
      if (!canManageTargetRank(req.user!, parsedRank)) {
        return res.status(403).json({ error: 'Forbidden: Cannot set a role rank at or above your own hierarchy rank.' });
      }
      updateData.rank = parsedRank;
    }

    if (
      !callerUnrestricted &&
      ((isExecutive !== undefined && Boolean(isExecutive) !== existing.isExecutive) ||
        (canManageUsers !== undefined && Boolean(canManageUsers) !== existing.canManageUsers) ||
        (bypassPermissions !== undefined && Boolean(bypassPermissions) !== existing.bypassPermissions) ||
        Boolean(isExecutive) ||
        Boolean(canManageUsers) ||
        Boolean(bypassPermissions))
    ) {
      return res.status(403).json({
        error: 'Forbidden: Only unrestricted administrators can modify executive, user-management, or permission-bypass privileges.',
      });
    }

    if (isExecutive !== undefined) updateData.isExecutive = Boolean(isExecutive);
    if (canManageUsers !== undefined) updateData.canManageUsers = Boolean(canManageUsers);
    if (bypassPermissions !== undefined) updateData.bypassPermissions = Boolean(bypassPermissions);
    if (isActive !== undefined) updateData.isActive = Boolean(isActive);

    const updated = await prisma.role.update({
      where: { id },
      data: updateData,
    });

    // If role name changed, keep users' role string synchronized for backwards compatibility
    if (updateData.name && updateData.name !== existing.name) {
      await prisma.user.updateMany({
        where: { roleId: id, companyId: req.tenantId! },
        data: { role: updateData.name },
      });
    }

    invalidateAuthCacheForCompany(req.tenantId!);

    res.json(updated);
  } catch (error: any) {
    console.error('Failed to update role:', error);
    res.status(500).json({ error: 'Failed to update role' });
  }
});

/**
 * DELETE /api/roles/:id
 * Deactivates or removes a role.
 */
router.delete('/:id', requireAuth, requireCanManageUsers, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;

    const role = await prisma.role.findFirst({
      where: { id, companyId: req.tenantId!, isSuperAdmin: false },
      include: {
        _count: {
          select: { users: { where: { deletedAt: null } } },
        },
      },
    });

    if (!role) {
      return res.status(404).json({ error: 'Role not found' });
    }

    if (role.isSystemRole) {
      return res.status(400).json({ error: 'Cannot delete a system role.' });
    }

    if (!isUnrestrictedUser(req.user) && (role.bypassPermissions || role.isExecutive)) {
      return res.status(403).json({ error: 'Forbidden: Cannot delete an executive or unrestricted role.' });
    }

    if (!canManageTargetRank(req.user!, role.rank)) {
      return res.status(403).json({ error: 'Forbidden: Cannot delete a role at or above your hierarchy rank.' });
    }

    if (role._count.users > 0) {
      return res.status(400).json({
        error: `Cannot delete role "${role.name}" because it has ${role._count.users} active assigned user(s).`,
      });
    }

    await prisma.role.delete({ where: { id } });
    invalidateAuthCacheForCompany(req.tenantId!);
    res.json({ message: `Role "${role.name}" removed successfully.` });
  } catch (error: any) {
    console.error('Failed to delete role:', error);
    res.status(500).json({ error: 'Failed to delete role' });
  }
});

export default router;
