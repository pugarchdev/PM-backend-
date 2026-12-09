import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import {
  AuthRequest,
  hashPassword,
  invalidateAuthCacheForCompany,
  isValidEmail,
  isValidPhone,
  normalizeEmail,
  normalizePhone,
  validatePassword,
} from '../auth.js';
import { requireSuperAdmin } from '../middleware/tenant.js';
import { provisionDefaultCompanyRoles } from '../services/companyProvisioner.js';
import { ensureCompanyCanonicalPermissions } from '../services/permissionService.js';
import { removeCompanyPushSubscriptions } from '../services/pushService.js';

const router = Router();

router.use(requireSuperAdmin);

const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ALLOWED_COMPANY_STATUSES = ['ACTIVE', 'SUSPENDED'] as const;

function parsePositiveIntId(raw: unknown): number | null {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

const CreateCompanySchema = z.object({
  name: z.string().trim().min(2, 'Company name must be at least 2 characters').max(120, 'Company name max 120 characters'),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(2, 'Slug must be at least 2 characters')
    .max(80, 'Slug max 80 characters')
    .regex(SLUG_REGEX, 'Slug must contain only lowercase letters, numbers, and hyphens'),
  contactEmail: z.string().trim().optional().nullable(),
  contactPhone: z.string().trim().optional().nullable(),
  address: z.string().trim().max(500).optional().nullable(),
  maxUsers: z.number().int().min(1).nullable().optional(),
  employeeCornerEnabled: z.boolean().optional(),
  adminName: z.string().trim().min(1, 'Admin name is required').max(120),
  adminEmail: z.string().trim().min(1, 'Admin email is required'),
  adminPassword: z.string().min(1, 'Admin password is required'),
  adminPhone: z.string().trim().optional().nullable(),
});

const UpdateCompanySchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(2)
    .max(80)
    .regex(SLUG_REGEX, 'Slug must contain only lowercase letters, numbers, and hyphens')
    .optional(),
  contactEmail: z.string().trim().optional().nullable(),
  contactPhone: z.string().trim().optional().nullable(),
  address: z.string().trim().max(500).optional().nullable(),
  logoUrl: z.string().trim().max(500).optional().nullable(),
  maxUsers: z.number().int().min(1).nullable().optional(),
  status: z.enum(ALLOWED_COMPANY_STATUSES).optional(),
  employeeCornerEnabled: z.boolean().optional(),
});

const CreateCompanyAdminSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  email: z.string().trim().min(1, 'Email is required'),
  password: z.string().min(1, 'Password is required'),
  phone: z.string().trim().optional().nullable(),
});

const ADMIN_SUMMARY_SELECT = {
  id: true,
  name: true,
  email: true,
  isSignupCompleted: true,
  createdAt: true,
  roleDefinition: {
    select: {
      id: true,
      name: true,
      isSystemRole: true,
    },
  },
} as const;

// GET /api/super-admin/companies
router.get('/companies', async (req: AuthRequest, res: Response) => {
  try {
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const statusParam = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : '';
    const rawPage = Number.parseInt(String(req.query.page || '1'), 10);
    const rawLimit = Number.parseInt(String(req.query.limit || '20'), 10);

    const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, rawLimit)) : 20;
    const skip = (page - 1) * limit;

    const where: any = {};
    if (statusParam === 'ACTIVE' || statusParam === 'SUSPENDED') {
      where.status = statusParam;
    }
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { slug: { contains: search, mode: 'insensitive' } },
        { contactEmail: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [
      filteredTotal,
      companies,
      totalCompanies,
      activeCompanies,
      suspendedCompanies,
      totalUsers,
      totalProjects,
    ] = await Promise.all([
      prisma.company.count({ where }),
      prisma.company.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          _count: {
            select: {
              users: true,
              projects: true,
              roles: true,
            },
          },
        },
      }),
      prisma.company.count(),
      prisma.company.count({ where: { status: 'ACTIVE' } }),
      prisma.company.count({ where: { status: 'SUSPENDED' } }),
      prisma.user.count({ where: { companyId: { not: null }, deletedAt: null } }),
      prisma.project.count(),
    ]);

    return res.json({
      items: companies,
      total: filteredTotal,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(filteredTotal / limit)),
      summary: {
        totalCompanies,
        activeCompanies,
        suspendedCompanies,
        totalUsers,
        totalProjects,
      },
    });
  } catch (error) {
    console.error('[SuperAdmin] List companies failed:', error);
    return res.status(500).json({ error: 'Failed to load companies.' });
  }
});

