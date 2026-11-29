import * as XLSX from 'xlsx';
import { prisma } from '../../lib/prisma.js';
import { isValidEmail, isValidPhone, normalizeEmail } from '../auth.js';
import { canManageTargetRank, isUnrestrictedUser } from '../services/permissionService.js';

export const MAX_BULK_IMPORT_ROWS = 200;
export const MAX_BULK_IMPORT_FILE_BYTES = 2 * 1024 * 1024;

export class BulkImportError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'BulkImportError';
    this.status = status;
  }
}

export interface ValidatedBulkUserRow {
  rowNumber: number;
  name: string;
  email: string;
  phone: string;
  role: string;
  department: string;
  managerEmail: string;
  status: 'valid' | 'invalid';
  errors: string[];
  resolved?: {
    roleId: string;
    roleName: string;
    autoAddToProjects: boolean;
    managerId: string | null;
  };
}

function formatCellAsString(sheet: XLSX.WorkSheet, rowIdx: number, colIdx: number, fallbackVal: unknown): string {
  const addr = XLSX.utils.encode_cell({ r: rowIdx, c: colIdx });
  const cell = sheet[addr];
  if (cell) {
    if (cell.t === 'n' && typeof cell.v === 'number') {
      const formatted = typeof cell.w === 'string' ? cell.w.trim() : '';
      if (formatted && !/[eE][+-]?\d+/.test(formatted)) {
        return formatted;
      }
      return cell.v.toLocaleString('fullwide', { useGrouping: false });
    }
    if (typeof cell.w === 'string' && cell.w.trim() !== '') {
      return cell.w.trim();
    }
    if (cell.v !== undefined && cell.v !== null) {
      return String(cell.v).trim();
    }
  }
  return fallbackVal !== undefined && fallbackVal !== null ? String(fallbackVal).trim() : '';
}

