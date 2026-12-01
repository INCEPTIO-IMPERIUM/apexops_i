import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { attachConsoleRelay, MAX_RELAYED_LOGS, type AppInfo } from './consoleRelayHandler';
import { RateLimiter } from '../utils/chatRoom';

/**
 * A real Socket.IO server and real clients: these events arrive from the open
 * internet without a token, so what matters is what a payload on the wire does to
 * the process. Only the database is stubbed.
 *
 * A handler that throws inside an `async` listener becomes an unhandled
 * rejection, which ends the production process. Vitest fails the run on one, and
 * each hostile case below also records it so the failing test is the one named.
 */

let server: http.Server;
let io: SocketIOServer;
let port: number;
let targetApps: Map<string, AppInfo>;
let monitors: Set<string>;
let clients: ClientSocket[];
let rejections: unknown[];

const onRejection = (reason: unknown) => rejections.push(reason);
const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

const connect = (auth: Record<string, unknown> = {}): Promise<ClientSocket> =>
    new Promise((resolve, reject) => {
        const s = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], auth, forceNew: true });
        clients.push(s);
        s.on('connect', () => resolve(s));
        s.on('connect_error', reject);
    });

const next = <T>(socket: ClientSocket, name: string, ms = 1000): Promise<T | null> =>
    new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), ms);
        socket.once(name, (payload: T) => {
            clearTimeout(timer);
            resolve(payload);
        });
    });

/** An admin monitor, joined and ready to receive. */
const joinMonitor = async () => {
    const admin = await connect({ userId: 1 });
    const joined = next(admin, 'target-apps-list');
    admin.emit('register', { clientType: 'monitor' });
    expect(await joined).not.toBeNull();
    return admin;
};

const joinTargetApp = async (payload: Record<string, unknown> = { appName: 'shop', url: 'http://shop.test' }) => {
    const app = await connect();
    app.emit('register', { clientType: 'target-app', ...payload });
    await settle();
    return app;
};

beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    targetApps = new Map();
    monitors = new Set();
    clients = [];
    rejections = [];
    process.on('unhandledRejection', onRejection);

    server = http.createServer();
    io = new SocketIOServer(server);
    io.on('connection', (socket) => {
        const claimed = (socket.handshake.auth as { userId?: number }).userId;
        attachConsoleRelay(socket, {
            io,
            getUser: () => (typeof claimed === 'number' ? { id: claimed } : undefined),
            readPrincipal: async (userId) => ({
                exists: true,
                role: userId === 1 ? 'admin' : 'user',
                isActive: true,
            }),
            monitors,
            targetApps,
            chatClients: new Map(),
            chatLimiters: new Map<string, RateLimiter>(),
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
});

afterEach(async () => {
    clients.forEach((c) => c.disconnect());
    await new Promise<void>((resolve) => io.close(() => resolve()));
    process.off('unhandledRejection', onRejection);
    vi.restoreAllMocks();
});

describe('register with a hostile payload', () => {
    it.each([
        ['no payload', []],
        ['null', [null]],
        ['a string', ['monitor']],
        ['a number', [7]],
        ['an array', [['target-app']]],
        ['no clientType', [{}]],
    ])('ignores %s without throwing', async (_label, args) => {
        const anon = await connect();
        anon.emit('register', ...args);
        await settle();

        expect(rejections).toEqual([]);
        expect(targetApps.size).toBe(0);
        expect(monitors.size).toBe(0);
    });

    it('ignores an acknowledgement callback sent in place of a payload', async () => {
        const anon = await connect();
        anon.emit('register', () => undefined);
        await settle();

        expect(rejections).toEqual([]);
        expect(targetApps.size).toBe(0);
    });

    it('replaces a non-string appName and url rather than relaying them', async () => {
        await joinTargetApp({ appName: { nested: true }, url: 42 });

        expect([...targetApps.values()]).toEqual([expect.objectContaining({ appName: 'Unknown', url: 'Unknown' })]);
    });

    it('truncates an oversized appName and url', async () => {
        await joinTargetApp({ appName: 'a'.repeat(10_000), url: 'u'.repeat(10_000) });

        const [info] = [...targetApps.values()];
        expect(info.appName).toHaveLength(100);
        expect(info.url).toHaveLength(2048);
    });
});

describe('console-logs with a hostile payload', () => {
    it.each([
        ['no payload', []],
        ['null', [null]],
        ['a string', ['logs']],
        ['logs missing', [{}]],
        ['logs as an array-like object', [{ logs: { length: 1 } }]],
        ['logs as a string', [{ logs: 'boom' }]],
        ['logs as a number', [{ logs: 5 }]],
    ])('relays nothing for %s and does not throw', async (_label, args) => {
        const admin = await joinMonitor();
        const app = await joinTargetApp();
        const frame = next(admin, 'console-logs', 300);

        app.emit('console-logs', ...args);

        expect(await frame).toBeNull();
        expect(rejections).toEqual([]);
    });

    it('drops entries that are not objects', async () => {
        const admin = await joinMonitor();
        const app = await joinTargetApp();
        const frame = next<Array<{ message: string }>>(admin, 'console-logs');

        app.emit('console-logs', { logs: [null, 'text', 3, ['x'], { message: 'real' }] });

        expect((await frame)?.map((l) => l.message)).toEqual(['real']);
    });

    it('survives an entry nested too deeply to serialise again', async () => {
        const app = await joinTargetApp();
        await joinMonitor();
        const depth = 60_000;
        const nested = JSON.parse(`${'['.repeat(depth)}${']'.repeat(depth)}`) as unknown;
        // Handed to the listener directly: this reaches the guard past validation,
        // and the client's own encoder would hit the recursion limit first.
        const [serverSocket] = [...io.sockets.sockets.values()].filter((s) => targetApps.has(s.id));
        for (const listener of serverSocket.listeners('console-logs')) {
            listener({ logs: [{ nested }] });
        }
        await settle();

        expect(rejections).toEqual([]);
        app.disconnect();
    });
});

describe('the paths real clients use', () => {
    it("relays a target app's logs to an admin monitor", async () => {
        const admin = await joinMonitor();
        const app = await joinTargetApp();
        const frame = next<Array<Record<string, unknown>>>(admin, 'console-logs');

        app.emit('console-logs', { logs: [{ level: 'error', message: 'broke' }] });

        expect(await frame).toEqual([expect.objectContaining({ level: 'error', message: 'broke', appName: 'shop' })]);
    });

    it(`relays at most ${MAX_RELAYED_LOGS} entries per emit`, async () => {
        const admin = await joinMonitor();
        const app = await joinTargetApp();
        const frame = next<unknown[]>(admin, 'console-logs');

        app.emit('console-logs', { logs: Array.from({ length: MAX_RELAYED_LOGS + 50 }, (_, i) => ({ i })) });

        expect(await frame).toHaveLength(MAX_RELAYED_LOGS);
    });

    it('refuses a signed-in non-admin as a monitor', async () => {
        const plain = await connect({ userId: 2 });
        const refusal = next(plain, 'monitor-error');

        plain.emit('register', { clientType: 'monitor' });

        expect(await refusal).not.toBeNull();
        expect(monitors.size).toBe(0);
    });

    it('relays nothing from a socket that never registered', async () => {
        const admin = await joinMonitor();
        const stranger = await connect();
        const frame = next(admin, 'console-logs', 300);

        stranger.emit('console-logs', { logs: [{ message: 'spoof' }] });

        expect(await frame).toBeNull();
    });
});
