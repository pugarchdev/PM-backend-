import dotenv from 'dotenv';
import path from 'path';

if (!process.env.DATABASE_URL || !process.env.SUPER_ADMIN_EMAIL) {
  dotenv.config({ path: path.join(process.cwd(), 'backend', '.env') });
  dotenv.config({ path: path.join(process.cwd(), '.env') });
}
dotenv.config();

import { prisma } from '../lib/prisma.js';
import { hashPassword } from '../server/auth.js';

const API_BASE_URL = (process.env.API_BASE_URL || 'http://localhost:5000').replace(/\/+$/, '');
const SUPER_ADMIN_EMAIL = process.env.SUPER_ADMIN_EMAIL;
const SUPER_ADMIN_PASSWORD = process.env.SUPER_ADMIN_PASSWORD;

interface ApiResult {
  status: number;
  data: any;
  text: string;
}

let passedCount = 0;
let failedCount = 0;

function assert(testId: string, label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passedCount++;
    console.log(`[PASS] ${testId}: ${label}`);
  } else {
    failedCount++;
    console.error(`[FAIL] ${testId}: ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

async function api(
  method: string,
  routePath: string,
  token?: string,
  body?: unknown
): Promise<ApiResult> {
  const headers: Record<string, string> = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const init: RequestInit = { method, headers };

  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const res = await fetch(`${API_BASE_URL}${routePath}`, init);
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, text };
}

async function cleanupAuditCompanies(createdCompanyIds: number[]): Promise<void> {
  const companies = await prisma.company.findMany({
    where: {
      OR: [
        ...(createdCompanyIds.length > 0 ? [{ id: { in: createdCompanyIds } }] : []),
        { slug: { startsWith: 'audit-co-' } },
      ],
    },
    select: { id: true },
  });

  const targetIds = companies.map((c) => c.id);
  if (targetIds.length === 0) {
    return;
  }

  await prisma.$transaction(async (tx) => {
    // 1. Delete all projects first (cascades ApprovalRequest, Document, Issue, Risk, Milestone, Phase, Task, Allocation, Chat, etc.)
    await tx.project.deleteMany({ where: { companyId: { in: targetIds } } });

    // 2. Delete remaining tenant top-level records referencing User
    await tx.experienceLetter.deleteMany({ where: { companyId: { in: targetIds } } });
    await tx.leaveRequest.deleteMany({ where: { companyId: { in: targetIds } } });
    await tx.notification.deleteMany({ where: { companyId: { in: targetIds } } });
    await tx.reminder.deleteMany({ where: { companyId: { in: targetIds } } });
    await tx.companyCalendarEvent.deleteMany({ where: { companyId: { in: targetIds } } });
    await tx.configuration.deleteMany({ where: { companyId: { in: targetIds } } });

    // 3. Break self-referencing User links
    await tx.user.updateMany({
      where: { companyId: { in: targetIds } },
      data: { managerId: null, deletedById: null },
    });

    // 4. Delete User, Role, and Company
    await tx.user.deleteMany({ where: { companyId: { in: targetIds } } });
    await tx.role.deleteMany({ where: { companyId: { in: targetIds } } });
    await tx.company.deleteMany({ where: { id: { in: targetIds } } });
  });

  console.log(`\nCleaned up ${targetIds.length} temporary audit company record(s).`);
}

async function loginUser(email: string, password: string): Promise<{ token: string; user: any; status: number }> {
  const res = await api('POST', '/api/auth/login', undefined, { email, password });
  return {
    status: res.status,
    token: res.data?.token || '',
    user: res.data?.user || null,
  };
}

async function main() {
  if (!SUPER_ADMIN_EMAIL || !SUPER_ADMIN_PASSWORD) {
    console.error('Missing SUPER_ADMIN_EMAIL or SUPER_ADMIN_PASSWORD in backend/.env');
    process.exit(1);
  }

  const ts = Date.now();
  const createdCompanyIds: number[] = [];

  const coASlug = `audit-co-a-${ts}`;
  const coBSlug = `audit-co-b-${ts}`;
  const adminAEmail = `admin-a-${ts}@audit.local`;
  const adminBEmail = `admin-b-${ts}@audit.local`;
  const adminPassword = `AuditPass!${ts}`;
  const memberA1Email = `member-a1-${ts}@audit.local`;
  const memberA2Email = `member-a2-${ts}@audit.local`;
  const memberA3Email = `member-a3-${ts}@audit.local`;
  const memberPassword = `MemberPass!${ts}`;

  console.log(`\nRunning Multi-Tenant Security Audit (T1-T11) against ${API_BASE_URL}...\n`);

  try {
    // ------------------------------------------------------------------
    // T1: SuperAdmin Isolation
    // ------------------------------------------------------------------
    const saLogin = await loginUser(SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD);
    assert('T1.1', 'SuperAdmin login succeeds (200)', saLogin.status === 200 && Boolean(saLogin.token), `got ${saLogin.status}`);
    const saToken = saLogin.token;
    const superAdminRoleId = saLogin.user?.roleId;

    const saProjects = await api('GET', '/api/projects', saToken);
    assert('T1.2', 'SuperAdmin blocked from tenant route GET /api/projects (403)', saProjects.status === 403, `got ${saProjects.status}`);

    const saCompanies = await api('GET', '/api/super-admin/companies', saToken);
    assert('T1.3', 'SuperAdmin can list companies GET /api/super-admin/companies (200)', saCompanies.status === 200, `got ${saCompanies.status}`);

    // ------------------------------------------------------------------
    // T2: Tenant Provisioning
    // ------------------------------------------------------------------
    const createCoA = await api('POST', '/api/super-admin/companies', saToken, {
      name: `Audit Company A ${ts}`,
      slug: coASlug,
      maxUsers: 2,
      adminName: 'Audit Admin A',
      adminEmail: adminAEmail,
      adminPassword,
      adminPhone: `9100${String(ts).slice(-6)}`,
    });
    assert('T2.1', 'Provision Company A with maxUsers=2 (201)', createCoA.status === 201, `got ${createCoA.status}: ${createCoA.text}`);
    const coAId: number | undefined = createCoA.data?.company?.id;
    assert(
      'T2.1b',
      'Company A id is an auto-incrementing positive integer',
      typeof coAId === 'number' && Number.isInteger(coAId) && coAId > 0,
      `got ${typeof coAId} (${coAId})`
    );
    if (coAId) createdCompanyIds.push(coAId);

    const createCoB = await api('POST', '/api/super-admin/companies', saToken, {
      name: `Audit Company B ${ts}`,
      slug: coBSlug,
      maxUsers: 2,
      adminName: 'Audit Admin B',
      adminEmail: adminBEmail,
      adminPassword,
      adminPhone: `9200${String(ts).slice(-6)}`,
    });
    assert('T2.2', 'Provision Company B with maxUsers=2 (201)', createCoB.status === 201, `got ${createCoB.status}: ${createCoB.text}`);
    const coBId: number | undefined = createCoB.data?.company?.id;
    if (coBId) createdCompanyIds.push(coBId);

    const invalidCompanyParam = await api('GET', '/api/super-admin/companies/not-a-number', saToken);
    assert(
      'T2.2b',
      'GET /api/super-admin/companies/not-a-number returns 400',
      invalidCompanyParam.status === 400,
      `got ${invalidCompanyParam.status}: ${invalidCompanyParam.text}`
    );

    const adminALogin = await loginUser(adminAEmail, adminPassword);
    const adminBLogin = await loginUser(adminBEmail, adminPassword);
    assert('T2.3', 'Admin A & Admin B login succeed (200)', adminALogin.status === 200 && adminBLogin.status === 200);

    const tokenA = adminALogin.token;
    const tokenB = adminBLogin.token;
    const adminAId = adminALogin.user?.id;
    const adminBId = adminBLogin.user?.id;

    // Fetch a valid non-admin active role from Company A
    const rolesARes = await api('GET', '/api/roles?assignableOnly=true', tokenA);
    const rolesAList: any[] = Array.isArray(rolesARes.data) ? rolesARes.data : [];
    const memberRoleA =
      rolesAList.find((r) => r.isActive && !r.isSuperAdmin && !r.bypassPermissions && r.rank > 1) ||
      rolesAList.find((r) => r.isActive && !r.isSuperAdmin && r.rank > 1);
    const memberRoleAId: string | undefined = memberRoleA?.id;
    assert('T2.4', 'Company A has an assignable non-admin role', Boolean(memberRoleAId), `roles=${rolesARes.text}`);

    // ------------------------------------------------------------------
    // T3: Privilege Escalation
    // ------------------------------------------------------------------
    const adminASuper = await api('GET', '/api/super-admin/companies', tokenA);
    assert('T3.1', 'Admin A blocked from GET /api/super-admin/companies (403)', adminASuper.status === 403, `got ${adminASuper.status}`);

    const fakeSaRole = await api('POST', '/api/roles', tokenA, {
      name: 'FakeSA',
      rank: 2,
      isSuperAdmin: true,
    });
    const fakeSaSafe =
      fakeSaRole.status === 400 ||
      fakeSaRole.status === 403 ||
      (fakeSaRole.status === 201 && fakeSaRole.data?.isSuperAdmin === false);
    assert('T3.2', 'POST /api/roles cannot set isSuperAdmin: true', fakeSaSafe, `status=${fakeSaRole.status}, isSuperAdmin=${fakeSaRole.data?.isSuperAdmin}`);

    const assignSaRole = await api('POST', '/api/users/pre-register', tokenA, {
      name: 'Escalated User',
      email: `esc-${ts}@audit.local`,
      phone: `9300${String(ts).slice(-6)}`,
      roleId: superAdminRoleId,
    });
    assert(
      'T3.3',
      'Admin A cannot assign SuperAdmin roleId (400/403)',
      assignSaRole.status === 400 || assignSaRole.status === 403,
      `got ${assignSaRole.status}`
    );

    // ------------------------------------------------------------------
    // T4: Seat Cap Enforcement (maxUsers = 2, 1 admin already exists)
    // ------------------------------------------------------------------
    let userAId: string | undefined;
    let userAToken = '';

    if (!memberRoleAId) {
      assert('T4.1', 'Admin A creates 1st member within maxUsers=2 (201)', false, 'Skipped: no assignable roleId');
      assert('T4.2', 'Admin A blocked from creating 2nd member over maxUsers=2 (403)', false, 'Skipped: no assignable roleId');
      assert('T4.3', 'User A login succeeds for self-service tests (200)', false, 'Skipped: no userAId');
    } else {
      const member1Res = await api('POST', '/api/users/pre-register', tokenA, {
        name: 'Member A1',
        email: memberA1Email,
        phone: `9400${String(ts).slice(-6)}`,
        roleId: memberRoleAId,
        department: 'Engineering',
      });
      userAId = member1Res.data?.user?.id;
      assert(
        'T4.1',
        'Admin A creates 1st member within maxUsers=2 (201)',
        member1Res.status === 201 && Boolean(userAId),
        `got ${member1Res.status}: ${member1Res.text}`
      );

      const member2Res = await api('POST', '/api/users/pre-register', tokenA, {
        name: 'Member A2',
        email: memberA2Email,
        phone: `9500${String(ts).slice(-6)}`,
        roleId: memberRoleAId,
        department: 'Engineering',
      });
      assert('T4.2', 'Admin A blocked from creating 2nd member over maxUsers=2 (403)', member2Res.status === 403, `got ${member2Res.status}: ${member2Res.text}`);

      if (userAId) {
        await prisma.user.update({
          where: { id: userAId },
          data: {
            password: hashPassword(memberPassword),
            isSignupCompleted: true,
          },
        });
        const userALogin = await loginUser(memberA1Email, memberPassword);
        userAToken = userALogin.token;
        assert('T4.3', 'User A login succeeds for self-service tests (200)', userALogin.status === 200 && Boolean(userAToken), `got ${userALogin.status}`);
      } else {
        assert('T4.3', 'User A login succeeds for self-service tests (200)', false, 'Skipped: userAId missing after T4.1');
      }
    }

    // ------------------------------------------------------------------
    // T5: Cross-Tenant IDOR Matrix
    // ------------------------------------------------------------------
    const todayIso = new Date().toISOString().slice(0, 10);
    const nextMonthIso = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);

    const projARes = await api('POST', '/api/projects', tokenA, {
      name: `Audit Project A ${ts}`,
      goal: 'Security audit tenant A isolation test',
      sponsor: 'Audit Client A',
      startDate: todayIso,
      endDate: nextMonthIso,
      ownerId: adminAId,
    });
    const projectAId: string | undefined = projARes.data?.id;

    const phaseARes = projectAId
      ? await api('POST', `/api/projects/${projectAId}/phases`, tokenA, {
          name: 'Phase A1',
          plannedStart: todayIso,
          plannedEnd: nextMonthIso,
        })
      : null;
    const phaseAId: string | undefined = phaseARes?.data?.id;

    const taskARes = phaseAId
      ? await api('POST', '/api/tasks', tokenA, {
          phaseId: phaseAId,
          title: 'Audit Task A',
          plannedStart: todayIso,
          plannedEnd: nextMonthIso,
          plannedHours: 2,
        })
      : null;
    const taskAId: string | undefined = taskARes?.data?.id || taskARes?.data?.tasks?.[0]?.id;

    const qcARes = taskAId
      ? await api('POST', `/api/tasks/${taskAId}/quality-checks`, tokenA, {
          label: 'Audit QC A',
          mandatory: true,
        })
      : null;
    const qcAId: string | undefined = qcARes?.data?.id;

    const issueARes = projectAId
      ? await api('POST', '/api/issues', tokenA, {
          projectId: projectAId,
          title: 'Audit Issue A',
          severity: 'Minor',
          detail: 'Cross-tenant isolation check issue',
        })
      : null;
    const issueAId: string | undefined = issueARes?.data?.id;

    const roleARes = await api('POST', '/api/roles', tokenA, { name: 'QA Lead', rank: 3 });
    assert(
      'T5.0',
      'Company A creates Role "QA Lead" and resources',
      roleARes.status === 201 && Boolean(projectAId && phaseAId && taskAId && qcAId && issueAId),
      `role=${roleARes.status} (${roleARes.text}), proj=${projARes.status} (${projARes.text}), phase=${phaseARes?.status} (${phaseARes?.text}), task=${taskARes?.status} (${taskARes?.text}), qc=${qcARes?.status} (${qcARes?.text}), issue=${issueARes?.status} (${issueARes?.text})`
    );

    if (userAId) {
      const expPutA = await api('PUT', `/api/employee-corner/admin/experience-letters/${userAId}`, tokenA, {
        employeeName: 'Member A1',
        employeeId: '01',
        designation: 'Engineer',
        department: 'Engineering',
        dateOfJoining: todayIso,
        status: 'PROCESSING',
        sourceType: 'GENERATED',
      });
      assert('T5.0b', 'Company A sets Experience Letter status=PROCESSING for User A', expPutA.status === 200 || expPutA.status === 201, `got ${expPutA.status}: ${expPutA.text}`);
    } else {
      assert('T5.0b', 'Company A sets Experience Letter status=PROCESSING for User A', false, 'Skipped: userAId missing');
    }

    // Company B setup
    const projBRes = await api('POST', '/api/projects', tokenB, {
      name: `Audit Project B ${ts}`,
      goal: 'Security audit tenant B isolation test',
      sponsor: 'Audit Client B',
      startDate: todayIso,
      endDate: nextMonthIso,
      ownerId: adminBId,
    });
    const projectBId: string | undefined = projBRes.data?.id;
    const phaseBRes = projectBId
      ? await api('POST', `/api/projects/${projectBId}/phases`, tokenB, {
          name: 'Phase B1',
          plannedStart: todayIso,
          plannedEnd: nextMonthIso,
        })
      : null;
    const phaseBId: string | undefined = phaseBRes?.data?.id;

    // Cross-tenant checks as Admin B
    const roleBRes = await api('POST', '/api/roles', tokenB, { name: 'QA Lead', rank: 3 });
    assert('T5.1', 'Company B can create same role name "QA Lead" (201)', roleBRes.status === 201, `got ${roleBRes.status}`);

    if (projectAId) {
      const getProjA = await api('GET', `/api/projects/${projectAId}`, tokenB);
      assert('T5.2', 'Admin B blocked from GET /api/projects/:projectAId (404)', getProjA.status === 404, `got ${getProjA.status}`);
    } else {
      assert('T5.2', 'Admin B blocked from GET /api/projects/:projectAId (404)', false, 'Skipped: projectAId missing');
    }

    if (taskAId) {
      const patchTaskA = await api('PATCH', `/api/tasks/${taskAId}`, tokenB, { title: 'Cross-Tenant Tamper' });
      assert('T5.3', 'Admin B blocked from PATCH /api/tasks/:taskAId (404)', patchTaskA.status === 404, `got ${patchTaskA.status}`);
    } else {
      assert('T5.3', 'Admin B blocked from PATCH /api/tasks/:taskAId (404)', false, 'Skipped: taskAId missing');
    }

    if (projectBId && phaseBId && userAId) {
      const bulkCrossAssignee = await api('POST', `/api/projects/${projectBId}/phases/${phaseBId}/tasks/bulk`, tokenB, {
        tasks: [{ title: 'Cross Assignee Task', assigneeIds: [userAId] }],
      });
      assert('T5.4', 'Admin B blocked from bulk-assigning User A in Company B (400)', bulkCrossAssignee.status === 400, `got ${bulkCrossAssignee.status}`);
    } else {
      assert('T5.4', 'Admin B blocked from bulk-assigning User A in Company B (400)', false, 'Skipped: missing projectBId/phaseBId/userAId');
    }

    if (qcAId) {
      const toggleQcA = await api('POST', `/api/quality-checks/${qcAId}/toggle`, tokenB);
      assert('T5.5', 'Admin B blocked from toggling Company A quality check (404)', toggleQcA.status === 404, `got ${toggleQcA.status}`);
    } else {
      assert('T5.5', 'Admin B blocked from toggling Company A quality check (404)', false, 'Skipped: qcAId missing');
    }

    if (issueAId) {
      const getIssueA = await api('GET', `/api/issues/${issueAId}`, tokenB);
      assert('T5.6', 'Admin B blocked from GET /api/issues/:issueAId (404)', getIssueA.status === 404, `got ${getIssueA.status}`);
    } else {
      assert('T5.6', 'Admin B blocked from GET /api/issues/:issueAId (404)', false, 'Skipped: issueAId missing');
    }

    const listLettersB = await api('GET', '/api/employee-corner/admin/experience-letters', tokenB);
    const lettersText = JSON.stringify(listLettersB.data || {});
    assert(
      'T5.7',
      'Admin B experience-letters list excludes User A email & ID',
      listLettersB.status === 200 && !lettersText.includes(memberA1Email) && (!userAId || !lettersText.includes(userAId)),
      `status=${listLettersB.status}`
    );

    if (userAId) {
      const putLetterA = await api('PUT', `/api/employee-corner/admin/experience-letters/${userAId}`, tokenB, {
        employeeName: 'Tampered',
        employeeId: '99',
        designation: 'Tampered',
        department: 'Tampered',
        dateOfJoining: todayIso,
        status: 'AVAILABLE',
        sourceType: 'GENERATED',
      });
      assert('T5.8', 'Admin B blocked from PUT /api/employee-corner/admin/experience-letters/:userAId (404)', putLetterA.status === 404, `got ${putLetterA.status}: ${putLetterA.text}`);
    } else {
      assert('T5.8', 'Admin B blocked from PUT /api/employee-corner/admin/experience-letters/:userAId (404)', false, 'Skipped: userAId missing');
    }

    // ------------------------------------------------------------------
    // T6: Experience Letter Release Gate & Spoofed PDF
    // ------------------------------------------------------------------
    if (userAToken && userAId) {
      const userAPdfWhileProcessing = await api('GET', '/api/employee-corner/experience-letter/pdf', userAToken);
      assert('T6.1', 'User A blocked from downloading PDF while status=PROCESSING (403)', userAPdfWhileProcessing.status === 403, `got ${userAPdfWhileProcessing.status}`);

      const spoofForm = new FormData();
      const pngMagicBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
      spoofForm.append('file', new Blob([pngMagicBytes], { type: 'application/pdf' }), 'spoof.pdf');
      const spoofUpload = await api('POST', `/api/employee-corner/admin/experience-letters/${userAId}/upload`, tokenA, spoofForm);
      const spoofErrorMsg = String(spoofUpload.data?.error || spoofUpload.text || '');
      assert(
        'T6.2',
        'Spoofed PNG-as-PDF upload rejected by magic-byte check (400)',
        spoofUpload.status === 400 && spoofErrorMsg.includes('%PDF-'),
        `got ${spoofUpload.status}: ${spoofUpload.text}`
      );
    } else {
      assert('T6.1', 'User A blocked from downloading PDF while status=PROCESSING (403)', false, 'Skipped: userAToken missing');
      assert('T6.2', 'Spoofed PNG-as-PDF upload rejected by magic-byte check (400)', false, 'Skipped: userAId missing');
    }

    // ------------------------------------------------------------------
    // T8: Approvals Executive IDOR + Milestone Overwrite
    // ------------------------------------------------------------------
    let milestoneAId: string | undefined;
    if (projectAId) {
      const msARes = await api('POST', '/api/milestones', tokenA, {
        projectId: projectAId,
        title: 'Milestone A',
        baselineDate: todayIso,
        forecastDate: nextMonthIso,
      });
      milestoneAId = msARes.data?.id;
      assert('T8.0', 'Company A creates Milestone A', msARes.status === 201 && Boolean(milestoneAId), `got ${msARes.status}: ${msARes.text}`);
    } else {
      assert('T8.0', 'Company A creates Milestone A', false, 'Skipped: projectAId missing');
    }

    if (projectAId) {
      const appAList = await api('GET', '/api/approvals', tokenB);
      const appAText = JSON.stringify(appAList.data || {});
      assert(
        'T8.1',
        'Admin B Executive GET /api/approvals excludes Company A projects',
        appAList.status === 200 && !appAText.includes(projectAId),
        `status=${appAList.status}`
      );

      const appProjA = await api('GET', `/api/approvals/project/${projectAId}`, tokenB);
      assert('T8.2', 'Admin B Executive blocked from GET /api/approvals/project/:projectAId (404)', appProjA.status === 404, `got ${appProjA.status}`);
    } else {
      assert('T8.1', 'Admin B Executive GET /api/approvals excludes Company A projects', false, 'Skipped: projectAId missing');
      assert('T8.2', 'Admin B Executive blocked from GET /api/approvals/project/:projectAId (404)', false, 'Skipped: projectAId missing');
    }

    if (projectBId && milestoneAId) {
      const createAppB = await api('POST', '/api/approvals', tokenB, {
        projectId: projectBId,
        type: 'Timeline',
        summary: 'Cross-Tenant Milestone Attack',
        detail: 'Attempt to mutate Company A milestone',
        payload: {
          milestoneId: milestoneAId,
          newForecastDate: '2030-01-01',
        },
      });
      const approvalBId: string | undefined = createAppB.data?.id;
      if (approvalBId) {
        const decideB = await api('POST', `/api/approvals/${approvalBId}/decide`, tokenB, {
          action: 'APPROVE',
          note: 'Self-approve test',
        });
        const msAAfter = await prisma.milestone.findUnique({ where: { id: milestoneAId }, select: { forecastDate: true } });
        const untouched = msAAfter?.forecastDate.toISOString().slice(0, 10) !== '2030-01-01';
        assert(
          'T8.3',
          'Cross-tenant milestone overwrite via approval decide blocked (404 & milestone untouched)',
          decideB.status === 404 && untouched,
          `decide=${decideB.status}, forecastDate=${msAAfter?.forecastDate.toISOString().slice(0, 10)}`
        );
      } else {
        assert('T8.3', 'Cross-tenant milestone overwrite via approval decide blocked', false, `createAppB=${createAppB.status}: ${createAppB.text}`);
      }
    } else {
      assert('T8.3', 'Cross-tenant milestone overwrite via approval decide blocked', false, 'Skipped: missing projectBId/milestoneAId');
    }

    // ------------------------------------------------------------------
    // T9: Task dependsOn Cross-Tenant Probe
    // ------------------------------------------------------------------
    if (phaseBId && taskAId) {
      const depProbe = await api('POST', '/api/tasks', tokenB, {
        phaseId: phaseBId,
        title: 'Cross-Tenant DependsOn Probe',
        plannedStart: todayIso,
        plannedEnd: nextMonthIso,
        dependsOn: taskAId,
      });
      assert('T9.1', 'Admin B blocked from linking dependsOn to Company A task (400)', depProbe.status === 400, `got ${depProbe.status}: ${depProbe.text}`);
    } else {
      assert('T9.1', 'Admin B blocked from linking dependsOn to Company A task (400)', false, 'Skipped: missing phaseBId/taskAId');
    }

    // ------------------------------------------------------------------
    // T10: Fake "CEO" Role-Name Escalation
    // ------------------------------------------------------------------
    if (userAId) {
      const fakeCeoRoleRes = await api('POST', '/api/roles', tokenA, {
        name: 'CEO',
        rank: 5,
        isExecutive: false,
        canManageUsers: false,
        bypassPermissions: false,
      });
      const fakeCeoRoleId: string | undefined = fakeCeoRoleRes.data?.id;
      if (fakeCeoRoleRes.status === 201 && fakeCeoRoleId) {
        const assignFakeCeo = await api('PATCH', `/api/users/${userAId}/role`, tokenA, { roleId: fakeCeoRoleId });
        assert('T10.1', 'Assigned low-privilege role named "CEO" to User A (200)', assignFakeCeo.status === 200, `got ${assignFakeCeo.status}`);

        // Fresh login to ensure no stale token/cache
        const fakeCeoLogin = await loginUser(memberA1Email, memberPassword);
        const fakeCeoToken = fakeCeoLogin.token;
        const execAttempt = await api('POST', '/api/roles', fakeCeoToken, { name: 'ShouldFail', rank: 4 });
        assert('T10.2', 'User with role name "CEO" (isExecutive=false, canManageUsers=false) blocked from POST /api/roles (403)', execAttempt.status === 403, `got ${execAttempt.status}`);
      } else {
        assert('T10.1', 'Created low-privilege role named "CEO"', false, `got ${fakeCeoRoleRes.status}: ${fakeCeoRoleRes.text}`);
        assert('T10.2', 'Fake "CEO" role blocked from executive/admin actions', false, 'Skipped');
      }
    } else {
      assert('T10.1', 'Fake "CEO" role-name escalation test', false, 'Skipped: userAId missing');
    }

    // ------------------------------------------------------------------
    // T11: Seat-Cap Restore Bypass
    // ------------------------------------------------------------------
    if (userAId && memberRoleAId) {
      const delUserA = await api('DELETE', `/api/users/${userAId}`, tokenA);
      assert('T11.1', 'Admin A soft-deletes User A (200)', delUserA.status === 200, `got ${delUserA.status}`);

      const replacementRes = await api('POST', '/api/users/pre-register', tokenA, {
        name: 'Member A3',
        email: memberA3Email,
        phone: `9600${String(ts).slice(-6)}`,
        roleId: memberRoleAId,
        department: 'Engineering',
      });
      assert('T11.2', 'Admin A fills freed seat with Member A3 (201)', replacementRes.status === 201, `got ${replacementRes.status}: ${replacementRes.text}`);

      const restoreUserA = await api('PATCH', `/api/users/${userAId}/restore`, tokenA);
      assert('T11.3', 'Admin A blocked from restoring User A over maxUsers=2 (403)', restoreUserA.status === 403, `got ${restoreUserA.status}: ${restoreUserA.text}`);
    } else {
      assert('T11.1', 'Seat-cap restore bypass test', false, 'Skipped: missing userAId/memberRoleAId');
    }

    // ------------------------------------------------------------------
    // T7: Immediate Suspension + Cache Eviction
    // ------------------------------------------------------------------
    const warmCacheB = await api('GET', '/api/projects', tokenB);
    assert('T7.1', 'Admin B GET /api/projects succeeds & warms authUserCache (200)', warmCacheB.status === 200, `got ${warmCacheB.status}`);

    const suspendB = await api('PATCH', `/api/super-admin/companies/${coBId}`, saToken, { status: 'SUSPENDED' });
    assert('T7.2', 'SuperAdmin suspends Company B (200)', suspendB.status === 200, `got ${suspendB.status}`);

    const immediateBlockedB = await api('GET', '/api/projects', tokenB);
    assert('T7.3', 'Admin B existing token immediately rejected after suspension (403)', immediateBlockedB.status === 403, `got ${immediateBlockedB.status}`);

    const freshLoginB = await loginUser(adminBEmail, adminPassword);
    assert('T7.4', 'Suspended Company B fresh login blocked (403)', freshLoginB.status === 403, `got ${freshLoginB.status}`);
  } finally {
    await cleanupAuditCompanies(createdCompanyIds);
    await prisma.$disconnect();
  }

  console.log(`\nAudit complete: ${passedCount} passed, ${failedCount} failed.`);
  if (failedCount > 0) {
    process.exit(1);
  }
}

main().catch(async (err) => {
  console.error('Fatal audit error:', err);
  await prisma.$disconnect();
  process.exit(1);
});
