import 'dotenv/config';

// Prisma: ensure DATABASE_URL is set from PG_* if not already set (single source for PostgreSQL)
if (!process.env.DATABASE_URL && process.env.PG_USER && process.env.PG_HOST && process.env.PG_DATABASE) {
    const user = encodeURIComponent(process.env.PG_USER);
    const password = encodeURIComponent(process.env.PG_PASSWORD || '');
    const host = process.env.PG_HOST;
    const port = process.env.PG_PORT || '5432';
    const database = process.env.PG_DATABASE;
    process.env.DATABASE_URL = `postgresql://${user}:${password}@${host}:${port}/${database}?schema=public`;
}

import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import http from 'http';
import path from 'path';
import { Server as SocketIOServer } from 'socket.io';
import jwt from 'jsonwebtoken';
import type { ChatMessage } from './utils/chat';
import ingestRoutes from './api/ingest';
import { parseDirectRoom, isParticipant, sanitizeMessageContent, RateLimiter } from './utils/chatRoom';
import prisma from './lib/prisma';
import { SECRET_KEY, JWT_ALGORITHM } from './lib/jwtSecrets';
import { authenticate, authorize } from './middleware/auth';
import { scheduleRetentionPrune } from './lib/retention';
import { resolveMembership } from './lib/projectAccess';
import { attachIssueStream } from './lib/issueStreamHandler';
import { attachConsoleRelay, type AppInfo } from './lib/consoleRelayHandler';
import { onSafe } from './lib/socketGuard';
import { registerRealtime } from './lib/realtime';

// ── Express App ──────────────────────────────────────────────
const app = express();
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));

// Ingest goes FIRST, above the app-wide CORS and JSON parser. It is the one
// route that takes posts from sites we do not control, so it brings its own
// permissive CORS and 1MB body cap (`api/ingest.ts`). Until 2026-09-20 it was
// mounted below both: the global `cors` answered every preflight with the
// frontend's origin, so browsers refused every cross-origin SDK post, and the
// global 100kB `express.json` had already parsed the body, so the 1MB cap never
// applied. Same-origin harness pages could not show either.
app.use('/api/ingest', ingestRoutes);

// CORS: allow frontend dev server (Vite 5173) and explicit preflight
const corsOrigin = process.env.CORS_ORIGIN || 'http://localhost:5173';
app.use(
    cors({
        origin: corsOrigin.includes(',') ? corsOrigin.split(',').map((o: string) => o.trim()) : corsOrigin,
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization'],
    }),
);
app.use(express.json());

// ── Socket.IO Server ─────────────────────────────────────────
const server = http.createServer();
const io = new SocketIOServer(server, {
    cors: { origin: '*', methods: ['GET', 'POST'] },
});

// Published through a registry rather than exported (R-D4). `api/ingest.ts` needs
// a seam to push issue activity through, and importing this file from a router
// that this file mounts is a cycle.
registerRealtime(io);

// The native WebSocket relay that used to listen on :8082 was REMOVED (spec D6,
// .agents/docs/features/project-workspaces-and-sdk.md). It accepted unauthenticated
// connections and re-broadcast every target app's console logs to every listener in
// the `monitors` room — a cross-project leak in the one feature whose purpose is
// per-project isolation. Ingest is now HTTP-only via `POST /api/ingest`, which is
// keyed, rate limited and scoped to a single project.

let dbConnected = false;

// ── Socket.IO Events ─────────────────────────────────────────
const connectedClients = {
    monitors: new Set<string>(),
    targetApps: new Map<string, AppInfo>(),
};

// Simple in-memory registry for chat clients (Instagram-style DM demo)
const chatClients = new Map<string, { userId: string }>();

interface SocketUser {
    id: number;
    email: string;
    name: string;
}

/** Sockets that presented a valid token, keyed by socket id. */
const socketUsers = new Map<string, SocketUser>();
const chatLimiters = new Map<string, RateLimiter>();

/**
 * Handshake authentication.
 *
 * Deliberately *optional*: the console-monitor `target-app` clients and
 * `useBugTrackerSocket` connect without a token and must keep working. A token
 * that is present but invalid is rejected outright rather than downgraded to
 * anonymous — that combination is only ever a bug or an attack.
 *
 * Chat handlers below then require `socketUsers` to hold an entry, so the chat
 * surface is authenticated even though the transport is shared.
 */
io.use(async (socket, next) => {
    const token = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
    if (typeof token !== 'string' || !token) return next();

    try {
        const decoded = jwt.verify(token, SECRET_KEY, { algorithms: [JWT_ALGORITHM] }) as {
            id: number;
            email: string;
        };
        const user = await prisma.user.findUnique({
            where: { id: decoded.id },
            select: { id: true, firstName: true, lastName: true, email: true },
        });
        if (!user) return next(new Error('Unauthorized'));

        socketUsers.set(socket.id, {
            id: user.id,
            email: user.email,
            name: `${user.firstName} ${user.lastName}`.trim(),
        });
        return next();
    } catch {
        return next(new Error('Unauthorized'));
    }
});

