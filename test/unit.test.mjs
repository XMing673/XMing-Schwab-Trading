// Tests for the pieces that run the same on Node and on Workers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { QuoteSnapshotCache, SubscriptionRegistry, parseCommand, parseCommands, splitList } from '../src/subscriptions.ts';
import { TradingAdapter, calculateBarTime, computePriceScale, getNewYorkSession } from '../public/Adapter.js';
import { classifyEvent, describeEvent, describeOrder, extractActivityEvents, inTradingWindow } from '../src/activity.ts';
import { buildPushRequest, generateVapidKeys, isAllowedPushEndpoint } from '../src/webpush.ts';
import { handleMcp } from '../src/mcp.ts';
import { createPushReceiver, verifyVapid } from './mock-schwab.mjs';
import { readFileSync } from 'node:fs';

const cmd = (service, command, keys, fields) => ({ service, command, parameters: { keys, fields } });

test('subscriptions: ADD accumulates, UNSUBS removes, snapshot rebuilds as SUBS', () => {
    const registry = new SubscriptionRegistry();
    registry.apply(cmd('LEVELONE_EQUITIES', 'ADD', 'AAPL, MSFT', '0,1,2'));
    registry.apply(cmd('LEVELONE_EQUITIES', 'ADD', 'MSFT,TSLA', '3,2'));
    registry.apply(cmd('LEVELONE_OPTIONS', 'ADD', 'AAPL  261218C00200000', '0,2'));
    registry.apply(cmd('LEVELONE_EQUITIES', 'UNSUBS', 'AAPL', '0'));
    assert.deepEqual(registry.snapshot(), [
        { service: 'LEVELONE_EQUITIES', command: 'SUBS', parameters: { keys: 'MSFT,TSLA', fields: '0,1,2,3' } },
        { service: 'LEVELONE_OPTIONS', command: 'SUBS', parameters: { keys: 'AAPL  261218C00200000', fields: '0,2' } },
    ]);
    assert.equal(registry.keyCount, 3);
});

test('subscriptions: SUBS replaces, removing the last key drops the service, unknown commands are not tracked', () => {
    const registry = new SubscriptionRegistry();
    registry.apply(cmd('LEVELONE_EQUITIES', 'ADD', 'AAPL', '0,1'));
    registry.apply(cmd('LEVELONE_EQUITIES', 'SUBS', 'NVDA', '0,3'));
    assert.deepEqual(registry.snapshot()[0].parameters, { keys: 'NVDA', fields: '0,3' });
    registry.apply(cmd('LEVELONE_EQUITIES', 'UNSUBS', 'NVDA'));
    assert.deepEqual(registry.snapshot(), []);
    assert.equal(registry.apply(cmd('CHART_EQUITY', 'SOMETHING', 'AAPL')), false);
});

test('subscriptions: command parsing and batched requests', () => {
    assert.deepEqual(parseCommand({ service: ' levelone_equities ', command: 'add', parameters: { keys: 'A' } }), {
        service: 'LEVELONE_EQUITIES', command: 'ADD', parameters: { keys: 'A' },
    });
    assert.deepEqual(parseCommands({
        requests: [
            { service: 'levelone_equities', command: 'add', parameters: { keys: 'SPY' } },
            { service: 'levelone_options', command: 'unsubs', parameters: { keys: 'SPY  261218C00600000' } },
        ],
    }), [
        { service: 'LEVELONE_EQUITIES', command: 'ADD', parameters: { keys: 'SPY' } },
        { service: 'LEVELONE_OPTIONS', command: 'UNSUBS', parameters: { keys: 'SPY  261218C00600000' } },
    ]);
    assert.ok('error' in parseCommands({ requests: [] }));
    assert.ok('error' in parseCommand({ service: '', command: 'ADD' }));
    assert.ok('error' in parseCommand([]));
    assert.deepEqual(splitList(' a ,b,, a'), ['a', 'b']);
});

test('quote snapshot cache: merges delta ticks and evicts unsubscribed symbols', () => {
    const cache = new QuoteSnapshotCache();
    cache.ingest({
        data: [{
            service: 'LEVELONE_EQUITIES',
            timestamp: 1000,
            content: [{ key: 'SPY', 1: 600.1, 2: 600.2, 3: 600.15, 8: 5000 }],
        }],
    });
    cache.ingest({
        data: [{
            service: 'LEVELONE_EQUITIES',
            timestamp: 2000,
            content: [{ key: 'SPY', 3: 600.45, 8: 5200 }, { key: 'AAPL', 3: 240.1 }],
        }],
    });
    const spySnap = cache.snapshotPayload('LEVELONE_EQUITIES', ['SPY']);
    assert.equal(spySnap.data[0].timestamp, 2000);
    assert.deepEqual(spySnap.data[0].content, [{ key: 'SPY', 1: 600.1, 2: 600.2, 3: 600.45, 8: 5200 }]);

    cache.applyCommand(cmd('LEVELONE_EQUITIES', 'UNSUBS', 'SPY', '0'));
    const remaining = cache.snapshotPayload();
    assert.deepEqual(remaining.data[0].content, [{ key: 'AAPL', 3: 240.1 }]);
});

