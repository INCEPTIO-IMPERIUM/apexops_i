import type { TicketPriority } from '@prisma/client';
import { activityBody, diffActivity, displayId, fullName, isStale, toDbStatus, toWireStatus } from '../domain/tickets';
import * as repo from '../repositories/ticketRepository';
import type { CommentRow, TicketRow, TicketScope } from '../repositories/ticketRepository';

/**
 * Ticket use cases. Knows the access rules and the order things happen in;
 * knows nothing about Express (no `req`, no status codes) and nothing about
 * Prisma (it goes through the repository).
 *
 * Every failure is a value, not an exception, so the route can map it to a
 * status without guessing. Unexpected errors (the database is down) still
 * throw and become a 500 at the route.
 */

export type Failure = { ok: false; reason: 'not_found' } | { ok: false; reason: 'invalid'; message: string } | { ok: false; reason: 'conflict'; current: TicketDto };
export type Result<T> = { ok: true; value: T } | Failure;

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const notFound: Failure = { ok: false, reason: 'not_found' };
const invalid = (message: string): Failure => ({ ok: false, reason: 'invalid', message });

// ── DTOs (the wire contract) ─────────────────────────────────

export type TicketDto = ReturnType<typeof toTicketDto>;

export const toTicketDto = (t: TicketRow) => ({
    id: displayId(t.id),
    projectId: t.projectId,
    title: t.title,
    description: t.description ?? '',
    status: toWireStatus(t.status),
    priority: t.priority as TicketPriority,
    // FK is the source of truth (spec D2); the legacy string is only a fallback
    // for rows written before the migration.
    assignee: fullName(t.assigneeUser) ?? t.assignee ?? undefined,
    assigneeId: t.assigneeId ?? null,
    assigneeUser: t.assigneeUser ?? null,
    reporter: fullName(t.reporterUser) ?? t.reporter ?? 'System',
    reporterId: t.reporterId ?? null,
    tags: Array.isArray(t.tags) ? t.tags : [],
    relatedLogs: Array.isArray(t.relatedLogs) ? t.relatedLogs : [],
    commentCount: t._count.comments,
    archivedAt: t.archivedAt?.toISOString() ?? null,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
});

export const toCommentDto = (c: CommentRow) => ({
    id: c.id,
    ticketId: displayId(c.ticketId),
    kind: c.kind,
    body: c.body,
    meta: c.meta ?? {},
    author: c.author ? { ...c.author, name: fullName(c.author) } : null,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
});

// ── Access rules ─────────────────────────────────────────────

/**
 * Every read is scoped through here.
 *
 * Before G5 the handlers had **no project constraint at all**: the list returned
 * every ticket in the database and `/:id` served any row by integer. That is a
 * cross-project leak in the one feature whose purpose is per-project isolation.
 *
 * An explicit `projectId` is membership-checked: a non-member gets an empty
 * scope (and so an empty result), never a widened one — failing open is the one
 * outcome this function must never have. With none supplied, the caller sees the
 * union of the projects they belong to.
 */
export async function memberScope(userId: number, requested?: number): Promise<TicketScope> {
    if (requested !== undefined) {
        const membership = await repo.findMembership(requested, userId);
        return { projectIds: membership ? [membership.projectId] : [] };
    }
    return { projectIds: await repo.listMemberProjectIds(userId) };
}

/**
 * Resolves which project a new ticket belongs to.
 *
 * An explicit `projectId` is checked against membership — otherwise anyone could
 * file tickets into a stranger's workspace by guessing a small integer. When it
 * is omitted (the pre-G5 board), fall back to the caller's oldest project, which
 * for a single-workspace user is unambiguous.
 */
async function resolveProjectId(requested: number | undefined, userId: number): Promise<Result<number>> {
    if (requested !== undefined) {
        const membership = await repo.findMembership(requested, userId);
        return membership ? ok(membership.projectId) : invalid('Project not found');
    }
    const fallback = await repo.findOldestActiveMembership(userId);
    return fallback ? ok(fallback.projectId) : invalid('Create a project before filing tickets');
}

/**
 * Resolves a ticket id to one the caller may touch. A miss is `not_found`, never
 * "forbidden": a 403 would confirm the id is real and turn every write route into
 * a way to count other people's tickets.
 */
async function accessibleProject(ticketId: number, userId: number): Promise<number | null> {
    const ticket = await repo.findTicketProject(ticketId, await memberScope(userId));
    return ticket?.projectId ?? null;
}

/**
 * The assignee must be a member of the ticket's project (T-D6). "Is this a real
 * user" was not enough: the DTO returns the assignee's name, email and avatar,
 * so an unscoped check made every write route a directory-enumeration oracle.
 * The message says nothing about whether the id exists.
 */
async function assigneeProblem(assigneeId: number | null | undefined, projectId: number): Promise<string | null> {
    if (!assigneeId) return null;
    return (await repo.findMembership(projectId, assigneeId)) ? null : 'Assignee is not a member of this project';
}

// ── Use cases ────────────────────────────────────────────────

export type ListQuery = {
    projectId?: number;
    status?: string;
    priority?: string;
    assigneeId?: number;
    assignee?: string;
    includeArchived: boolean;
    limit: number;
    offset: number;
};

