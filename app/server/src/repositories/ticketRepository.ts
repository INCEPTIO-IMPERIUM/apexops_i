import { Prisma, TicketPriority, TicketStatus } from '@prisma/client';
import prisma from '../lib/prisma';

/**
 * Ticket data access. The only ticket code that imports Prisma.
 *
 * Every ticket read takes a `TicketScope` — the set of projects the caller may
 * see — so a query can never be issued without one. Deciding *which* projects
 * that is (membership, fail-closed) is a rule and lives in the service.
 */

export type TicketScope = { projectIds: readonly number[] };

// An empty list matches nothing (Prisma renders `in: []` as false), which is
// the fail-closed outcome the service relies on for a non-member.
const scopeWhere = (scope: TicketScope): Prisma.TicketWhereInput => ({ projectId: { in: [...scope.projectIds] } });

const userSelect = { id: true, firstName: true, lastName: true, email: true, avatarUrl: true } as const;

const ticketInclude = {
    assigneeUser: { select: userSelect },
    reporterUser: { select: userSelect },
    _count: { select: { comments: true } },
} as const;

const commentInclude = { author: { select: userSelect } } as const;

export type TicketRow = Prisma.TicketGetPayload<{ include: typeof ticketInclude }>;
export type CommentRow = Prisma.TicketCommentGetPayload<{ include: typeof commentInclude }>;

const isNotFound = (err: unknown) => (err as { code?: string } | null)?.code === 'P2025';

// ── Membership ───────────────────────────────────────────────

export async function findMembership(projectId: number, userId: number): Promise<{ projectId: number } | null> {
    return prisma.projectMember.findUnique({
        where: { projectId_userId: { projectId, userId } },
        select: { projectId: true },
    });
}

/** The caller's oldest non-archived project — the default home for a new ticket. */
export async function findOldestActiveMembership(userId: number): Promise<{ projectId: number } | null> {
    return prisma.projectMember.findFirst({
        where: { userId, project: { archivedAt: null } },
        orderBy: { projectId: 'asc' },
        select: { projectId: true },
    });
}

export async function listMemberProjectIds(userId: number): Promise<number[]> {
    const rows = await prisma.projectMember.findMany({ where: { userId }, select: { projectId: true } });
    return rows.map((m) => m.projectId);
}

// ── Tickets ──────────────────────────────────────────────────

export type TicketListFilter = {
    status?: TicketStatus;
    priority?: TicketPriority;
    assigneeId?: number;
    assignee?: string;
    includeArchived: boolean;
};

export async function listTickets(scope: TicketScope, filter: TicketListFilter, page: { limit: number; offset: number }) {
    const where: Prisma.TicketWhereInput = scopeWhere(scope);
    if (filter.status) where.status = filter.status;
    if (filter.priority) where.priority = filter.priority;
    if (filter.assigneeId !== undefined) where.assigneeId = filter.assigneeId;
    else if (filter.assignee) where.assignee = filter.assignee;
    if (!filter.includeArchived) where.archivedAt = null;

    const [rows, total] = await Promise.all([
        prisma.ticket.findMany({ where, include: ticketInclude, orderBy: { createdAt: 'desc' }, take: page.limit, skip: page.offset }),
        prisma.ticket.count({ where }),
    ]);
    return { rows, total };
}

/** Live (non-archived) counts grouped by status and by priority. */
export async function countLiveTickets(scope: TicketScope) {
    const live: Prisma.TicketWhereInput = { ...scopeWhere(scope), archivedAt: null };
    const [byStatus, byPriority, total] = await Promise.all([
        prisma.ticket.groupBy({ by: ['status'], where: live, _count: { _all: true } }),
        prisma.ticket.groupBy({ by: ['priority'], where: live, _count: { _all: true } }),
        prisma.ticket.count({ where: live }),
    ]);
    return {
        total,
        byStatus: byStatus.map((r) => ({ status: r.status, count: r._count._all })),
        byPriority: byPriority.map((r) => ({ priority: r.priority, count: r._count._all })),
    };
}

/** `findFirst` with the scope, never `findUnique` by id: out-of-scope must read as absent. */
export async function findTicket(id: number, scope: TicketScope): Promise<TicketRow | null> {
    return prisma.ticket.findFirst({ where: { id, ...scopeWhere(scope) }, include: ticketInclude });
}

export async function findTicketProject(id: number, scope: TicketScope): Promise<{ projectId: number } | null> {
    return prisma.ticket.findFirst({ where: { id, ...scopeWhere(scope) }, select: { projectId: true } });
}

export type NewTicket = {
    projectId: number;
    title: string;
    description?: string;
    status: TicketStatus;
    priority: TicketPriority;
    assigneeId: number | null;
    reporterId: number | null;
    tags?: string[];
    relatedLogs?: string[];
};

export async function createTicket(data: NewTicket): Promise<TicketRow> {
    return prisma.ticket.create({ data, include: ticketInclude });
}

/** Sets or clears `archivedAt`. Returns null when the row is gone. */
export async function setArchivedAt(id: number, archivedAt: Date | null): Promise<TicketRow | null> {
    try {
        return await prisma.ticket.update({ where: { id }, data: { archivedAt }, include: ticketInclude });
    } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
    }
}

// ── Transactional update ─────────────────────────────────────

export type TicketPatch = Partial<{
    title: string;
    description: string;
    status: TicketStatus;
    priority: TicketPriority;
    assigneeId: number | null;
    tags: string[];
    relatedLogs: string[];
}>;

export type ActivityRecord = { field: string; from: unknown; to: unknown; body: string };

/** The repository as seen from inside one transaction. */
export type TicketTx = {
    findById(id: number): Promise<TicketRow | null>;
    /** Returns null when the row is gone. */
    update(id: number, patch: TicketPatch): Promise<TicketRow | null>;
    addActivity(ticketId: number, authorId: number | null, entries: ActivityRecord[]): Promise<void>;
};

export function inTransaction<T>(work: (tx: TicketTx) => Promise<T>): Promise<T> {
    return prisma.$transaction(async (client) => {
        const tx: TicketTx = {
            findById: (id) => client.ticket.findUnique({ where: { id }, include: ticketInclude }),
            update: async (id, patch) => {
                try {
                    return await client.ticket.update({ where: { id }, data: patch, include: ticketInclude });
                } catch (err) {
                    if (isNotFound(err)) return null;
                    throw err;
                }
            },
            addActivity: async (ticketId, authorId, entries) => {
                if (!entries.length) return;
                await client.ticketComment.createMany({
                    data: entries.map(({ body, ...meta }) => ({
                        ticketId,
                        authorId,
                        kind: 'activity' as const,
                        body,
                        meta: meta as Prisma.InputJsonValue,
                    })),
                });
            },
        };
        return work(tx);
    });
}

// ── Comments ─────────────────────────────────────────────────

export async function listComments(ticketId: number): Promise<CommentRow[]> {
    return prisma.ticketComment.findMany({ where: { ticketId }, include: commentInclude, orderBy: { createdAt: 'asc' } });
}

export async function createComment(ticketId: number, authorId: number | null, body: string): Promise<CommentRow> {
    return prisma.ticketComment.create({ data: { ticketId, authorId, kind: 'comment', body }, include: commentInclude });
}
