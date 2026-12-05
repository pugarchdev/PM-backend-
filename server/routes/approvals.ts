import { Router, Response } from 'express';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest, requireAuth } from '../auth.js';
import { determineApprovalRoute } from '../../lib/calculations.js';
import { formatCurrency } from '../../lib/currency.js';
import { createNotification } from '../services/notificationService.js';
import { getUserHierarchyContext, canManageProject, canViewProject } from '../services/authorizationService.js';
import { requireTenantContext } from '../middleware/tenant.js';

const router = Router();
router.use(requireTenantContext);

// GET /api/approvals/summary — Fast aggregation of approval metrics
router.get('/summary', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const ctx = await getUserHierarchyContext(user.id);
    const { projectId } = req.query;

    let whereClause: any = { project: { companyId: req.tenantId! } };
    if (projectId && projectId !== 'ALL') {
      const targetProjectId = String(projectId);
      if (!canViewProject(ctx, targetProjectId)) {
        return res.status(403).json({ error: 'Forbidden: You do not have access to this project.' });
      }
      whereClause.projectId = targetProjectId;
    } else if (!ctx.isExecutive) {
      whereClause = {
        project: { companyId: req.tenantId! },
        OR: [
          { approverId: user.id },
          { requestedBy: user.id },
          { projectId: { in: ctx.authorizedProjectIds } },
          ...(ctx.allSubordinateIds.length > 0 ? [{ requestedBy: { in: ctx.allSubordinateIds } }] : []),
        ],
      };
    }

    const [stateGroups, actionableCount, total] = await Promise.all([
      prisma.approvalRequest.groupBy({
        by: ['state'],
        where: whereClause,
        _count: { id: true },
      }),
      prisma.approvalRequest.count({
        where: {
          ...whereClause,
          approverId: user.id,
          state: 'Pending',
        },
      }),
      prisma.approvalRequest.count({ where: whereClause }),
    ]);

    const byState: Record<string, number> = {
      Pending: 0,
      Approved: 0,
      Rejected: 0,
    };
    stateGroups.forEach((g) => {
      byState[g.state] = g._count.id;
    });

    res.json({
      total,
      pendingCount: byState['Pending'] || 0,
      approvedCount: byState['Approved'] || 0,
      rejectedCount: byState['Rejected'] || 0,
      actionableCount,
    });
  } catch (error) {
    console.error('Failed to get approvals summary:', error);
    res.status(500).json({ error: 'Failed to retrieve approvals summary' });
  }
});

// GET /api/approvals — List approvals awaiting current user or requested by user
router.get('/', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const {
      filter, // 'actionable' | 'all' | 'mine'
      projectId,
      type,
      state,
      page,
      limit,
    } = req.query;

    const ctx = await getUserHierarchyContext(user.id);
    const baseTenantFilter = { project: { companyId: req.tenantId! } };
    let whereClause: any = { ...baseTenantFilter };

    if (filter === 'actionable') {
      whereClause = { ...baseTenantFilter, approverId: user.id, state: 'Pending' };
    } else if (filter === 'mine') {
      whereClause = { ...baseTenantFilter, requestedBy: user.id };
    } else if (ctx.isExecutive) {
      whereClause = { ...baseTenantFilter }; // Executive sees all approvals in their company
    } else {
      whereClause = {
        ...baseTenantFilter,
        OR: [
          { approverId: user.id },
          { requestedBy: user.id },
          { projectId: { in: ctx.authorizedProjectIds } },
          ...(ctx.allSubordinateIds.length > 0 ? [{ requestedBy: { in: ctx.allSubordinateIds } }] : []),
        ],
      };
    }

    if (projectId && projectId !== 'ALL') {
      const targetProjectId = String(projectId);
      const targetProject = await prisma.project.findFirst({
        where: { id: targetProjectId, companyId: req.tenantId! },
        select: { id: true },
      });
      if (!targetProject) {
        return res.status(404).json({ error: 'Project not found' });
      }
      if (!ctx.isExecutive && !canViewProject(ctx, targetProjectId)) {
        return res.status(403).json({ error: 'Forbidden: You do not have access to this project.' });
      }
      whereClause.projectId = targetProjectId;
    }
    if (type && type !== 'ALL') {
      whereClause.type = String(type);
    }
    if (state && state !== 'ALL') {
      whereClause.state = String(state);
    }

    const selectProjection = {
      id: true,
      projectId: true,
      type: true,
      summary: true,
      detail: true,
      impact: true,
      requestedBy: true,
      requestedAt: true,
      approverId: true,
      state: true,
      decidedAt: true,
      decisionNote: true,
      payload: true,
      version: true,
      previousRequestId: true,
      project: { select: { id: true, name: true, ownerId: true, sponsor: true } },
      requester: { select: { id: true, name: true, role: true, avatarUrl: true } },
      approver: { select: { id: true, name: true, role: true, avatarUrl: true } },
    };

    const isPaginated = page !== undefined || limit !== undefined;
    const pageNum = Math.max(1, parseInt(String(page || '1'), 10) || 1);
    const take = limit ? Math.max(1, Math.min(100, parseInt(String(limit), 10) || 50)) : 50;
    const skip = (pageNum - 1) * take;

    if (isPaginated) {
      const [total, approvals] = await Promise.all([
        prisma.approvalRequest.count({ where: whereClause }),
        prisma.approvalRequest.findMany({
          where: whereClause,
          select: selectProjection,
          orderBy: { requestedAt: 'desc' },
          skip,
          take,
        }),
      ]);

      const totalPages = Math.ceil(total / take) || 1;
      res.setHeader('X-Total-Count', String(total));
      return res.json({
        approvals,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages,
        },
      });
    }

    const approvals = await prisma.approvalRequest.findMany({
      where: whereClause,
      select: selectProjection,
      orderBy: { requestedAt: 'desc' },
    });

    res.setHeader('X-Total-Count', String(approvals.length));
    res.json(approvals);
  } catch (error) {
    console.error('Failed to get approvals:', error);
    res.status(500).json({ error: 'Failed to retrieve approval requests' });
  }
});