export async function listTickets(userId: number, q: ListQuery) {
    const scope = await memberScope(userId, q.projectId);
    const { rows, total } = await repo.listTickets(
        scope,
        {
            status: q.status ? toDbStatus(q.status) : undefined,
            priority: q.priority as TicketPriority | undefined,
            assigneeId: q.assigneeId,
            assignee: q.assignee,
            includeArchived: q.includeArchived,
        },
        { limit: q.limit, offset: q.offset },
    );
    return { tickets: rows.map(toTicketDto), total };
}

export async function getStats(userId: number, projectId?: number) {
    const { total, byStatus, byPriority } = await repo.countLiveTickets(await memberScope(userId, projectId));
    const s = (v: string) => byStatus.find((r) => r.status === v)?.count ?? 0;
    const p = (v: string) => byPriority.find((r) => r.priority === v)?.count ?? 0;
    return {
        total,
        byStatus: { open: s('open'), inProgress: s('in_progress'), resolved: s('resolved'), closed: s('closed') },
        byPriority: { critical: p('critical'), high: p('high'), medium: p('medium'), low: p('low') },
    };
}

export async function getTicket(userId: number, ticketId: number): Promise<Result<TicketDto>> {
    const ticket = await repo.findTicket(ticketId, await memberScope(userId));
    return ticket ? ok(toTicketDto(ticket)) : notFound;
}

export type CreateInput = {
    projectId?: number;
    title: string;
    description?: string;
    status: string;
    priority: string;
    assigneeId?: number | null;
    tags?: string[];
    relatedLogs?: string[];
};

export async function createTicket(userId: number, input: CreateInput): Promise<Result<TicketDto>> {
    // Order matters: the assignee is validated against the project, so the
    // project has to be resolved first.
    const project = await resolveProjectId(input.projectId, userId);
    if (!project.ok) return project;

    const problem = await assigneeProblem(input.assigneeId, project.value);
    if (problem) return invalid(problem);

    const ticket = await repo.createTicket({
        projectId: project.value,
        title: input.title,
        description: input.description,
        status: toDbStatus(input.status),
        priority: input.priority as TicketPriority,
        assigneeId: input.assigneeId ?? null,
        reporterId: userId,
        tags: input.tags,
        relatedLogs: input.relatedLogs,
    });
    return ok(toTicketDto(ticket));
}

export type UpdateInput = {
    title?: string;
    description?: string;
    status?: string;
    priority?: string;
    assigneeId?: number | null;
    tags?: string[];
    relatedLogs?: string[];
    expectedUpdatedAt?: string;
};

export async function updateTicket(userId: number, ticketId: number, input: UpdateInput): Promise<Result<TicketDto>> {
    const projectId = await accessibleProject(ticketId, userId);
    if (projectId === null) return notFound;

    const problem = await assigneeProblem(input.assigneeId, projectId);
    if (problem) return invalid(problem);

    const status = input.status !== undefined ? toDbStatus(input.status) : undefined;
    const priority = input.priority as TicketPriority | undefined;

    return repo.inTransaction(async (tx): Promise<Result<TicketDto>> => {
        const current = await tx.findById(ticketId);
        if (!current) return notFound;
        if (isStale(input.expectedUpdatedAt, current.updatedAt)) {
            return { ok: false, reason: 'conflict', current: toTicketDto(current) };
        }

        const updated = await tx.update(ticketId, {
            ...(input.title !== undefined && { title: input.title }),
            ...(input.description !== undefined && { description: input.description }),
            ...(status !== undefined && { status }),
            ...(priority !== undefined && { priority }),
            ...(input.assigneeId !== undefined && { assigneeId: input.assigneeId ?? null }),
            ...(input.tags !== undefined && { tags: input.tags }),
            ...(input.relatedLogs !== undefined && { relatedLogs: input.relatedLogs }),
        });
        if (!updated) return notFound;

        const activity = diffActivity(current, updated, { status, priority, assigneeId: input.assigneeId });
        await tx.addActivity(
            ticketId,
            userId,
            activity.map((a) => ({ ...a, body: activityBody(a) })),
        );
        return ok(toTicketDto(updated));
    });
}

/** Soft archive (spec D4) or restore. */
export async function setArchived(userId: number, ticketId: number, archived: boolean): Promise<Result<TicketDto>> {
    if ((await accessibleProject(ticketId, userId)) === null) return notFound;
    const ticket = await repo.setArchivedAt(ticketId, archived ? new Date() : null);
    return ticket ? ok(toTicketDto(ticket)) : notFound;
}

export async function listComments(userId: number, ticketId: number) {
    // Comments carry author names and free-text discussion of a bug; serving them
    // by bare ticket id leaked another project's thread.
    if ((await accessibleProject(ticketId, userId)) === null) return notFound;
    return ok((await repo.listComments(ticketId)).map(toCommentDto));
}

export async function addComment(userId: number, ticketId: number, body: string) {
    if ((await accessibleProject(ticketId, userId)) === null) return notFound;
    return ok(toCommentDto(await repo.createComment(ticketId, userId, body)));
}
