import path from 'path';
import { Router, Response, NextFunction } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest, requireAuth } from '../auth.js';
import { canManageTargetRank, isUnrestrictedUser } from '../services/permissionService.js';
import {
  fetchExternalEmployeeProfile,
} from '../services/externalHrAdapter.js';
import { generateExperienceLetterPdf, PdfEmbeddedImage } from '../utils/experienceLetterPdf.js';
import { uploadToS3, getFromS3, deleteFromS3 } from '../services/s3Service.js';
import { fileUploadLimiter } from '../utils/rateLimiters.js';
import { requireTenantContext } from '../middleware/tenant.js';

const router = Router();
router.use(requireTenantContext);

const MAX_EXPERIENCE_PDF_BYTES = Math.floor(4.5 * 1024 * 1024);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_EXPERIENCE_PDF_BYTES,
  },
});

const ALLOWED_STATUSES = ['NOT_ELIGIBLE', 'PROCESSING', 'AVAILABLE'] as const;
const ALLOWED_SOURCE_TYPES = ['GENERATED', 'UPLOADED'] as const;

const ExperienceLetterUpsertSchema = z
  .object({
    employeeName: z.string().trim().min(1, 'Employee name is required').max(120, 'Employee name max 120 characters'),
    employeeId: z.string().trim().min(1, 'Employee ID is required').max(60, 'Employee ID max 60 characters'),
    designation: z.string().trim().min(1, 'Designation is required').max(120, 'Designation max 120 characters'),
    department: z.string().trim().min(1, 'Department is required').max(120, 'Department max 120 characters'),
    dateOfJoining: z.string().min(1, 'Date of joining is required'),
    lastWorkingDate: z.string().nullable().optional(),
    letterIssueDate: z.string().nullable().optional(),
    status: z.enum(ALLOWED_STATUSES),
    sourceType: z.enum(ALLOWED_SOURCE_TYPES),
    remarks: z.string().trim().max(1000, 'Remarks max 1000 characters').nullable().optional(),
  })
  .superRefine((data, ctx) => {
    const doj = new Date(data.dateOfJoining);
    if (Number.isNaN(doj.getTime())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid date of joining',
        path: ['dateOfJoining'],
      });
    }

    if (data.lastWorkingDate) {
      const lwd = new Date(data.lastWorkingDate);
      if (Number.isNaN(lwd.getTime())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Invalid last working date',
          path: ['lastWorkingDate'],
        });
      } else if (!Number.isNaN(doj.getTime()) && lwd.getTime() < doj.getTime()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Last working date cannot be earlier than date of joining',
          path: ['lastWorkingDate'],
        });
      }
    }

    if (data.letterIssueDate) {
      const issue = new Date(data.letterIssueDate);
      if (Number.isNaN(issue.getTime())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Invalid letter issue date',
          path: ['letterIssueDate'],
        });
      }
    }
  });

function sanitizePdfFileName(rawName: string | null | undefined, fallback = 'document.pdf'): string {
  const base = path.basename(String(rawName || fallback)).trim() || fallback;
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned.toLowerCase().endsWith('.pdf') ? cleaned : `${cleaned}.pdf`;
}

function isPdfBuffer(buffer: Buffer | undefined): boolean {
  if (!buffer || buffer.length < 5) return false;
  return (
    buffer[0] === 0x25 && // %
    buffer[1] === 0x50 && // P
    buffer[2] === 0x44 && // D
    buffer[3] === 0x46 && // F
    buffer[4] === 0x2d // -
  );
}

const SIGNATURE_CONFIG_KEY = 'EXP_LETTER_SIGNATURE_KEY';
const STAMP_CONFIG_KEY = 'EXP_LETTER_STAMP_KEY';