io.on('connection', (socket) => {
    console.log('👤 User connected via WebSocket:', socket.id);

    attachConsoleRelay(socket, {
        io,
        getUser: (socketId) => socketUsers.get(socketId),
        readPrincipal: async (userId) => {
            const current = await prisma.user.findUnique({
                where: { id: userId },
                select: { role: true, isActive: true },
            });
            return {
                exists: current !== null,
                role: current?.role ?? null,
                isActive: current?.isActive ?? null,
            };
        },
        monitors: connectedClients.monitors,
        targetApps: connectedClients.targetApps,
        chatClients,
        chatLimiters,
    });

    /**
     * Join a direct conversation.
     *
     * The room id encodes its two participants, so membership is verified here
     * rather than assumed. Previously every chat client sat in one global
     * `chat-users` room and the *browser* filtered by roomId — which meant the
     * server had already handed every message to everyone.
     */
    onSafe(socket, 'chat-join', (payload) => {
        const data = payload as { roomId?: unknown } | null | undefined;
        const user = socketUsers.get(socket.id);
        if (!user) {
            socket.emit('chat-error', { error: 'Authentication required for chat' });
            return;
        }

        const room = parseDirectRoom(data?.roomId);
        if (!room || !isParticipant(room, user.id)) {
            socket.emit('chat-error', { error: 'Not a participant in that conversation' });
            return;
        }

        // One conversation at a time: leaving the others keeps the socket's room
        // set equal to what the user is actually looking at.
        socket.rooms.forEach((r) => {
            if (r !== socket.id && parseDirectRoom(r)) socket.leave(r);
        });
        socket.join(room.id);
    });

    /**
     * Subscribe to a project's issue activity (R-D3).
     *
     * Authorized, not merely authenticated: the room carries every error thrown
     * inside one project, so `socketUsers` holding an entry is not enough — the
     * socket passes the *same* `resolveMembership` the HTTP routes use, from the
     * same module. An authenticated-only room here would be the third occurrence
     * of the leak that deleted the :8082 relay and forced `monitors` to gate
     * itself.
     *
     * The body lives in `lib/issueStreamHandler.ts` so a test can drive it over a
     * real socket without a database — which is what makes "a non-member receives
     * zero frames" an assertion on the wire rather than a look at an empty UI.
     */
    attachIssueStream(socket, {
        getUser: (socketId) => socketUsers.get(socketId),
        resolveMembership,
    });

    // Real-time chat message relay, scoped to the conversation's participants.
    onSafe(socket, 'chat-message', (payload) => {
        const msg = payload as Partial<ChatMessage> | null | undefined;
        const user = socketUsers.get(socket.id);
        if (!user) return;

        if (!chatLimiters.get(socket.id)?.allow()) {
            socket.emit('chat-error', { error: 'Slow down' });
            return;
        }

        const room = parseDirectRoom(msg?.roomId);
        if (!room || !isParticipant(room, user.id)) return;

        const content = sanitizeMessageContent(msg?.content);
        if (!content) return;

        // Rebuilt server-side. Nothing the client claimed about *who sent this*
        // survives, so a client cannot post as another user.
        io.to(room.id).emit('chat-message', {
            id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
            roomId: room.id,
            senderId: String(user.id),
            senderName: user.name,
            content,
            createdAt: new Date().toISOString(),
        });
    });

    // Typing indicator — same authorisation, same room scope.
    onSafe(socket, 'user-typing', (payload) => {
        const data = payload as { roomId?: unknown } | null | undefined;
        const user = socketUsers.get(socket.id);
        if (!user) return;

        const room = parseDirectRoom(data?.roomId);
        if (!room || !isParticipant(room, user.id)) return;

        socket.to(room.id).emit('user-typing', { roomId: room.id, userId: String(user.id) });
    });

    socket.on('disconnect', () => {
        connectedClients.monitors.delete(socket.id);
        chatClients.delete(socket.id);
        socketUsers.delete(socket.id);
        chatLimiters.delete(socket.id);
        if (connectedClients.targetApps.has(socket.id)) {
            const appInfo = connectedClients.targetApps.get(socket.id);
            connectedClients.targetApps.delete(socket.id);
            io.to('monitors').emit('target-app-disconnected', appInfo);
        }
    });
});

// ── WebSocket Server Start ───────────────────────────────────
const WS_PORT = parseInt(process.env.WS_PORT || '8081');
server
    .listen(WS_PORT, () => {
        console.log(`🔌 WebSocket server listening on port ${WS_PORT}`);
    })
    .on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') console.warn(`⚠️ WebSocket port ${WS_PORT} is in use`);
        else console.error('WebSocket server error:', err);
    });

