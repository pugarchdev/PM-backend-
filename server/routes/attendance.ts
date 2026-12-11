import { Router, Response } from 'express';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest } from '../auth.js';
import { HrmsClientError, postHrmsApi } from '../services/hrmsClient.js';

const router = Router();

const ALLOWED_VIEW_OTHER_ROLES = new Set(['HR', 'CTO', 'CEO']);

/**
 * Strips non-digits and leading country code (91) or trunk prefix (0)
 * so upstream always receives a clean 10-digit mobile string.
 */
export function normalizeContact(phone?: string | null): string | null {
  if (!phone) return null;
  let digits = String(phone).replace(/\D/g, '');
  if (digits.length > 10 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  return /^\d{10}$/.test(digits) ? digits : null;
}

function canViewOtherAttendance(user: {
  role?: string | null;
  roleDefinition?: { name?: string | null } | null;
}): boolean {
  const roleName = (user.roleDefinition?.name || user.role || '').trim().toUpperCase();
  return ALLOWED_VIEW_OTHER_ROLES.has(roleName);
}

function getTodayIST(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: process.env.APP_TIMEZONE || 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function isValidYmd(val: unknown): val is string {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim());
}

// GET /api/attendance/meta
router.get('/meta', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const companyId = req.tenantId!;
    const selfRecord = await prisma.user.findFirst({
      where: { id: user.id, companyId, deletedAt: null },
      select: {
        id: true,
        phone: true,
        role: true,
        roleDefinition: { select: { name: true } },
      },
    });

    if (!selfRecord) {
      return res.status(404).json({ error: 'User not found' });
    }

    const canViewOthers = canViewOtherAttendance(selfRecord);
    const selfHasPhone = Boolean(normalizeContact(selfRecord.phone));

    if (!canViewOthers) {
      return res.json({ canViewOthers: false, selfHasPhone });
    }

    const companyUsers = await prisma.user.findMany({
      where: { companyId, deletedAt: null },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        role: true,
        department: true,
        phone: true,
        roleDefinition: { select: { name: true } },
      },
    });

    const employees = companyUsers.map((u) => ({
      id: u.id,
      name: u.name,
      role: u.roleDefinition?.name || u.role,
      department: u.department,
      hasPhone: Boolean(normalizeContact(u.phone)),
    }));

    return res.json({ canViewOthers: true, selfHasPhone, employees });
  } catch (err) {
    console.error('[Attendance] Failed to load meta:', err);
    return res.status(500).json({ error: 'Failed to load attendance metadata.' });
  }
});

// POST /api/attendance/fetch
router.post('/fetch', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const companyId = req.tenantId!;
    const {
      mode = 'self',
      targetUserId,
      from_date,
      to_date,
      status = 'all',
      per_page = 50,
      page = 1,
    } = req.body || {};

    const selfRecord = await prisma.user.findFirst({
      where: { id: user.id, companyId, deletedAt: null },
      select: {
        id: true,
        name: true,
        role: true,
        department: true,
        phone: true,
        roleDefinition: { select: { name: true } },
      },
    });

    if (!selfRecord) {
      return res.status(404).json({ error: 'User not found' });
    }

    const canViewOthers = canViewOtherAttendance(selfRecord);
    const wantsOther =
      (mode === 'employee' && typeof targetUserId === 'string' && targetUserId.trim() !== '' && targetUserId !== user.id) ||
      (typeof targetUserId === 'string' && targetUserId.trim() !== '' && targetUserId !== user.id);

    if (wantsOther && !canViewOthers) {
      return res.status(403).json({
        error: 'Forbidden: Only HR, CTO, or CEO can view another employee’s attendance.',
      });
    }

    let targetUser = selfRecord;
    if (wantsOther) {
      const resolved = await prisma.user.findFirst({
        where: { id: String(targetUserId).trim(), companyId, deletedAt: null },
        select: {
          id: true,
          name: true,
          role: true,
          department: true,
          phone: true,
          roleDefinition: { select: { name: true } },
        },
      });
      if (!resolved) {
        return res.status(404).json({ error: 'Target employee not found in this company.' });
      }
      targetUser = resolved;
    }

    const contact = normalizeContact(targetUser.phone);
    if (!contact) {
      return res.status(400).json({
        error:
          targetUser.id === user.id
            ? 'No valid 10-digit mobile number is linked to your profile.'
            : `No valid 10-digit mobile number is linked for ${targetUser.name}.`,
      });
    }

    const todayStr = getTodayIST();
    const resolvedFrom = isValidYmd(from_date) ? from_date.trim() : todayStr;
    const resolvedTo = isValidYmd(to_date) ? to_date.trim() : resolvedFrom;
    if (resolvedTo < resolvedFrom) {
      return res.status(400).json({ error: 'to_date cannot be earlier than from_date.' });
    }

    const parsedPerPage = Math.min(Math.max(1, Number(per_page) || 50), 100);
    const parsedPage = Math.max(1, Number(page) || 1);
    const resolvedStatus = typeof status === 'string' && status.trim() ? status.trim() : 'all';

    const upstream = await postHrmsApi<any>('/api/v1/attendance/fetch', {
      contact,
      scope: 'self',
      from_date: resolvedFrom,
      to_date: resolvedTo,
      status: resolvedStatus,
      per_page: parsedPerPage,
      page: parsedPage,
    });

    const summary = upstream.summary || {};
    const pagination = upstream.pagination || {};
    const rawRows: any[] = Array.isArray(upstream.data) ? upstream.data : [];

    return res.json({
      targetUser: {
        id: targetUser.id,
        name: targetUser.name,
        role: targetUser.roleDefinition?.name || targetUser.role,
        department: targetUser.department,
      },
      dateRange: upstream.date_range ?? {
        from_date: resolvedFrom,
        to_date: resolvedTo,
      },
      summary: {
        totalRecords: Number(summary.total_records ?? 0),
        presentDays: Number(summary.present_days ?? 0),
        lateDays: Number(summary.late_days ?? 0),
        leaveDays: Number(summary.leave_days ?? 0),
        totalHours: Number(summary.total_hours ?? 0),
      },
      records: rawRows.map((row) => ({
        id: row.id,
        date: row.date,
        entryTime: row.entry_time ?? null,
        exitTime: row.exit_time ?? null,
        duration: row.duration ?? null,
        lateMinutes: Number(row.late_minutes ?? 0),
        inOutStatus: row.in_out_status ?? null,
        location: row.geo_name ?? null,
        userName: row.user_name ?? targetUser.name,
      })),
      pagination: {
        currentPage: Number(pagination.current_page ?? parsedPage),
        perPage: Number(pagination.per_page ?? parsedPerPage),
        total: Number(pagination.total ?? rawRows.length),
        lastPage: Number(pagination.last_page ?? 1),
      },
    });
  } catch (err: any) {
    if (err instanceof HrmsClientError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('[Attendance] Unexpected proxy error:', err?.message || err);
    return res.status(500).json({ error: 'Failed to fetch attendance data.' });
  }
});

export default router;