// POST /api/super-admin/companies
router.post('/companies', async (req: AuthRequest, res: Response) => {
  try {
    const parsed = CreateCompanySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid company onboarding payload.',
      });
    }

    const data = parsed.data;

    if (data.contactEmail && !isValidEmail(data.contactEmail)) {
      return res.status(400).json({ error: 'Invalid company contact email format.' });
    }
    if (data.contactPhone && !isValidPhone(data.contactPhone)) {
      return res.status(400).json({ error: 'Invalid company contact phone format.' });
    }
    if (!isValidEmail(data.adminEmail)) {
      return res.status(400).json({ error: 'Invalid admin email format.' });
    }
    if (data.adminPhone && !isValidPhone(data.adminPhone)) {
      return res.status(400).json({ error: 'Invalid admin phone format.' });
    }

    const pwCheck = validatePassword(data.adminPassword);
    if (!pwCheck.isValid) {
      return res.status(400).json({
        error: pwCheck.errors[0] || 'Admin password does not meet security requirements.',
        details: pwCheck.errors,
      });
    }

    const normalizedAdminEmail = normalizeEmail(data.adminEmail);
    const normalizedAdminPhone = data.adminPhone ? normalizePhone(data.adminPhone) : null;

    const [existingSlug, existingEmail] = await Promise.all([
      prisma.company.findUnique({ where: { slug: data.slug }, select: { id: true } }),
      prisma.user.findUnique({ where: { email: normalizedAdminEmail }, select: { id: true } }),
    ]);

    if (existingSlug) {
      return res.status(409).json({ error: 'A company with this slug already exists.' });
    }
    if (existingEmail) {
      return res.status(409).json({ error: 'A user with this admin email already exists.' });
    }

    const passwordHash = hashPassword(data.adminPassword);

    const result = await prisma.$transaction(async (tx) => {
      const company = await tx.company.create({
        data: {
          name: data.name,
          slug: data.slug,
          status: 'ACTIVE',
          contactEmail: data.contactEmail ? normalizeEmail(data.contactEmail) : null,
          contactPhone: data.contactPhone ? normalizePhone(data.contactPhone) : null,
          address: data.address || null,
          maxUsers: data.maxUsers ?? null,
          employeeCornerEnabled: data.employeeCornerEnabled ?? true,
        },
      });

      const { adminRole, roles } = await provisionDefaultCompanyRoles(tx, company.id);
      await ensureCompanyCanonicalPermissions(company.id, tx);

      const admin = await tx.user.create({
        data: {
          companyId: company.id,
          name: data.adminName,
          email: normalizedAdminEmail,
          phone: normalizedAdminPhone,
          password: passwordHash,
          role: adminRole.name,
          roleId: adminRole.id,
          isSignupCompleted: true,
        },
        select: ADMIN_SUMMARY_SELECT,
      });

      return { company, rolesCount: roles.length, admin };
    });

    return res.status(201).json(result);
  } catch (error: any) {
    if (error?.code === 'P2002') {
      return res.status(409).json({ error: 'Company slug or admin email already exists.' });
    }
    console.error('[SuperAdmin] Create company failed:', error);
    return res.status(500).json({ error: 'Failed to create company.' });
  }
});

// GET /api/super-admin/companies/:companyId
router.get('/companies/:companyId', async (req: AuthRequest, res: Response) => {
  try {
    const companyId = parsePositiveIntId(req.params.companyId);
    if (companyId === null) {
      return res.status(400).json({ error: 'Invalid company ID.' });
    }

    const company = await prisma.company.findUnique({
      where: { id: companyId },
    });

    if (!company) {
      return res.status(404).json({ error: 'Company not found.' });
    }

    const [roles, totalUsers, admins, projectCount] = await Promise.all([
      prisma.role.findMany({
        where: { companyId, isSuperAdmin: false },
        orderBy: [{ rank: 'asc' }, { name: 'asc' }],
      }),
      prisma.user.count({ where: { companyId, deletedAt: null } }),
      prisma.user.findMany({
        where: {
          companyId,
          deletedAt: null,
          roleDefinition: {
            companyId,
            isSuperAdmin: false,
            canManageUsers: true,
          },
        },
        orderBy: { createdAt: 'desc' },
        select: ADMIN_SUMMARY_SELECT,
      }),
      prisma.project.count({ where: { companyId } }),
    ]);

    const counts = {
      users: totalUsers,
      projects: projectCount,
      roles: roles.length,
    };

    return res.json({
      company: {
        ...company,
        _count: counts,
      },
      _count: counts,
      roles,
      admins,
      projectCount,
    });
  } catch (error) {
    console.error('[SuperAdmin] Get company details failed:', error);
    return res.status(500).json({ error: 'Failed to load company details.' });
  }
});