app.get('/ws-endpoint', (_req: Request, res: Response) => res.status(200).send('WebSocket endpoint is running'));

/**
 * The SDK (spec G3). Served explicitly rather than left to `express.static` so
 * the headers are guaranteed: it is embedded by third-party pages, so it needs
 * `*` and a real cache policy. The version is in the *path*, so the file at a
 * given URL never changes meaning — a breaking SDK change ships as `/sdk/v2.js`.
 *
 * **Must stay above `express.static`.** Until 2026-09-20 it sat below it, so
 * static answered `/sdk/v1.js` first and this handler never ran. The response
 * carried helmet's `Cross-Origin-Resource-Policy: same-origin` instead, and every
 * browser refused the script on any site but ApexOps itself
 * (`ERR_BLOCKED_BY_RESPONSE.NotSameOrigin`), which is every site the SDK exists
 * for. The same-origin harness pages (/sdk/test, /sdk/demo) hid it.
 */
app.get('/sdk/v1.js', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    // Overrides helmet's `same-origin`: this file is public by design (spec D4).
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(path.join(__dirname, '../public/sdk/v1.js'));
});

// ── Static Files ─────────────────────────────────────────────
app.use(express.static(path.join(__dirname, '../public')));

app.get('/bug-tracker-client.js', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/javascript');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.sendFile(path.join(__dirname, '../public/bug-tracker-client.js'));
});

/** End-to-end fixture for the G3 acceptance test. */
app.get('/sdk/demo', (_req: Request, res: Response) => {
    res.sendFile(path.join(__dirname, '../public/sdk/demo.html'));
});

/** Alerting harness: drives the regression -> notification loop end to end. */
app.get('/sdk/test', (_req: Request, res: Response) => {
    res.sendFile(path.join(__dirname, '../public/sdk/test.html'));
});

app.get('/console-monitor', (_req: Request, res: Response) => {
    res.sendFile(path.join(__dirname, '../public/console-monitor.html'));
});

// ── Health & Root ────────────────────────────────────────────
app.get('/', (_req: Request, res: Response) => {
    res.json({
        message: 'ApexOps API Server is running!',
        version: '2.0.0',
        endpoints: {
            auth: ['/api/auth/register', '/api/auth/login', '/api/auth/profile'],
            logs: ['/api/logs', '/api/logs/stats', '/api/logs/:id'],
            projects: ['/api/projects', '/api/projects/:slug', '/api/projects/:slug/rotate-key'],
            team: ['/api/projects/:slug/members', '/api/projects/:slug/invites', '/api/invites/:token'],
            tickets: ['/api/tickets', '/api/tickets/stats', '/api/tickets/:id'],
            notes: ['/api/notes', '/api/notes/:id'],
            ingest: ['/api/ingest'],
            consoleLogs: ['/api/console-logs', '/api/console-logs/script'],
            ai: ['/api/ai/chat', '/api/ai/status', '/api/ai/key'],
        },
    });
});

/**
 * Health, and "yes, this really is an ApexOps API".
 *
 * `app: 'apexops'` is there for the browser extension. It is handed an API
 * address by a web app it was pointed at, and on a developer's machine that
 * address is a localhost port which some *other* project may be holding — so
 * without a marker, a sign-in could post an ApexOps password to a neighbouring
 * server's login route. The extension refuses to send credentials until this
 * answers (`app/extension/lib/session.ts`).
 *
 * It is a mistake-catcher, not an authentication: anyone can serve this string.
 * What it rules out is the honest wrong-port case, which is the likely one.
 */
app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
        app: 'apexops',
        status: 'ok',
        timestamp: new Date().toISOString(),
        database: dbConnected ? 'connected' : 'disconnected',
    });
});

// ── API Routes ───────────────────────────────────────────────
import authRoutes from './api/auth';
import usersRoutes from './api/users';
import mailRoutes from './api/mail';
import logsRoutes from './api/logs';
import ticketsRoutes from './api/tickets';
import notesRoutes from './api/notes';
import tasksRoutes from './api/tasks';
import calendarEventsRoutes from './api/calendarEvents';
import dayRoutes from './api/day';
import consoleLogsRoutes from './api/console-logs';
import aiRoutes from './api/ai';
import aiKeyRoutes from './api/ai-key';
import consoleMonitorRoutes from './api/console-monitor';
import chatRoutes from './api/chat';
import notificationsRoutes from './api/notifications';
import projectsRoutes from './api/projects';
import invitesRoutes from './api/invites';
import docsRoutes from './api/docs';
import adminDocsRoutes from './api/admin-docs';

// `/api/ingest` is mounted near the top, above the global CORS — see there.

