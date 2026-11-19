// End-to-end tests: the real Worker and Durable Object running under `wrangler dev`,
// talking to the mock Schwab API, streamer and push service from mock-schwab.mjs.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACCOUNT_HASH, CLIENT_ID, CLIENT_SECRET, createPushReceiver, startMock, verifyVapid } from './mock-schwab.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = 'correct horse battery staple';
const MCP_TOKEN = 'mcp-test-token-0123456789abcdef0123456789';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, { timeout = 8000, what = 'condition' } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await sleep(50);
    }
}

/** Starts the Worker locally with a fresh, empty Durable Object. */
async function startGateway(port, mock, vars = {}) {
    const stateDir = mkdtempSync(join(tmpdir(), 'schwab-terminal-test-'));
    const all = {
        SCHWAB_CLIENT_ID: CLIENT_ID,
        SCHWAB_CLIENT_SECRET: CLIENT_SECRET,
        ACCESS_PASSWORD: PASSWORD,
        MCP_TOKEN,
        SCHWAB_API_BASE: mock.origin,
        TV_LIBRARY_ORIGIN: mock.origin,
        PUSH_WINDOW: 'always',
        ...vars,
    };
    const args = ['wrangler', 'dev', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', stateDir, '--show-interactive-dev-session=false'];
    for (const [key, value] of Object.entries(all)) args.push('--var', `${key}:${value}`);
    const child = spawn('npx', args, { cwd: ROOT, env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (chunk) => (log += chunk));
    child.stderr.on('data', (chunk) => (log += chunk));

    const origin = `http://127.0.0.1:${port}`;
    try {
        await until(async () => {
            if (child.exitCode !== null) throw new Error(`wrangler exited early:\n${log}`);
            return fetch(`${origin}/manifest.webmanifest`).then((r) => r.ok, () => false);
        }, { timeout: 60_000, what: 'wrangler dev to start' });
    } catch (error) {
        child.kill('SIGKILL');
        throw new Error(`${error.message}\n${log}`);
    }
    return {
        origin,
        log: () => log,
        async stop() {
            child.kill('SIGTERM');
            await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(5000)]);
            if (child.exitCode === null) child.kill('SIGKILL');
            rmSync(stateDir, { recursive: true, force: true });
        },
    };
}

/** A minimal browser: remembers the session cookie and sends same-origin headers. */
function browser(origin) {
    let cookie = '';
    const request = async (path, init = {}) => {
        const headers = new Headers(init.headers);
        if (cookie) headers.set('Cookie', cookie);
        const method = init.method ?? 'GET';
        if (method !== 'GET' && !headers.has('Origin') && init.sameOrigin !== false) headers.set('Origin', origin);
        const res = await fetch(origin + path, { ...init, method, headers, redirect: 'manual' });
        const set = res.headers.get('set-cookie');
        if (set) cookie = set.split(';')[0];
        return res;
    };
    return {
        request,
        get cookie() { return cookie; },
        json: async (path, init) => (await request(path, init)).json(),
        post: (path, body, init = {}) => request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), ...init }),
        async signIn() {
            const res = await request('/auth/login', { method: 'POST', body: new URLSearchParams({ password: PASSWORD }) });
            assert.equal(res.status, 303);
        },
        /** Walks the OAuth redirect chain the way a browser would. */
        async connectSchwab() {
            const start = await request('/oauth/login');
            assert.equal(start.status, 302);
            const authorize = await fetch(start.headers.get('location'), { redirect: 'manual' });
            const callback = new URL(authorize.headers.get('location'));
            return request(callback.pathname + callback.search);
        },
        /** Opens the event stream and collects everything that arrives. */
        async stream() {
            const controller = new AbortController();
            const res = await fetch(`${origin}/stream`, { headers: { Cookie: cookie }, signal: controller.signal });
            assert.equal(res.status, 200);
            const events = [];
            (async () => {
                const decoder = new TextDecoder();
                let buffer = '';
                try {
                    for await (const chunk of res.body) {
                        buffer += decoder.decode(chunk, { stream: true });
                        let index;
                        while ((index = buffer.indexOf('\n\n')) !== -1) {
                            const block = buffer.slice(0, index);
                            buffer = buffer.slice(index + 2);
                            const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
                            if (data) events.push(JSON.parse(data));
                        }
                    }
                } catch {
                    // aborted
                }
            })();
            return {
                events,
                waitFor: (predicate, what) => until(() => events.find(predicate), { what }),
                close: () => controller.abort(),
            };
        },
    };
}