// PATCH /api/super-admin/companies/:companyId
router.patch('/companies/:companyId', async (req: AuthRequest, res: Response) => {
  try {
    const companyId = parsePositiveIntId(req.params.companyId);
    if (companyId === null) {
      return res.status(400).json({ error: 'Invalid company ID.' });
    }
    const parsed = UpdateCompanySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid company update payload.',
      });
    }

    const existing = await prisma.company.findUnique({
      where: { id: companyId },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Company not found.' });
    }

    const data = parsed.data;

    if (data.contactEmail && !isValidEmail(data.contactEmail)) {
      return res.status(400).json({ error: 'Invalid contact email format.' });
    }
    if (data.contactPhone && !isValidPhone(data.contactPhone)) {
      return res.status(400).json({ error: 'Invalid contact phone format.' });
    }

    if (data.slug && data.slug !== existing.slug) {
      const slugConflict = await prisma.company.findUnique({
        where: { slug: data.slug },
        select: { id: true },
      });
      if (slugConflict) {
        return res.status(409).json({ error: 'A company with this slug already exists.' });
      }
    }

    const updatePayload: any = {};
    if (data.name !== undefined) updatePayload.name = data.name;
    if (data.slug !== undefined) updatePayload.slug = data.slug;
    if (data.contactEmail !== undefined) {
      updatePayload.contactEmail = data.contactEmail ? normalizeEmail(data.contactEmail) : null;
    }
    if (data.contactPhone !== undefined) {
      updatePayload.contactPhone = data.contactPhone ? normalizePhone(data.contactPhone) : null;
    }
    if (data.address !== undefined) updatePayload.address = data.address || null;
    if (data.logoUrl !== undefined) updatePayload.logoUrl = data.logoUrl || null;
    if (data.maxUsers !== undefined) updatePayload.maxUsers = data.maxUsers;
    if (data.status !== undefined) updatePayload.status = data.status;
    if (data.employeeCornerEnabled !== undefined) {
      updatePayload.employeeCornerEnabled = data.employeeCornerEnabled;
    }

    const updated = await prisma.company.update({
      where: { id: companyId },
      data: updatePayload,
    });

    if (data.status === 'SUSPENDED' && existing.status !== 'SUSPENDED') {
      await removeCompanyPushSubscriptions(companyId);
    }

    if (
      (data.status !== undefined && data.status !== existing.status) ||
      data.employeeCornerEnabled !== undefined
    ) {
      invalidateAuthCacheForCompany(companyId);
    }

    return res.json({ company: updated });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      return res.status(409).json({ error: 'A company with this slug already exists.' });
    }
    console.error('[SuperAdmin] Update company failed:', error);
    return res.status(500).json({ error: 'Failed to update company.' });
  }
});

// POST /api/super-admin/companies/:companyId/admins
router.post('/companies/:companyId/admins', async (req: AuthRequest, res: Response) => {
  try {
    const companyId = parsePositiveIntId(req.params.companyId);
    if (companyId === null) {
      return res.status(400).json({ error: 'Invalid company ID.' });
    }
    const parsed = CreateCompanyAdminSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid admin payload.',
      });
    }

    const company = await prisma.company.findUnique({
      where: { id: companyId },
      select: { id: true },
    });
    if (!company) {
      return res.status(404).json({ error: 'Company not found.' });
    }

    const adminRole = await prisma.role.findFirst({
      where: {
        companyId,
        isSuperAdmin: false,
        canManageUsers: true,
        isActive: true,
      },
      orderBy: { rank: 'asc' },
    });

    if (!adminRole) {
      return res.status(400).json({
        error: 'No active Company Admin role found for this company.',
      });
    }

    const data = parsed.data;
    if (!isValidEmail(data.email)) {
      return res.status(400).json({ error: 'Invalid email format.' });
    }
    if (data.phone && !isValidPhone(data.phone)) {
      return res.status(400).json({ error: 'Invalid phone format.' });
    }

    const pwCheck = validatePassword(data.password);
    if (!pwCheck.isValid) {
      return res.status(400).json({
        error: pwCheck.errors[0] || 'Password does not meet security requirements.',
        details: pwCheck.errors,
      });
    }

    const normalizedEmail = normalizeEmail(data.email);
    const normalizedPhone = data.phone ? normalizePhone(data.phone) : null;

    const existingEmail = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true },
    });
    if (existingEmail) {
      return res.status(409).json({ error: 'A user with this email already exists.' });
    }

    if (normalizedPhone) {
      const existingPhone = await prisma.user.findUnique({
        where: {
          companyId_phone: {
            companyId,
            phone: normalizedPhone,
          },
        },
        select: { id: true },
      });
      if (existingPhone) {
        return res.status(409).json({
          error: 'A user with this phone number already exists in this company.',
        });
      }
    }

    const admin = await prisma.user.create({
      data: {
        companyId,
        name: data.name,
        email: normalizedEmail,
        phone: normalizedPhone,
        password: hashPassword(data.password),
        role: adminRole.name,
        roleId: adminRole.id,
        isSignupCompleted: true,
      },
      select: ADMIN_SUMMARY_SELECT,
    });

    return res.status(201).json({ admin });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      return res.status(409).json({ error: 'A user with this email or phone already exists.' });
    }
    console.error('[SuperAdmin] Create company admin failed:', error);
    return res.status(500).json({ error: 'Failed to create company admin.' });
  }
});

export default router;