test('activity: fill events are extracted and described from the order', () => {
    const message = {
        data: [{
            service: 'ACCT_ACTIVITY',
            content: [
                { 1: '12345678', 2: 'OrderFillCompleted', 3: JSON.stringify({ SchwabOrderID: 1001, BaseEvent: { EventType: 'OrderFillCompleted' } }) },
                { 1: '12345678', 2: 'SUBSCRIBED', 3: '' },
            ],
        }],
    };
    const events = extractActivityEvents(message);
    assert.deepEqual(events, [{ account: '12345678', eventType: 'OrderFillCompleted', orderId: '1001' }]);
    assert.equal(classifyEvent('OrderFillCompleted'), 'filled');
    assert.equal(classifyEvent('OrderRejected'), 'rejected');
    assert.equal(classifyEvent('OrderAccepted'), null);

    const order = {
        quantity: 10, filledQuantity: 10, price: 190,
        orderLegCollection: [{ instruction: 'BUY', quantity: 10, instrument: { symbol: 'AAPL', assetType: 'EQUITY' } }],
        orderActivityCollection: [{ executionLegs: [{ price: 189.4, quantity: 4 }, { price: 189.5, quantity: 6 }] }],
    };
    assert.deepEqual(describeOrder(order, 'filled', 'en'), { title: 'Filled · AAPL', body: 'BUY 10 @ 189.46' });
    assert.deepEqual(describeOrder(order, 'filled', 'zh'), { title: '成交 · AAPL', body: '买入 10 股 @ 189.46' });
    assert.equal(describeOrder({}, 'filled', 'en'), null);
    assert.deepEqual(describeEvent(events[0], 'rejected', 'zh'), { title: '订单被拒', body: '订单号 1001' });
    assert.deepEqual(extractActivityEvents({ notify: [] }), []);
});

test('activity: trading window follows New York time', () => {
    assert.equal(inTradingWindow(new Date('2026-11-18T15:00:00Z')), true); // Wed 10:00 ET
    assert.equal(inTradingWindow(new Date('2026-11-18T11:30:00Z')), false); // Wed 06:30 ET
    assert.equal(inTradingWindow(new Date('2026-11-19T01:30:00Z')), false); // Wed 20:30 ET
    assert.equal(inTradingWindow(new Date('2026-11-21T15:00:00Z')), false); // Saturday
    assert.equal(inTradingWindow(new Date('2026-07-15T11:30:00Z')), true); // Wed 07:30 EDT
});

test('web push: the payload decrypts with the subscriber key and the VAPID token verifies', async () => {
    const endpoint = 'https://web.push.apple.com/abc123';
    const receiver = createPushReceiver(endpoint);
    const vapid = await generateVapidKeys();
    const payload = JSON.stringify({ title: '成交 · AAPL', body: '买入 10 股 @ 189.46' });
    const target = { endpoint, p256dh: receiver.subscription.keys.p256dh, auth: receiver.subscription.keys.auth };
    const request = await buildPushRequest(target, payload, vapid, 'https://terminal.example.com');

    assert.equal(request.url, endpoint);
    assert.equal(request.init.headers['Content-Encoding'], 'aes128gcm');
    assert.equal(receiver.decrypt(Buffer.from(request.init.body)), payload);
    const claims = verifyVapid(request.init.headers.Authorization, vapid.publicKey, 'https://web.push.apple.com');
    assert.equal(claims.sub, 'https://terminal.example.com');

    // A different subscriber cannot read it.
    assert.throws(() => createPushReceiver(endpoint).decrypt(Buffer.from(request.init.body)));
});

