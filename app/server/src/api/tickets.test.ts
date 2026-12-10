import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';

/**
 * The tickets API through the real router, `authenticate` and `validate`, with
 * only the database replaced by an in-memory stand-in.
 *
 * Written against the single-file route *before* it was split into
 * route → service → repository, so it pins the HTTP contract (status codes,
 * bodies, the 404-not-403 rule, fail-closed scoping) that the layering must not
 * change.
 *
 * World: user 2 is a member of project 10 only. User 5 is also in project 10
 * (a valid assignee); user 9 is in no project. Ticket 1 lives in project 10,
 * ticket 2 in project 20, which user 2 cannot see.
 */

type Row = {
    id: number;
    projectId: number;
    title: string;
    description: string | null;
    status: string;
    priority: string;
    assignee: string | null;
    assigneeId: number | null;
    reporter: string | null;
    reporterId: number | null;
    tags: string[];
    relatedLogs: string[];
    archivedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
};

const db = vi.hoisted(() => {
    const users: Record<number, { id: number; firstName: string; lastName: string; email: string; avatarUrl: null }> = {
        2: { id: 2, firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.test', avatarUrl: null },
        5: { id: 5, firstName: 'Grace', lastName: 'Hopper', email: 'grace@example.test', avatarUrl: null },
    };
    const memberships = [
        { projectId: 10, userId: 2 },
        { projectId: 10, userId: 5 },
        { projectId: 20, userId: 7 },
    ];
    const state = {
        tickets: [] as Row[],
        comments: [] as { id: number; ticketId: number; authorId: number | null; kind: string; body: string; meta: unknown; createdAt: Date; updatedAt: Date }[],
        nextId: 100,
    };

    const inScope = (projectId: number, filter: unknown) => {
        if (filter === undefined) return true;
        if (typeof filter === 'number') return projectId === filter;
        return (filter as { in: number[] }).in.includes(projectId);
    };
    const withRelations = (t: Row) => ({
        ...t,
        assigneeUser: t.assigneeId ? (users[t.assigneeId] ?? null) : null,
        reporterUser: t.reporterId ? (users[t.reporterId] ?? null) : null,
        _count: { comments: state.comments.filter((c) => c.ticketId === t.id && c.kind === 'comment').length },
    });
    const notFound = () => Object.assign(new Error('Record not found'), { code: 'P2025' });

    const prisma: any = {
        refreshToken: {
            findUnique: vi.fn(async () => ({
                userId: 2,
                expiresAt: new Date(Date.now() + 3_600_000),
                absoluteExpiresAt: null,
                rotatedAt: null,
                user: { role: 'user', isActive: true },
            })),
        },
        projectMember: {
            findUnique: vi.fn(async ({ where }: any) => {
                const { projectId, userId } = where.projectId_userId;
                const m = memberships.find((x) => x.projectId === projectId && x.userId === userId);
                return m ? { ...m } : null;
            }),
            findFirst: vi.fn(async ({ where }: any) => {
                const mine = memberships.filter((x) => x.userId === where.userId).sort((a, b) => a.projectId - b.projectId);
                return mine[0] ? { projectId: mine[0].projectId } : null;
            }),
            findMany: vi.fn(async ({ where }: any) => memberships.filter((x) => x.userId === where.userId).map((x) => ({ projectId: x.projectId }))),
        },
        ticket: {
            findMany: vi.fn(async ({ where }: any) =>
                state.tickets
                    .filter((t) => inScope(t.projectId, where.projectId))
                    .filter((t) => (where.archivedAt === null ? t.archivedAt === null : true))
                    .map(withRelations),
            ),
            count: vi.fn(async ({ where }: any) => state.tickets.filter((t) => inScope(t.projectId, where.projectId)).length),
            groupBy: vi.fn(async ({ by, where }: any) => {
                const key = by[0] as 'status' | 'priority';
                const rows = state.tickets.filter((t) => inScope(t.projectId, where.projectId) && t.archivedAt === null);
                const counts = new Map<string, number>();
                for (const r of rows) counts.set(r[key], (counts.get(r[key]) ?? 0) + 1);
                return [...counts].map(([v, n]) => ({ [key]: v, _count: { _all: n } }));
            }),
            findFirst: vi.fn(async ({ where, include }: any) => {
                const t = state.tickets.find((x) => x.id === where.id && inScope(x.projectId, where.projectId));
                if (!t) return null;
                return include ? withRelations(t) : { projectId: t.projectId };
            }),
            findUnique: vi.fn(async ({ where }: any) => {
                const t = state.tickets.find((x) => x.id === where.id);
                return t ? withRelations(t) : null;
            }),
            create: vi.fn(async ({ data }: any) => {
                const now = new Date('2026-01-01T00:00:00.000Z');
                const row: Row = {
                    id: state.nextId++,
                    assignee: null,
                    reporter: null,
                    archivedAt: null,
                    createdAt: now,
                    updatedAt: now,
                    ...data,
                };
                state.tickets.push(row);
                return withRelations(row);
            }),
            update: vi.fn(async ({ where, data }: any) => {
                const t = state.tickets.find((x) => x.id === where.id);
                if (!t) throw notFound();
                Object.assign(t, data, { updatedAt: new Date(t.updatedAt.getTime() + 1000) });
                return withRelations(t);
            }),
        },
        ticketComment: {
            findMany: vi.fn(async ({ where }: any) =>
                state.comments.filter((c) => c.ticketId === where.ticketId).map((c) => ({ ...c, author: c.authorId ? users[c.authorId] : null })),
            ),
            create: vi.fn(async ({ data }: any) => {
                const now = new Date('2026-01-02T00:00:00.000Z');
                const c = { id: state.comments.length + 1, meta: null, createdAt: now, updatedAt: now, ...data };
                state.comments.push(c);
                return { ...c, author: c.authorId ? users[c.authorId] : null };
            }),
            createMany: vi.fn(async ({ data }: any) => {
                for (const d of data) state.comments.push({ id: state.comments.length + 1, createdAt: new Date(), updatedAt: new Date(), ...d });
                return { count: data.length };
            }),
        },
        $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
    };

    return { prisma, state };
});

vi.mock('../lib/prisma', () => ({ default: db.prisma }));

import { SECRET_KEY } from '../lib/jwtSecrets';
import ticketsRouter from './tickets';

const TOKEN = jwt.sign({ id: 2, email: 'ada@example.test', role: 'user', sid: 1 }, SECRET_KEY, { algorithm: 'HS256', expiresIn: '5m' });

let server: http.Server;
let port: number;

const call = (method: string, path: string, body?: unknown) =>
    new Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const req = http.request(
            {
                host: '127.0.0.1',
                port,
                path,
                method,
                headers: {
                    Authorization: `Bearer ${TOKEN}`,
                    ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
                },
            },
            (res) => {
                let text = '';
                res.on('data', (c) => (text += c));
                res.on('end', () => {
                    let parsed: unknown = text;
                    try {
                        parsed = JSON.parse(text);
                    } catch {
                        /* not JSON */
                    }
                    resolve({ status: res.statusCode ?? 0, body: parsed, headers: res.headers });
                });
            },
        );
        req.on('error', reject);
        req.end(payload);
    });

