import { Server as SocketIOServer, Socket } from 'socket.io';
import type { Server as HTTPServer } from 'http';
import { prisma } from '../lib/prisma.js';
import { canAccessProjectChat } from './routes/chat.js';
import { extractSessionTokenFromCookies, verifySessionToken } from './utils/sessionToken.js';
import { isAllowedOrigin } from './utils/origins.js';

let io: SocketIOServer | null = null;

// Helper to verify a signed session token and attach the active user to the socket
async function authenticateSocketToken(socket: Socket, token: string | null | undefined): Promise<boolean> {
  const verified = verifySessionToken(token);
  if (!verified?.userId) {
    return false;
  }

  try {
    const user = await (prisma.user as any).findFirst({
      where: {
        id: verified.userId,
        deletedAt: null,
        isSignupCompleted: true,
      },
      select: { id: true, name: true, email: true, role: true },
    });

    if (user) {
      socket.data.userId = user.id;
      socket.data.user = user;
      return true;
    }
  } catch (err) {
    console.error('[Socket] User lookup error:', err);
  }
  return false;
}

export function initSocket(httpServer: HTTPServer): SocketIOServer {
  io = new SocketIOServer(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (!origin || isAllowedOrigin(origin)) {
          return callback(null, true);
        }
        return callback(new Error('Not allowed by CORS'));
      },
      methods: ['GET', 'POST'],
      credentials: true,
    },
    pingInterval: 25000,
    pingTimeout: 20000,
    transports: ['websocket', 'polling'],
    allowEIO3: true,
  });

  // Fail-closed Socket Authentication Middleware
  io.use(async (socket: Socket, next) => {
    try {
      let token: string | null = null;

      if (typeof socket.handshake.auth?.token === 'string' && socket.handshake.auth.token.trim()) {
        token = socket.handshake.auth.token.trim();
      } else {
        const authHeader = socket.handshake.headers.authorization;
        if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
          token = authHeader.substring(7).trim();
        } else if (typeof socket.handshake.headers.cookie === 'string') {
          token = extractSessionTokenFromCookies(socket.handshake.headers.cookie);
        }
      }

      const isAuthenticated = await authenticateSocketToken(socket, token);
      if (!isAuthenticated) {
        return next(new Error('Unauthorized'));
      }

      return next();
    } catch (err) {
      console.error('[Socket] Authentication middleware error:', err);
      return next(new Error('Unauthorized'));
    }
  });

  io.on('connection', (socket: Socket) => {
    // Join authenticated user's private room for direct notifications
    const authenticatedUserId = socket.data?.userId as string | undefined;
    if (authenticatedUserId) {
      socket.join(`user:${authenticatedUserId}`);
    }

    // Join Project Room with membership check (uses socket.data.userId exclusively)
    socket.on('join:project', async (data: string | { projectId: string }, callback?: (res: any) => void) => {
      try {
        const projectId = typeof data === 'string' ? data : data?.projectId;

        if (!projectId || typeof projectId !== 'string') {
          if (callback) callback({ error: 'Project ID is required' });
          return;
        }

        const user = socket.data?.user;
        const userId = socket.data?.userId as string | undefined;

        if (!userId || !user?.id) {
          if (callback) callback({ error: 'Unauthorized: Authentication required' });
          return;
        }

        // Check permission using unified canAccessProjectChat
        const hasAccess = await canAccessProjectChat(userId, user.role, projectId);
        if (!hasAccess) {
          console.warn(`[Socket] Access denied: User ${user.name} (${userId}) cannot access project ${projectId}`);
          if (callback) callback({ error: 'Unauthorized to join project room' });
          return;
        }

        socket.join(`project:${projectId}`);
        console.log(`[Socket] User ${user.name} (${userId}) successfully joined project:${projectId}`);
        if (callback) callback({ success: true, room: `project:${projectId}` });
      } catch (err) {
        console.error('[Socket] Failed to join project room:', err);
        if (callback) callback({ error: 'Failed to join room' });
      }
    });

    // Leave Project Room
    socket.on('leave:project', (data: string | { projectId: string }) => {
      const projectId = typeof data === 'string' ? data : data?.projectId;
      if (projectId && typeof projectId === 'string') {
        socket.leave(`project:${projectId}`);
      }
    });

    // Typing Indicators (supports group and private direct messages)
    socket.on('typing:start', (payload: { projectId?: string; conversationId?: string; recipientId?: string; userName?: string }) => {
      const userId = socket.data?.userId as string | undefined;
      if (!userId || !payload || typeof payload !== 'object') return;

      const { projectId, conversationId, recipientId } = payload;
      if (projectId !== undefined && typeof projectId !== 'string') return;
      if (conversationId !== undefined && typeof conversationId !== 'string') return;
      if (recipientId !== undefined && typeof recipientId !== 'string') return;

      if (!projectId || !socket.rooms.has(`project:${projectId}`)) return;

      const senderName = socket.data?.user?.name || (typeof payload.userName === 'string' ? payload.userName : 'Someone');
      if (recipientId) {
        emitToUser(recipientId, 'chat:typing', { projectId, conversationId, userName: senderName, isTyping: true });
      } else {
        socket.to(`project:${projectId}`).emit('chat:typing', { projectId, conversationId, userName: senderName, isTyping: true });
      }
    });

    socket.on('typing:stop', (payload: { projectId?: string; conversationId?: string; recipientId?: string; userName?: string }) => {
      const userId = socket.data?.userId as string | undefined;
      if (!userId || !payload || typeof payload !== 'object') return;

      const { projectId, conversationId, recipientId } = payload;
      if (projectId !== undefined && typeof projectId !== 'string') return;
      if (conversationId !== undefined && typeof conversationId !== 'string') return;
      if (recipientId !== undefined && typeof recipientId !== 'string') return;

      if (!projectId || !socket.rooms.has(`project:${projectId}`)) return;

      const senderName = socket.data?.user?.name || (typeof payload.userName === 'string' ? payload.userName : 'Someone');
      if (recipientId) {
        emitToUser(recipientId, 'chat:typing', { projectId, conversationId, userName: senderName, isTyping: false });
      } else {
        socket.to(`project:${projectId}`).emit('chat:typing', { projectId, conversationId, userName: senderName, isTyping: false });
      }
    });

    socket.on('disconnect', () => {
      // Clean up
    });
  });

  return io;
}

export function getIO(): SocketIOServer | null {
  return io;
}

export function emitToUser(userId: string, event: string, data: any) {
  if (io) {
    io.to(`user:${userId}`).emit(event, data);
  }
}

export function emitToProject(projectId: string, event: string, data: any) {
  if (io) {
    const room = `project:${projectId}`;
    const socketsInRoom = io.sockets.adapter.rooms.get(room);
    const count = socketsInRoom ? socketsInRoom.size : 0;
    console.log(`[Socket] emitToProject -> room: ${room}, event: ${event}, subscribers: ${count}`);
    io.to(room).emit(event, data);
  } else {
    console.warn('[Socket] emitToProject called before io is initialized');
  }
}
