import type { Server as SocketIOServer, Socket } from 'socket.io';
import { decideMonitorAdmit, MONITOR_ERR_FORBIDDEN, type MonitorAdmit, type MonitorPrincipal } from './monitorAccess';
import { RateLimiter } from '../utils/chatRoom';
import { onSafe } from './socketGuard';
import { parseLogEntries, parseRegisterPayload } from './socketPayload';

/**
 * The `register` and `console-logs` handlers, taken out of `server.ts` so a real
 * socket can drive them in a test without a database — the same split as
 * `issueStreamHandler.ts`.
 */

export interface AppInfo {
    socketId: string;
    appName: string;
    url: string;
    connectedAt: string;
}

/** Upper bound on logs relayed per emit — one socket must not flood every monitor. */
export const MAX_RELAYED_LOGS = 100;

export interface ConsoleRelayDeps {
    io: SocketIOServer;
    /** The verified user for this socket, or undefined for an anonymous one. */
    getUser: (socketId: string) => { id: number } | undefined;
    /** Role and active flag read fresh from the database. */
    readPrincipal: (userId: number) => Promise<MonitorPrincipal>;
    monitors: Set<string>;
    targetApps: Map<string, AppInfo>;
    chatClients: Map<string, { userId: string }>;
    chatLimiters: Map<string, RateLimiter>;
}

export function attachConsoleRelay(socket: Socket, deps: ConsoleRelayDeps): void {
    const { io } = deps;

    onSafe(socket, 'register', async (payload) => {
        const data = parseRegisterPayload(payload);
        if (!data) return;

        if (data.clientType === 'monitor') {
            // ADMINS ONLY (S9-D5). This room receives every target app's console
            // output, so an anonymous socket joining it is a cross-project leak —
            // the exact defect that got the :8082 native relay deleted (spec D6).
            // It survived here in socket.io form because the handshake auth is
            // optional for the SDK's benefit; the room has to gate itself.
            //
            // Authenticated was not enough. The surface is `/admin/console`, filed
            // under Administration, and the transport has to agree with the label
            // on the door — otherwise hiding the sidebar row is the only control.
            const user = deps.getUser(socket.id);

            // Read role and isActive FRESH, exactly as `authorize()` does. The
            // token's role claim is display only; trusting it here would leave a
            // demoted admin monitoring until their token happened to expire.
            let admit: MonitorAdmit;
            if (!user) {
                admit = decideMonitorAdmit(null);
            } else {
                try {
                    admit = decideMonitorAdmit(await deps.readPrincipal(user.id));
                } catch (err) {
                    // Fail CLOSED. If the role cannot be read the answer is "no",
                    // never "assume the handshake was good enough".
                    console.error('monitor admit lookup failed:', err);
                    admit = { ok: false, error: MONITOR_ERR_FORBIDDEN };
                }
            }

            if (!admit.ok) {
                socket.emit('monitor-error', { error: admit.error });
                return;
            }

            // Re-checked after the await: the socket may have disconnected while
            // the lookup was in flight, and joining a dead socket to the room
            // leaves a stale id in `monitors`.
            if (!socket.connected) return;

            deps.monitors.add(socket.id);
            socket.join('monitors');
            socket.emit('target-apps-list', Array.from(deps.targetApps.values()));
        } else if (data.clientType === 'target-app') {
            const appInfo: AppInfo = {
                socketId: socket.id,
                appName: data.appName,
                url: data.url,
                connectedAt: new Date().toISOString(),
            };
            deps.targetApps.set(socket.id, appInfo);
            socket.join('target-apps');
            io.to('monitors').emit('target-app-connected', appInfo);
        } else if (data.clientType === 'chat') {
            // Identity comes from the verified token, never from the payload —
            // the parser drops `userId` precisely because a client controls it.
            const user = deps.getUser(socket.id);
            if (!user) {
                socket.emit('chat-error', { error: 'Authentication required for chat' });
                return;
            }
            deps.chatClients.set(socket.id, { userId: String(user.id) });
            deps.chatLimiters.set(socket.id, new RateLimiter(30, 10_000));
            console.log('💬 Chat client registered:', user.id, 'via', socket.id);
        }
    });

    onSafe(socket, 'console-logs', (payload) => {
        const logs = parseLogEntries(payload, MAX_RELAYED_LOGS);
        if (!logs.length) return;

        // Only a socket that actually registered as a target-app may relay. An
        // unregistered socket emitting this was previously accepted outright.
        const appInfo = deps.targetApps.get(socket.id);
        if (!appInfo) return;

        const enrichedLogs = logs.map((log) => ({
            ...log,
            appName: appInfo.appName,
            receivedAt: new Date().toISOString(),
        }));

        // Relayed to the (now authenticated) monitors room for live viewing.
        io.to('monitors').emit('console-logs', enrichedLogs);

        // The `prisma.log.create` fan-out that used to live here is GONE. It was
        // an unauthenticated, unbounded write into `logs` from any socket — the
        // same hole G2 closed on the HTTP side by 410-ing
        // `POST /api/console-logs/realtime`. Persistence has exactly one
        // supported path now: `POST /api/ingest`, which is keyed, rate limited,
        // size capped and project scoped. This channel is live view only.
    });
}