const seed = () => {
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const base = { description: 'd', assignee: null, reporter: null, reporterId: 2, tags: [], relatedLogs: [], archivedAt: null, createdAt: t0, updatedAt: t0 };
    db.state.tickets = [
        { ...base, id: 1, projectId: 10, title: 'Mine', status: 'open', priority: 'high', assigneeId: null },
        { ...base, id: 2, projectId: 20, title: 'Theirs', status: 'open', priority: 'low', assigneeId: null, reporterId: null },
    ];
    db.state.comments = [];
    db.state.nextId = 100;
};

beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = express();
    app.use(express.json());
    app.use('/api/tickets', ticketsRouter);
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
    seed();
});

describe('GET /api/tickets', () => {
    it('lists only tickets in the caller’s projects, in wire format', async () => {
        const res = await call('GET', '/api/tickets');
        expect(res.status).toBe(200);
        expect(res.headers['x-total-count']).toBe('1');
        expect(res.body).toHaveLength(1);
        expect(res.body[0]).toMatchObject({ id: 'TICK-001', projectId: 10, status: 'open', reporter: 'Ada Lovelace', commentCount: 0 });
    });

    it('fails closed for a project the caller is not in', async () => {
        const res = await call('GET', '/api/tickets?projectId=20');
        expect(res.status).toBe(200);
        expect(res.body).toEqual([]);
        // An empty `in` matches nothing — fail closed, never a widened query.
        expect(db.prisma.ticket.findMany.mock.calls[0][0].where.projectId).toEqual({ in: [] });
    });

    it('maps in-progress to the db enum when filtering', async () => {
        await call('GET', '/api/tickets?status=in-progress');
        expect(db.prisma.ticket.findMany.mock.calls[0][0].where.status).toBe('in_progress');
    });

    it('400s on a bad query', async () => {
        const res = await call('GET', '/api/tickets?limit=0');
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('Invalid query parameters');
    });
});

