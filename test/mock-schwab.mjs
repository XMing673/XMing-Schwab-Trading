// A stand-in for Schwab's API, streamer and a Web Push service. Used by the tests and by
// `npm run dev:mock`, so the whole gateway can be exercised without a brokerage account.
import { createServer } from 'node:http';
import { createECDH, createDecipheriv, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { WebSocketServer } from 'ws';

export const CLIENT_ID = 'mock-client';
export const CLIENT_SECRET = 'mock-secret';
export const AUTH_CODE = 'mock-code@';
export const ACCOUNT_NUMBER = '12345678';
export const ACCOUNT_HASH = 'HASH0001';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function seededWalk(seed, count, start) {
    let state = seed >>> 0;
    const next = () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 0xffffffff;
    };
    const out = [];
    let price = start;
    for (let i = 0; i < count; i++) {
        const open = price;
        const close = Math.max(1, open * (1 + (next() - 0.495) * 0.02));
        out.push({
            open: +open.toFixed(2),
            close: +close.toFixed(2),
            high: +(Math.max(open, close) * (1 + next() * 0.006)).toFixed(2),
            low: +(Math.min(open, close) * (1 - next() * 0.006)).toFixed(2),
            volume: Math.round(500_000 + next() * 2_000_000),
        });
        price = close;
    }
    return out;
}

function symbolSeed(symbol) {
    let h = 7;
    for (const ch of symbol) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return h;
}

function basePrice(symbol) {
    return 40 + (symbolSeed(symbol) % 400);
}

function quoteFor(symbol) {
    const last = basePrice(symbol);
    const isOption = /\s/.test(symbol);
    return {
        assetMainType: isOption ? 'OPTION' : 'EQUITY',
        realtime: true,
        symbol,
        quote: {
            lastPrice: last, mark: last, askPrice: last + 0.02, bidPrice: last - 0.02,
            openPrice: last - 1, highPrice: last + 2, lowPrice: last - 2, closePrice: last - 0.5,
            totalVolume: 1_234_567, netChange: 0.5, netPercentChange: 0.4,
            quoteTime: Date.now(), tradeTime: Date.now(),
        },
        regular: { regularMarketLastPrice: last, regularMarketNetChange: 0.5, regularMarketPercentChange: 0.4 },
        reference: { description: `${symbol} Mock Corp`, exchange: 'Q', exchangeName: 'NASDAQ' },
    };
}

function priceHistory(params) {
    const symbol = params.get('symbol') ?? 'SPY';
    const frequencyType = params.get('frequencyType') ?? 'daily';
    const frequency = Number(params.get('frequency') ?? 1);
    // Like the real API, never return candles from the future.
    const end = Math.min(Number(params.get('endDate') ?? Date.now()), Date.now());
    const stepMs = { minute: 60_000 * frequency, daily: 86_400_000, weekly: 7 * 86_400_000, monthly: 30 * 86_400_000 }[frequencyType] ?? 86_400_000;
    const start = Number(params.get('startDate') ?? end - 300 * stepMs);
    const count = Math.min(Math.max(Math.floor((end - start) / stepMs), 1), 1500);
    const first = Math.floor(end / stepMs) * stepMs - (count - 1) * stepMs;
    // Seeded by absolute bar index, so overlapping requests return the same candles.
    const bars = seededWalk(symbolSeed(symbol) + Math.floor(first / stepMs), count, basePrice(symbol));
    return { symbol, empty: false, candles: bars.map((bar, i) => ({ ...bar, datetime: first + i * stepMs })) };
}

/** A browser-side push subscription, with the private half needed to read what arrives. */
export function createPushReceiver(endpoint) {
    const ecdh = createECDH('prime256v1');
    const uaPublic = ecdh.generateKeys();
    const authSecret = randomBytes(16);
    return {
        subscription: { endpoint, keys: { p256dh: b64url(uaPublic), auth: b64url(authSecret) } },
        decrypt(body) {
            const salt = body.subarray(0, 16);
            const keyLength = body[20];
            const asPublic = body.subarray(21, 21 + keyLength);
            const ciphertext = body.subarray(21 + keyLength);
            const shared = ecdh.computeSecret(asPublic);
            const info = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
            const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, info, 32));
            const key = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
            const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
            const decipher = createDecipheriv('aes-128-gcm', key, nonce);
            decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
            const padded = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
            let end = padded.length - 1;
            while (end >= 0 && padded[end] === 0) end--;
            if (padded[end] !== 2) throw new Error('missing record delimiter');
            return padded.subarray(0, end).toString('utf8');
        },
    };
}

