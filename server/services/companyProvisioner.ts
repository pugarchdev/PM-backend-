import type { Prisma, Role } from '@prisma/client';

export interface ProvisionedCompanyRoles {
  adminRole: Role;
  roles: Role[];
}

/**
 * Provisions the starter set of company-scoped roles inside an active Prisma transaction
 * whenever a new tenant company is onboarded.
 */
export async function provisionDefaultCompanyRoles(
  tx: Prisma.TransactionClient,
  companyId: number
): Promise<ProvisionedCompanyRoles> {
  const adminRole = await tx.role.create({
    data: {
      companyId,
      name: 'Company Admin',
      rank: 1,
      isSuperAdmin: false,
      isSystemRole: true,
      isExecutive: true,
      canManageUsers: true,
      bypassPermissions: true,
      autoAddToProjects: true,
      isActive: true,
    },
  });

  const projectManagerRole = await tx.role.create({
    data: {
      companyId,
      name: 'Project Manager',
      rank: 2,
      isSuperAdmin: false,
      isSystemRole: false,
      isExecutive: false,
      canManageUsers: false,
      bypassPermissions: false,
      autoAddToProjects: false,
      isActive: true,
    },
  });

  const teamMemberRole = await tx.role.create({
    data: {
      companyId,
      name: 'Team Member',
      rank: 3,
      isSuperAdmin: false,
      isSystemRole: false,
      isExecutive: false,
      canManageUsers: false,
      bypassPermissions: false,
      autoAddToProjects: false,
      isActive: true,
    },
  });

  return {
    adminRole,
    roles: [adminRole, projectManagerRole, teamMemberRole],
  };
}
