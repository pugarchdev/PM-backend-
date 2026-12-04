import { Router, Response } from 'express';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest, requireAuth } from '../auth.js';
import { requireTenantContext } from '../middleware/tenant.js';
import { MilestoneCreateSchema } from '../../lib/validators.js';
import { getUserHierarchyContext, canManageMilestones } from '../services/authorizationService.js';

const router = Router();
router.use(requireTenantContext);

// POST /api/milestones - Create milestone (CEO, CTO, and Project Owner)
router.post('/', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const validation = MilestoneCreateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || 'Invalid input' });
    }

    const project = await prisma.project.findFirst({
      where: { id: validation.data.projectId, companyId: req.tenantId! },
    });

    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    if (!canManageMilestones(ctx, project)) {
      return res.status(403).json({ error: 'Forbidden: You do not have permission to manage milestones for this project.' });
    }

    const baselineDate = new Date(validation.data.baselineDate);
    const forecastDate = new Date(validation.data.forecastDate);
    const pStart = new Date(project.startDate).getTime();
    const pEnd = new Date(project.endDate).getTime();

    // BUSINESS RULE: Milestone date must be inside project window!
    if (baselineDate.getTime() < pStart || baselineDate.getTime() > pEnd) {
      return res.status(400).json({
        error: `Milestone baseline date (${baselineDate.toISOString().slice(0, 10)}) must fall within the project window (${project.startDate.toISOString().slice(0, 10)} to ${project.endDate.toISOString().slice(0, 10)}).`,
      });
    }

    if (forecastDate.getTime() < pStart || forecastDate.getTime() > pEnd) {
      return res.status(400).json({
        error: `Milestone forecast date (${forecastDate.toISOString().slice(0, 10)}) must fall within the project window.`,
      });
    }

    const milestone = await prisma.milestone.create({
      data: {
        projectId: validation.data.projectId,
        title: validation.data.title,
        baselineDate,
        forecastDate,
        isBaselined: !!project.baselineId,
      },
    });

    res.status(201).json(milestone);
  } catch (error: any) {
    console.error('Failed to create milestone:', error);
    res.status(500).json({ error: 'Failed to create milestone' });
  }
});

// PATCH /api/milestones/:id - Update forecast or actual date (CEO, CTO, and Project Owner)
router.patch('/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const { baselineDate, forecastDate, actualDate, title } = req.body;
    const milestone = await prisma.milestone.findFirst({
      where: { id: req.params.id, project: { companyId: req.tenantId! } },
      include: { project: true },
    });

    if (!milestone) {
      return res.status(404).json({ error: 'Milestone not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    if (!canManageMilestones(ctx, milestone.project)) {
      return res.status(403).json({ error: 'Forbidden: You do not have permission to manage milestones for this project.' });
    }

    const pStart = new Date(milestone.project.startDate).getTime();
    const pEnd = new Date(milestone.project.endDate).getTime();
    const data: any = {};

    if (title) data.title = title.trim();

    if (baselineDate) {
      if (milestone.isBaselined) {
        return res.status(400).json({
          error: 'Moving or altering a baselined milestone date requires a formal Timeline Change Request and Client/CEO approval.',
        });
      }
      const bDate = new Date(baselineDate);
      if (Number.isNaN(bDate.getTime())) {
        return res.status(400).json({ error: 'Invalid milestone baselineDate.' });
      }
      if (bDate.getTime() < pStart || bDate.getTime() > pEnd) {
        return res.status(400).json({
          error: 'Milestone baseline date must fall within project schedule window.',
        });
      }
      data.baselineDate = bDate;
    }

    if (forecastDate) {
      const fDate = new Date(forecastDate);
      if (Number.isNaN(fDate.getTime())) {
        return res.status(400).json({ error: 'Invalid milestone forecastDate.' });
      }

      // Validate within project window
      if (fDate.getTime() < pStart || fDate.getTime() > pEnd) {
        return res.status(400).json({
          error: 'Milestone forecast date must be inside project schedule window.',
        });
      }
      data.forecastDate = fDate;

      // Note for Phase 2: If baselined milestone forecast shifts, record in change log
      if (milestone.isBaselined) {
        await prisma.changeLogEntry.create({
          data: {
            projectId: milestone.projectId,
            entityType: 'MILESTONE',
            entityId: milestone.id,
            action: 'FORECAST_DATE_UPDATE',
            what: `Milestone Forecast Shifted: ${milestone.title}`,
            fromValue: milestone.forecastDate.toISOString().slice(0, 10),
            toValue: fDate.toISOString().slice(0, 10),
            actorId: req.user!.id,
            details: `Milestone "${milestone.title}" forecast shifted from ${milestone.forecastDate.toISOString().slice(0, 10)} to ${fDate.toISOString().slice(0, 10)}.`,
            changedBy: req.user!.name,
          },
        });
      }
    }

    if (actualDate !== undefined) {
      if (actualDate) {
        const aDate = new Date(actualDate);
        if (Number.isNaN(aDate.getTime())) {
          return res.status(400).json({ error: 'Invalid milestone actualDate.' });
        }
        data.actualDate = aDate;
        await prisma.changeLogEntry.create({
          data: {
            projectId: milestone.projectId,
            entityType: 'MILESTONE',
            entityId: milestone.id,
            action: 'MILESTONE_ACHIEVED',
            what: `Milestone Achieved: ${milestone.title}`,
            fromValue: 'Pending',
            toValue: aDate.toISOString().slice(0, 10),
            actorId: req.user!.id,
            details: `Milestone "${milestone.title}" was marked as Achieved on ${aDate.toISOString().slice(0, 10)} by ${req.user!.name}.`,
            changedBy: req.user!.name,
          },
        });
      } else {
        data.actualDate = null;
        await prisma.changeLogEntry.create({
          data: {
            projectId: milestone.projectId,
            entityType: 'MILESTONE',
            entityId: milestone.id,
            action: 'MILESTONE_REOPENED',
            what: `Milestone Reopened: ${milestone.title}`,
            fromValue: 'Achieved',
            toValue: 'Pending',
            actorId: req.user!.id,
            details: `Milestone "${milestone.title}" was reverted to Pending by ${req.user!.name}.`,
            changedBy: req.user!.name,
          },
        });
      }
    }

    const updated = await prisma.milestone.update({
      where: { id: req.params.id },
      data,
    });

    res.json(updated);
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to update milestone' });
  }
});

// DELETE /api/milestones/:id - Delete milestone (CEO, CTO, and Project Owner)
router.delete('/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const milestone = await prisma.milestone.findFirst({
      where: { id: req.params.id, project: { companyId: req.tenantId! } },
      include: { project: true },
    });

    if (!milestone) {
      return res.status(404).json({ error: 'Milestone not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    if (!canManageMilestones(ctx, milestone.project)) {
      return res.status(403).json({ error: 'Forbidden: You do not have permission to manage milestones for this project.' });
    }

    await prisma.milestone.delete({
      where: { id: req.params.id },
    });

    await prisma.changeLogEntry.create({
      data: {
        projectId: milestone.projectId,
        entityType: 'MILESTONE',
        entityId: milestone.id,
        action: 'MILESTONE_DELETED',
        what: `Milestone Deleted: ${milestone.title}`,
        actorId: req.user!.id,
        details: `Milestone "${milestone.title}" was deleted by ${req.user!.name}.`,
        changedBy: req.user!.name,
      },
    });

    res.json({ success: true, message: 'Milestone deleted' });
  } catch (error: any) {
    console.error('Failed to delete milestone:', error);
    res.status(500).json({ error: 'Failed to delete milestone' });
  }
});

export default router;