function detectImageMime(buffer: Buffer | undefined): 'image/png' | 'image/jpeg' | null {
  if (!buffer || buffer.length < 4) return null;
  // PNG: 89 50 4E 47
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

async function loadEmbeddedLetterAssets(companyId: number): Promise<{
  signatureImage: PdfEmbeddedImage | null;
  stampImage: PdfEmbeddedImage | null;
}> {
  try {
    const configs = await prisma.configuration.findMany({
      where: { companyId, key: { in: [SIGNATURE_CONFIG_KEY, STAMP_CONFIG_KEY] } },
    });
    const sigKey = configs.find((c) => c.key === SIGNATURE_CONFIG_KEY)?.name;
    const stampKey = configs.find((c) => c.key === STAMP_CONFIG_KEY)?.name;

    const loadOne = async (key?: string): Promise<PdfEmbeddedImage | null> => {
      if (!key) return null;
      try {
        const stored = await getFromS3(key);
        const mimeType = detectImageMime(stored.buffer);
        if (!mimeType) return null;
        return { buffer: stored.buffer, mimeType };
      } catch {
        return null;
      }
    };

    const [signatureImage, stampImage] = await Promise.all([loadOne(sigKey), loadOne(stampKey)]);
    return { signatureImage, stampImage };
  } catch {
    return { signatureImage: null, stampImage: null };
  }
}

function streamPdfResponse(res: Response, buffer: Buffer, fileName: string, inline: boolean) {
  const safeName = sanitizePdfFileName(fileName);
  const dispositionType = inline ? 'inline' : 'attachment';
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Disposition', `${dispositionType}; filename="${safeName}"`);
  return res.send(buffer);
}

function sanitizeExperienceLetterRecord(record: any) {
  if (!record) return null;
  const { fileKey, ...rest } = record;
  return {
    ...rest,
    hasUploadedFile: Boolean(fileKey),
  };
}

function requireEmployeeCornerAdmin(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Unauthorized: Authentication required.' });
  }
  if (!isUnrestrictedUser(req.user) && !req.user.canManageUsers) {
    return res.status(403).json({
      error: 'Forbidden: You do not have permission to manage employee experience letters.',
    });
  }
  return next();
}

async function resolveManagedTargetUser(req: AuthRequest, res: Response, targetUserId: string) {
  const targetUser = await prisma.user.findFirst({
    where: { id: targetUserId, companyId: req.tenantId! },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      deletedAt: true,
      roleDefinition: {
        select: {
          rank: true,
          bypassPermissions: true,
        },
      },
    },
  });

  if (!targetUser || targetUser.deletedAt !== null) {
    res.status(404).json({ error: 'Target user not found.' });
    return null;
  }

  const targetRank = targetUser.roleDefinition?.rank ?? 3;
  const actorUnrestricted = isUnrestrictedUser(req.user);

  if (
    !actorUnrestricted &&
    (!canManageTargetRank(req.user!, targetRank) || targetUser.roleDefinition?.bypassPermissions)
  ) {
    res.status(403).json({
      error: 'Forbidden: Insufficient hierarchy privileges to manage this employee.',
    });
    return null;
  }

  return targetUser;
}

// ============================================================================
// A. EMPLOYEE SELF-SERVICE ROUTES (STRICTLY SCOPED TO req.user!.id)
// ============================================================================

router.get('/profile', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const profile = await fetchExternalEmployeeProfile(req.user!);
    return res.json(profile);
  } catch (error) {
    console.error('[EmployeeCorner] Failed to fetch profile:', error);
    return res.status(500).json({ error: 'Failed to load employee profile.' });
  }
});

router.get('/experience-letter', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const record = await prisma.experienceLetter.findFirst({
      where: { userId: req.user!.id, companyId: req.tenantId! },
    });

    if (!record) {
      return res.json({
        status: 'NOT_ELIGIBLE',
        sourceType: 'GENERATED',
        employeeName: req.user!.name || '',
        employeeId: null,
        designation: null,
        department: null,
        dateOfJoining: null,
        lastWorkingDate: null,
        letterIssueDate: null,
        fileName: null,
        remarks: null,
      });
    }

    return res.json(sanitizeExperienceLetterRecord(record));
  } catch (error) {
    console.error('[EmployeeCorner] Failed to load experience letter:', error);
    return res.status(500).json({ error: 'Failed to load experience letter status.' });
  }
});