// GET /api/projects/:id/approvals — List approvals for a specific project
router.get('/project/:projectId', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { projectId } = req.params;
    const user = req.user!;
    const ctx = await getUserHierarchyContext(user.id);

    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId: req.tenantId! },
      select: { id: true, ownerId: true },
    });
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }

    if (!ctx.isExecutive) {
      const isOwner = project.ownerId === user.id ? project : null;
      const isMember = await prisma.projectMembership.findUnique({
        where: { projectId_userId: { projectId, userId: user.id } },
      });
      if (!isOwner && !isMember) {
        return res.status(403).json({ error: 'You do not have access to view approvals for this project.' });
      }
    }

    const approvals = await prisma.approvalRequest.findMany({
      where: { projectId, project: { companyId: req.tenantId! } },
      orderBy: { requestedAt: 'desc' },
      include: {
        project: { select: { id: true, name: true, ownerId: true } },
        requester: { select: { id: true, name: true, role: true, avatarUrl: true } },
        approver: { select: { id: true, name: true, role: true, avatarUrl: true } },
      },
    });

    res.json(approvals);
  } catch (error) {
    console.error('Failed to get project approvals:', error);
    res.status(500).json({ error: 'Failed to retrieve approvals' });
  }
});

// POST /api/approvals — Submit a new approval request
router.post('/', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const {
      projectId,
      type, // 'Budget' | 'Timeline' | 'Scope'
      summary,
      detail,
      impact,
      requestedAmount,
      movesBaselinedMilestone,
      payload,
    } = req.body;

    if (!projectId || !type || !summary || !detail) {
      return res.status(400).json({ error: 'projectId, type, summary, and detail are required' });
    }

    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId: req.tenantId! },
      include: { owner: true },
    });

    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    if (!ctx.isExecutive) {
      const isOwner = project.ownerId === user.id;
      const isMember = await prisma.projectMembership.findUnique({
        where: { projectId_userId: { projectId, userId: user.id } },
      });
      if (!isOwner && !isMember) {
        return res.status(403).json({ error: 'You do not have access to submit approvals for this project.' });
      }
    }

    if (type === 'Budget') {
      const isOwner = project.ownerId === user.id;
      if (ctx.roleRank >= 3 && !isOwner && !ctx.isExecutive) {
        return res.status(403).json({ error: 'Employees are not authorized to submit budget approval requests.' });
      }
    }

    // Find an executive in the same company for routing
    const ceo = await prisma.user.findFirst({
      where: {
        companyId: req.tenantId!,
        deletedAt: null,
        roleDefinition: { isExecutive: true, isActive: true, isSuperAdmin: false },
      },
    });
    const ceoId = ceo?.id || project.ownerId;

    // Apply strict server-authoritative routing rules
    const route = determineApprovalRoute({
      type: type as any,
      requestedAmount: Number(requestedAmount) || 0,
      projectContingency: project.contingency,
      movesBaselinedMilestone: !!movesBaselinedMilestone,
      requesterId: user.id,
      requesterRole: user.role as any,
      projectOwnerId: project.ownerId,
      ceoId,
      sponsorName: project.sponsor,
    });

    const approval = await prisma.approvalRequest.create({
      data: {
        projectId,
        type,
        summary,
        detail,
        impact: impact || (route.escalationReason ? `[Route note: ${route.escalationReason}]` : 'Standard approval workflow'),
        requestedBy: user.id,
        approverId: route.designatedApproverId,
        state: 'Pending',
        payload: typeof payload === 'string' ? payload : JSON.stringify(payload || {}),
        version: 1,
      },
      include: {
        project: { select: { id: true, name: true, ownerId: true } },
        requester: { select: { id: true, name: true, role: true } },
        approver: { select: { id: true, name: true, role: true } },
      },
    });

    // Notify the designated approver
    await createNotification({
      companyId: req.tenantId!,
      userId: route.designatedApproverId,
      projectId,
      title: `Approval Required: ${summary}`,
      message: `${user.name} submitted a ${type} request for "${project.name}".`,
      type: 'approval_awaiting',
      linkUrl: `/projects/${projectId}?tab=approvals`,
      isPush: true,
    });

    res.status(201).json(approval);
  } catch (error) {
    console.error('Failed to create approval request:', error);
    res.status(500).json({ error: 'Failed to create approval request' });
  }
});