describe('GET /api/tickets/stats', () => {
    it('counts only the caller’s live tickets', async () => {
        const res = await call('GET', '/api/tickets/stats');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            total: 1,
            byStatus: { open: 1, inProgress: 0, resolved: 0, closed: 0 },
            byPriority: { critical: 0, high: 1, medium: 0, low: 0 },
        });
    });
});

describe('GET /api/tickets/:id', () => {
    it('serves a visible ticket by display id', async () => {
        const res = await call('GET', '/api/tickets/TICK-001');
        expect(res.status).toBe(200);
        expect(res.body.title).toBe('Mine');
    });

    it.each(['2', 'TICK-002', 'abc', '0'])('404s for %s (other project or not an id)', async (id) => {
        const res = await call('GET', `/api/tickets/${id}`);
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: 'Ticket not found' });
    });
});

describe('POST /api/tickets', () => {
    it('creates in the caller’s oldest project when none is given', async () => {
        const res = await call('POST', '/api/tickets', { title: 'New', status: 'in-progress', assigneeId: 5 });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ id: 'TICK-100', projectId: 10, status: 'in-progress', assignee: 'Grace Hopper', reporterId: 2 });
        expect(db.prisma.ticket.create.mock.calls[0][0].data.status).toBe('in_progress');
    });

    it('400s for a project the caller is not in', async () => {
        const res = await call('POST', '/api/tickets', { title: 'New', projectId: 20 });
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: 'Project not found' });
    });

    it('400s for an assignee outside the project, without revealing whether they exist', async () => {
        const res = await call('POST', '/api/tickets', { title: 'New', assigneeId: 9 });
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: 'Assignee is not a member of this project' });
        expect(db.prisma.ticket.create).not.toHaveBeenCalled();
    });
});