test('web push: only real push services are accepted', () => {
    assert.equal(isAllowedPushEndpoint('https://web.push.apple.com/x', false), true);
    assert.equal(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/x', false), true);
    assert.equal(isAllowedPushEndpoint('https://evil.example.com/x', false), false);
    assert.equal(isAllowedPushEndpoint('http://127.0.0.1:9/push/x', false), false);
    assert.equal(isAllowedPushEndpoint('http://127.0.0.1:9/push/x', true), true);
    assert.equal(isAllowedPushEndpoint('not a url', true), false);
});

// ---- MCP ------------------------------------------------------------------------------------

function mcpDeps(overrides = {}) {
    const calls = [];
    return {
        calls,
        allowTrading: false,
        status: async () => ({ authenticated: true }),
        api: async (method, path, body) => {
            calls.push({ method, path, body });
            if (method === 'POST') return { status: 201, body: '', location: 'https://api.schwabapi.com/trader/v1/accounts/H/orders/777' };
            return { status: 200, body: JSON.stringify({ ok: path }), location: null };
        },
        ...overrides,
    };
}

const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };

function modern(method, params = {}, headers = {}) {
    return new Request('https://t.example.com/mcp', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': '2026-07-28',
            'Mcp-Method': method,
            ...(params.name ? { 'Mcp-Name': params.name } : {}),
            ...headers,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: META } }),
    });
}

function legacy(body) {
    return new Request('https://t.example.com/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

test('mcp modern: discover, tools/list and tools/call', async () => {
    const deps = mcpDeps();
    let res = await handleMcp(modern('server/discover'), deps);
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.result.resultType, 'complete');
    assert.ok(body.result.supportedVersions.includes('2026-07-28'));
    assert.deepEqual(body.result.capabilities, { tools: {} });

    body = await (await handleMcp(modern('tools/list'), deps)).json();
    const names = body.result.tools.map((tool) => tool.name);
    assert.ok(names.includes('get_quotes'));
    assert.ok(!names.includes('place_order'), 'order tools stay hidden unless trading is enabled');

    res = await handleMcp(modern('tools/call', { name: 'get_quotes', arguments: { symbols: ['AAPL', 'MSFT'] } }), deps);
    body = await res.json();
    assert.equal(body.result.isError, false);
    assert.deepEqual(deps.calls.at(-1), { method: 'GET', path: '/marketdata/v1/quotes?symbols=AAPL%2CMSFT', body: undefined });
});

test('mcp modern: header and version validation', async () => {
    const deps = mcpDeps();
    let res = await handleMcp(modern('tools/list', {}, { 'Mcp-Method': 'tools/call' }), deps);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, -32020);

    res = await handleMcp(modern('tools/call', { name: 'get_quotes', arguments: { symbols: ['A'] } }, { 'Mcp-Name': 'list_accounts' }), deps);
    assert.equal((await res.json()).error.code, -32020);

    res = await handleMcp(modern('tools/call', { name: 'list_accounts' }, { 'Mcp-Name': '=?base64?bGlzdF9hY2NvdW50cw==?=' }), deps);
    assert.equal(res.status, 200, 'a base64-encoded Mcp-Name is decoded before comparing');

    const future = new Request('https://t.example.com/mcp', {
        method: 'POST',
        headers: { 'MCP-Protocol-Version': '2099-01-01', 'Mcp-Method': 'tools/list' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } } }),
    });
    res = await handleMcp(future, deps);
    assert.equal(res.status, 400);
    const unsupported = (await res.json()).error;
    assert.equal(unsupported.code, -32022);
    assert.equal(unsupported.data.requested, '2099-01-01');
    assert.ok(unsupported.data.supported.includes('2026-07-28'));

    res = await handleMcp(modern('resources/list'), deps);
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.code, -32601);
    assert.equal((await handleMcp(new Request('https://t.example.com/mcp'), deps)).status, 405);
});