// POST /api/approvals/:id/decide — Approve or Send Back
router.post('/:id/decide', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { action, decisionNote } = req.body; // action: 'APPROVE' | 'SEND_BACK'
    const user = req.user!;

    if (action !== 'APPROVE' && action !== 'SEND_BACK') {
      return res.status(400).json({ error: 'action must be APPROVE or SEND_BACK' });
    }

    const approval = await prisma.approvalRequest.findFirst({
      where: { id, project: { companyId: req.tenantId! } },
      include: {
        project: true,
        requester: true,
      },
    });

    if (!approval) {
      return res.status(404).json({ error: 'Approval request not found' });
    }

    if (approval.state !== 'Pending') {
      return res.status(400).json({ error: `Request is already in '${approval.state}' state.` });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const isExecutive = ctx.isExecutive;
    const isProjectOwner = approval.project.ownerId === user.id;
    const isDesignatedApprover = user.id === approval.approverId;
    const isAuthorizedManager =
      ctx.allSubordinateIds.includes(approval.requestedBy) &&
      ctx.authorizedProjectIds.includes(approval.projectId);

    const canDecide = isExecutive || isProjectOwner || isDesignatedApprover || isAuthorizedManager;
    if (!canDecide) {
      return res.status(403).json({ error: 'You are not authorized to decide this request.' });
    }

    const now = new Date();

    if (action === 'SEND_BACK') {
      // Sent back is NOT rejection. Requester can revise and resubmit.
      const updated = await prisma.approvalRequest.update({
        where: { id },
        data: {
          state: 'Sent back',
          decidedAt: now,
          decisionNote: decisionNote || 'Sent back for revisions.',
        },
        include: {
          requester: { select: { id: true, name: true } },
          project: { select: { id: true, name: true } },
        },
      });

      // Notify requester
      await createNotification({
        userId: approval.requestedBy,
        projectId: approval.projectId,
        title: `Request Sent Back: ${approval.summary}`,
        message: `${user.name} sent back your ${approval.type} request: "${decisionNote || 'Revisions required'}"`,
        type: 'approval_decision',
        linkUrl: `/projects/${approval.projectId}?tab=approvals`,
        isPush: true,
      });

      return res.json(updated);
    }

    // ACTION === 'APPROVE'
    const updated = await prisma.approvalRequest.update({
      where: { id },
      data: {
        state: 'Approved',
        decidedAt: now,
        decisionNote: decisionNote || 'Approved',
      },
      include: {
        requester: { select: { id: true, name: true } },
        project: { select: { id: true, name: true } },
      },
    });

    // Apply the approved change to project state
    let payloadData: any = {};
    try {
      payloadData = JSON.parse(approval.payload || '{}');
    } catch (e) {
      payloadData = {};
    }

    let changeLogDetails = `${approval.type} change approved by ${user.name}: ${approval.summary}`;

    if (approval.type === 'Budget') {
      const budgetDelta = Number(payloadData.budgetIncrease) || 0;
      const contingencyDelta = Number(payloadData.contingencyIncrease) || 0;
      if (budgetDelta !== 0 || contingencyDelta !== 0) {
        await prisma.project.update({
          where: { id: approval.projectId },
          data: {
            plannedBudget: { increment: budgetDelta },
            contingency: { increment: contingencyDelta },
          },
        });
        changeLogDetails += ` (Planned Budget +${formatCurrency(budgetDelta)}, Contingency +${formatCurrency(contingencyDelta)})`;
      }
    } else if (approval.type === 'Timeline') {
      if (payloadData.milestoneId && payloadData.newForecastDate) {
        const verifiedMilestone = await prisma.milestone.findFirst({
          where: {
            id: String(payloadData.milestoneId),
            projectId: approval.projectId,
            project: { companyId: req.tenantId! },
          },
          select: { id: true },
        });
        if (!verifiedMilestone) {
          return res.status(404).json({ error: 'Target milestone not found in this project.' });
        }
        await prisma.milestone.update({
          where: { id: verifiedMilestone.id },
          data: { forecastDate: new Date(payloadData.newForecastDate) },
        });
        changeLogDetails += ` (Milestone updated to ${payloadData.newForecastDate})`;
      }
    }

    // Record in Change Log
    await prisma.changeLogEntry.create({
      data: {
        projectId: approval.projectId,
        what: `${approval.type} Change Approved`,
        fromValue: approval.state,
        toValue: 'Approved',
        actorId: user.id,
        at: now,
        sourceType: approval.type.toUpperCase(),
        sourceId: approval.id,
        action: `APPROVED_${approval.type.toUpperCase()}`,
        details: changeLogDetails,
        changedBy: user.name,
      },
    });

    // Notify requester
    await createNotification({
      userId: approval.requestedBy,
      projectId: approval.projectId,
      title: `Request Approved: ${approval.summary}`,
      message: `${user.name} approved your ${approval.type} request.`,
      type: 'approval_decision',
      linkUrl: `/projects/${approval.projectId}?tab=approvals`,
      isPush: true,
    });

    res.json(updated);
  } catch (error) {
    console.error('Failed to decide approval request:', error);
    res.status(500).json({ error: 'Failed to process approval decision' });
  }
});

