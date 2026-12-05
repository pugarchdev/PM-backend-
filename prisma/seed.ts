import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { hashPassword, normalizeEmail } from '../server/auth.js';

const prisma = new PrismaClient();

async function main() {
  const rawEmail = process.env.SUPER_ADMIN_EMAIL?.trim();
  const rawPassword = process.env.SUPER_ADMIN_PASSWORD;
  const rawName = process.env.SUPER_ADMIN_NAME?.trim();

  if (!rawEmail || !rawPassword || !rawName) {
    throw new Error(
      'Missing required SuperAdmin environment variables: SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD, and SUPER_ADMIN_NAME must be set in backend/.env.'
    );
  }

  const email = normalizeEmail(rawEmail);

  // Guard against Postgres NULL uniqueness behavior: query first and create only if missing.
  let superAdminRole = await prisma.role.findFirst({
    where: {
      isSuperAdmin: true,
      companyId: null,
    },
  });

  if (!superAdminRole) {
    superAdminRole = await prisma.role.create({
      data: {
        companyId: null,
        name: 'SuperAdmin',
        rank: 0,
        isSuperAdmin: true,
        isSystemRole: true,
        isExecutive: true,
        canManageUsers: true,
        bypassPermissions: true,
        autoAddToProjects: false,
        isActive: true,
      },
    });
  }

  const passwordHash = hashPassword(rawPassword);

  const superAdminUser = await prisma.user.upsert({
    where: { email },
    create: {
      companyId: null,
      email,
      name: rawName,
      password: passwordHash,
      role: superAdminRole.name,
      roleId: superAdminRole.id,
      isSignupCompleted: true,
    },
    update: {
      companyId: null,
      name: rawName,
      password: passwordHash,
      role: superAdminRole.name,
      roleId: superAdminRole.id,
      isSignupCompleted: true,
      deletedAt: null,
      deletedById: null,
    },
  });

  console.log(
    `[Seed] SuperAdmin ready: roleId=${superAdminRole.id}, userId=${superAdminUser.id}, email=${superAdminUser.email}`
  );
}

main()
  .catch((error) => {
    console.error('[Seed] Failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