/** Checks a `vapid t=..., k=...` header: signature, audience and expiry. Returns the claims. */
export function verifyVapid(authorization, expectedPublicKey, expectedAudience) {
    const match = /^vapid t=([^,]+), k=(.+)$/.exec(authorization ?? '');
    if (!match) throw new Error('not a VAPID header');
    const [, jwt, key] = match;
    if (key !== expectedPublicKey) throw new Error('VAPID key does not match the published key');
    const [header, claims, signature] = jwt.split('.');
    const raw = Buffer.from(key, 'base64url');
    const publicKey = createPublicKey({
        key: { kty: 'EC', crv: 'P-256', x: b64url(raw.subarray(1, 33)), y: b64url(raw.subarray(33, 65)) },
        format: 'jwk',
    });
    const valid = verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
    if (!valid) throw new Error('bad VAPID signature');
    const parsed = JSON.parse(Buffer.from(claims, 'base64url').toString());
    if (parsed.aud !== expectedAudience) throw new Error(`unexpected audience ${parsed.aud}`);
    if (parsed.exp * 1000 < Date.now()) throw new Error('expired VAPID token');
    return parsed;
}

export async function startMock({ port = 0, ticks = false } = {}) {
    const state = {
        refreshToken: null,
        accessTokens: new Set(),
        tokenCounter: 0,
        refreshCount: 0,
        failRefresh: false,
        apiRequests: [],
        streamRequests: [],
        logins: 0,
        orders: new Map(),
        placed: [],
        orderCounter: 5000,
        pushes: [],
        libraryRequests: [],
    };

    state.orders.set('1001', {
        orderId: 1001, status: 'FILLED', orderType: 'LIMIT', orderStrategyType: 'SINGLE', session: 'NORMAL', duration: 'DAY',
        quantity: 10, filledQuantity: 10, price: 189.5, enteredTime: new Date().toISOString(),
        orderLegCollection: [{ instruction: 'BUY', quantity: 10, instrument: { symbol: 'AAPL', assetType: 'EQUITY' } }],
        orderActivityCollection: [{ executionLegs: [{ price: 189.4, quantity: 4 }, { price: 189.5, quantity: 6 }] }],
    });

    const sockets = new Set();
    const send = (res, status, body, headers = {}) => {
        const payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(payload);
    };
    const readBody = (req) =>
        new Promise((resolve) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => resolve(Buffer.concat(chunks)));
        });
    const origin = () => `http://127.0.0.1:${server.address().port}`;

    const server = createServer(async (req, res) => {
        const url = new URL(req.url, origin());
        const path = url.pathname;
        const body = await readBody(req);

        // --- stand-in for the TradingView library host
        if (path.startsWith('/charting_library/')) {
            state.libraryRequests.push({ path, headers: req.headers });
            if (path === '/charting_library/sameorigin.html') {
                return send(res, 200, '<!DOCTYPE html><title>sameorigin.html</title>', { 'Content-Type': 'text/html' });
            }
            if (path === '/charting_library/hello.0123456789abcdef0123.js') {
                return send(res, 200, 'export const hello = "from upstream";', { 'Content-Type': 'text/javascript', ETag: '"abc"' });
            }
            return send(res, 404, 'not found', { 'Content-Type': 'text/plain' });
        }

        // --- stand-in for a Web Push service
        if (path.startsWith('/push/')) {
            state.pushes.push({ id: path.slice(6), headers: req.headers, body });
            if (path === '/push/gone') return send(res, 410, '');
            return send(res, 201, '');
        }

        // --- OAuth
        if (path === '/v1/oauth/authorize') {
            const target = new URL(url.searchParams.get('redirect_uri'));
            target.searchParams.set('code', AUTH_CODE);
            target.searchParams.set('state', url.searchParams.get('state') ?? '');
            res.writeHead(302, { Location: target.toString() });
            return res.end();
        }
        if (path === '/v1/oauth/token' && req.method === 'POST') {
            const expected = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`;
            if (req.headers.authorization !== expected) return send(res, 401, { error: 'invalid_client' });
            const form = new URLSearchParams(body.toString());
            const issue = (extra = {}) => {
                const accessToken = `at-${++state.tokenCounter}`;
                state.accessTokens.add(accessToken);
                return send(res, 200, { access_token: accessToken, expires_in: 1800, token_type: 'Bearer', ...extra });
            };
            if (form.get('grant_type') === 'authorization_code') {
                if (form.get('code') !== AUTH_CODE || !form.get('redirect_uri')) return send(res, 400, { error: 'invalid_grant' });
                state.refreshToken = `rt-${randomBytes(6).toString('hex')}`;
                return issue({ refresh_token: state.refreshToken });
            }
            if (form.get('grant_type') === 'refresh_token') {
                state.refreshCount++;
                if (state.failRefresh || form.get('refresh_token') !== state.refreshToken) return send(res, 400, { error: 'invalid_grant' });
                return issue({ refresh_token: state.refreshToken });
            }
            return send(res, 400, { error: 'unsupported_grant_type' });
        }

        // --- everything below needs a bearer token
        const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
        state.apiRequests.push({ method: req.method, path, search: url.search, token, headers: req.headers });
        if (!state.accessTokens.has(token)) return send(res, 401, { error: 'invalid_token' });

        if (path === '/trader/v1/userPreference') {
            return send(res, 200, {
                streamerInfo: [{
                    streamerSocketUrl: `ws://127.0.0.1:${server.address().port}/ws`,
                    schwabClientCustomerId: 'CUST', schwabClientCorrelId: 'CORREL',
                    schwabClientChannel: 'N9', schwabClientFunctionId: 'APIAPP',
                }],
            });
        }
        if (path === '/trader/v1/accounts/accountNumbers') return send(res, 200, [{ accountNumber: ACCOUNT_NUMBER, hashValue: ACCOUNT_HASH }]);

        const accountBase = `/trader/v1/accounts/${ACCOUNT_HASH}`;
        if (path === accountBase) {
            return send(res, 200, {
                securitiesAccount: {
                    accountNumber: ACCOUNT_NUMBER,
                    currentBalances: { liquidationValue: 125_430.55, buyingPower: 48_200, cashBalance: 24_100 },
                    positions: [
                        { longQuantity: 50, shortQuantity: 0, averagePrice: 180.25, marketValue: 9_475, instrument: { symbol: 'AAPL', assetType: 'EQUITY' } },
                        { longQuantity: 20, shortQuantity: 0, averagePrice: 410.1, marketValue: 8_420, instrument: { symbol: 'MSFT', assetType: 'EQUITY' } },
                    ],
                },
            });
        }
        if (path === `${accountBase}/orders`) {
            if (req.method === 'GET') return send(res, 200, [...state.orders.values()]);
            if (req.method === 'POST') {
                const id = String(++state.orderCounter);
                const order = JSON.parse(body.toString());
                state.placed.push({ id, order });
                state.orders.set(id, { orderId: Number(id), status: 'WORKING', enteredTime: new Date().toISOString(), ...order });
                return send(res, 201, undefined, { Location: `https://api.schwabapi.com${accountBase}/orders/${id}` });
            }
        }
        const orderMatch = new RegExp(`^${accountBase}/orders/(\\d+)$`).exec(path);
        if (orderMatch) {
            const id = orderMatch[1];
            const existing = state.orders.get(id);
            if (!existing) return send(res, 404, { message: 'order not found' });
            if (req.method === 'GET') return send(res, 200, existing);
            if (req.method === 'DELETE') {
                existing.status = 'CANCELED';
                return send(res, 200, undefined);
            }
            if (req.method === 'PUT') {
                existing.status = 'REPLACED';
                const newId = String(++state.orderCounter);
                const order = JSON.parse(body.toString());
                state.placed.push({ id: newId, replaces: id, order });
                state.orders.set(newId, { orderId: Number(newId), status: 'WORKING', enteredTime: new Date().toISOString(), ...order });
                return send(res, 201, undefined, { Location: `https://api.schwabapi.com${accountBase}/orders/${newId}` });
            }
        }
        if (path === `${accountBase}/transactions`) return send(res, 200, []);

        if (path === '/marketdata/v1/quotes') {
            const symbols = (url.searchParams.get('symbols') ?? '').split(',').filter(Boolean);
            return send(res, 200, Object.fromEntries(symbols.map((s) => [s, quoteFor(s)])));
        }
        if (path === '/marketdata/v1/pricehistory') return send(res, 200, priceHistory(url.searchParams));
        if (path === '/marketdata/v1/instruments') {
            const symbol = (url.searchParams.get('symbol') ?? '').toUpperCase();
            return send(res, 200, { instruments: symbol ? [{ symbol, description: `${symbol} Mock Corp`, exchange: 'NASDAQ', assetType: 'EQUITY' }] : [] });
        }
        if (path === '/marketdata/v1/expirationchain') {
            return send(res, 200, {
                expirationList: [
                    { expirationDate: '2026-12-18', daysToExpiration: 29, expirationType: 'S' },
                    { expirationDate: '2026-12-24', daysToExpiration: 35, expirationType: 'W' },
                ],
            });
        }
        if (path === '/marketdata/v1/chains') return send(res, 200, { symbol: url.searchParams.get('symbol'), callExpDateMap: {}, putExpDateMap: {} });
        if (path === '/marketdata/v1/markets') return send(res, 200, { equity: { EQ: { isOpen: true } } });
        return send(res, 404, { message: 'mock: not implemented' });
    });

    // --- streamer
    const wss = new WebSocketServer({ server, path: '/ws' });
    wss.on('connection', (socket) => {
        sockets.add(socket);
        socket.subscriptions = new Map();
        socket.on('close', () => sockets.delete(socket));
        socket.on('message', (raw) => {
            const { requests = [] } = JSON.parse(raw.toString());
            for (const request of requests) {
                state.streamRequests.push(request);
                const respond = (code, msg) =>
                    socket.send(JSON.stringify({
                        response: [{ service: request.service, command: request.command, requestid: request.requestid, timestamp: Date.now(), content: { code, msg } }],
                    }));
                if (request.service === 'ADMIN' && request.command === 'LOGIN') {
                    if (!state.accessTokens.has(request.parameters?.Authorization)) {
                        respond(3, 'Login denied');
                        continue;
                    }
                    socket.loggedIn = true;
                    state.logins++;
                    respond(0, 'server=mock;status=PN');
                    continue;
                }
                if (!socket.loggedIn) {
                    respond(20, 'not logged in');
                    continue;
                }
                const keys = String(request.parameters?.keys ?? '').split(',').map((k) => k.trim()).filter(Boolean);
                const current = socket.subscriptions.get(request.service) ?? new Set();
                if (request.command === 'SUBS') socket.subscriptions.set(request.service, new Set(keys));
                else if (request.command === 'ADD') socket.subscriptions.set(request.service, new Set([...current, ...keys]));
                else if (request.command === 'UNSUBS') {
                    for (const key of keys) current.delete(key);
                }
                respond(0, `${request.command} command succeeded`);
                if (request.service.startsWith('LEVELONE') && request.command !== 'UNSUBS') {
                    socket.send(JSON.stringify({
                        data: [{
                            service: request.service, timestamp: Date.now(), command: request.command,
                            content: keys.map((key) => ({ key, 1: basePrice(key) - 0.02, 2: basePrice(key) + 0.02, 3: basePrice(key), 8: 1_234_567 })),
                        }],
                    }));
                }
            }
        });
    });

    const heartbeat = setInterval(() => {
        for (const socket of sockets) {
            if (!socket.loggedIn) continue;
            socket.send(JSON.stringify({ notify: [{ heartbeat: String(Date.now()) }] }));
            if (!ticks) continue;
            // Random-walk ticks, so a chart opened against the mock visibly moves.
            const content = [...(socket.subscriptions.get('LEVELONE_EQUITIES') ?? [])].map((key) => {
                socket.lastPrice ??= new Map();
                const price = +((socket.lastPrice.get(key) ?? basePrice(key)) * (1 + (Math.random() - 0.5) * 0.002)).toFixed(2);
                socket.lastPrice.set(key, price);
                return { key, 1: price - 0.01, 2: price + 0.01, 3: price, 8: 1_234_567 + Math.round(Math.random() * 5000) };
            });
            if (content.length > 0) {
                socket.send(JSON.stringify({ data: [{ service: 'LEVELONE_EQUITIES', timestamp: Date.now(), command: 'SUBS', content }] }));
            }
        }
    }, ticks ? 1000 : 5000);

    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

    return {
        state,
        origin: origin(),
        port: server.address().port,
        /** Sends a raw streamer message to every logged-in connection. */
        emit(message) {
            for (const socket of sockets) if (socket.loggedIn) socket.send(JSON.stringify(message));
        },
        emitQuote(key, last) {
            this.emit({ data: [{ service: 'LEVELONE_EQUITIES', timestamp: Date.now(), command: 'SUBS', content: [{ key, 3: last }] }] });
        },
        emitActivity(orderId, eventType) {
            this.emit({
                data: [{
                    service: 'ACCT_ACTIVITY', timestamp: Date.now(), command: 'SUBS',
                    content: [{ seq: 1, key: 'Account Activity', 1: ACCOUNT_NUMBER, 2: eventType, 3: JSON.stringify({ SchwabOrderID: orderId, BaseEvent: { EventType: eventType } }) }],
                }],
            });
        },
        dropSockets() {
            for (const socket of sockets) socket.terminate();
        },
        revokeAccessTokens() {
            state.accessTokens.clear();
        },
        socketCount: () => [...sockets].filter((s) => s.loggedIn).length,
        subscriptions: () => [...sockets].map((s) => Object.fromEntries([...s.subscriptions].map(([k, v]) => [k, [...v].sort()]))),
        async close() {
            clearInterval(heartbeat);
            for (const socket of sockets) socket.terminate();
            wss.close();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}
