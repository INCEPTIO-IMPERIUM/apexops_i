import express, { Request, Response } from 'express';
import { authenticate } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { createTicketSchema, updateTicketSchema, createTicketCommentSchema, listTicketsQuerySchema } from '../schemas/ticket.schema';
import { parseTicketId } from '../domain/tickets';
import * as tickets from '../services/ticketService';
import type { Failure, Result } from '../services/ticketService';

/**
 * Tickets HTTP layer. Parses the request, calls the service, maps the outcome
 * to a status code. No Prisma and no business rules here — see
 * services/ticketService.ts (use cases), domain/tickets.ts (pure rules) and
 * repositories/ticketRepository.ts (data access).
 */

const router = express.Router();
router.use(authenticate);

const NOT_FOUND = { error: 'Ticket not found' } as const;

/**
 * The one place a service failure becomes HTTP. `not_found` is 404 for every
 * reason — absent, out of scope, or gone mid-transaction — so the route cannot
 * be used to learn whether someone else's ticket id exists.
 */
function sendFailure(res: Response, failure: Failure): void {
    switch (failure.reason) {
        case 'not_found':
            res.status(404).json(NOT_FOUND);
            return;
        case 'invalid':
            res.status(400).json({ error: failure.message });
            return;
        case 'conflict':
            res.status(409).json({ error: 'Ticket was modified by someone else', current: failure.current });
            return;
    }
}

function send<T>(res: Response, result: Result<T>, status = 200, wrap: (v: T) => unknown = (v) => v): void {
    if (result.ok) res.status(status).json(wrap(result.value));
    else sendFailure(res, result);
}

/**
 * Wraps a handler that needs `:id`: a malformed id is a 404 before any work,
 * and anything the service throws is logged and becomes a 500 with `message`.
 */
const withTicketId =
    (message: string, logLabel: string, handler: (req: Request, res: Response, ticketId: number) => Promise<void>) =>
    async (req: Request, res: Response): Promise<void> => {
        const ticketId = parseTicketId(req.params.id);
        if (ticketId === null) {
            res.status(404).json(NOT_FOUND);
            return;
        }
        try {
            await handler(req, res, ticketId);
        } catch (err) {
            console.error(`Error ${logLabel}:`, err);
            res.status(500).json({ error: message });
        }
    };

// ── GET / ────────────────────────────────────────────────────
router.get('/', async (req: Request, res: Response): Promise<void> => {
    // Parsed inline rather than via `validateQuery`: Express 5 exposes `req.query`
    // as a getter with no setter, so middleware that reassigns it throws.
    const parsed = listTicketsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
        res.status(400).json({
            error: 'Invalid query parameters',
            details: parsed.error.issues.map((e) => ({ field: e.path.join('.'), message: e.message })),
        });
        return;
    }

    try {
        const { tickets: list, total } = await tickets.listTickets(req.user!.id, parsed.data);
        res.setHeader('X-Total-Count', String(total));
        res.json(list);
    } catch (err) {
        console.error('Error fetching tickets:', err);
        res.status(500).json({ error: 'Failed to fetch tickets' });
    }
});

// ── GET /stats ───────────────────────────────────────────────
// Declared before `/:id` so `stats` is never parsed as a ticket id.
router.get('/stats', async (req: Request, res: Response): Promise<void> => {
    try {
        const projectId = Number.parseInt(String(req.query.projectId ?? ''), 10);
        res.json(await tickets.getStats(req.user!.id, Number.isSafeInteger(projectId) && projectId > 0 ? projectId : undefined));
    } catch (err) {
        console.error('Error fetching ticket stats:', err);
        res.status(500).json({ error: 'Failed to fetch stats' });
    }
});

// ── GET /:id ─────────────────────────────────────────────────
router.get(
    '/:id',
    withTicketId('Failed to fetch ticket', 'fetching ticket', async (req, res, id) => {
        send(res, await tickets.getTicket(req.user!.id, id));
    }),
);

// ── POST / ───────────────────────────────────────────────────
router.post('/', validate(createTicketSchema), async (req: Request, res: Response): Promise<void> => {
    try {
        send(res, await tickets.createTicket(req.user!.id, req.body), 201);
    } catch (err) {
        console.error('Error creating ticket:', err);
        res.status(500).json({ error: 'Failed to create ticket' });
    }
});

// ── PUT /:id ─────────────────────────────────────────────────
router.put(
    '/:id',
    validate(updateTicketSchema),
    withTicketId('Failed to update ticket', 'updating ticket', async (req, res, id) => {
        send(res, await tickets.updateTicket(req.user!.id, id, req.body));
    }),
);

// ── DELETE /:id — soft archive (spec D4) ─────────────────────
router.delete(
    '/:id',
    withTicketId('Failed to archive ticket', 'archiving ticket', async (req, res, id) => {
        send(res, await tickets.setArchived(req.user!.id, id, true), 200, (ticket) => ({ archived: true, ticket }));
    }),
);

// ── POST /:id/restore ────────────────────────────────────────
router.post(
    '/:id/restore',
    withTicketId('Failed to restore ticket', 'restoring ticket', async (req, res, id) => {
        send(res, await tickets.setArchived(req.user!.id, id, false));
    }),
);

// ── GET /:id/comments ────────────────────────────────────────
router.get(
    '/:id/comments',
    withTicketId('Failed to fetch comments', 'fetching ticket comments', async (req, res, id) => {
        send(res, await tickets.listComments(req.user!.id, id));
    }),
);

// ── POST /:id/comments ───────────────────────────────────────
router.post(
    '/:id/comments',
    validate(createTicketCommentSchema),
    withTicketId('Failed to create comment', 'creating ticket comment', async (req, res, id) => {
        send(res, await tickets.addComment(req.user!.id, id, req.body.body), 201);
    }),
);

export default router;
