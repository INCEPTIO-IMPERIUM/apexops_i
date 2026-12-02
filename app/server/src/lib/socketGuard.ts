import type { Socket } from 'socket.io';

/**
 * `socket.on`, for a handler that must not be able to end the process.
 *
 * Express turns a thrown error into a 500. Socket.IO does not: a listener that
 * throws, or an `async` one that rejects, reaches Node unhandled and Node exits.
 * Every event a client can send goes through here.
 *
 * Deliberately per listener rather than a process-wide `uncaughtException`
 * handler, which would keep a server running in a state nobody can describe.
 */
export function onSafe(socket: Socket, event: string, handler: (data: unknown) => void | Promise<void>): void {
    socket.on(event, async (data: unknown) => {
        try {
            await handler(data);
        } catch (err) {
            console.error(`socket "${event}" handler failed:`, err);
        }
    });
}