function mcp(origin, body, { token = MCP_TOKEN, headers = {} } = {}) {
    return fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
        body: JSON.stringify(body),
    });
}

const toolText = async (res) => JSON.parse((await res.json()).result.content[0].text);

// =============================================================================================
// Read-only deployment (the default)
// =============================================================================================

let mock;
let gw;
let user;

before(async () => {
    mock = await startMock();
    gw = await startGateway(8791, mock);
    user = browser(gw.origin);
});

after(async () => {
    await gw?.stop();
    await mock?.close();
});

test('nothing is reachable without signing in, except what a phone needs to install the app', async () => {
    const anonymous = browser(gw.origin);
    let res = await anonymous.request('/', { headers: { Accept: 'text/html' } });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/auth/login');
    for (const path of ['/api/status', '/app.js', '/Adapter.js', '/stream', '/marketdata/v1/quotes?symbols=AAPL', '/storage/1.1/charts?client=a&user=b', '/charting_library/x.js']) {
        assert.equal((await anonymous.request(path)).status, 401, path);
    }
    for (const path of ['/manifest.webmanifest', '/sw.js', '/icons/icon-192.png', '/icons/apple-touch-icon.png']) {
        assert.equal((await anonymous.request(path)).status, 200, path);
    }
    res = await anonymous.request('/auth/login');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy'), /connect-src 'self'/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'same-origin');
});

