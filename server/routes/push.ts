import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest } from '../auth.js';
import { requireTenantContext } from '../middleware/tenant.js';
import {
  getVapidPublicKey,
  isPushEnabled,
  removeUserPushSubscriptions,
  sendPushToUser,
} from '../services/pushService.js';

const router = Router();
router.use(requireTenantContext);

const PushSubscribeSchema = z.object({
  endpoint: z.string().url('Invalid push endpoint URL').max(2000),
  keys: z.object({
    p256dh: z.string().min(1, 'Missing p256dh key').max(512),
    auth: z.string().min(1, 'Missing auth key').max(256),
  }),
  userAgent: z.string().max(500).optional(),
});

const PushUnsubscribeSchema = z.object({
  endpoint: z.string().url().max(2000).optional(),
});

// GET /api/push/vapid-public-key
router.get('/vapid-public-key', (_req: AuthRequest, res: Response) => {
  return res.json({
    enabled: isPushEnabled(),
    publicKey: getVapidPublicKey(),
  });
});

// GET /api/push/status
router.get('/status', async (req: AuthRequest, res: Response) => {
  try {
    const companyId = req.tenantId!;
    const userId = req.user!.id;
    const endpoint = typeof req.query.endpoint === 'string' ? req.query.endpoint.trim() : '';

    const [subscriptionCount, matching] = await Promise.all([
      prisma.pushSubscription.count({
        where: { companyId, userId },
      }),
      endpoint
        ? prisma.pushSubscription.findFirst({
            where: { companyId, userId, endpoint },
            select: { id: true },
          })
        : Promise.resolve(null),
    ]);

    return res.json({
      enabled: isPushEnabled(),
      subscriptionCount,
      subscribed: endpoint ? Boolean(matching) : subscriptionCount > 0,
    });
  } catch (error) {
    console.error('[Push] Failed to check status:', error);
    return res.status(500).json({ error: 'Failed to check desktop push status' });
  }
});

// POST /api/push/subscribe
router.post('/subscribe', async (req: AuthRequest, res: Response) => {
  try {
    if (!isPushEnabled()) {
      return res.status(503).json({ error: 'Desktop push notifications are not configured on the server.' });
    }

    const parsed = PushSubscribeSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid push subscription' });
    }

    const companyId = req.tenantId!;
    const userId = req.user!.id;
    const { endpoint, keys, userAgent } = parsed.data;

    const subscription = await prisma.pushSubscription.upsert({
      where: { endpoint },
      update: {
        companyId,
        userId,
        p256dh: keys.p256dh,
        auth: keys.auth,
        userAgent: userAgent || req.get('user-agent') || null,
      },
      create: {
        companyId,
        userId,
        endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        userAgent: userAgent || req.get('user-agent') || null,
      },
      select: {
        id: true,
        endpoint: true,
        createdAt: true,
      },
    });

    return res.status(201).json({ ok: true, subscription });
  } catch (error) {
    console.error('[Push] Failed to save subscription:', error);
    return res.status(500).json({ error: 'Failed to save push subscription' });
  }
});

// POST /api/push/unsubscribe
router.post('/unsubscribe', async (req: AuthRequest, res: Response) => {
  try {
    const parsed = PushUnsubscribeSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid unsubscribe payload' });
    }

    const removed = await removeUserPushSubscriptions({
      companyId: req.tenantId!,
      userId: req.user!.id,
      endpoint: parsed.data.endpoint,
    });

    return res.json({ ok: true, removed });
  } catch (error) {
    console.error('[Push] Failed to unsubscribe:', error);
    return res.status(500).json({ error: 'Failed to remove push subscription' });
  }
});

// POST /api/push/test
router.post('/test', async (req: AuthRequest, res: Response) => {
  try {
    if (!isPushEnabled()) {
      return res.status(503).json({ error: 'Desktop push notifications are not configured on the server.' });
    }

    const result = await sendPushToUser({
      companyId: req.tenantId!,
      userId: req.user!.id,
      title: 'Desktop Push Active',
      body: 'You will now receive workspace alerts even when this tab is in the background or closed.',
      url: '/settings',
      tag: 'push-test',
    });

    if (result.sent === 0) {
      return res.status(400).json({
        error: 'No active push subscription found for this browser. Enable Desktop Push first.',
      });
    }

    return res.json({ ok: true, ...result });
  } catch (error) {
    console.error('[Push] Failed to send test notification:', error);
    return res.status(500).json({ error: 'Failed to send test push notification' });
  }
});

export default router;