// POST /api/approvals/:id/resubmit — Revise and resubmit a "Sent back" request
router.post('/:id/resubmit', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const user = req.user!;
    const { summary, detail, impact, payload } = req.body;

    const prevRequest = await prisma.approvalRequest.findFirst({
      where: { id, project: { companyId: req.tenantId! } },
      include: { project: true },
    });

    if (!prevRequest) {
      return res.status(404).json({ error: 'Original approval request not found' });
    }

    if (prevRequest.requestedBy !== user.id && !user.isExecutive) {
      return res.status(403).json({ error: 'Only the original requester can revise and resubmit this request.' });
    }

    if (prevRequest.state !== 'Sent back') {
      return res.status(400).json({ error: 'Only requests in "Sent back" state can be resubmitted.' });
    }

    // Create a new revision version
    const newVersion = prevRequest.version + 1;
    const newApproval = await prisma.approvalRequest.create({
      data: {
        projectId: prevRequest.projectId,
        type: prevRequest.type,
        summary: summary || prevRequest.summary,
        detail: detail || prevRequest.detail,
        impact: impact || prevRequest.impact,
        requestedBy: user.id,
        approverId: prevRequest.approverId,
        state: 'Pending',
        payload: payload ? (typeof payload === 'string' ? payload : JSON.stringify(payload)) : prevRequest.payload,
        version: newVersion,
        previousRequestId: prevRequest.id,
      },
      include: {
        project: { select: { id: true, name: true } },
        requester: { select: { id: true, name: true, role: true } },
        approver: { select: { id: true, name: true, role: true } },
      },
    });

    // Notify approver
    await createNotification({
      companyId: req.tenantId!,
      userId: prevRequest.approverId,
      projectId: prevRequest.projectId,
      title: `Revised Request (v${newVersion}): ${newApproval.summary}`,
      message: `${user.name} revised and resubmitted a ${prevRequest.type} request.`,
      type: 'approval_awaiting',
      linkUrl: `/projects/${prevRequest.projectId}?tab=approvals`,
      isPush: true,
    });

    res.status(201).json(newApproval);
  } catch (error) {
    console.error('Failed to resubmit approval:', error);
    res.status(500).json({ error: 'Failed to resubmit request' });
  }
});

export default router;
