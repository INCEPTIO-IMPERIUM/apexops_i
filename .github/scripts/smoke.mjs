// Smoke test of the production images, as `docker compose up` runs them.
//
//   docker compose up --build --wait
//   node .github/scripts/smoke.mjs
//
// One pass along the path the product exists for: a person signs up, makes a
// project, a site posts an error with its key, and the error shows up as an
// issue, live. Then they invite someone and the email arrives. Plus what only a
// production build can get wrong: static files, the SPA fallback, the discovery
// file the extension reads, and the addresses compiled into the web app.
const API = process.env.SMOKE_API ?? 'http://localhost:3000';
const WEB = process.env.SMOKE_WEB ?? 'http://localhost';
const WS = process.env.SMOKE_WS ?? 'http://localhost:8081';
const MAIL = process.env.SMOKE_MAIL ?? 'http://127.0.0.1:8025';

let failed = 0;
const check = (name, pass, detail = '') => {
    if (!pass) failed++;
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};

const request = async (url, { token, body, headers, ...init } = {}) => {
    const res = await fetch(url, {
        ...init,
        headers: { ...(body && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }), ...headers },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        /* not JSON */
    }
    return { status: res.status, headers: res.headers, text, json };
};

const until = async (probe, ms = 10_000) => {
    const end = Date.now() + ms;
    for (;;) {
        const found = await probe();
        if (found || Date.now() > end) return found;
        await new Promise((r) => setTimeout(r, 250));
    }
};

// Just enough of the Socket.IO protocol, over Node's own WebSocket, to join a
// room and hear it, so this script still needs nothing installed.
const openSocket = (auth) => {
    const ws = new WebSocket(`${WS.replace(/^http/, 'ws')}/socket.io/?EIO=4&transport=websocket`);
    const events = [];
    let connected = false;
    ws.onmessage = ({ data }) => {
        if (data.startsWith('0')) ws.send(`40${JSON.stringify(auth ?? {})}`);
        else if (data === '2') ws.send('3');
        else if (data.startsWith('40')) connected = true;
        else if (data.startsWith('42')) events.push(JSON.parse(data.slice(2)));
    };
    return {
        connected: () => until(() => connected, 5_000),
        emit: (...message) => connected && ws.send(`42${JSON.stringify(message)}`),
        next: (name) => until(() => events.find(([event]) => event === name)),
        close: () => ws.close(),
    };
};

// Is `text` in any script the web app loads? Follows chunk names from index.html.
const bundleContains = async (html, text) => {
    const names = (source) => [...source.matchAll(/[\w.-]+-[\w-]{8}\.js/g)].map((m) => m[0]);
    const queue = names(html);
    const seen = new Set();
    while (queue.length) {
        const name = queue.pop();
        if (seen.has(name)) continue;
        seen.add(name);
        const script = await request(`${WEB}/assets/${name}`);
        if (script.status !== 200) continue;
        if (script.text.includes(text)) return true;
        queue.push(...names(script.text));
    }
    return false;
};

const health = await request(`${API}/api/health`);
check('API is up and connected to its database', health.json?.app === 'apexops' && health.json?.database === 'connected', health.text.slice(0, 120));

const sdk = await request(`${API}/sdk/v1.js`);
check('API serves /sdk/v1.js, loadable cross-origin', sdk.status === 200 && sdk.headers.get('cross-origin-resource-policy') === 'cross-origin', `status ${sdk.status}`);

const discovery = await request(`${WEB}/apexops.json`);
check(
    'web serves /apexops.json naming the API, readable cross-origin',
    discovery.json?.apiUrl === API && discovery.headers.get('access-control-allow-origin') === '*',
    discovery.text.slice(0, 120),
);

const deep = await request(`${WEB}/p/anything/issues`);
check('web answers a deep link with the app', deep.status === 200 && deep.text.includes('<div id="root"'), `status ${deep.status}`);
check('the web build carries the realtime address', await bundleContains(deep.text, WS), WS);

const run = Date.now().toString(36);
const account = { email: `smoke-${run}@example.test`, password: `Smoke-${run}-Pass1`, firstName: 'Smoke' };
const registered = await request(`${API}/api/auth/register`, { method: 'POST', body: account });
check('register', registered.status === 201, `status ${registered.status}`);

const login = await request(`${API}/api/auth/login`, { method: 'POST', body: { email: account.email, password: account.password } });
const token = login.json?.accessToken;
check('sign in', !!token, `status ${login.status}`);

const project = await request(`${API}/api/projects`, { method: 'POST', token, body: { name: `Smoke ${run}` } });
check('create a project', project.status === 201 && !!project.json?.ingestKey, `status ${project.status}`);

const live = openSocket({ token });
check('realtime accepts the signed-in user', !!(await live.connected()), WS);
live.emit('issues-join', { slug: project.json?.slug });
check('...who can follow their project', !!(await live.next('issues-joined')));

const stranger = openSocket();
await stranger.connected();
stranger.emit('issues-join', { slug: project.json?.slug });
check('control: an anonymous socket is refused', !!(await stranger.next('issues-error')));
stranger.close();

const message = `smoke error ${run}`;
const ingest = await request(`${API}/api/ingest`, {
    method: 'POST',
    headers: { 'X-Apexops-Key': project.json?.ingestKey ?? '', Origin: 'https://site-under-test.example' },
    body: { events: [{ level: 'error', message }] },
});
check('a site posts an error with the project key', ingest.status === 202, `status ${ingest.status} ${ingest.text.slice(0, 120)}`);

check('...and the follower hears of it', !!(await live.next('issue-activity')));
live.close();

const found = await until(async () => {
    const list = await request(`${API}/api/projects/${project.json?.slug}/issues?limit=5`, { token });
    return list.json?.issues?.find((issue) => issue.title.includes(message));
});
check('...and it appears as an issue', !!found, found ? `issue ${found.id}` : 'not listed after 10s');

const invitee = `smoke-invitee-${run}@example.test`;
const invite = await request(`${API}/api/projects/${project.json?.slug}/invites`, { method: 'POST', token, body: { email: invitee, role: 'member' } });
check('invite a member', invite.status === 201, `status ${invite.status}`);

const mail = await until(async () => {
    // No catcher listening is a failed check, not a crash.
    try {
        const inbox = await request(`${MAIL}/api/v1/search?query=${encodeURIComponent(`to:${invitee}`)}`);
        const id = inbox.json?.messages?.[0]?.ID;
        return id ? (await request(`${MAIL}/api/v1/message/${id}`)).json : null;
    } catch {
        return null;
    }
});
check('...and the email arrives with a link into the web app', !!mail?.Text?.includes(`${WEB}/invite/`), mail ? `"${mail.Subject}"` : 'no message after 10s');

const anonymous = await request(`${API}/api/projects`);
check('control: without a token the API refuses', anonymous.status === 401, `status ${anonymous.status}`);

console.log(failed ? `\n${failed} smoke check(s) failed` : '\nsmoke passed');
process.exit(failed ? 1 : 0);