describe('PUT /api/tickets/:id', () => {
    it('updates and records one activity entry per changed field', async () => {
        const res = await call('PUT', '/api/tickets/1', { status: 'in-progress', priority: 'high', assigneeId: 5, title: 'Renamed' });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ title: 'Renamed', status: 'in-progress', assignee: 'Grace Hopper' });

        const activity = db.prisma.ticketComment.createMany.mock.calls[0][0].data;
        // priority was already `high`, so it is not an activity entry
        expect(activity.map((a: any) => a.body)).toEqual(['changed status from open to in-progress', 'changed assignee from unassigned to Grace Hopper']);
        expect(activity[0]).toMatchObject({ ticketId: 1, authorId: 2, kind: 'activity', meta: { field: 'status', from: 'open', to: 'in-progress' } });
    });

    it('writes no activity when nothing tracked changed', async () => {
        await call('PUT', '/api/tickets/1', { title: 'Just a title' });
        expect(db.prisma.ticketComment.createMany).not.toHaveBeenCalled();
    });

    it('409s with the current row when expectedUpdatedAt is stale', async () => {
        const res = await call('PUT', '/api/tickets/1', { title: 'X', expectedUpdatedAt: '2025-12-31T00:00:00.000Z' });
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('Ticket was modified by someone else');
        expect(res.body.current).toMatchObject({ id: 'TICK-001', title: 'Mine' });
        expect(db.prisma.ticket.update).not.toHaveBeenCalled();
    });

    it('accepts a matching expectedUpdatedAt', async () => {
        const res = await call('PUT', '/api/tickets/1', { title: 'X', expectedUpdatedAt: '2026-01-01T00:00:00.000Z' });
        expect(res.status).toBe(200);
    });

    it('404s for another project’s ticket', async () => {
        const res = await call('PUT', '/api/tickets/2', { title: 'X' });
        expect(res.status).toBe(404);
        expect(db.prisma.ticket.update).not.toHaveBeenCalled();
    });

    it('400s for an assignee outside the ticket’s project', async () => {
        const res = await call('PUT', '/api/tickets/1', { assigneeId: 9 });
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: 'Assignee is not a member of this project' });
    });

    it('404s when the row vanishes mid-transaction', async () => {
        db.prisma.ticket.findUnique.mockResolvedValueOnce(null);
        const res = await call('PUT', '/api/tickets/1', { title: 'X' });
        expect(res.status).toBe(404);
    });

    it('404s on a P2025 from the update', async () => {
        db.prisma.ticket.update.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'P2025' }));
        const res = await call('PUT', '/api/tickets/1', { title: 'X' });
        expect(res.status).toBe(404);
    });

    it('500s on any other failure', async () => {
        db.prisma.ticket.update.mockRejectedValueOnce(new Error('boom'));
        const res = await call('PUT', '/api/tickets/1', { title: 'X' });
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: 'Failed to update ticket' });
    });
});

describe('archive and restore', () => {
    it('DELETE soft-archives', async () => {
        const res = await call('DELETE', '/api/tickets/1');
        expect(res.status).toBe(200);
        expect(res.body.archived).toBe(true);
        expect(res.body.ticket.archivedAt).not.toBeNull();
    });

    it('restore clears archivedAt', async () => {
        await call('DELETE', '/api/tickets/1');
        const res = await call('POST', '/api/tickets/1/restore');
        expect(res.status).toBe(200);
        expect(res.body.archivedAt).toBeNull();
    });

    it.each([
        ['DELETE', '/api/tickets/2'],
        ['POST', '/api/tickets/2/restore'],
    ])('%s %s 404s for another project', async (method, path) => {
        const res = await call(method, path);
        expect(res.status).toBe(404);
        expect(db.prisma.ticket.update).not.toHaveBeenCalled();
    });
});

describe('comments', () => {
    it('adds and lists comments with the author name', async () => {
        const created = await call('POST', '/api/tickets/1/comments', { body: 'hello' });
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({ ticketId: 'TICK-001', kind: 'comment', body: 'hello', author: { name: 'Ada Lovelace' } });

        const list = await call('GET', '/api/tickets/1/comments');
        expect(list.status).toBe(200);
        expect(list.body).toHaveLength(1);
    });

    it.each([
        ['GET', '/api/tickets/2/comments', undefined],
        ['POST', '/api/tickets/2/comments', { body: 'x' }],
    ])('%s %s 404s for another project', async (method, path, body) => {
        const res = await call(method, path, body);
        expect(res.status).toBe(404);
        expect(db.prisma.ticketComment.create).not.toHaveBeenCalled();
    });
});
