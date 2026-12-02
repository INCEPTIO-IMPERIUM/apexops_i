import type { Prisma } from '@prisma/client';

/**
 * Who a caller may find in the chat user picker.
 *
 * The picker used to list the 20 newest accounts with their email addresses and
 * search by email substring, for any signed-in user. With open registration that
 * is a directory of everyone, readable by anyone who signs up.
 *
 * An admin still sees everyone. Anyone else sees the people they share at least
 * one project with: the same people `GET /api/projects/:slug/members` already
 * shows them.
 */
export function chatDirectoryWhere(input: { currentUserId: number; role: string | undefined; q?: string }): Prisma.UserWhereInput {
    const where: Prisma.UserWhereInput = { id: { not: input.currentUserId } };

    if (input.role !== 'admin') {
        where.projectMemberships = {
            some: { project: { members: { some: { userId: input.currentUserId } } } },
        };
    }

    const q = input.q?.trim();
    if (q) {
        where.OR = [{ firstName: { contains: q, mode: 'insensitive' } }, { lastName: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }];
    }

    return where;
}