app.use('/api/auth', authRoutes);
// Admin-only throughout — the router gates itself, so it is safe to mount here
// alongside the ordinary routes rather than behind a separate prefix.
app.use('/api/users', usersRoutes);
app.use('/api/mail', mailRoutes);
app.use('/api/logs', logsRoutes);
app.use('/api/projects', projectsRoutes);
// Root-mounted on purpose (T-D2): an invitee is not yet a member, so an accept
// route under `/api/projects/:slug` would 404 exactly the person it exists for.
app.use('/api/invites', invitesRoutes);
app.use('/api/tickets', ticketsRoutes);
app.use('/api/notes', notesRoutes);
app.use('/api/tasks', tasksRoutes);
app.use('/api/calendar-events', calendarEventsRoutes);
app.use('/api/day', dayRoutes);
app.use('/api/console-logs', consoleLogsRoutes);
// Mounted before `aiRoutes` so `/api/ai/key` is matched by its own router rather
// than falling through to the chat router's handlers.
app.use('/api/ai', aiKeyRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/console-monitor', consoleMonitorRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/notifications', notificationsRoutes);

// Public documentation read path — no `authenticate`, on purpose (S9-D3). The
// admin CMS is a SEPARATE router at a separate prefix rather than a flag on
// these routes: the two differ in whether drafts are visible, and that is
// exactly the kind of difference that should be a mount point rather than an
// `if` somebody can get wrong.
app.use('/api/docs', docsRoutes);
app.use('/api/admin/docs', adminDocsRoutes);

// ── Legacy Redirects ─────────────────────────────────────────
app.post('/register', (req: Request, res: Response) => res.redirect(307, '/api/auth/register'));
app.post('/login', (req: Request, res: Response) => res.redirect(307, '/api/auth/login'));
app.get('/profile', (req: Request, res: Response) => res.redirect(307, '/api/auth/profile'));

// Admin only: it lists the URL of every site currently being monitored.
app.get('/api/console-logs/targets', authenticate, authorize('admin'), (_req: Request, res: Response) => {
    res.json(Array.from(connectedClients.targetApps.values()));
});

// ── Error Handling ───────────────────────────────────────────
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    console.error('Error:', err);
    const status = Number.isInteger(err.status) && err.status >= 400 ? err.status : 500;
    res.status(status).json({
        // A 4xx message is written for the caller (body-parser's "request entity
        // too large"). A 5xx message is whatever Prisma or a driver threw.
        error: status >= 500 && process.env.NODE_ENV === 'production' ? 'Internal Server Error' : err.message || 'Internal Server Error',
        ...(process.env.NODE_ENV === 'development' && { stack: err.stack }),
    });
});

// ── 404 Handler ──────────────────────────────────────────────
app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Route not found', path: _req.path, method: _req.method });
});

// ── Start Server ─────────────────────────────────────────────
const PORT = parseInt(process.env.PORT || '3000');

const startServer = async (): Promise<void> => {
    try {
        await prisma.$connect();
        dbConnected = true;
        console.log('✅ Database connected (Prisma)');
    } catch (err: any) {
        console.error('⚠️ Database connection failed:', err.message);
        console.log('⚠️ Server will start without database (real-time features still work)');
    }

    // Only schedule pruning when the database is actually reachable; otherwise the
    // first tick just logs a connection failure every day.
    if (dbConnected) scheduleRetentionPrune();

    app.listen(PORT, () => {
        console.log(`🚀 Server running on http://localhost:${PORT}`);
        console.log(`📡 Environment: ${process.env.NODE_ENV || 'development'}`);
        console.log(`🔌 WebSocket port: ${WS_PORT} (socket.io)`);
        console.log(`💾 Database: ${dbConnected ? '✅ Connected' : '⚠️ Not connected'}`);
        console.log(`🛡️  Security: Helmet.js enabled`);
        console.log(`🤖 AI Status: ${process.env.GEMINI_API_KEY ? '✅ Configured' : '⚠️ GEMINI_API_KEY not set'}`);
        console.log('\n📋 API Endpoints:');
        console.log('  Auth:         /api/auth/*');
        console.log('  Logs:         /api/logs/*');
        console.log('  Projects:     /api/projects/*');
        console.log('  Ingest (SDK): /api/ingest');
        console.log('  Tickets:      /api/tickets/*');
        console.log('  Notes:        /api/notes/*');
        console.log('  Console Logs: /api/console-logs/*');
        console.log('  AI Chat:      /api/ai/*');
    });
};

// Graceful shutdown
process.on('SIGINT', async () => {
    console.log('\n🛑 Shutting down...');
    await prisma.$disconnect();
    process.exit(0);
});

process.on('SIGTERM', async () => {
    await prisma.$disconnect();
    process.exit(0);
});

startServer();
