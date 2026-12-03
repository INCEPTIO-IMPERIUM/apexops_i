import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';

/**
 * Who may call what, through the real routers and the real `authenticate` and
 * `authorize`, with only the database replaced.
 *
 * These routes were each open to any signed-in user, and registration is open, so
 * "signed in" meant "anyone". A mocked `authorize` would pass for the wrong
 * reason, so the tokens here are real and the role comes from the (stubbed)
 * session row, exactly as in production.
 */

const db = vi.hoisted(() => {
    const sessions: Record<number, { userId: number; role: string }> = {
        1: { userId: 1, role: 'admin' },
        2: { userId: 2, role: 'user' },
        3: { userId: 3, role: 'admin' },
    };
    return {
        sessions,
        prisma: {
            refreshToken: {
                findUnique: vi.fn(async ({ where }: { where: { id: number } }) => {
                    const s = sessions[where.id];
                    return s
                        ? {
                              userId: s.userId,
                              expiresAt: new Date(Date.now() + 3_600_000),
                              absoluteExpiresAt: null,
                              rotatedAt: null,
                              user: { role: s.role, isActive: true },
                          }
                        : null;
                }),
            },
            log: {
                findMany: vi.fn(async () => []),
                findUnique: vi.fn(async () => null),
                count: vi.fn(async () => 0),
                findFirst: vi.fn(async () => null),
                create: vi.fn(async () => ({ id: 1 })),
                deleteMany: vi.fn(async () => ({ count: 0 })),
            },
            user: { findMany: vi.fn(async () => []) },
            userAiKey: { findUnique: vi.fn(async () => null) },
        },
    };
});

vi.mock('../lib/prisma', () => ({ default: db.prisma }));

import { SECRET_KEY } from '../lib/jwtSecrets';
import logsRouter from './logs';
import consoleMonitorRouter from './console-monitor';
import chatRouter from './chat';
import aiRouter from './ai';

const tokenFor = (sid: number) =>
    jwt.sign({ id: db.sessions[sid].userId, email: `u${sid}@example.test`, role: 'user', sid }, SECRET_KEY, {
        algorithm: 'HS256',
        expiresIn: '5m',
    });

const ADMIN = tokenFor(1);
const USER = tokenFor(2);
const OTHER_ADMIN = tokenFor(3);

let server: http.Server;
let port: number;

// `fetch` is stubbed in one suite, so the tests speak HTTP through `http`.
const call = (method: string, path: string, opts: { token?: string; body?: unknown } = {}) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
        const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
        const req = http.request(
            {
                host: '127.0.0.1',
                port,
                path,
                method,
                headers: {
                    ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
                    ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
                },
            },
            (res) => {
                let text = '';
                res.on('data', (c) => (text += c));
                res.on('end', () => {
                    let body: unknown = text;
                    try {
                        body = JSON.parse(text);
                    } catch {
                        /* not JSON */
                    }
                    resolve({ status: res.statusCode ?? 0, body });
                });
            },
        );
        req.on('error', reject);
        req.end(payload);
    });

beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const app = express();
    app.use(express.json());
    app.use('/api/logs', logsRouter);
    app.use('/api/console-monitor', consoleMonitorRouter);
    app.use('/api/chat', chatRouter);
    app.use('/api/ai', aiRouter);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
});

afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.restoreAllMocks();
});

beforeEach(() => {
    vi.clearAllMocks();
});

