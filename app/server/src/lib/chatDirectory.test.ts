import { describe, it, expect } from 'vitest';
import { chatDirectoryWhere } from './chatDirectory';

describe('chatDirectoryWhere', () => {
    it('never includes the caller', () => {
        expect(chatDirectoryWhere({ currentUserId: 5, role: 'admin' }).id).toEqual({ not: 5 });
    });

    it('scopes a regular user to shared projects', () => {
        expect(chatDirectoryWhere({ currentUserId: 5, role: 'user' }).projectMemberships).toEqual({
            some: { project: { members: { some: { userId: 5 } } } },
        });
    });

    it('treats a missing role as a regular user', () => {
        expect(chatDirectoryWhere({ currentUserId: 5, role: undefined })).toHaveProperty('projectMemberships');
    });

    it('does not scope an admin', () => {
        expect(chatDirectoryWhere({ currentUserId: 5, role: 'admin' })).not.toHaveProperty('projectMemberships');
    });

    it('searches names and email only when there is a query', () => {
        expect(chatDirectoryWhere({ currentUserId: 5, role: 'user' })).not.toHaveProperty('OR');
        expect(chatDirectoryWhere({ currentUserId: 5, role: 'user', q: '   ' })).not.toHaveProperty('OR');
        expect(chatDirectoryWhere({ currentUserId: 5, role: 'user', q: ' ann ' }).OR).toHaveLength(3);
    });
});