router.get('/experience-letter/pdf', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const inline = req.query.inline === 'true';
    const record = await prisma.experienceLetter.findFirst({
      where: { userId: req.user!.id, companyId: req.tenantId! },
    });

    if (!record || record.status !== 'AVAILABLE') {
      return res.status(403).json({ error: 'Experience letter is not available for download yet.' });
    }

    const downloadName = record.fileName || `Experience_Letter_${record.employeeId}.pdf`;

    if (record.sourceType === 'UPLOADED') {
      if (!record.fileKey) {
        return res.status(404).json({ error: 'Uploaded experience letter file not found.' });
      }
      try {
        const stored = await getFromS3(record.fileKey);
        return streamPdfResponse(res, stored.buffer, downloadName, inline);
      } catch {
        return res.status(404).json({ error: 'Uploaded experience letter file could not be retrieved.' });
      }
    }

    const assets = await loadEmbeddedLetterAssets(req.tenantId!);
    const buffer = await generateExperienceLetterPdf({
      ...record,
      ...assets,
    });
    return streamPdfResponse(res, buffer, downloadName, inline);
  } catch (error) {
    console.error('[EmployeeCorner] Failed to stream experience letter PDF:', error);
    return res.status(500).json({ error: 'Failed to generate experience letter PDF.' });
  }
});

// ============================================================================
// B. ADMIN EXPERIENCE LETTER MANAGEMENT ROUTES
// ============================================================================

router.get(
  '/admin/experience-letters',
  requireAuth,
  requireEmployeeCornerAdmin,
  async (req: AuthRequest, res: Response) => {
    try {
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
      const rawPage = Number.parseInt(String(req.query.page || '1'), 10);
      const rawLimit = Number.parseInt(String(req.query.limit || '20'), 10);

      const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
      const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, rawLimit)) : 20;
      const skip = (page - 1) * limit;

      const where: any = {
        companyId: req.tenantId!,
        deletedAt: null,
      };

      if (search) {
        where.OR = [
          { name: { contains: search, mode: 'insensitive' } },
          { email: { contains: search, mode: 'insensitive' } },
          { department: { contains: search, mode: 'insensitive' } },
          {
            experienceLetter: {
              is: {
                employeeId: { contains: search, mode: 'insensitive' },
              },
            },
          },
        ];
      }

      const [total, users] = await Promise.all([
        prisma.user.count({ where }),
        prisma.user.findMany({
          where,
          orderBy: { name: 'asc' },
          skip,
          take: limit,
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            department: true,
            experienceLetter: true,
          },
        }),
      ]);

      const items = users.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        department: u.department,
        experienceLetter: sanitizeExperienceLetterRecord(u.experienceLetter),
      }));

      return res.json({
        items,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      });
    } catch (error) {
      console.error('[EmployeeCorner] Admin list experience letters failed:', error);
      return res.status(500).json({ error: 'Failed to load experience letters.' });
    }
  }
);

