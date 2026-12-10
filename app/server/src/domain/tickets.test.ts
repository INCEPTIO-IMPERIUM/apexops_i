import { describe, it, expect } from 'vitest';
import { activityBody, diffActivity, displayId, isStale, parseTicketId, toDbStatus, toWireStatus } from './tickets';

describe('status wire mapping', () => {
    it('round-trips in-progress and leaves the rest alone', () => {
        expect(toDbStatus('in-progress')).toBe('in_progress');
        expect(toWireStatus('in_progress')).toBe('in-progress');
        expect(toDbStatus('open')).toBe('open');
        expect(toWireStatus('closed')).toBe('closed');
    });
});

describe('ticket ids', () => {
    it('pads display ids', () => {
        expect(displayId(3)).toBe('TICK-003');
        expect(displayId(1234)).toBe('TICK-1234');
    });

    it.each([
        ['TICK-003', 3],
        ['tick-7', 7],
        ['42', 42],
        ['0', null],
        ['-1', null],
        ['abc', null],
        ['', null],
        [undefined, null],
        [['1'], null],
    ])('parses %j as %j', (raw, expected) => {
        expect(parseTicketId(raw)).toBe(expected);
    });
});

describe('isStale', () => {
    const at = new Date('2026-01-01T00:00:00.000Z');
    it('is never stale without an expectation', () => expect(isStale(undefined, at)).toBe(false));
    it('matches equal instants written differently', () => expect(isStale('2026-01-01T07:00:00+07:00', at)).toBe(false));
    it('flags a moved row', () => expect(isStale('2025-12-31T00:00:00.000Z', at)).toBe(true));
});

describe('diffActivity', () => {
    const grace = { firstName: 'Grace', lastName: 'Hopper' };
    const before = { status: 'open' as const, priority: 'low' as const, assigneeId: null, assigneeUser: null };
    const after = { status: 'in_progress' as const, priority: 'high' as const, assigneeId: 5, assigneeUser: grace };

    it('records only requested fields that actually changed', () => {
        expect(diffActivity(before, after, { status: 'in_progress', priority: 'low', assigneeId: 5 })).toEqual([
            { field: 'status', from: 'open', to: 'in-progress' },
            { field: 'assignee', from: null, to: 'Grace Hopper' },
        ]);
    });

    it('ignores fields that were not sent', () => {
        expect(diffActivity(before, after, {})).toEqual([]);
    });

    it('treats an explicit null assignee as unassigning', () => {
        const assigned = { ...before, assigneeId: 5, assigneeUser: grace };
        const cleared = { ...before };
        expect(diffActivity(assigned, cleared, { assigneeId: null })).toEqual([{ field: 'assignee', from: 'Grace Hopper', to: null }]);
    });

    it('writes "unassigned" for a missing side', () => {
        expect(activityBody({ field: 'assignee', from: null, to: 'Grace Hopper' })).toBe('changed assignee from unassigned to Grace Hopper');
    });
});
