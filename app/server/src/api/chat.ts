import { Router } from 'express';
import prisma from '../lib/prisma';
import { authenticate } from '../middleware/auth';
import { chatDirectoryWhere } from '../lib/chatDirectory';

const router = Router();

// GET /api/chat/users?q=...
// Users the caller may start a chat with: teammates, or everyone for an admin.
router.get('/users', authenticate, async (req, res, next) => {
    try {
        // `q` can arrive as an array or an object (`?q=a&q=b`, `?q[x]=1`).
        const q = typeof req.query.q === 'string' ? req.query.q : undefined;
        const where = chatDirectoryWhere({ currentUserId: req.user!.id, role: req.user!.role, q });

        const users = await prisma.user.findMany({
            where,
            select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                avatarUrl: true,
            },
            orderBy: { createdAt: 'desc' },
            take: 20,
        });

        res.json({ users });
    } catch (err) {
        next(err);
    }
});

export default router;