router.put(
  '/admin/experience-letters/:userId',
  requireAuth,
  requireEmployeeCornerAdmin,
  async (req: AuthRequest, res: Response) => {
    try {
      const { userId } = req.params;
      const targetUser = await resolveManagedTargetUser(req, res, userId);
      if (!targetUser) return;

      const validation = ExperienceLetterUpsertSchema.safeParse(req.body);
      if (!validation.success) {
        return res.status(400).json({
          error: validation.error.issues[0]?.message || 'Invalid experience letter input.',
        });
      }

      const data = validation.data;
      const existing = await prisma.experienceLetter.findUnique({
        where: { userId },
      });

      if (data.sourceType === 'UPLOADED' && data.status === 'AVAILABLE' && !existing?.fileKey) {
        return res.status(400).json({
          error: 'Upload a signed PDF before marking an uploaded letter as Available, or switch sourceType to GENERATED.',
        });
      }

      let nextFileKey = existing?.fileKey ?? null;
      let nextFileName = existing?.fileName ?? null;

      if (data.sourceType === 'GENERATED') {
        if (existing?.fileKey) {
          await deleteFromS3(existing.fileKey);
        }
        nextFileKey = null;
        nextFileName = sanitizePdfFileName(`Experience_Letter_${data.employeeId}.pdf`);
      } else if (!nextFileName) {
        nextFileName = sanitizePdfFileName(`Experience_Letter_${data.employeeId}.pdf`);
      }

      const saved = await prisma.experienceLetter.upsert({
        where: { userId },
        create: {
          companyId: req.tenantId!,
          userId,
          employeeName: data.employeeName,
          employeeId: data.employeeId,
          designation: data.designation,
          department: data.department,
          dateOfJoining: new Date(data.dateOfJoining),
          lastWorkingDate: data.lastWorkingDate ? new Date(data.lastWorkingDate) : null,
          letterIssueDate: data.letterIssueDate ? new Date(data.letterIssueDate) : null,
          status: data.status,
          sourceType: data.sourceType,
          fileKey: nextFileKey,
          fileName: nextFileName,
          remarks: data.remarks || null,
          issuedById: req.user!.id,
        },
        update: {
          employeeName: data.employeeName,
          employeeId: data.employeeId,
          designation: data.designation,
          department: data.department,
          dateOfJoining: new Date(data.dateOfJoining),
          lastWorkingDate: data.lastWorkingDate ? new Date(data.lastWorkingDate) : null,
          letterIssueDate: data.letterIssueDate ? new Date(data.letterIssueDate) : null,
          status: data.status,
          sourceType: data.sourceType,
          fileKey: nextFileKey,
          fileName: nextFileName,
          remarks: data.remarks || null,
          issuedById: req.user!.id,
        },
      });

      return res.json(sanitizeExperienceLetterRecord(saved));
    } catch (error) {
      console.error('[EmployeeCorner] Admin upsert experience letter failed:', error);
      return res.status(500).json({ error: 'Failed to save experience letter.' });
    }
  }
);

router.post(
  '/admin/experience-letters/:userId/upload',
  requireAuth,
  requireEmployeeCornerAdmin,
  fileUploadLimiter,
  upload.single('file'),
  async (req: AuthRequest, res: Response) => {
    try {
      const { userId } = req.params;
      const targetUser = await resolveManagedTargetUser(req, res, userId);
      if (!targetUser) return;

      const existing = await prisma.experienceLetter.findUnique({
        where: { userId },
      });
      if (!existing) {
        return res.status(400).json({
          error: 'Save employee experience letter metadata before uploading a PDF.',
        });
      }

      if (!req.file) {
        return res.status(400).json({ error: 'A PDF file must be provided for upload.' });
      }

      const ext = path.extname(req.file.originalname || '').toLowerCase();
      if (ext !== '.pdf' || !isPdfBuffer(req.file.buffer)) {
        return res.status(400).json({
          error: 'Invalid file: only genuine PDF documents (%PDF-) with a .pdf extension are allowed.',
        });
      }

      let nextStatus = existing.status;
      if (typeof req.body?.status === 'string' && req.body.status.trim()) {
        const candidateStatus = req.body.status.trim();
        if (!ALLOWED_STATUSES.includes(candidateStatus as any)) {
          return res.status(400).json({ error: 'Invalid experience letter status.' });
        }
        nextStatus = candidateStatus;
      }

      const safeFileName = sanitizePdfFileName(
        req.file.originalname || `Experience_Letter_${existing.employeeId}.pdf`
      );
      const storageKey = `tenants/${req.tenantId!}/experience-letters/${userId}/${Date.now()}.pdf`;

      const s3Result = await uploadToS3({
        key: storageKey,
        body: req.file.buffer,
        contentType: 'application/pdf',
      });

      if (existing.fileKey && existing.fileKey !== s3Result.s3Key) {
        await deleteFromS3(existing.fileKey);
      }

      const updated = await prisma.experienceLetter.update({
        where: { userId },
        data: {
          sourceType: 'UPLOADED',
          fileKey: s3Result.s3Key,
          fileName: safeFileName,
          status: nextStatus,
          issuedById: req.user!.id,
        },
      });

      return res.json(sanitizeExperienceLetterRecord(updated));
    } catch (error) {
      console.error('[EmployeeCorner] Admin upload experience letter PDF failed:', error);
      return res.status(500).json({ error: 'Failed to upload experience letter PDF.' });
    }
  }
);