describe('/api/logs: instance-wide, so admin only', () => {
    const routes: Array<[string, string, unknown?]> = [
        ['GET', '/api/logs'],
        ['GET', '/api/logs/stats'],
        ['GET', '/api/logs/1'],
        ['POST', '/api/logs', { level: 'info', message: 'planted', source: 'x' }],
        ['POST', '/api/logs/batch', { logs: [{ level: 'info', message: 'planted', source: 'x' }] }],
    ];

    it.each(routes)('%s %s refuses a signed-in non-admin and touches nothing', async (method, path, body) => {
        const res = await call(method, path, { token: USER, body });

        expect(res.status).toBe(403);
        expect(db.prisma.log.findMany).not.toHaveBeenCalled();
        expect(db.prisma.log.findUnique).not.toHaveBeenCalled();
        expect(db.prisma.log.count).not.toHaveBeenCalled();
        expect(db.prisma.log.create).not.toHaveBeenCalled();
    });

    it('refuses an anonymous caller', async () => {
        expect((await call('GET', '/api/logs')).status).toBe(401);
    });

    it('lets an admin read', async () => {
        expect((await call('GET', '/api/logs', { token: ADMIN })).status).toBe(200);
    });

    it('caps the page size and ignores a non-numeric one', async () => {
        await call('GET', '/api/logs?limit=999999999&offset=-5', { token: ADMIN });
        expect(db.prisma.log.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ take: 500, skip: 0 }));

        await call('GET', '/api/logs?limit=abc&offset=abc', { token: ADMIN });
        expect(db.prisma.log.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ take: 100, skip: 0 }));
    });
});

describe("/api/console-monitor: admin only, and a session is its creator's", () => {
    const URL_UNDER_TEST = 'http://victim.example.test/app';

    it.each([
        ['GET', '/api/console-monitor/sessions'],
        ['POST', '/api/console-monitor/sessions'],
        ['POST', '/api/console-monitor/clear/session-1'],
        ['GET', '/api/console-monitor/logs/session-1'],
        ['GET', '/api/console-monitor/stats/session-1'],
    ])('%s %s refuses a signed-in non-admin', async (method, path) => {
        const res = await call(method, path, { token: USER, body: method === 'POST' ? { url: URL_UNDER_TEST } : undefined });
        expect(res.status).toBe(403);
    });

    it('cannot be used by a regular user to delete logs for a URL of their choosing', async () => {
        const open = await call('POST', '/api/console-monitor/sessions', { token: USER, body: { url: URL_UNDER_TEST } });
        expect(open.status).toBe(403);

        await call('POST', '/api/console-monitor/clear/anything', { token: USER });
        expect(db.prisma.log.deleteMany).not.toHaveBeenCalled();
    });

    it("keeps one admin out of another admin's session", async () => {
        const open = await call('POST', '/api/console-monitor/sessions', { token: ADMIN, body: { url: URL_UNDER_TEST } });
        expect(open.status).toBe(201);
        const { sessionId } = open.body as { sessionId: string };

        expect((await call('GET', `/api/console-monitor/logs/${sessionId}`, { token: OTHER_ADMIN })).status).toBe(404);
        expect((await call('GET', `/api/console-monitor/stats/${sessionId}`, { token: OTHER_ADMIN })).status).toBe(404);
        expect((await call('POST', `/api/console-monitor/clear/${sessionId}`, { token: OTHER_ADMIN })).status).toBe(403);

        const theirs = await call('GET', '/api/console-monitor/sessions', { token: OTHER_ADMIN });
        expect(theirs.body.sessions).toEqual([]);
        expect(db.prisma.log.deleteMany).not.toHaveBeenCalled();

        expect((await call('GET', `/api/console-monitor/logs/${sessionId}`, { token: ADMIN })).status).toBe(200);
        const cleared = await call('POST', `/api/console-monitor/clear/${sessionId}`, { token: ADMIN });
        expect(cleared.status).toBe(200);
        expect(db.prisma.log.deleteMany).toHaveBeenCalledWith({ where: { source: URL_UNDER_TEST } });
    });
});

