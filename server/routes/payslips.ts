import { Router, Response } from 'express';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest } from '../auth.js';
import { normalizeContact } from './attendance.js';
import { HrmsClientError, postHrmsApi } from '../services/hrmsClient.js';

const router = Router();

function getCurrentMonthYearIST(): { month: number; year: number } {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: process.env.APP_TIMEZONE || 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === 'year')?.value || now.getFullYear());
  const month = Number(parts.find((p) => p.type === 'month')?.value || now.getMonth() + 1);
  return { month, year };
}

function normalizePayslipItem(raw: any, fallbackCompanyName?: string | null) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    source: raw.source ?? null,
    id: raw.id ?? null,
    ref_no: raw.ref_no ?? null,
    generated_date: raw.generated_date ?? null,
    user_id: raw.user_id ?? null,
    company_name: raw.company_name || fallbackCompanyName || null,
    company_subtitle: raw.company_subtitle ?? null,
    company_address: raw.company_address ?? null,
    company_phone: raw.company_phone ?? null,
    company_email: raw.company_email ?? null,
    employee: raw.employee
      ? {
          name: raw.employee.name ?? null,
          contact: raw.employee.contact ?? null,
          email: raw.employee.email ?? null,
          gen_id: raw.employee.gen_id ?? null,
          role_id: raw.employee.role_id ?? null,
          role_name: raw.employee.role_name ?? null,
          designation: raw.employee.designation ?? null,
          bank_name: raw.employee.bank_name ?? null,
          bank_account_no: raw.employee.bank_account_no ?? null,
          bank_ifsc: raw.employee.bank_ifsc ?? null,
          payment_mode: raw.employee.payment_mode ?? null,
        }
      : null,
    period: raw.period
      ? {
          month: raw.period.month,
          year: raw.period.year,
          month_name: raw.period.month_name,
        }
      : null,
    attendance_summary: raw.attendance_summary ?? null,
    earnings: raw.earnings ?? null,
    deductions: raw.deductions ?? null,
    net_salary: Number(raw.net_salary ?? 0),
    status: raw.status ?? null,
    payslip_token: raw.payslip_token ?? null,
    pdf_url: raw.pdf_url ?? null,
    ref_fields: {
      bank_name: raw.bank_name ?? raw.employee?.bank_name ?? null,
      bank_account_no: raw.bank_account_no ?? raw.employee?.bank_account_no ?? null,
      bank_ifsc: raw.bank_ifsc ?? raw.employee?.bank_ifsc ?? null,
      payment_mode: raw.payment_mode ?? raw.employee?.payment_mode ?? null,
    },
  };
}

async function fetchSelfPayslipFromHrms(req: AuthRequest) {
  const user = req.user;
  if (!user) throw new HrmsClientError(401, 'Unauthorized');

  const companyId = req.tenantId!;
  const selfRecord = await prisma.user.findFirst({
    where: { id: user.id, companyId, deletedAt: null },
    select: {
      id: true,
      name: true,
      phone: true,
      company: { select: { name: true } },
    },
  });

  if (!selfRecord) {
    throw new HrmsClientError(404, 'User not found');
  }

  const contact = normalizeContact(selfRecord.phone);
  if (!contact) {
    throw new HrmsClientError(400, 'No valid 10-digit mobile number is linked to your profile.');
  }

  const defaults = getCurrentMonthYearIST();
  const rawMonth = Number(req.body?.month ?? req.query?.month ?? defaults.month);
  const rawYear = Number(req.body?.year ?? req.query?.year ?? defaults.year);
  const month = Number.isInteger(rawMonth) && rawMonth >= 1 && rawMonth <= 12 ? rawMonth : defaults.month;
  const year = Number.isInteger(rawYear) && rawYear >= 2000 && rawYear <= 2100 ? rawYear : defaults.year;

  const upstream = await postHrmsApi<any>('/api/v1/payslip/fetch', {
    contact,
    scope: 'self',
    month,
    year,
  });

  const rows = Array.isArray(upstream?.data) ? upstream.data : [];
  if (rows.length === 0) {
    return { found: false, payslip: null, month, year };
  }

  const normalized = normalizePayslipItem(rows[0], selfRecord.company?.name);
  return { found: Boolean(normalized), payslip: normalized, month, year };
}

// POST /api/payslips/fetch - Self-only payslip fetch
router.post('/fetch', async (req: AuthRequest, res: Response) => {
  try {
    const result = await fetchSelfPayslipFromHrms(req);
    return res.json({ found: result.found, payslip: result.payslip });
  } catch (err: any) {
    if (err instanceof HrmsClientError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('[Payslips] Failed to fetch payslip:', err?.message || err);
    return res.status(500).json({ error: 'Failed to fetch salary payslip.' });
  }
});

// POST /api/payslips/download - Stream PDF if pdf_url exists, else return print_client mode
router.post('/download', async (req: AuthRequest, res: Response) => {
  try {
    const result = await fetchSelfPayslipFromHrms(req);
    if (!result.found || !result.payslip) {
      return res.status(404).json({ error: 'No salary payslip found for the selected period.' });
    }

    const pdfUrl = result.payslip.pdf_url;
    if (typeof pdfUrl === 'string' && /^https?:\/\//i.test(pdfUrl.trim())) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15_000);
      try {
        const pdfRes = await fetch(pdfUrl.trim(), { signal: controller.signal });
        if (pdfRes.ok) {
          const arrayBuf = await pdfRes.arrayBuffer();
          const filename = `Payslip_${result.year}_${String(result.month).padStart(2, '0')}.pdf`;
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
          return res.send(Buffer.from(arrayBuf));
        }
      } catch (pdfErr: any) {
        console.error('[Payslips] Upstream PDF stream failed:', pdfErr?.message || pdfErr);
      } finally {
        clearTimeout(timeoutId);
      }
    }

    return res.json({
      mode: 'print_client',
      payslip: result.payslip,
    });
  } catch (err: any) {
    if (err instanceof HrmsClientError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('[Payslips] Failed to download payslip:', err?.message || err);
    return res.status(500).json({ error: 'Failed to download salary payslip.' });
  }
});

export default router;