router.get(
  '/admin/experience-letters/:userId/pdf',
  requireAuth,
  requireEmployeeCornerAdmin,
  async (req: AuthRequest, res: Response) => {
    try {
      const { userId } = req.params;
      const inline = req.query.inline === 'true';
      const targetUser = await resolveManagedTargetUser(req, res, userId);
      if (!targetUser) return;

      const record = await prisma.experienceLetter.findUnique({
        where: { userId },
      });

      if (!record) {
        return res.status(404).json({ error: 'Experience letter record not found for this employee.' });
      }

      const downloadName = record.fileName || `Experience_Letter_${record.employeeId}.pdf`;

      if (record.sourceType === 'UPLOADED') {
        if (!record.fileKey) {
          return res.status(404).json({ error: 'No uploaded PDF file is stored for this employee.' });
        }
        try {
          const stored = await getFromS3(record.fileKey);
          return streamPdfResponse(res, stored.buffer, downloadName, inline);
        } catch {
          return res.status(404).json({ error: 'Uploaded experience letter file could not be retrieved.' });
        }
      }

      const assets = await loadEmbeddedLetterAssets(req.tenantId!);
      const buffer = await generateExperienceLetterPdf({
        ...record,
        ...assets,
      });
      return streamPdfResponse(res, buffer, downloadName, inline);
    } catch (error) {
      console.error('[EmployeeCorner] Admin preview experience letter PDF failed:', error);
      return res.status(500).json({ error: 'Failed to generate experience letter PDF preview.' });
    }
  }
);

router.delete(
  '/admin/experience-letters/:userId/pdf',
  requireAuth,
  requireEmployeeCornerAdmin,
  async (req: AuthRequest, res: Response) => {
    try {
      const { userId } = req.params;
      const targetUser = await resolveManagedTargetUser(req, res, userId);
      if (!targetUser) return;

      const existing = await prisma.experienceLetter.findUnique({
        where: { userId },
      });

      if (!existing) {
        return res.status(404).json({ error: 'Experience letter record not found.' });
      }

      if (existing.fileKey) {
        await deleteFromS3(existing.fileKey);
      }

      const updated = await prisma.experienceLetter.update({
        where: { userId },
        data: {
          fileKey: null,
          sourceType: 'GENERATED',
          fileName: sanitizePdfFileName(`Experience_Letter_${existing.employeeId}.pdf`),
          issuedById: req.user!.id,
        },
      });

      return res.json(sanitizeExperienceLetterRecord(updated));
    } catch (error) {
      console.error('[EmployeeCorner] Admin delete uploaded PDF failed:', error);
      return res.status(500).json({ error: 'Failed to remove uploaded experience letter PDF.' });
    }
  }
);

// ============================================================================
// C. ADMIN SIGNATURE & STAMP ASSETS FOR AUTO-GENERATED EXPERIENCE LETTERS
// ============================================================================

async function getAssetStatusPayload(companyId: number) {
  const configs = await prisma.configuration.findMany({
    where: { companyId, key: { in: [SIGNATURE_CONFIG_KEY, STAMP_CONFIG_KEY] } },
    select: { key: true },
  });
  const keys = new Set(configs.map((c) => c.key));
  return {
    hasSignature: keys.has(SIGNATURE_CONFIG_KEY),
    hasStamp: keys.has(STAMP_CONFIG_KEY),
  };
}

router.get(
  '/admin/experience-letter-assets',
  requireAuth,
  requireEmployeeCornerAdmin,
  async (req: AuthRequest, res: Response) => {
    try {
      return res.json(await getAssetStatusPayload(req.tenantId!));
    } catch (error) {
      console.error('[EmployeeCorner] Failed to get signature/stamp status:', error);
      return res.status(500).json({ error: 'Failed to load signature & stamp settings.' });
    }
  }
);