test('sign-in: wrong password, cross-site form, then the real one', async () => {
    let res = await user.request('/auth/login', { method: 'POST', body: new URLSearchParams({ password: 'nope' }) });
    assert.equal(res.status, 401);
    res = await user.request('/auth/login', { method: 'POST', body: new URLSearchParams({ password: PASSWORD }), headers: { Origin: 'https://evil.example' } });
    assert.equal(res.status, 403, 'a form posted from another site is refused even with the right password');
    res = await user.request('/auth/login', { method: 'POST', body: new URLSearchParams({ password: PASSWORD }), headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(res.status, 403, 'the browser-set Sec-Fetch-Site header wins over a matching Origin');
    res = await user.request('/auth/login', { method: 'POST', body: new URLSearchParams({ password: 'nope' }), headers: { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(res.status, 401, 'a same-origin form is let through to the password check even when the browser hides Origin');
    await user.signIn();
    assert.match(user.cookie, /^st_session=v1\.\d+\./);

    const forged = browser(gw.origin);
    res = await fetch(`${gw.origin}/api/status`, { headers: { Cookie: `${user.cookie.slice(0, -2)}xx` } });
    assert.equal(res.status, 401, 'a tampered cookie is rejected');
    assert.equal((await forged.request('/api/status')).status, 401);

    const status = await user.json('/api/status');
    assert.equal(status.schwab.authenticated, false);
    assert.equal(status.onlyRead, true);
    res = await user.request('/marketdata/v1/quotes?symbols=AAPL');
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'schwab_auth_required');
});

test('Schwab OAuth: state is checked, tokens are stored, expiry is seven days out', async () => {
    const start = await user.request('/oauth/login');
    const authorizeUrl = new URL(start.headers.get('location'));
    assert.equal(authorizeUrl.searchParams.get('client_id'), CLIENT_ID);
    assert.equal(authorizeUrl.searchParams.get('redirect_uri'), `${gw.origin}/oauth/callback`);
    assert.equal(authorizeUrl.searchParams.get('state').length, 64);

    let res = await user.request('/oauth/callback?code=mock-code%40&state=forged');
    assert.equal(res.status, 400, 'a callback with the wrong state is refused');
    assert.equal((await user.json('/api/status')).schwab.authenticated, false);

    res = await user.connectSchwab();
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/');
    const status = await user.json('/api/status');
    assert.equal(status.schwab.authenticated, true);
    const days = (new Date(status.schwab.refreshExpiresAt) - Date.now()) / 86_400_000;
    assert.ok(days > 6.99 && days <= 7, `expires in ${days} days`);
});

test('API proxy: reads pass through, writes are blocked in read-only mode', async () => {
    let res = await user.request('/marketdata/v1/quotes?symbols=AAPL,MSFT');
    assert.equal(res.status, 200);
    const quotes = await res.json();
    assert.deepEqual(Object.keys(quotes), ['AAPL', 'MSFT']);
    const seen = mock.state.apiRequests.at(-1);
    assert.match(seen.token, /^at-\d+$/);
    assert.equal(seen.headers.cookie, undefined, 'the session cookie is never forwarded to Schwab');

    res = await user.post(`/trader/v1/accounts/${ACCOUNT_HASH}/orders`, { orderType: 'MARKET' });
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /ONLY_READ/);
    assert.equal(mock.state.placed.length, 0);

    res = await user.post('/command', { service: 'LEVELONE_EQUITIES', command: 'ADD', parameters: { keys: 'X' } }, { headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' } });
    assert.equal(res.status, 403, 'cross-site writes are refused');
    assert.equal((await user.request('/v1/oauth/token')).status, 404, 'paths outside the two API roots are not proxied');
    assert.equal((await user.request('/marketdata/v1/quotes', { method: 'POST', body: '{}' })).status, 405);
});

test('a revoked access token is refreshed and the read retried', async () => {
    const before = mock.state.refreshCount;
    mock.revokeAccessTokens();
    const res = await user.request('/marketdata/v1/quotes?symbols=NVDA');
    assert.equal(res.status, 200);
    assert.equal(mock.state.refreshCount, before + 1);
});

test('streaming: login, subscribe, fan-out to every tab, restore after an upstream drop', async () => {
    const tabA = await user.stream();
    await tabA.waitFor((e) => e.status === 'sse_connected', 'sse_connected');
    await tabA.waitFor((e) => e.status === 'schwab_ws_connected_and_logged_in', 'streamer login');
    await until(() => mock.subscriptions()[0]?.ACCT_ACTIVITY, { what: 'account activity subscription' });

    let res = await user.post('/command', { service: 'LEVELONE_EQUITIES', command: 'ADD', parameters: { keys: 'AAPL,MSFT', fields: '0,1,2,3' } });
    assert.deepEqual(await res.json(), { status: 'command_sent' });
    await tabA.waitFor((e) => e.data?.[0]?.content?.some((c) => c.key === 'MSFT'), 'first quote');
    const sent = mock.state.streamRequests.at(-1);
    assert.equal(sent.SchwabClientCustomerId, 'CUST');
    assert.equal(sent.SchwabClientCorrelId, 'CORREL');

    res = await user.post('/command', { service: 'ADMIN', command: 'LOGOUT' });
    assert.equal(res.status, 403);

    const tabB = await user.stream();
    await tabB.waitFor((e) => e.status === 'schwab_ws_connected_and_logged_in', 'second tab sees the login state');
    mock.emitQuote('AAPL', 123.45);
    const seen = (e) => e.data?.[0]?.content?.[0]?.[3] === 123.45;
    await tabA.waitFor(seen, 'tab A quote');
    await tabB.waitFor(seen, 'tab B quote');
    assert.equal(mock.socketCount(), 1, 'both tabs share one upstream connection');
    assert.equal((await user.json('/api/status')).streamer.clients, 2);

    // Schwab drops the socket: the gateway reconnects and re-subscribes on its own.
    const logins = mock.state.logins;
    mock.dropSockets();
    await tabA.waitFor((e) => e.status === 'schwab_ws_disconnected', 'disconnect notice');
    await until(() => mock.state.logins > logins && mock.subscriptions()[0]?.LEVELONE_EQUITIES, { what: 'resubscription' });
    assert.deepEqual(mock.subscriptions()[0].LEVELONE_EQUITIES, ['AAPL', 'MSFT']);
    assert.deepEqual(mock.subscriptions()[0].ACCT_ACTIVITY, ['Account Activity']);

    await user.post('/command', { service: 'LEVELONE_EQUITIES', command: 'UNSUBS', parameters: { keys: 'MSFT' } });
    await until(() => mock.subscriptions()[0]?.LEVELONE_EQUITIES?.length === 1, { what: 'unsubscribe' });

    // A closed tab is noticed on the next write to it, so keep quotes flowing as a market would.
    tabA.close();
    tabB.close();
    await until(async () => {
        mock.emitQuote('AAPL', 200);
        return (await user.json('/api/status')).streamer.clients === 0;
    }, { what: 'closed tabs to be noticed' });
});

test('chart storage: layouts, templates and drawing deltas', async () => {
    const base = '/storage/1.1';
    const owner = 'client=schwab-terminal&user=owner';
    const form = (fields) => {
        const data = new FormData();
        for (const [k, v] of Object.entries(fields)) data.set(k, v);
        return data;
    };
    const content = JSON.stringify({ layout: 's', charts: [{ panes: 'x'.repeat(50_000) }], note: '布局' });

    let body = await user.json(`${base}/charts?${owner}`, { method: 'POST', body: form({ name: 'Main', symbol: 'AAPL', resolution: 'D', content }) });
    assert.equal(body.status, 'ok');
    const id = body.id;

    body = await user.json(`${base}/charts?${owner}`);
    assert.equal(body.data.length, 1);
    assert.deepEqual({ ...body.data[0], timestamp: 0 }, { id, name: 'Main', symbol: 'AAPL', resolution: 'D', timestamp: 0 });
    body = await user.json(`${base}/charts?${owner}&chart=${id}`);
    assert.equal(body.data.content, content, 'the layout survives compression unchanged');

    body = await user.json(`${base}/charts?${owner}&chart=${id}`, { method: 'POST', body: form({ name: 'Renamed', symbol: 'MSFT', resolution: '5', content: '{}' }) });
    assert.equal(body.status, 'ok');
    assert.equal((await user.json(`${base}/charts?${owner}`)).data[0].name, 'Renamed');
    assert.equal((await user.json(`${base}/charts?client=schwab-terminal&user=someone-else`)).data.length, 0);
    assert.equal((await user.json(`${base}/charts?${owner}&chart=999`)).status, 'error');

    // Drawings arrive as deltas; null deletes.
    const drawings = `${base}/drawings?${owner}&layout=${id}&chart=c1`;
    await user.request(drawings, { method: 'POST', body: form({ state: JSON.stringify({ sources: { a: { id: 'a', symbol: 'AAPL' }, b: { id: 'b' } }, drawing_groups: { g: { name: 'G' } } }) }) });
    await user.request(drawings, { method: 'POST', body: form({ state: JSON.stringify({ sources: { b: null, c: { id: 'c' } }, drawing_groups: {} }) }) });
    body = await user.json(drawings);
    assert.deepEqual(JSON.parse(body.data.state), {
        sources: { a: { id: 'a', symbol: 'AAPL' }, c: { id: 'c' } },
        drawing_groups: { g: { name: 'G' } },
        clientId: 'schwab-terminal',
    });

    await user.request(`${base}/study_templates?${owner}`, { method: 'POST', body: form({ name: 'EMAs', content: '{"a":1}' }) });
    await user.request(`${base}/study_templates?${owner}`, { method: 'POST', body: form({ name: 'EMAs', content: '{"a":2}' }) });
    assert.deepEqual((await user.json(`${base}/study_templates?${owner}`)).data, [{ name: 'EMAs' }]);
    assert.equal((await user.json(`${base}/study_templates?${owner}&template=EMAs`)).data.content, '{"a":2}');
    assert.equal((await user.json(`${base}/study_templates?${owner}&template=EMAs`, { method: 'DELETE' })).status, 'ok');

    const tool = `${base}/drawing_templates?${owner}&tool=LineToolTrendLine`;
    await user.request(`${tool}&name=Red`, { method: 'POST', body: form({ content: '{"color":"red"}' }) });
    assert.deepEqual((await user.json(tool)).data, ['Red']);
    assert.equal((await user.json(`${tool}&name=Red`)).data.content, '{"color":"red"}');

    assert.equal((await user.json(`${base}/charts?${owner}&chart=${id}`, { method: 'DELETE' })).status, 'ok');
    assert.deepEqual(JSON.parse((await user.json(drawings)).data.state).sources, {}, 'deleting a layout removes its drawings');
});

test('charting library: fetched from the configured origin without leaking the session', async () => {
    const res = await user.request('/charting_library/hello.0123456789abcdef0123.js');
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'export const hello = "from upstream";');
    assert.equal(res.headers.get('content-type'), 'text/javascript');
    assert.match(res.headers.get('cache-control'), /immutable/);
    const upstream = mock.state.libraryRequests.at(-1);
    assert.equal(upstream.headers.cookie, undefined);
    assert.equal(upstream.headers.authorization, undefined);
    assert.equal((await user.request('/charting_library/missing.js')).status, 404);
});

test('charting library: the page its frame is loaded from is served and may be framed by this site', async () => {
    // The chart runs in a frame loaded from this file (see IFRAME_FEATURES in public/app.js).
    const res = await user.request('/charting_library/sameorigin.html');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/html/);
    assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'self'/);
    assert.equal(res.headers.get('x-frame-options'), null);
    assert.equal((await browser(gw.origin).request('/charting_library/sameorigin.html')).status, 401, 'and it sits behind the sign-in like everything else');
});

test('MCP: bearer token, both protocol eras, read-only tool set', async () => {
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    const modernHeaders = (method, name) => ({ 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method, ...(name ? { 'Mcp-Name': name } : {}) });

    assert.equal((await mcp(gw.origin, {}, { token: null })).status, 401);
    assert.equal((await mcp(gw.origin, {}, { token: 'wrong-token-wrong-token-wrong-token-123' })).status, 401);
    assert.equal((await mcp(gw.origin, {}, { headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await fetch(`${gw.origin}/mcp`, { headers: { Authorization: `Bearer ${MCP_TOKEN}` } })).status, 405);
    // The browser session is not an MCP credential.
    assert.equal((await fetch(`${gw.origin}/mcp`, { method: 'POST', headers: { Cookie: user.cookie }, body: '{}' })).status, 401);

    let res = await mcp(gw.origin, { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: meta } }, { headers: modernHeaders('server/discover') });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).result.resultType, 'complete');

    res = await mcp(gw.origin, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: meta } }, { headers: modernHeaders('tools/list') });
    const tools = (await res.json()).result.tools.map((t) => t.name);
    assert.ok(tools.includes('get_account') && !tools.includes('place_order'));

    res = await mcp(gw.origin, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_accounts', arguments: {}, _meta: meta } }, { headers: modernHeaders('tools/call', 'list_accounts') });
    assert.deepEqual(await toolText(res), [{ accountNumber: '12345678', hashValue: ACCOUNT_HASH }]);

    // An older client: handshake first, then plain calls.
    res = await mcp(gw.origin, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bot', version: '1' } } });
    assert.equal((await res.json()).result.protocolVersion, '2025-11-25');
    assert.equal((await mcp(gw.origin, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    res = await mcp(gw.origin, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_account', arguments: { account_hash: ACCOUNT_HASH } } });
    assert.equal((await toolText(res)).securitiesAccount.positions.length, 2);
    res = await mcp(gw.origin, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_status', arguments: {} } });
    assert.deepEqual({ ...(await toolText(res)), refreshExpiresAt: '' }, { authenticated: true, refreshExpiresAt: '', tradingEnabled: false });
});

test('push: subscribe, encrypted test message, fill notification with the app closed', async () => {
    const { publicKey } = await user.json('/api/push/config');
    assert.equal(Buffer.from(publicKey, 'base64url').length, 65);

    let res = await user.post('/api/push/subscribe', { endpoint: 'https://evil.example/push', keys: { p256dh: 'x', auth: 'y' } });
    assert.equal(res.status, 400, 'only real push services can be registered');

    const phone = createPushReceiver(`${mock.origin}/push/phone`);
    res = await user.post('/api/push/subscribe', { ...phone.subscription, lang: 'zh-CN' });
    assert.equal(res.status, 200);
    const gone = createPushReceiver(`${mock.origin}/push/gone`);
    await user.post('/api/push/subscribe', { ...gone.subscription, lang: 'en' });
    assert.equal((await user.json('/api/status')).push.subscriptions, 2);

    mock.state.pushes.length = 0;
    assert.deepEqual(await (await user.post('/api/push/test')).json(), { sent: 1, failed: 1 });
    const delivered = mock.state.pushes.find((p) => p.id === 'phone');
    assert.equal(delivered.headers['content-encoding'], 'aes128gcm');
    assert.equal(delivered.headers.ttl, '3600');
    verifyVapid(delivered.headers.authorization, publicKey, mock.origin);
    assert.equal(JSON.parse(phone.decrypt(delivered.body)).body, '推送已开启，成交后会在这里通知你。');
    assert.equal((await user.json('/api/status')).push.subscriptions, 1, 'a subscription the push service reports as gone is dropped');

    // No browser tab is open now; the gateway keeps its own connection for notifications.
    await until(async () => (await user.json('/api/status')).streamer.connected && mock.socketCount() === 1, { what: 'background connection' });
    assert.equal((await user.json('/api/status')).streamer.clients, 0);

    mock.state.pushes.length = 0;
    mock.emitActivity(1001, 'OrderAccepted');
    mock.emitActivity(1001, 'OrderFillCompleted');
    mock.emitActivity(1001, 'OrderFillCompleted'); // duplicates are collapsed
    const fill = await until(() => mock.state.pushes.find((p) => p.id === 'phone'), { what: 'fill notification' });
    assert.deepEqual(JSON.parse(phone.decrypt(fill.body)), { title: '成交 · AAPL', body: '买入 10 股 @ 189.46', tag: 'order-1001', url: '/' });
    await sleep(1500);
    assert.equal(mock.state.pushes.length, 1, 'one notification per fill');

    await user.post('/api/push/unsubscribe', { endpoint: phone.subscription.endpoint });
    assert.equal((await user.json('/api/status')).push.subscriptions, 0);
    await until(async () => !(await user.json('/api/status')).streamer.connected, { what: 'background connection to close' });
});

test('an expired Schwab authorization is reported, not retried forever', async () => {
    mock.state.failRefresh = true;
    mock.revokeAccessTokens();
    const res = await user.request('/marketdata/v1/quotes?symbols=AAPL');
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'schwab_auth_required');
    assert.equal((await user.json('/api/status')).schwab.authenticated, false);
    mock.state.failRefresh = false;
});

test('sign-out ends the session; repeated wrong passwords are throttled', async () => {
    let res = await user.request('/auth/logout', { method: 'POST' });
    assert.equal(res.status, 303);
    assert.equal((await user.request('/api/status')).status, 401);

    const attacker = browser(gw.origin);
    const attempt = (password) => attacker.request('/auth/login', { method: 'POST', body: new URLSearchParams({ password }) });
    for (let i = 0; i < 5; i++) assert.equal((await attempt(`guess-${i}`)).status, 401);
    res = await attempt(PASSWORD);
    assert.equal(res.status, 429, 'after five failures even the right password has to wait');
});

// =============================================================================================
// Deployment with trading switched on
// =============================================================================================

test('with ONLY_READ=false and MCP_ALLOW_TRADING=true, orders flow through the page and MCP', async (t) => {
    const trading = await startGateway(8792, mock, { ONLY_READ: 'false', MCP_ALLOW_TRADING: 'true' });
    t.after(() => trading.stop());
    const trader = browser(trading.origin);
    await trader.signIn();
    assert.equal((await trader.connectSchwab()).status, 302);
    assert.equal((await trader.json('/api/status')).onlyRead, false);

    const order = { orderStrategyType: 'SINGLE', orderType: 'LIMIT', price: '10.00', orderLegCollection: [{ instruction: 'BUY', quantity: 1, instrument: { symbol: 'F', assetType: 'EQUITY' } }] };
    let res = await trader.post(`/trader/v1/accounts/${ACCOUNT_HASH}/orders`, order);
    assert.equal(res.status, 201);
    const pageOrderId = res.headers.get('location').split('/').pop();
    assert.deepEqual(mock.state.placed.at(-1), { id: pageOrderId, order });

    res = await trader.request(`/trader/v1/accounts/${ACCOUNT_HASH}/orders/${pageOrderId}`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.equal(mock.state.orders.get(pageOrderId).status, 'CANCELED');

    const call = (name, args) => mcp(trading.origin, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    res = await call('place_order', { account_hash: ACCOUNT_HASH, symbol: 'AAPL', instruction: 'BUY', quantity: 3, order_type: 'LIMIT', limit_price: 150 });
    const placed = await toolText(res);
    assert.equal(placed.status, 'accepted');
    assert.equal(mock.state.placed.at(-1).order.price, '150.00');
    assert.equal(mock.state.placed.at(-1).order.orderLegCollection[0].quantity, 3);

    res = await call('cancel_order', { account_hash: ACCOUNT_HASH, order_id: placed.order_id });
    assert.equal((await toolText(res)).status, 'cancel_requested');
    assert.equal(mock.state.orders.get(placed.order_id).status, 'CANCELED');
});

test('a deployment without its secrets refuses to serve', async (t) => {
    const bare = await startGateway(8793, mock, { ACCESS_PASSWORD: 'short', MCP_TOKEN: 'short' });
    t.after(() => bare.stop());
    const res = await fetch(`${bare.origin}/`, { headers: { Accept: 'text/html' } });
    assert.equal(res.status, 503);
    assert.match(await res.text(), /ACCESS_PASSWORD/);
    assert.equal((await fetch(`${bare.origin}/auth/login`, { method: 'POST', headers: { Origin: bare.origin }, body: new URLSearchParams({ password: 'short' }) })).status, 503);
    assert.equal((await mcp(bare.origin, {}, { token: 'short' })).status, 404, 'MCP stays off without a long enough token');
});