export async function parseAndValidateBulkUsers(
  buffer: Buffer,
  actor: any
): Promise<{
  totalRows: number;
  validCount: number;
  invalidCount: number;
  rows: ValidatedBulkUserRow[];
}> {
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(buffer, { type: 'buffer', raw: false });
  } catch {
    throw new BulkImportError(400, 'Unable to read spreadsheet file. Please upload a valid .xls, .xlsx, or .csv file.');
  }

  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    throw new BulkImportError(400, 'Uploaded spreadsheet contains no worksheets.');
  }

  const sheet = workbook.Sheets[firstSheetName];
  const rawMatrix = XLSX.utils.sheet_to_json<any[]>(sheet, { header: 1, defval: '', raw: false });

  if (!rawMatrix || rawMatrix.length === 0) {
    throw new BulkImportError(400, 'Uploaded spreadsheet is empty.');
  }

  const headerRow = rawMatrix[0].map((h: unknown) => String(h ?? '').trim().toLowerCase());
  const colIndex = {
    name: headerRow.indexOf('name'),
    email: headerRow.indexOf('email'),
    phone: headerRow.indexOf('phone'),
    role: headerRow.indexOf('role'),
    department: headerRow.indexOf('department'),
    managerEmail: headerRow.findIndex((h) => h === 'manageremail' || h === 'manager_email' || h === 'manager email'),
  };

  const missingHeaders: string[] = [];
  if (colIndex.name === -1) missingHeaders.push('name');
  if (colIndex.email === -1) missingHeaders.push('email');
  if (colIndex.phone === -1) missingHeaders.push('phone');
  if (colIndex.role === -1) missingHeaders.push('role');

  if (missingHeaders.length > 0) {
    throw new BulkImportError(
      400,
      `Missing required columns: ${missingHeaders.join(', ')}.`
    );
  }

  // Extract non-empty data rows with 1-based sheet row numbers
  const parsedRows: Array<{
    rowNumber: number;
    name: string;
    rawEmail: string;
    normalizedEmail: string;
    rawPhone: string;
    cleanPhone: string;
    rawRole: string;
    department: string;
    rawManagerEmail: string;
    normalizedManagerEmail: string;
  }> = [];

  for (let r = 1; r < rawMatrix.length; r++) {
    const rowArr = rawMatrix[r] || [];
    const name = colIndex.name >= 0 ? String(rowArr[colIndex.name] ?? '').trim() : '';
    const rawEmail = colIndex.email >= 0 ? String(rowArr[colIndex.email] ?? '').trim() : '';
    const rawPhone = colIndex.phone >= 0 ? formatCellAsString(sheet, r, colIndex.phone, rowArr[colIndex.phone]) : '';
    const rawRole = colIndex.role >= 0 ? String(rowArr[colIndex.role] ?? '').trim() : '';
    const rawDept = colIndex.department >= 0 ? String(rowArr[colIndex.department] ?? '').trim() : '';
    const rawManagerEmail = colIndex.managerEmail >= 0 ? String(rowArr[colIndex.managerEmail] ?? '').trim() : '';

    if (!name && !rawEmail && !rawPhone && !rawRole && !rawDept && !rawManagerEmail) {
      continue;
    }

    parsedRows.push({
      rowNumber: r + 1,
      name,
      rawEmail,
      normalizedEmail: rawEmail ? normalizeEmail(rawEmail) : '',
      rawPhone,
      cleanPhone: rawPhone.replace(/\D/g, ''),
      rawRole,
      department: rawDept || 'Operations',
      rawManagerEmail,
      normalizedManagerEmail: rawManagerEmail ? normalizeEmail(rawManagerEmail) : '',
    });
  }

  if (parsedRows.length === 0) {
    throw new BulkImportError(400, 'Uploaded spreadsheet has 0 data rows.');
  }

  if (parsedRows.length > MAX_BULK_IMPORT_ROWS) {
    throw new BulkImportError(
      400,
      `Uploaded spreadsheet exceeds the maximum of ${MAX_BULK_IMPORT_ROWS} data rows (found ${parsedRows.length}).`
    );
  }

  // Batched DB lookups (no N+1 queries)
  const candidateEmails = Array.from(
    new Set(parsedRows.map((r) => r.normalizedEmail).filter((e) => e && isValidEmail(e)))
  );
  const candidatePhones = Array.from(
    new Set(parsedRows.map((r) => r.cleanPhone).filter((p) => p && isValidPhone(p)))
  );
  const candidateManagerEmails = Array.from(
    new Set(parsedRows.map((r) => r.normalizedManagerEmail).filter((e) => e && isValidEmail(e)))
  );

  const [existingUsers, activeRoles, managerUsers] = await Promise.all([
    candidateEmails.length > 0 || candidatePhones.length > 0
      ? prisma.user.findMany({
          where: {
            OR: [
              ...(candidateEmails.length > 0 ? [{ email: { in: candidateEmails } }] : []),
              ...(candidatePhones.length > 0 ? [{ phone: { in: candidatePhones } }] : []),
            ],
          },
          select: { id: true, email: true, phone: true, deletedAt: true },
        })
      : Promise.resolve([]),
    prisma.role.findMany({
      where: { isActive: true },
      orderBy: { rank: 'asc' },
    }),
    candidateManagerEmails.length > 0
      ? prisma.user.findMany({
          where: {
            email: { in: candidateManagerEmails },
            deletedAt: null,
          },
          include: { roleDefinition: true },
        })
      : Promise.resolve([]),
  ]);

  const dbByEmail = new Map<string, { id: string; deletedAt: Date | null }>();
  const dbByPhone = new Map<string, { id: string; deletedAt: Date | null }>();
  for (const u of existingUsers) {
    if (u.email) dbByEmail.set(normalizeEmail(u.email), { id: u.id, deletedAt: u.deletedAt });
    if (u.phone) dbByPhone.set(u.phone, { id: u.id, deletedAt: u.deletedAt });
  }

  const roleByName = new Map<string, (typeof activeRoles)[number]>();
  const roleById = new Map<string, (typeof activeRoles)[number]>();
  for (const r of activeRoles) {
    roleByName.set(r.name.trim().toLowerCase(), r);
    roleById.set(r.id, r);
  }

  const managerByEmail = new Map<string, (typeof managerUsers)[number]>();
  for (const m of managerUsers) {
    if (m.email) managerByEmail.set(normalizeEmail(m.email), m);
  }

  const seenEmails = new Map<string, number>();
  const seenPhones = new Map<string, number>();

  const validatedRows: ValidatedBulkUserRow[] = parsedRows.map((row) => {
    const errors: string[] = [];

    if (!row.name || row.name.length < 2) {
      errors.push('Full name is required (minimum 2 characters).');
    }

    const emailValid = Boolean(row.rawEmail && isValidEmail(row.rawEmail));
    if (!emailValid) {
      errors.push('A valid email address is required.');
    }

    const phoneValid = Boolean(row.cleanPhone && isValidPhone(row.cleanPhone));
    if (!phoneValid) {
      errors.push('A valid phone number is required (7–15 digits).');
    }

    // Intra-file duplicates
    if (emailValid) {
      const firstRow = seenEmails.get(row.normalizedEmail);
      if (firstRow !== undefined) {
        errors.push(`Duplicate email in uploaded file (row ${firstRow})`);
      } else {
        seenEmails.set(row.normalizedEmail, row.rowNumber);
      }
    }

    if (phoneValid) {
      const firstRow = seenPhones.get(row.cleanPhone);
      if (firstRow !== undefined) {
        errors.push(`Duplicate phone in uploaded file (row ${firstRow})`);
      } else {
        seenPhones.set(row.cleanPhone, row.rowNumber);
      }
    }

    // DB collision checks
    const emailMatch = emailValid ? dbByEmail.get(row.normalizedEmail) : undefined;
    const phoneMatch = phoneValid ? dbByPhone.get(row.cleanPhone) : undefined;
    const deletedCollision =
      (emailMatch && emailMatch.deletedAt !== null) ||
      (phoneMatch && phoneMatch.deletedAt !== null);
    const activeCollision =
      (emailMatch && emailMatch.deletedAt === null) ||
      (phoneMatch && phoneMatch.deletedAt === null);

    if (deletedCollision) {
      errors.push('Deleted user exists — restore from the Deleted Users tab instead');
    } else if (activeCollision) {
      errors.push('Email/phone already registered');
    }

    // Role & hierarchy check
    const targetRole = row.rawRole
      ? roleByName.get(row.rawRole.toLowerCase()) || roleById.get(row.rawRole)
      : undefined;

    if (!targetRole) {
      errors.push('Selected role is invalid or inactive.');
    } else if (
      !canManageTargetRank(actor, targetRole.rank) ||
      (!isUnrestrictedUser(actor) && targetRole.bypassPermissions)
    ) {
      errors.push('Cannot assign a role at or above your hierarchy level.');
    }

    // Manager resolution
    let resolvedManagerId: string | null = null;
    if (row.rawManagerEmail) {
      const mgr = isValidEmail(row.rawManagerEmail)
        ? managerByEmail.get(row.normalizedManagerEmail)
        : undefined;
      if (!mgr) {
        errors.push('Manager email not found or inactive');
      } else {
        const mgrRank =
          mgr.roleDefinition?.rank ??
          (mgr.role === 'CEO' || mgr.role === 'HR' ? 1 : mgr.role === 'CTO' ? 2 : 3);
        if (targetRole && mgrRank >= targetRole.rank) {
          errors.push('Reporting manager must have a higher hierarchy level (lower rank) than the assigned role.');
        } else {
          resolvedManagerId = mgr.id;
        }
      }
    }

    const isValid = errors.length === 0 && Boolean(targetRole);
    return {
      rowNumber: row.rowNumber,
      name: row.name,
      email: row.normalizedEmail || row.rawEmail,
      phone: row.cleanPhone || row.rawPhone,
      role: targetRole ? targetRole.name : row.rawRole,
      department: row.department,
      managerEmail: row.normalizedManagerEmail || row.rawManagerEmail,
      status: isValid ? 'valid' : 'invalid',
      errors,
      ...(isValid && targetRole
        ? {
            resolved: {
              roleId: targetRole.id,
              roleName: targetRole.name,
              autoAddToProjects: Boolean(targetRole.autoAddToProjects),
              managerId: resolvedManagerId,
            },
          }
        : {}),
    };
  });

  const validCount = validatedRows.filter((r) => r.status === 'valid').length;
  return {
    totalRows: validatedRows.length,
    validCount,
    invalidCount: validatedRows.length - validCount,
    rows: validatedRows,
  };
}
