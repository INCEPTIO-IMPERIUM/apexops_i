/**
 * `npm run dev`: starts the API and the web app together.
 *
 * `npm run dev --workspaces` runs one workspace at a time, and Vite never exits,
 * so the API was never started and sign-in failed.
 */
import { spawn, spawnSync } from 'node:child_process';

const isWindows = process.platform === 'win32';

const commands = [
    // Only Vite gets the keyboard, so its shortcuts (h, r, q) keep working.
    { name: 'server', command: 'npm run dev --workspace app/server', stdin: 'ignore' },
    // strictPort: the API's CORS only allows :5173, so moving to :5174 breaks sign-in.
    { name: 'client', command: 'npm run dev --workspace app/client -- --strictPort', stdin: 'inherit' },
];

let stopping = false;

const children = commands.map(({ name, command, stdin }) => {
    const child = spawn(command, { shell: true, stdio: [stdin, 'inherit', 'inherit'], detached: !isWindows && stdin === 'ignore' });
    child.on('exit', (code) => {
        if (stopping) return;
        console.error(`\n[dev] ${name} stopped (exit code ${code}). Stopping the other one too.`);
        stop(code ?? 1);
    });
    return { child, detached: !isWindows && stdin === 'ignore' };
});

function stop(code) {
    if (stopping) return;
    stopping = true;
    for (const { child, detached } of children) {
        if (child.exitCode !== null || !child.pid) continue;
        // The shell and npm sit above the real process, so end the whole tree.
        if (isWindows) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        else if (detached) process.kill(-child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
    }
    process.exit(code);
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop(0));