test('mcp legacy: initialize handshake, notification, tool errors', async () => {
    const deps = mcpDeps();
    let body = await (await handleMcp(legacy({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }), deps)).json();
    assert.equal(body.result.protocolVersion, '2025-06-18');
    assert.equal(body.result.serverInfo.name, 'schwab-terminal');
    assert.equal(body.result.resultType, undefined);

    body = await (await handleMcp(legacy({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2023-01-01' } }), deps)).json();
    assert.equal(body.result.protocolVersion, '2025-11-25');

    assert.equal((await handleMcp(legacy({ jsonrpc: '2.0', method: 'notifications/initialized' }), deps)).status, 202);

    body = await (await handleMcp(legacy({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_account', arguments: { account_hash: '../etc' } } }), deps)).json();
    assert.equal(body.result.isError, true, 'bad input comes back as a tool error the model can read');
    assert.equal(deps.calls.length, 0, 'and never reaches Schwab');

    body = await (await handleMcp(legacy({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'place_order', arguments: {} } }), deps)).json();
    assert.equal(body.error.code, -32602, 'order tools do not exist while trading is off');

    const res = await handleMcp(new Request('https://t.example.com/mcp', { method: 'POST', body: '{not json' }), deps);
    assert.equal((await res.json()).error.code, -32700);
});

test('mcp: order tools build a Schwab order when trading is enabled', async () => {
    const deps = mcpDeps({ allowTrading: true });
    const args = { account_hash: 'H', symbol: 'AAPL', instruction: 'buy', quantity: 5, order_type: 'limit', limit_price: 189.456 };
    let body = await (await handleMcp(legacy({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'place_order', arguments: args } }), deps)).json();
    assert.deepEqual(JSON.parse(body.result.content[0].text), { status: 'accepted', order_id: '777' });
    assert.deepEqual(deps.calls[0], {
        method: 'POST',
        path: '/trader/v1/accounts/H/orders',
        body: {
            orderStrategyType: 'SINGLE', orderType: 'LIMIT', session: 'NORMAL', duration: 'DAY',
            orderLegCollection: [{ instruction: 'BUY', quantity: 5, instrument: { symbol: 'AAPL', assetType: 'EQUITY' } }],
            price: '189.46',
        },
    });

    body = await (await handleMcp(legacy({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'place_order', arguments: { ...args, limit_price: undefined } } }), deps)).json();
    assert.equal(body.result.isError, true, 'a limit order without a price is refused before it is sent');
    assert.equal(deps.calls.length, 1);
});

// ---- Page script ----------------------------------------------------------------------------

test('the chart frame is loaded from a same-origin page, not from a blob: URL, and keeps the live price label visible', () => {
    // Safari, and every browser on iOS, leaves SameSite cookies off requests made from a blob:
    // frame. Behind the sign-in that turns every file the chart asks for into a 401 and the
    // screen stays blank. No test here runs a WebKit browser, so this guards the setting itself.
    const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    assert.match(source, /const IFRAME_FEATURES = \[[^\]]*'iframe_loading_same_origin'/);
    assert.match(source, /enabled_features: \[\s*\.\.\.IFRAME_FEATURES\b/);
    assert.doesNotMatch(source, /hide_price_scale_global_last_bar_value/);
    assert.doesNotMatch(source, /show_average_close_price_line_and_label/);
    assert.doesNotMatch(source, /low_density_bars/);
    assert.match(source, /custom_css_url:\s*'\/tv-chart\.css'/);
    const tvCss = readFileSync(new URL('../public/tv-chart.css', import.meta.url), 'utf8');
    assert.match(tvCss, /series-properties-dialog/);
    // Must never target a bare `> div` under data-outside-boundary-for, which would also match
    // TradingView's empty overlay Slot <div> and block all clicks on the page.
    assert.doesNotMatch(tvCss, /data-outside-boundary-for="[^"]+"\]\s*>\s*div\b/);
    assert.match(tvCss, /\[class\*="dialog-"\]:not\(\[class\*="fullscreen-"\]\):has\(>\s*\[data-name="series-properties-dialog"\]\)/);
});

test('adapter: New York session & Daily/Weekly/Monthly bar timestamps stay monotonic in any local timezone', () => {
    // Mon Dec 7 2026 09:58 EST (22:58 Beijing time UTC+8)
    const tickMorningEst = Date.parse('2026-12-07T14:58:20Z');
    // Mon Dec 7 2026 12:30 EST (01:30 Dec 8 Beijing time UTC+8 — crossed midnight locally, still Dec 7 in NY!)
    const tickAfternoonEst = Date.parse('2026-12-07T17:30:00Z');
    // Mon Dec 7 2026 00:15 EST (midnight hour must be 0, not 24)
    const tickMidnightEst = Date.parse('2026-12-07T05:15:00Z');

    assert.equal(getNewYorkSession(tickMorningEst).isRegular, true);
    assert.equal(getNewYorkSession(tickMidnightEst).hhmm, 15);
    assert.equal(getNewYorkSession(tickMidnightEst).isExtended, false);

    // Real Schwab daily candle timestamp (06:00Z) and mock daily candle timestamp (00:00Z)
    const schwabDailyBar = Date.parse('2026-12-07T06:00:00Z');
    const mockDailyBar = Date.parse('2026-12-07T00:00:00Z');

    assert.equal(calculateBarTime(tickMorningEst, 'D', schwabDailyBar), schwabDailyBar);
    assert.equal(calculateBarTime(tickAfternoonEst, 'D', schwabDailyBar), schwabDailyBar);
    assert.equal(calculateBarTime(tickMorningEst, 'D', mockDailyBar), mockDailyBar);
    assert.equal(calculateBarTime(tickAfternoonEst, 'D', mockDailyBar), mockDailyBar);

    // Next US trading day advances cleanly beyond lastBarTime
    const nextDayEst = Date.parse('2026-12-08T14:31:00Z');
    assert.ok(calculateBarTime(nextDayEst, 'D', schwabDailyBar) > schwabDailyBar);

    // Price scale precision across asset classes
    assert.deepEqual(computePriceScale(0.01), { minmov: 1, pricescale: 100 });
    assert.deepEqual(computePriceScale(0.05), { minmov: 5, pricescale: 100 });
    assert.deepEqual(computePriceScale(0.25), { minmov: 25, pricescale: 100 });
    assert.deepEqual(computePriceScale(0.5), { minmov: 50, pricescale: 100 });
    assert.deepEqual(computePriceScale(0.0001), { minmov: 1, pricescale: 10000 });
});

test('adapter: subscribeBars subscribes to the streamer directly and drives real-time K-line ticks', async () => {
    const target = new EventTarget();
    const prevWindow = globalThis.window;
    const prevCustomEvent = globalThis.CustomEvent;
    const prevFetch = globalThis.fetch;

    const commands = [];
    globalThis.window = {
        addEventListener: target.addEventListener.bind(target),
        removeEventListener: target.removeEventListener.bind(target),
        dispatchEvent: target.dispatchEvent.bind(target),
    };
    globalThis.CustomEvent ??= class extends Event {
        constructor(name, init) {
            super(name);
            this.detail = init?.detail;
        }
    };
    globalThis.fetch = async (url, init) => {
        if (String(url).endsWith('/command')) {
            commands.push(JSON.parse(init.body));
            return new Response(JSON.stringify({ status: 'command_sent' }), { status: 200 });
        }
        if (String(url).includes('/marketdata/v1/quotes')) {
            return new Response(JSON.stringify({
                MSFT: {
                    assetMainType: 'EQUITY',
                    realtime: true,
                    quote: { lastPrice: 420.5, askPrice: 420.55, bidPrice: 420.45, totalVolume: 1000 },
                    reference: { description: 'Microsoft', exchangeName: 'NASDAQ', exchange: 'Q' },
                },
            }), { status: 200 });
        }
        throw new Error(`unexpected fetch ${url}`);
    };

    try {
        const adapter = new TradingAdapter('', { devMode: true });

        // onReady fires without the legacy 3s artificial delay
        const t0 = Date.now();
        await new Promise((resolve) => adapter.onReady(resolve));
        assert.ok(Date.now() - t0 < 200, 'onReady resolves immediately');

        // subscribeBars alone (without subscribeQuotes) triggers /command ADD and emits live bars
        const bars = [];
        adapter.subscribeBars({ name: 'SPY', subsession_id: 'extended' }, '1', (bar) => bars.push(bar), 'SPY_#_extended_#_1');
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(commands.length, 1);
        assert.equal(commands[0].command, 'ADD');
        assert.equal(commands[0].parameters.keys, 'SPY');

        const baseTs = Date.parse('2026-12-07T15:00:10Z');
        globalThis.window.dispatchEvent(new globalThis.CustomEvent('sse-message', {
            detail: {
                data: [{
                    service: 'LEVELONE_EQUITIES',
                    timestamp: baseTs,
                    content: [{ key: 'SPY', 3: 605.25, 8: 100_000 }],
                }],
            },
        }));
        globalThis.window.dispatchEvent(new globalThis.CustomEvent('sse-message', {
            detail: {
                data: [{
                    service: 'LEVELONE_EQUITIES',
                    timestamp: baseTs + 5_000,
                    content: [{ key: 'SPY', 3: 605.80, 8: 100_350 }],
                }],
            },
        }));

        assert.equal(bars.length, 2);
        assert.equal(bars[0].open, 605.25);
        assert.equal(bars[1].open, 605.25);
        assert.equal(bars[1].high, 605.80);
        assert.equal(bars[1].close, 605.80);
        assert.equal(bars[1].volume, 350);

        // getQuotes fetches missing watchlist quotes over REST instead of returning {}
        const quotes = await new Promise((resolve, reject) => adapter.getQuotes(['MSFT'], resolve, reject));
        assert.equal(quotes[0].s, 'ok');
        assert.equal(quotes[0].v.lp, 420.5);
    } finally {
        globalThis.window = prevWindow;
        globalThis.CustomEvent = prevCustomEvent;
        globalThis.fetch = prevFetch;
    }
});
