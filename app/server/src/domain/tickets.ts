import type { TicketPriority, TicketStatus } from '@prisma/client';

/**
 * Ticket domain rules — pure functions, no Express and no database.
 *
 * Layering (pilot for the server, see api/tickets.ts):
 *   api/tickets.ts                    HTTP only: parse the request, call the service, map the result to a status
 *   services/ticketService.ts         use cases: access rules, ordering, transactions
 *   domain/tickets.ts (this file)     rules that need no I/O, unit-testable on their own
 *   repositories/ticketRepository.ts  the only ticket code that imports Prisma
 */

// ── Wire <-> enum mapping ────────────────────────────────────
// The DB enum member is `in_progress`; the client's discriminated union has always
// been `in-progress`. Mapping here keeps the wire contract stable so no frontend
// type had to change when status/priority stopped being free-text strings.
export const toWireStatus = (s: TicketStatus): string => (s === 'in_progress' ? 'in-progress' : s);
export const toDbStatus = (s: string): TicketStatus => (s === 'in-progress' ? 'in_progress' : s) as TicketStatus;

export const displayId = (id: number) => `TICK-${String(id).padStart(3, '0')}`;

/**
 * Parses `TICK-003` or `3` into a row id. Returns null for anything else so the
 * caller can answer 404 instead of handing `NaN` to Prisma and 500-ing.
 */
export const parseTicketId = (raw: unknown): number | null => {
    if (typeof raw !== 'string') return null;
    const id = Number.parseInt(raw.replace(/^TICK-/i, ''), 10);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
};

export const fullName = (u: { firstName: string; lastName: string } | null | undefined) => (u ? `${u.firstName} ${u.lastName}`.trim() : undefined);

/** Optimistic concurrency: true when the row moved since the client read it. */
export const isStale = (expectedUpdatedAt: string | undefined, currentUpdatedAt: Date): boolean =>
    Boolean(expectedUpdatedAt) && currentUpdatedAt.toISOString() !== new Date(expectedUpdatedAt!).toISOString();

export type ActivityEntry = { field: 'status' | 'priority' | 'assignee'; from: unknown; to: unknown };

type ActivitySide = {
    status: TicketStatus;
    priority: TicketPriority;
    assigneeId: number | null;
    assigneeUser: { firstName: string; lastName: string } | null;
};

/**
 * Field changes become `activity` entries so the detail thread reads as one
 * chronological history rather than a comment list with no context.
 *
 * Only fields the caller actually sent are compared (`requested`), and only a
 * real change produces an entry. `after` is the updated row so the assignee
 * entry can name the new person.
 */
export function diffActivity(
    before: ActivitySide,
    after: ActivitySide,
    requested: { status?: TicketStatus; priority?: TicketPriority; assigneeId?: number | null },
): ActivityEntry[] {
    const activity: ActivityEntry[] = [];
    if (requested.status !== undefined && requested.status !== before.status) {
        activity.push({ field: 'status', from: toWireStatus(before.status), to: toWireStatus(requested.status) });
    }
    if (requested.priority !== undefined && requested.priority !== before.priority) {
        activity.push({ field: 'priority', from: before.priority, to: requested.priority });
    }
    if (requested.assigneeId !== undefined && (requested.assigneeId ?? null) !== before.assigneeId) {
        activity.push({ field: 'assignee', from: fullName(before.assigneeUser) ?? null, to: fullName(after.assigneeUser) ?? null });
    }
    return activity;
}

export const activityBody = (a: ActivityEntry) => `changed ${a.field} from ${a.from ?? 'unassigned'} to ${a.to ?? 'unassigned'}`;