describe("/api/chat/users: the directory is the caller's teammates", () => {
    it('limits a regular user to people who share a project with them', async () => {
        await call('GET', '/api/chat/users', { token: USER });

        const { where } = (db.prisma.user.findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0];
        expect(where).toMatchObject({
            id: { not: 2 },
            projectMemberships: { some: { project: { members: { some: { userId: 2 } } } } },
        });
    });

    it('lets an admin see everyone', async () => {
        await call('GET', '/api/chat/users', { token: ADMIN });

        const { where } = (db.prisma.user.findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0];
        expect(where).not.toHaveProperty('projectMemberships');
    });

    it('does not let a repeated or nested q reach the query', async () => {
        await call('GET', '/api/chat/users?q=a&q=b', { token: USER });
        await call('GET', '/api/chat/users?q[x]=1', { token: USER });

        for (const [arg] of db.prisma.user.findMany.mock.calls as unknown as Array<[{ where: Record<string, unknown> }]>) {
            expect(arg.where).not.toHaveProperty('OR');
        }
    });
});

describe("/api/ai/chat: the org-wide key is an administrator's", () => {
    const provider = vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] })));

    beforeAll(() => {
        vi.stubEnv('GEMINI_API_KEY', 'org-key-for-the-test');
        vi.stubGlobal('fetch', provider);
    });
    afterAll(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    it('answers a regular user with NO_KEY and never calls the provider', async () => {
        provider.mockClear();
        const res = await call('POST', '/api/ai/chat', { token: USER, body: { prompt: 'hello' } });

        expect(res.status).toBe(503);
        expect(res.body.code).toBe('NO_KEY');
        expect(provider).not.toHaveBeenCalled();
    });

    it('still lets an admin spend it', async () => {
        provider.mockClear();
        const res = await call('POST', '/api/ai/chat', { token: ADMIN, body: { prompt: 'hello' } });

        expect(res.status).toBe(200);
        expect(provider).toHaveBeenCalledTimes(1);
    });
});

describe('/api/console-monitor: what an admin may do with a session', () => {
    it('rejects a missing or malformed URL', async () => {
        expect((await call('POST', '/api/console-monitor/sessions', { token: ADMIN, body: {} })).status).toBe(400);
        expect((await call('POST', '/api/console-monitor/sessions', { token: ADMIN, body: { url: 'not a url' } })).status).toBe(400);
    });

    it('answers an unknown session with 404 on every route', async () => {
        for (const [method, path] of [
            ['GET', '/api/console-monitor/logs/nope'],
            ['GET', '/api/console-monitor/stats/nope'],
            ['POST', '/api/console-monitor/clear/nope'],
            ['DELETE', '/api/console-monitor/sessions/nope'],
        ]) {
            expect((await call(method, path, { token: ADMIN })).status).toBe(404);
        }
    });

    it('lets only the creator stop a session', async () => {
        const open = await call('POST', '/api/console-monitor/sessions', { token: ADMIN, body: { url: 'http://stop.example.test', appName: 'stop-me' } });
        const { sessionId } = open.body as { sessionId: string };

        expect((await call('DELETE', `/api/console-monitor/sessions/${sessionId}`, { token: OTHER_ADMIN })).status).toBe(403);
        const stopped = await call('DELETE', `/api/console-monitor/sessions/${sessionId}`, { token: ADMIN });
        expect(stopped.status).toBe(200);
        expect((await call('GET', `/api/console-monitor/logs/${sessionId}`, { token: ADMIN })).status).toBe(404);
    });

    it('reports stats and filters logs for its own session', async () => {
        const open = await call('POST', '/api/console-monitor/sessions', { token: ADMIN, body: { url: 'http://stats.example.test' } });
        const { sessionId } = open.body as { sessionId: string };

        expect((await call('GET', `/api/console-monitor/stats/${sessionId}`, { token: ADMIN })).status).toBe(200);
        await call('GET', `/api/console-monitor/logs/${sessionId}?level=error&limit=5`, { token: ADMIN });
        expect(db.prisma.log.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { source: 'http://stats.example.test', level: 'error' }, take: 5 }));
    });
});

describe('/api/ai/chat: input is checked before any key is read', () => {
    it('refuses a bad prompt without looking up a key', async () => {
        const res = await call('POST', '/api/ai/chat', { token: ADMIN, body: { prompt: '   ' } });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_REQUEST');
        expect(db.prisma.userAiKey.findUnique).not.toHaveBeenCalled();
    });
});