router.get(
  '/admin/experience-letter-assets/:assetType/image',
  requireAuth,
  requireEmployeeCornerAdmin,
  async (req: AuthRequest, res: Response) => {
    try {
      const { assetType } = req.params;
      if (assetType !== 'signature' && assetType !== 'stamp') {
        return res.status(400).json({ error: 'Invalid asset type.' });
      }
      const configKey = assetType === 'signature' ? SIGNATURE_CONFIG_KEY : STAMP_CONFIG_KEY;
      const config = await prisma.configuration.findUnique({
        where: { companyId_key: { companyId: req.tenantId!, key: configKey } },
      });
      if (!config?.name) {
        return res.status(404).json({ error: 'Asset not uploaded.' });
      }
      const stored = await getFromS3(config.name);
      const mimeType = detectImageMime(stored.buffer) || 'image/png';
      res.setHeader('Content-Type', mimeType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      return res.send(stored.buffer);
    } catch (error) {
      console.error('[EmployeeCorner] Failed to stream signature/stamp image:', error);
      return res.status(404).json({ error: 'Asset image not found.' });
    }
  }
);

router.post(
  '/admin/experience-letter-assets/:assetType',
  requireAuth,
  requireEmployeeCornerAdmin,
  fileUploadLimiter,
  upload.single('file'),
  async (req: AuthRequest, res: Response) => {
    try {
      const { assetType } = req.params;
      if (assetType !== 'signature' && assetType !== 'stamp') {
        return res.status(400).json({ error: 'Invalid asset type. Expected signature or stamp.' });
      }
      if (!req.file) {
        return res.status(400).json({ error: 'An image file (PNG or JPG) must be provided.' });
      }
      const ext = path.extname(req.file.originalname || '').toLowerCase();
      const mimeType = detectImageMime(req.file.buffer);
      if (!['.png', '.jpg', '.jpeg'].includes(ext) || !mimeType) {
        return res.status(400).json({
          error: 'Invalid image: only genuine PNG or JPG/JPEG files are supported for PDF embedding.',
        });
      }

      const companyId = req.tenantId!;
      const configKey = assetType === 'signature' ? SIGNATURE_CONFIG_KEY : STAMP_CONFIG_KEY;
      const existing = await prisma.configuration.findUnique({
        where: { companyId_key: { companyId, key: configKey } },
      });
      const fileExt = mimeType === 'image/png' ? 'png' : 'jpg';
      const storageKey = `tenants/${companyId}/company-assets/${assetType}-${Date.now()}.${fileExt}`;

      const s3Result = await uploadToS3({
        key: storageKey,
        body: req.file.buffer,
        contentType: mimeType,
      });

      if (existing?.name && existing.name !== s3Result.s3Key) {
        await deleteFromS3(existing.name);
      }

      await prisma.configuration.upsert({
        where: { companyId_key: { companyId, key: configKey } },
        create: { companyId, key: configKey, name: s3Result.s3Key },
        update: { name: s3Result.s3Key },
      });

      return res.json(await getAssetStatusPayload(companyId));
    } catch (error) {
      console.error('[EmployeeCorner] Failed to upload signature/stamp asset:', error);
      return res.status(500).json({ error: 'Failed to upload image.' });
    }
  }
);

router.delete(
  '/admin/experience-letter-assets/:assetType',
  requireAuth,
  requireEmployeeCornerAdmin,
  async (req: AuthRequest, res: Response) => {
    try {
      const { assetType } = req.params;
      if (assetType !== 'signature' && assetType !== 'stamp') {
        return res.status(400).json({ error: 'Invalid asset type.' });
      }
      const companyId = req.tenantId!;
      const configKey = assetType === 'signature' ? SIGNATURE_CONFIG_KEY : STAMP_CONFIG_KEY;
      const existing = await prisma.configuration.findUnique({
        where: { companyId_key: { companyId, key: configKey } },
      });
      if (existing?.name) {
        await deleteFromS3(existing.name);
        await prisma.configuration.delete({
          where: { companyId_key: { companyId, key: configKey } },
        });
      }
      return res.json(await getAssetStatusPayload(companyId));
    } catch (error) {
      console.error('[EmployeeCorner] Failed to delete signature/stamp asset:', error);
      return res.status(500).json({ error: 'Failed to remove image.' });
    }
  }
);

export default router;
