// Derived from https://github.com/invmy/Schwab-trading-terminal (GPL-3.0), Frontend/Adapter.js.
// Optimized for low-latency streaming, timezone-accurate K-line aggregation, and full quote/broker sync.

function isZh() {
    if (typeof document === 'undefined') return false;
    try {
        return (localStorage.getItem('lang') || navigator.language || '').toLowerCase().startsWith('zh');
    } catch {
        return false;
    }
}
const t = (cn, en) => (isZh() ? cn : en);

// Pre-allocated New York calendar & clock formatter (avoids ~0.5ms ICU instantiation per tick).
const NY_PARTS_FMT = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
});

let cachedNyMinuteKey = -1;
let cachedNySession = null;

/**
 * Parses a timestamp in America/New_York and classifies its US equity session.
 * Cached at 1-second granularity for real-time ticks so repeated calls within a burst are O(1).
 */
export function getNewYorkSession(timestamp = Date.now()) {
    const secondBucket = Math.floor(timestamp / 1000);
    if (secondBucket === cachedNyMinuteKey && cachedNySession) return cachedNySession;

    let year = 1970;
    let month = 1;
    let day = 1;
    let weekday = '';
    let hour = 0;
    let minute = 0;
    for (const p of NY_PARTS_FMT.formatToParts(new Date(timestamp))) {
        switch (p.type) {
            case 'year': year = Number(p.value); break;
            case 'month': month = Number(p.value); break;
            case 'day': day = Number(p.value); break;
            case 'weekday': weekday = p.value; break;
            case 'hour': hour = Number(p.value); break;
            case 'minute': minute = Number(p.value); break;
        }
    }

    const isWeekend = weekday === 'Sat' || weekday === 'Sun';
    const hhmm = hour * 100 + minute;
    const result = {
        year,
        month,
        day,
        weekday,
        hhmm,
        isRegular: !isWeekend && hhmm >= 930 && hhmm < 1600,
        isExtended: !isWeekend && hhmm >= 400 && hhmm < 2000,
    };
    cachedNyMinuteKey = secondBucket;
    cachedNySession = result;
    return result;
}

function utcYmd(timestamp) {
    const d = new Date(timestamp);
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function mondayOfYmd(year, month, day) {
    const utcMidnight = Date.UTC(year, month - 1, day);
    const dow = new Date(utcMidnight).getUTCDay(); // 0 = Sun .. 6 = Sat
    const diff = dow === 0 ? -6 : 1 - dow;
    const monday = new Date(utcMidnight + diff * 86_400_000);
    return { year: monday.getUTCFullYear(), month: monday.getUTCMonth() + 1, day: monday.getUTCDate() };
}

/**
 * Computes the canonical bar start timestamp in milliseconds for TradingView.
 *
 * Daily / Weekly / Monthly bars align to the US market calendar (America/New_York) rather than
 * the browser's local timezone, and reuse `lastBarTime` whenever the tick belongs to the same
 * calendar period. That keeps real-time ticks monotonic and matching Schwab's historical candles
 * in every timezone (e.g. UTC+8).
 */
export function calculateBarTime(timestamp, resolution, lastBarTime) {
    const upper = String(resolution).toUpperCase();

    if (upper === 'D' || upper === '1D') {
        const ny = getNewYorkSession(timestamp);
        if (Number.isFinite(lastBarTime)) {
            const last = utcYmd(lastBarTime);
            if (last.year === ny.year && last.month === ny.month && last.day === ny.day) {
                return lastBarTime;
            }
        }
        // 05:00 UTC has the exact same calendar date in both UTC and America/New_York year-round.
        const candidate = Date.UTC(ny.year, ny.month - 1, ny.day, 5, 0, 0, 0);
        return Number.isFinite(lastBarTime) ? Math.max(candidate, lastBarTime) : candidate;
    }

    if (upper === 'W' || upper === '1W') {
        const ny = getNewYorkSession(timestamp);
        const mon = mondayOfYmd(ny.year, ny.month, ny.day);
        if (Number.isFinite(lastBarTime)) {
            const last = utcYmd(lastBarTime);
            const lastMon = mondayOfYmd(last.year, last.month, last.day);
            if (lastMon.year === mon.year && lastMon.month === mon.month && lastMon.day === mon.day) {
                return lastBarTime;
            }
        }
        const candidate = Date.UTC(mon.year, mon.month - 1, mon.day, 5, 0, 0, 0);
        return Number.isFinite(lastBarTime) ? Math.max(candidate, lastBarTime) : candidate;
    }

    if (upper === 'M' || upper === '1M') {
        const ny = getNewYorkSession(timestamp);
        if (Number.isFinite(lastBarTime)) {
            const last = utcYmd(lastBarTime);
            if (last.year === ny.year && last.month === ny.month) {
                return lastBarTime;
            }
        }
        const candidate = Date.UTC(ny.year, ny.month - 1, 1, 5, 0, 0, 0);
        return Number.isFinite(lastBarTime) ? Math.max(candidate, lastBarTime) : candidate;
    }

    const minutes = parseInt(upper, 10);
    const intervalMs = (!Number.isNaN(minutes) && minutes > 0 ? minutes : 1) * 60_000;
    const aligned = Math.floor(timestamp / intervalMs) * intervalMs;
    return Number.isFinite(lastBarTime) ? Math.max(aligned, lastBarTime) : aligned;
}

/** Computes consistent TradingView `pricescale` and `minmov` from a tick increment (e.g. 0.01, 0.05, 0.25, 0.5, 0.0001). */
export function computePriceScale(tick) {
    const num = Number(tick);
    if (!Number.isFinite(num) || num <= 0) return { minmov: 1, pricescale: 100 };
    const text = num.toFixed(8).replace(/0+$/, '');
    const decimals = text.includes('.') ? text.split('.')[1].length : 0;
    const pricescale = Math.pow(10, Math.max(2, Math.min(decimals, 6)));
    const minmov = Math.max(1, Math.round(num * pricescale));
    return { minmov, pricescale };
}

const PRICE_NON_ZERO_FIELDS = new Set([
    'lp', 'ask', 'bid', 'rtc', 'open_price', 'high_price', 'low_price', 'prev_close_price',
]);

const POSITION_SUB_GUID = '__positions__';
const QUOTE_FRESH_MS = 3_000;

export class TradingAdapter {
    #SERVER;
    #HOST;
    #devMode = false;

    // key -> Set<{ guid, callback, bar?: { resolution, session } }>
    #SUB_pool = new Map();
    // guid -> Set<key>
    #SUB_guid = new Map();
    // Symbols currently active on the backend streamer: key -> service
    #SUB_network = new Map();
    #syncScheduled = false;
    #syncRetryTimer = null;
    #syncRetryDelay = 2_000;
    #syncInFlight = Promise.resolve();

    #CACHE_info = new Map();
    #CACHE_quote = new Map();
    #CACHE_quoteAt = new Map();
    #CACHE_LastBar = new Map();
    #CACHE_BarStartVolume = new Map();
    #inflightQuotes = new Map();
    #searchAbort = null;

    // Broker
    #status = 2;
    #account = null;
    #accounts = [];
    #brokerReady = null;

    #CACHE_positions = [];
    #CACHE_orders = [];
    #liquidationValue;
    #buyingPower;
    #cashBalance;

    constructor(SERVER, options = {}) {
        this.#SERVER = SERVER;
        this.#devMode = Boolean(options.devMode);

        window.addEventListener('sse-message', (event) => {
            const dataList = event.detail?.data;
            if (!Array.isArray(dataList)) return;

            for (const item of dataList) {
                if (!item?.service || !Array.isArray(item.content)) continue;
                if (item.service.includes('LEVELONE')) {
                    this.#handleLevelOne(item);
                } else if (item.service === 'ACCT_ACTIVITY') {
                    this.#handleAccountActivity(item);
                }
            }
        });
    }

    setDevMode(devMode) {
        this.#devMode = Boolean(devMode);
    }

    get subscribedSymbolCount() {
        return this.#SUB_network.size;
    }

    get desiredSymbolCount() {
        return this.#SUB_pool.size;
    }

    get hasPendingSubscriptions() {
        if (this.#SUB_pool.size === 0) return false;
        for (const key of this.#SUB_pool.keys()) {
            if (!this.#SUB_network.has(key)) return true;
        }
        return false;
    }

    #handleLevelOne(item) {
        const ts = Number(item.timestamp || Date.now());
        const session = getNewYorkSession(ts);

        for (const c of item.content) {
            const key = c?.key;
            if (!key) continue;

            // Never drop ticks when a quote arrived before REST resolveSymbol/getQuotes completed.
            let quote = this.#CACHE_quote.get(key);
            if (!quote) {
                quote = { s: 'ok', n: key, v: { short_name: key, description: key } };
            }
            quote.v ??= {};

            let rawData = {};
            let hasTradeOrVol = false;

            switch (item.service) {
                case 'LEVELONE_EQUITIES': {
                    const last = c['3'] ?? c['29'];
                    rawData = {
                        lp: last,
                        ask: c['2'],
                        bid: c['1'],
                        ch: c['18'] ?? c['31'],
                        chp: c['42'] ?? c['43'],
                        rtc: last,
                        rch: c['50'],
                        rchp: c['51'],
                        rtc_time: ts / 1000,
                        open_price: c['17'],
                        high_price: c['10'],
                        low_price: c['11'],
                        prev_close_price: c['12'],
                        volume: c['8'],
                    };
                    hasTradeOrVol = c['3'] !== undefined || c['29'] !== undefined || c['8'] !== undefined;
                    break;
                }

                case 'LEVELONE_OPTIONS': {
                    rawData = {
                        lp: c['4'],
                        ask: c['3'],
                        bid: c['2'],
                        ch: c['19'] ?? c['45'],
                        chp: c['44'] ?? c['46'],
                        open_price: c['15'],
                        high_price: c['5'],
                        low_price: c['6'],
                        prev_close_price: c['7'],
                        volume: c['8'],
                        rtc: c['4'],
                        rtc_time: ts / 1000,
                    };
                    hasTradeOrVol = c['4'] !== undefined || c['8'] !== undefined;
                    break;
                }

                case 'LEVELONE_FUTURES': {
                    const last = c['3'] ?? c['24'];
                    rawData = {
                        lp: last,
                        ask: c['2'],
                        bid: c['1'],
                        ch: c['19'],
                        chp: c['20'],
                        open_price: c['18'],
                        high_price: c['12'],
                        low_price: c['13'],
                        prev_close_price: c['14'],
                        volume: c['8'],
                        rtc: last,
                        rtc_time: ts / 1000,
                    };
                    hasTradeOrVol = c['3'] !== undefined || c['24'] !== undefined || c['8'] !== undefined;
                    break;
                }

                case 'LEVELONE_FUTURES_OPTIONS': {
                    const last = c['3'] ?? c['19'];
                    rawData = {
                        lp: last,
                        ask: c['2'],
                        bid: c['1'],
                        open_price: c['17'],
                        high_price: c['12'],
                        low_price: c['13'],
                        prev_close_price: c['14'],
                        volume: c['8'],
                        rtc: last,
                        rtc_time: ts / 1000,
                    };
                    hasTradeOrVol = c['3'] !== undefined || c['19'] !== undefined || c['8'] !== undefined;
                    break;
                }

                case 'LEVELONE_FOREX': {
                    const last = c['3'] ?? c['29'];
                    rawData = {
                        lp: last,
                        ask: c['2'],
                        bid: c['1'],
                        ch: c['16'],
                        chp: c['17'],
                        open_price: c['15'],
                        high_price: c['10'],
                        low_price: c['11'],
                        prev_close_price: c['12'],
                        volume: c['6'],
                        rtc: last,
                        rtc_time: ts / 1000,
                    };
                    hasTradeOrVol = c['3'] !== undefined || c['29'] !== undefined || c['6'] !== undefined;
                    break;
                }

                default:
                    break;
            }

            for (const [fieldKey, val] of Object.entries(rawData)) {
                if (val === undefined || val === null || Number.isNaN(val)) continue;
                if (val === 0 && PRICE_NON_ZERO_FIELDS.has(fieldKey)) {
                    if (quote.v[fieldKey] === undefined || quote.v[fieldKey] === null) {
                        quote.v[fieldKey] = 0;
                    }
                    continue;
                }
                quote.v[fieldKey] = val;
            }
            this.#CACHE_quote.set(key, quote);
            this.#CACHE_quoteAt.set(key, Date.now());

            const v = quote.v;
            const price = Number(v.rtc ?? v.lp);
            const hasValidPrice = Number.isFinite(price) && price > 0;
            const totalVolume = Number(v.volume || 0);

            // Live position P&L and market value
            if (hasValidPrice && this.#HOST && Array.isArray(this.#CACHE_positions)) {
                const targetPosition = this.#CACHE_positions.find((p) => String(p.id) === key);
                if (targetPosition) {
                    const multiplier = /\s/.test(key) ? 100 : 1;
                    const avgPrice = Number(targetPosition.avgPrice || 0);
                    const qty = Number(targetPosition.qty || 0);
                    const side = Number(targetPosition.side || 1);
                    targetPosition.pl = Number(((price - avgPrice) * qty * side * multiplier).toFixed(2));
                    targetPosition.marketValue = Number((price * qty * side * multiplier).toFixed(2));
                    this.#HOST.positionUpdate(targetPosition);
                }
            }

            const subs = this.#SUB_pool.get(key);
            if (!subs || subs.size === 0) continue;

            const quotePayload = [{ s: quote.s, n: quote.n, v: { ...quote.v } }];
            for (const sub of subs) {
                if (!sub.callback) continue;
                if (sub.bar) {
                    if (!hasValidPrice || !hasTradeOrVol) continue;
                    const { resolution, sessionId } = sub.bar;
                    const upperRes = String(resolution).toUpperCase();
                    const isDwm = upperRes === 'D' || upperRes === '1D' || upperRes === 'W' || upperRes === '1W' || upperRes === 'M' || upperRes === '1M';

                    if (!this.#devMode && item.service === 'LEVELONE_EQUITIES') {
                        if (isDwm || sessionId === 'regular') {
                            if (!session.isRegular) continue;
                        } else if (!session.isExtended) {
                            continue;
                        }
                    }

                    const cacheKey = `${key}-${resolution}`;
                    const lastBar = this.#CACHE_LastBar.get(cacheKey);
                    const barTime = calculateBarTime(ts, resolution, lastBar?.time);

                    // TradingView permanently freezes realtime updates if a bar timestamp moves backwards.
                    if (lastBar && barTime < lastBar.time) continue;

                    let currentBar;
                    let volInfo = this.#CACHE_BarStartVolume.get(cacheKey);

                    if (!lastBar || lastBar.time !== barTime) {
                        const prevTotal = volInfo?.lastKnownTotalVol;
                        const initialVol = Number.isFinite(prevTotal) && totalVolume > prevTotal ? totalVolume - prevTotal : 0;
                        currentBar = {
                            time: barTime,
                            open: price,
                            high: price,
                            low: price,
                            close: price,
                            volume: initialVol,
                        };
                        this.#CACHE_BarStartVolume.set(cacheKey, { lastKnownTotalVol: totalVolume });
                    } else {
                        if (!volInfo) {
                            volInfo = { lastKnownTotalVol: totalVolume };
                            this.#CACHE_BarStartVolume.set(cacheKey, volInfo);
                        }
                        const volDiff = totalVolume - volInfo.lastKnownTotalVol;
                        currentBar = {
                            time: lastBar.time,
                            open: lastBar.open,
                            high: Math.max(lastBar.high, price),
                            low: Math.min(lastBar.low, price),
                            close: price,
                            volume: lastBar.volume + (volDiff > 0 ? volDiff : 0),
                        };
                        if (volDiff > 0) {
                            volInfo.lastKnownTotalVol = totalVolume;
                        }
                    }

                    this.#CACHE_LastBar.set(cacheKey, currentBar);
                    sub.callback(currentBar);
                } else {
                    sub.callback(quotePayload);
                }
            }
        }
    }

    #handleAccountActivity(item) {
        const eventStatusMap = {
            OrderAccepted: 6,
            ChangeAccepted: 6,
            OrderFillCompleted: 2,
            CancelAccepted: 1,
            OrderUROutCompleted: 1,
            OrderRejected: 5,
        };

        for (const c of item.content) {
            let orderId = '';
            let eventType = c?.['2'] || '';
            let payload = null;

            if (c?.['3']) {
                try {
                    payload = JSON.parse(c['3']);
                    orderId = String(payload.SchwabOrderID || payload.orderId || '');
                    if (payload.BaseEvent?.EventType) {
                        eventType = payload.BaseEvent.EventType;
                    }
                } catch (e) {
                    console.error('Update Order status error:', e);
                }
            }

            if (!orderId) continue;

            const targetStatus = eventStatusMap[eventType] ?? (/reject/i.test(eventType) ? 5 : undefined);
            if (targetStatus === undefined) continue;

            if (!Array.isArray(this.#CACHE_orders)) this.#CACHE_orders = [];
            const targetOrder = this.#CACHE_orders.find((o) => String(o.id) === orderId);

            if (targetOrder) {
                targetOrder.status = targetStatus;
                targetOrder.updateTime = Date.now();
                const msg = findFirstKey(payload, 'NgOMSRuleDescription');
                if (msg) {
                    targetOrder.message = { type: targetStatus === 5 ? 'Error' : 'Information', text: msg };
                }
                this.#HOST?.orderUpdate(targetOrder);

                if (targetStatus === 2) {
                    this.#HOST?.positionsFullUpdate();
                }
            } else if (this.#HOST) {
                // An order placed from another device or MCP tool: reload full orders list.
                this.#HOST.ordersFullUpdate();
                if (targetStatus === 2) this.#HOST.positionsFullUpdate();
            }
        }
    }

    async #initbroker() {
        try {
            const response = await fetch(`${this.#SERVER}/trader/v1/accounts/accountNumbers`);
            if (response.status !== 200) {
                this.#status = 4;
                this.#HOST?.connectionStatusUpdate(this.#status, `Get Broker error: ${response.status}`);
                return [];
            }

            const data = await response.json();
            this.#accounts = (Array.isArray(data) ? data : []).map((i) => ({
                id: i.hashValue,
                name: i.accountNumber,
                type: 'live',
                currency: 'USD',
                currencySign: '$',
            }));

            this.#account = this.#accounts[0]?.id ?? null;
            this.#status = this.#account ? 1 : 4;
            this.#HOST?.connectionStatusUpdate(this.#status);
            return this.#accounts;
        } catch (err) {
            this.#status = 4;
            this.#HOST?.connectionStatusUpdate(this.#status, String(err?.message || err));
            return [];
        }
    }

    #ensureBrokerReady() {
        this.#brokerReady ??= this.#initbroker();
        return this.#brokerReady;
    }

    broker(host) {
        this.#HOST = host;
        this.#liquidationValue = this.#HOST.factory.createWatchedValue(0);
        this.#buyingPower = this.#HOST.factory.createWatchedValue(0);
        this.#cashBalance = this.#HOST.factory.createWatchedValue(0);
        queueMicrotask(() => this.#ensureBrokerReady());
        return this;
    }

    // =========================================================================
    // Datafeed API
    // =========================================================================

    onReady(callback) {
        setTimeout(() => callback({
            supported_resolutions: ['1', '5', '10', '15', '30', 'D', 'W', 'M'],
            supports_marks: false,
            supports_timescale_marks: false,
            supports_time: true,
        }), 0);
    }

    getServerTime(callback) {
        callback(Math.floor(Date.now() / 1000));
    }

    async searchSymbols(userInput, _exchange, _symbolType, onResult) {
        const query = String(userInput || '').trim();
        if (!query) {
            onResult([]);
            return;
        }

        this.#searchAbort?.abort();
        const controller = new AbortController();
        this.#searchAbort = controller;

        try {
            const encoded = encodeURIComponent(query);
            const [res1, res2] = await Promise.all([
                fetch(`${this.#SERVER}/marketdata/v1/instruments?symbol=${encoded}&projection=symbol-search`, { signal: controller.signal })
                    .then((r) => (r.ok ? r.json() : {})),
                fetch(`${this.#SERVER}/marketdata/v1/instruments?symbol=${encoded}&projection=desc-search`, { signal: controller.signal })
                    .then((r) => (r.ok ? r.json() : {})),
            ]);

            if (controller.signal.aborted) return;

            const upperQuery = query.toUpperCase();
            const instrumentMap = new Map();
            for (const item of [...(res1?.instruments ?? []), ...(res2?.instruments ?? [])]) {
                if (item?.symbol && !instrumentMap.has(item.symbol)) {
                    instrumentMap.set(item.symbol, item);
                }
            }

            const results = Array.from(instrumentMap.values())
                .filter(({ assetType = '' }) => assetType.toLowerCase() !== 'forex')
                .map(({ symbol, description = '', exchange = '', assetType = '' }) => {
                    const cleanSymbol = symbol.includes(':') ? symbol.split(':')[0] : symbol;
                    return {
                        symbol: cleanSymbol,
                        full_name: cleanSymbol,
                        description,
                        exchange,
                        type: assetType.toLowerCase(),
                    };
                })
                .sort((a, b) => {
                    const aExact = a.symbol.toUpperCase() === upperQuery ? 0 : a.symbol.toUpperCase().startsWith(upperQuery) ? 1 : 2;
                    const bExact = b.symbol.toUpperCase() === upperQuery ? 0 : b.symbol.toUpperCase().startsWith(upperQuery) ? 1 : 2;
                    return aExact - bExact;
                });

            onResult(results);
        } catch (error) {
            if (error?.name === 'AbortError') return;
            console.error('searchSymbols error:', error);
            onResult([]);
        }
    }

    #ingestRestQuote(symbolName, info) {
        if (!info || typeof info !== 'object') return null;
        this.#CACHE_info.set(symbolName, info);
        const q = info.quote;
        if (!q) return this.#CACHE_quote.get(symbolName) ?? null;

        const last = q.lastPrice ?? q.mark ?? info.regular?.regularMarketLastPrice;
        const prev = this.#CACHE_quote.get(symbolName)?.v ?? {};
        const nextValues = Object.fromEntries(
            Object.entries({
                short_name: info.assetMainType === 'OPTION' ? (info.reference?.description || symbolName) : symbolName,
                exchange: info.reference?.exchangeName,
                description: info.reference?.description ?? symbolName,
                lp: last,
                ask: q.askPrice,
                bid: q.bidPrice,
                open_price: q.openPrice,
                high_price: q.highPrice,
                low_price: q.lowPrice,
                prev_close_price: q.closePrice,
                volume: q.totalVolume,
                ch: q.netChange ?? info.regular?.regularMarketNetChange,
                chp: q.netPercentChange ?? q.futurePercentChange ?? info.regular?.regularMarketPercentChange,
                rtc: last,
                rtc_time: Math.round(Number(q.tradeTime || q.quoteTime || Date.now()) / 1000),
                rch: q.postMarketChange,
                rchp: q.postMarketPercentChange,
            }).filter(([, v]) => v !== undefined && v !== null && !Number.isNaN(v)),
        );

        const quote = {
            s: 'ok',
            n: symbolName,
            v: { ...prev, ...nextValues },
        };
        this.#CACHE_quote.set(symbolName, quote);
        this.#CACHE_quoteAt.set(symbolName, Date.now());
        return quote;
    }

    async #fetchQuotesBatch(symbols) {
        const unique = [...new Set(symbols.filter(Boolean))];
        if (unique.length === 0) return;

        const toFetch = [];
        const waiters = [];

        for (const sym of unique) {
            const existing = this.#inflightQuotes.get(sym);
            if (existing) {
                waiters.push(existing);
            } else {
                toFetch.push(sym);
            }
        }

        // Schwab accepts up to 50 symbols per /marketdata/v1/quotes request.
        for (let i = 0; i < toFetch.length; i += 50) {
            const chunk = toFetch.slice(i, i + 50);
            const promise = (async () => {
                try {
                    const params = new URLSearchParams({ symbols: chunk.join(',') });
                    const response = await fetch(`${this.#SERVER}/marketdata/v1/quotes?${params}`);
                    if (!response.ok) return;
                    const payload = await response.json();
                    if (!payload || typeof payload !== 'object') return;

                    for (const sym of chunk) {
                        const info = payload[sym] ?? (chunk.length === 1 ? Object.values(payload)[0] : undefined);
                        if (info) this.#ingestRestQuote(sym, info);
                    }
                } finally {
                    for (const sym of chunk) this.#inflightQuotes.delete(sym);
                }
            })();

            for (const sym of chunk) this.#inflightQuotes.set(sym, promise);
            waiters.push(promise);
        }

        await Promise.all(waiters);
    }

    async resolveSymbol(symbolName, onResolve, onError, extension) {
        const subsessionsByType = {
            EQUITY: [
                { description: t('常规交易时段', 'Regular Trading Hours'), id: 'regular', session: '0930-1600' },
                { description: t('盘前盘后全时段', 'Extended Trading Hours'), id: 'extended', session: '0400-2000' },
                { description: t('盘前时段', 'Pre-market'), id: 'premarket', session: '0400-0930' },
                { description: t('盘后时段', 'Post-market'), id: 'postmarket', session: '1600-2000' },
            ],
            OPTION: [
                { description: t('常规交易时段', 'Regular Trading Hours'), id: 'regular', session: '0930-1600' },
            ],
            FUTURE: [
                { description: t('常规交易时段', 'Regular Trading Hours'), id: 'regular', session: '0930-1615' },
                { description: t('全时段交易', 'Extended Trading Hours'), id: 'extended', session: '1800-1700' },
                { description: t('盘前时段', 'Pre-market'), id: 'premarket', session: '1800-0930' },
                { description: t('盘后时段', 'Post-market'), id: 'postmarket', session: '1615-1700' },
            ],
        };

        let info = this.#CACHE_info.get(symbolName) ?? null;
        if (!info) {
            try {
                await this.#fetchQuotesBatch([symbolName]);
                info = this.#CACHE_info.get(symbolName) ?? null;
            } catch (error) {
                console.error(error);
                onError(String(error?.message || error));
                return;
            }
        }

        if (!info || !info.reference) {
            onError(`Unknown symbol: ${symbolName}`);
            return;
        }

        try {
            const assetType = info.assetMainType || 'EQUITY';
            const subsessions = subsessionsByType[assetType];
            // Default equities & futures to extended hours so pre-market and post-market K-lines move out of the box.
            const defaultSession = (assetType === 'EQUITY' || assetType === 'FUTURE') ? 'extended' : 'regular';
            const requestedSession = extension?.session || defaultSession;
            const matchedSubsession = subsessions?.find((s) => s.id === requestedSession) ?? subsessions?.[0];
            const { minmov, pricescale } = computePriceScale(info.quote?.tick);

            const symbolInfo = {
                name: symbolName,
                ticker: symbolName,
                description: info.reference.description || symbolName,
                timezone: 'America/New_York',
                type: assetType.toLowerCase(),
                exchange: info.reference.exchangeName || '',
                listed_exchange: info.reference.exchange || '',
                format: 'price',
                minmov,
                pricescale,
                has_intraday: true,
                has_weekly_and_monthly: true,
                supported_resolutions: ['1', '5', '10', '15', '30', 'D', 'W', 'M'],
                data_status: info.realtime ? 'streaming' : 'delayed_streaming',
                currency_code: 'USD',
                session: matchedSubsession?.session ?? '0930-1600',
                ...(subsessions ? {
                    subsession_id: matchedSubsession?.id ?? 'regular',
                    subsessions,
                } : {}),
            };

            setTimeout(() => onResolve(symbolInfo), 0);
        } catch (e) {
            console.error(e);
            onError(String(e?.message || e));
        }
    }

    async getQuotes(symbols, onDataCallback, onErrorCallback) {
        try {
            const now = Date.now();
            const missing = symbols.filter((sym) => {
                if (!this.#CACHE_quote.has(sym)) return true;
                if (this.#SUB_network.has(sym)) return false;
                return now - (this.#CACHE_quoteAt.get(sym) || 0) > QUOTE_FRESH_MS;
            });

            if (missing.length > 0) {
                await this.#fetchQuotesBatch(missing);
            }

            const data = symbols.map((symbolName) => (
                this.#CACHE_quote.get(symbolName) ?? { s: 'error', n: symbolName, v: {} }
            ));
            onDataCallback(data);
        } catch (e) {
            onErrorCallback(e);
        }
    }

    async getBars(symbolInfo, resolution, periodParams, onResult, onError) {
        const { from, to, firstDataRequest } = periodParams;

        if (from < 0 || to < 0 || from >= to) {
            onError(`Get Bars E:${from} to ${to}`);
            return;
        }

        try {
            const timeSpan = to - from;
            const paddedFrom = Math.floor(from - timeSpan * 0.5);

            const getFreqConfig = (res, startTimestamp) => {
                const upperRes = String(res).toUpperCase();
                const nowSeconds = Math.floor(Date.now() / 1000);
                const historyAgeSeconds = Math.max(0, nowSeconds - startTimestamp);
                const days = historyAgeSeconds / 86400;
                const years = days / 365;

                const yearPeriod = () => {
                    if (years > 15) return 20;
                    if (years > 10) return 15;
                    if (years > 5) return 10;
                    if (years > 3) return 5;
                    if (years > 2) return 3;
                    if (years > 1) return 2;
                    return 1;
                };

                if (['M', '1M'].includes(upperRes)) {
                    return { frequencyType: 'monthly', frequency: 1, periodType: 'year', period: yearPeriod() };
                }
                if (['W', '1W'].includes(upperRes)) {
                    return { frequencyType: 'weekly', frequency: 1, periodType: 'year', period: yearPeriod() };
                }
                if (['D', '1D'].includes(upperRes)) {
                    return { frequencyType: 'daily', frequency: 1, periodType: 'year', period: yearPeriod() };
                }

                let frequency = parseInt(upperRes, 10) || 1;
                if (![1, 5, 10, 15, 30].includes(frequency)) {
                    frequency = 1;
                }

                let period = 1;
                if (days > 5) period = 10;
                else if (days > 3) period = 5;
                else if (days > 1) period = 3;

                return { frequencyType: 'minute', frequency, periodType: 'day', period };
            };

            const { frequencyType, frequency, periodType, period } = getFreqConfig(resolution, paddedFrom);
            const symbolName = symbolInfo.ticker || symbolInfo.name;

            const queryParams = new URLSearchParams({
                symbol: symbolName,
                startDate: String(paddedFrom * 1000),
                endDate: String(to * 1000),
                periodType,
                period: String(period),
                frequencyType,
                frequency: String(frequency),
                needExtendedHoursData: symbolInfo.subsession_id !== 'regular' ? 'true' : 'false',
                needPreviousClose: 'false',
            });

            const response = await fetch(`${this.#SERVER}/marketdata/v1/pricehistory?${queryParams}`);
            if (!response.ok) {
                const errText = await response.text();
                onError(`Get Bars E: [${errText}]`);
                return;
            }

            const res = await response.json();
            if (!res || res.empty === true || !Array.isArray(res.candles) || res.candles.length === 0) {
                onResult([], { noData: true });
                return;
            }

            const upperBoundMs = firstDataRequest ? Infinity : to * 1000;
            const barMap = new Map();

            for (const bar of res.candles) {
                const timestamp = Number(bar.datetime ?? bar.time);
                if (Number.isNaN(timestamp) || timestamp > upperBoundMs) continue;

                const open = Number(bar.open);
                const high = Number(bar.high);
                const low = Number(bar.low);
                const close = Number(bar.close);
                const volume = Number(bar.volume || 0);

                if (Number.isNaN(open) || Number.isNaN(high) || Number.isNaN(low) || Number.isNaN(close)) continue;

                barMap.set(timestamp, {
                    time: timestamp,
                    open,
                    high: Math.max(high, open, close),
                    low: Math.min(low, open, close),
                    close,
                    volume,
                });
            }

            const rawBars = Array.from(barMap.values()).sort((a, b) => a.time - b.time);
            const cleanBars = [];
            let lastTime = -1;
            for (const bar of rawBars) {
                if (bar.time > lastTime) {
                    cleanBars.push(bar);
                    lastTime = bar.time;
                }
            }

            if (cleanBars.length === 0) {
                onResult([], { noData: true });
                return;
            }

            if (firstDataRequest) {
                const lastBar = cleanBars[cleanBars.length - 1];
                const cacheKey = `${symbolName}-${resolution}`;
                this.#CACHE_LastBar.set(cacheKey, lastBar);
                const knownVol = Number(this.#CACHE_quote.get(symbolName)?.v?.volume);
                if (Number.isFinite(knownVol) && knownVol > 0) {
                    this.#CACHE_BarStartVolume.set(cacheKey, { lastKnownTotalVol: knownVol });
                }
            }

            // Never report noData: true alongside non-empty bars, otherwise TradingView blocks scrolling further left.
            onResult(cleanBars, { noData: false });
        } catch (error) {
            onError(`Get Bars E:${error}`);
        }
    }

    // =========================================================================
    // Unified Reference-Counted & Batched Streamer Subscriptions
    // =========================================================================

    #SERVICE_FIELDS = {
        LEVELONE_EQUITIES: '0,1,2,3,8,10,11,12,17,18,29,31,33,34,42,43,44,45,50,51',
        LEVELONE_OPTIONS: '0,2,3,4,5,6,7,8,15,19,44,45,46',
        LEVELONE_FUTURES: '0,1,2,3,8,10,12,13,14,18,19,20,24,25,31',
        LEVELONE_FUTURES_OPTIONS: '0,1,2,3,8,10,12,13,14,17,19',
        LEVELONE_FOREX: '0,1,2,3,6,8,10,11,12,15,16,17,29',
    };

    #classifySymbol(sym) {
        const cleanSym = sym.includes(':') ? sym.split(':')[1] : sym;
        if (cleanSym.startsWith('./')) return 'LEVELONE_FUTURES_OPTIONS';
        if (cleanSym.startsWith('/')) return 'LEVELONE_FUTURES';
        if (cleanSym.includes(' ')) return 'LEVELONE_OPTIONS';
        if (cleanSym.includes('/')) return 'LEVELONE_FOREX';
        return 'LEVELONE_EQUITIES';
    }

    #addListener(guid, keys, entryFactory) {
        let trackedKeys = this.#SUB_guid.get(guid);
        if (!trackedKeys) {
            trackedKeys = new Set();
            this.#SUB_guid.set(guid, trackedKeys);
        }
        for (const key of keys) {
            if (!key) continue;
            trackedKeys.add(key);
            let subs = this.#SUB_pool.get(key);
            if (!subs) {
                subs = new Set();
                this.#SUB_pool.set(key, subs);
            }
            for (const existing of subs) {
                if (existing.guid === guid) {
                    subs.delete(existing);
                    break;
                }
            }
            subs.add(entryFactory(key));
        }
        this.#scheduleSync();
    }

    #removeListener(guid) {
        const trackedKeys = this.#SUB_guid.get(guid);
        if (!trackedKeys) return;
        this.#SUB_guid.delete(guid);

        for (const key of trackedKeys) {
            const subs = this.#SUB_pool.get(key);
            if (!subs) continue;
            for (const item of subs) {
                if (item.guid === guid) {
                    subs.delete(item);
                    break;
                }
            }
            if (subs.size === 0) {
                this.#SUB_pool.delete(key);
            }
        }
        this.#scheduleSync();
    }

    #scheduleSync() {
        if (this.#syncScheduled) return;
        this.#syncScheduled = true;
        queueMicrotask(() => {
            this.#syncScheduled = false;
            this.#syncInFlight = this.#syncInFlight.then(() => this.#flushSubscriptions()).catch(() => {});
        });
    }

    #scheduleSyncRetry() {
        if (this.#syncRetryTimer) return;
        const delay = this.#syncRetryDelay;
        this.#syncRetryDelay = Math.min(this.#syncRetryDelay * 2, 15_000);
        this.#syncRetryTimer = setTimeout(() => {
            this.#syncRetryTimer = null;
            this.#scheduleSync();
        }, delay);
    }

    #clearSyncRetry() {
        if (this.#syncRetryTimer) {
            clearTimeout(this.#syncRetryTimer);
            this.#syncRetryTimer = null;
        }
        this.#syncRetryDelay = 2_000;
    }

    async #flushSubscriptions() {
        const toAddByService = new Map();
        const toUnsubsByService = new Map();

        for (const key of this.#SUB_pool.keys()) {
            if (!this.#SUB_network.has(key)) {
                const service = this.#classifySymbol(key);
                if (!toAddByService.has(service)) toAddByService.set(service, []);
                toAddByService.get(service).push(key);
            }
        }

        for (const [key, service] of this.#SUB_network.entries()) {
            if (!this.#SUB_pool.has(key)) {
                if (!toUnsubsByService.has(service)) toUnsubsByService.set(service, []);
                toUnsubsByService.get(service).push(key);
            }
        }

        const requests = [];
        for (const [service, keys] of toAddByService) {
            requests.push({
                service,
                command: 'ADD',
                parameters: { keys: keys.join(','), fields: this.#SERVICE_FIELDS[service] },
            });
        }
        for (const [service, keys] of toUnsubsByService) {
            requests.push({
                service,
                command: 'UNSUBS',
                parameters: { keys: keys.join(','), fields: '0' },
            });
        }

        if (requests.length === 0) {
            this.#clearSyncRetry();
            return;
        }

        try {
            const body = requests.length === 1 ? requests[0] : { requests };
            const response = await fetch(`${this.#SERVER}/command`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);

            for (const [service, keys] of toAddByService) {
                for (const key of keys) {
                    if (this.#SUB_pool.has(key)) this.#SUB_network.set(key, service);
                }
            }
            for (const [, keys] of toUnsubsByService) {
                for (const key of keys) {
                    if (!this.#SUB_pool.has(key)) this.#SUB_network.delete(key);
                }
            }
            this.#clearSyncRetry();
            window.dispatchEvent(new CustomEvent('subscriptions-changed'));
        } catch (err) {
            console.error('subscription sync error:', err?.message || err);
            this.#scheduleSyncRetry();
        }
    }

    subscribeQuotes(symbols, fastSymbols, onRealtimeCallback, listenerGUID) {
        const allSymbols = [...new Set([...(symbols || []), ...(fastSymbols || [])])];
        if (allSymbols.length === 0) return;
        this.#addListener(listenerGUID, allSymbols, () => ({ guid: listenerGUID, callback: onRealtimeCallback }));
    }

    unsubscribeQuotes(listenerGUID) {
        this.#removeListener(listenerGUID);
    }

    subscribeBars(symbolInfo, resolution, onTick, listenerGUID) {
        const key = symbolInfo.ticker || symbolInfo.name;
        const sessionId = symbolInfo.subsession_id || (listenerGUID.includes('regular') ? 'regular' : 'extended');
        // Ensures the chart's own symbol is always subscribed on the streamer, even when Watchlist is hidden or closed.
        this.#addListener(listenerGUID, [key], () => ({
            guid: listenerGUID,
            callback: onTick,
            bar: { resolution, sessionId },
        }));
    }

    unsubscribeBars(listenerGUID) {
        this.#removeListener(listenerGUID);
    }

    /** Re-sends every active subscription in a single batched POST when the stream reconnects. */
    resubscribeAll() {
        this.#clearSyncRetry();
        this.#syncInFlight = this.#syncInFlight
            .then(async () => {
                this.#SUB_network.clear();
                await this.#flushSubscriptions();
            })
            .catch(() => {});
        return this.#syncInFlight;
    }

    // Reloads orders and positions, e.g. after the app returns from the background.
    refreshAccount() {
        if (!this.#HOST || this.#status !== 1) return;
        this.#HOST.ordersFullUpdate();
        this.#HOST.positionsFullUpdate();
    }

    // =========================================================================
    // Broker
    // =========================================================================

    connectionStatus() {
        return this.#status;
    }

    currentAccount() {
        return this.#account;
    }

    setCurrentAccount(id) {
        this.#account = id;
        this.refreshAccount();
    }

    async accountsMetainfo() {
        await this.#ensureBrokerReady();
        return this.#accounts;
    }

    async chartContextMenuActions(context) {
        const defaultActions = await this.#HOST.defaultContextMenuActions(context);
        const refreshIcon = '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28"><g fill="none" fill-rule="evenodd" stroke="currentColor"><path d="M6.5 15A8.5 8.5 0 1 0 15 6.5H8.5"></path><path d="M12 10L8.5 6.5 12 3"></path></g></svg>';
        return [
            ...defaultActions,
            {
                text: t('刷新持仓', 'Refresh Positions'),
                action: () => this.#HOST.positionsFullUpdate(),
                icon: refreshIcon,
            },
            {
                text: t('刷新订单', 'Refresh Orders'),
                action: () => this.#HOST.ordersFullUpdate(),
                icon: refreshIcon,
            },
        ];
    }

    async isTradable(symbol) {
        const isEquity = /^[A-Za-z]+$/.test(symbol);
        const isOption = symbol.includes(' ');
        const tradable = isEquity || isOption;
        return {
            tradable,
            ...(!tradable && {
                reason: t('仅支持美股正股与期权交易。', 'Trading is supported for stocks and options only.'),
            }),
        };
    }

    async symbolInfo(symbol) {
        const hasSpace = symbol.includes(' ');
        return {
            qty: { min: 1, max: 9999999, step: 1 },
            pipValue: hasSpace ? 1 : 0.01,
            pipSize: hasSpace ? 1 : 0.01,
            minTick: 0.01,
            currency: 'USD',
        };
    }

    async executions(symbol) {
        await this.#ensureBrokerReady();
        if (!this.#account) return [];
        const cleanSymbol = (symbol || '').toUpperCase().trim();
        if (!/^[A-Z]+$/.test(cleanSymbol)) return [];

        const now = new Date();
        const oneYearAgo = new Date(now);
        oneYearAgo.setFullYear(now.getFullYear() - 1);

        const url = `${this.#SERVER}/trader/v1/accounts/${this.#account}/transactions?startDate=${oneYearAgo.toISOString()}&endDate=${now.toISOString()}&symbol=${encodeURIComponent(symbol)}&types=TRADE`;
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Get executions E: ${response.status}`);

        const data = await response.json();
        if (!Array.isArray(data)) return [];

        return data.map((i) => {
            const tradeItem = i.transferItems?.find((item) => !item.feeType) || {};
            const instrument = tradeItem.instrument || {};
            const commissionItem = i.transferItems?.find((item) => item.feeType === 'COMMISSION') || {};
            const otherFees = i.transferItems?.filter((item) => item.feeType && item.feeType !== 'COMMISSION') || [];
            const totalFee = otherFees.reduce((sum, item) => sum + (item.amount || 0), 0);

            return {
                id: String(i.activityId),
                symbol: instrument.symbol || '',
                price: tradeItem.price || 0,
                qty: Math.abs(tradeItem.amount || 0),
                side: tradeItem.amount > 0 ? 1 : -1,
                time: new Date(i.time).getTime(),
                commission: commissionItem.amount || 0,
                fee: totalFee,
                netAmount: i.netAmount || 0,
            };
        });
    }

    async orders() {
        await this.#ensureBrokerReady();
        if (!this.#account) return [];

        const now = new Date();
        // 7-day lookback keeps active GTC orders visible across sessions instead of vanishing after 12 hours.
        const lookback = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

        const url = `${this.#SERVER}/trader/v1/accounts/${this.#account}/orders?fromEnteredTime=${lookback.toISOString()}&toEnteredTime=${now.toISOString()}`;
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Get orders E: ${response.status}`);

        const data = await response.json();
        if (!Array.isArray(data)) return [];

        const result = [];

        const mapOrderStatus = (statusStr) => {
            if (!statusStr) return 4;
            const s = statusStr.toUpperCase();
            if (s === 'CANCELED' || s === 'EXPIRED' || s === 'REPLACED') return 1;
            if (s === 'FILLED') return 2;
            if (s.includes('AWAITING_PARENT_ORDER')) return 3;
            if (s === 'REJECTED') return 5;
            if (s === 'WORKING' || s === 'QUEUED' || s === 'ACCEPTED' || s === 'PENDING_ACTIVATION') return 6;
            return 4;
        };

        const mapOrderType = (typeStr) => {
            if (!typeStr) return 1;
            const tp = typeStr.toUpperCase();
            if (tp === 'LIMIT') return 1;
            if (tp === 'MARKET') return 2;
            if (tp === 'STOP') return 3;
            if (tp === 'STOP_LIMIT') return 4;
            return 1;
        };

        const averageFillPrice = (node) => {
            if (Number.isFinite(Number(node.averagePrice)) && Number(node.averagePrice) > 0) {
                return Number(node.averagePrice);
            }
            let qty = 0;
            let notional = 0;
            for (const act of node.orderActivityCollection || []) {
                for (const leg of act.executionLegs || []) {
                    const p = Number(leg.price);
                    const q = Number(leg.quantity);
                    if (Number.isFinite(p) && Number.isFinite(q) && q > 0) {
                        qty += q;
                        notional += p * q;
                    }
                }
            }
            return qty > 0 ? Number((notional / qty).toFixed(4)) : undefined;
        };

        const parseNode = (node, currentParentId = null, currentParentType = 1) => {
            if (!node) return;

            const strategyType = (node.orderStrategyType || '').toUpperCase();
            if (!['SINGLE', 'OCO'].includes(strategyType)) return;
            const legs = node.orderLegCollection || [];
            const leg = legs[0] || {};
            const instrument = leg.instrument || {};
            const symbol = instrument.symbol || '';

            if (strategyType === 'OCO' && legs.length === 0) {
                if (Array.isArray(node.childOrderStrategies)) {
                    for (const child of node.childOrderStrategies) {
                        const childLeg = child.orderLegCollection?.[0] || {};
                        const childSymbol = childLeg.instrument?.symbol || symbol;
                        const nextParentId = currentParentId !== null ? currentParentId : childSymbol;
                        const nextParentType = currentParentId !== null ? currentParentType : 2;
                        parseNode(child, nextParentId, nextParentType);
                    }
                }
                return;
            }

            const orderId = node.orderId ? String(node.orderId) : '';
            const instruction = (leg.instruction || 'BUY').toUpperCase();
            const isBuy = instruction === 'BUY' || instruction.includes('BUY');

            let updateTime = Date.now();
            if (node.enteredTime) {
                const standardizedTime = node.enteredTime.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
                const parsedDate = new Date(standardizedTime);
                if (!Number.isNaN(parsedDate.getTime())) {
                    updateTime = parsedDate.getTime();
                }
            }

            const tvOrder = {
                id: orderId,
                symbol,
                type: mapOrderType(node.orderType),
                side: isBuy ? 1 : -1,
                qty: Number(node.quantity || leg.quantity || 1),
                status: mapOrderStatus(node.status),
                filledQty: Number(node.filledQuantity || 0),
                avgPrice: averageFillPrice(node),
                updateTime,
                limitPrice: node.price !== undefined ? Number(node.price) : undefined,
                stopPrice: node.stopPrice !== undefined ? Number(node.stopPrice) : undefined,
                message: node.statusDescription ? { type: 'Information', text: node.statusDescription } : undefined,
                parentId: currentParentId !== null && currentParentId !== undefined ? String(currentParentId) : undefined,
                parentType: currentParentId !== null && currentParentId !== undefined ? currentParentType : undefined,
            };

            result.push(tvOrder);

            if (Array.isArray(node.childOrderStrategies)) {
                const nextParentId = orderId || currentParentId;
                const nextParentType = orderId ? 1 : currentParentType;
                for (const child of node.childOrderStrategies) parseNode(child, nextParentId, nextParentType);
            }
        };

        for (const rootNode of data) parseNode(rootNode, null, 1);

        this.#CACHE_orders = result;
        return result;
    }

    async positions() {
        await this.#ensureBrokerReady();
        if (!this.#account) return [];

        const response = await fetch(`${this.#SERVER}/trader/v1/accounts/${this.#account}?fields=positions`);
        if (!response.ok) throw new Error(`Get positions E: ${response.status}`);

        const data = await response.json();
        const securitiesAccount = data.securitiesAccount || data;

        const currentBalances = securitiesAccount?.currentBalances || null;
        if (currentBalances) {
            this.#liquidationValue?.setValue(currentBalances.liquidationValue ?? 0);
            this.#buyingPower?.setValue(currentBalances.buyingPower ?? 0);
            this.#cashBalance?.setValue(currentBalances.cashBalance ?? 0);
        }

        const list = securitiesAccount.positions || data.positions;
        if (!Array.isArray(list)) {
            this.#removeListener(POSITION_SUB_GUID);
            this.#CACHE_positions = [];
            return [];
        }

        const result = list.map((i) => {
            const instrument = i.instrument || {};
            const symbol = instrument.uniformSymbol || instrument.symbol || '';
            const multiplier = /\s/.test(symbol) ? 100 : 1;

            const longQty = Number(i.longQuantity || 0);
            const shortQty = Number(i.shortQuantity || 0);

            let qty = 0;
            let side = 1;
            let avgPrice = Number(i.averagePrice || 0);

            if (longQty > 0) {
                qty = longQty;
                side = 1;
                avgPrice = Number(i.averageLongPrice || i.taxLotAverageLongPrice || i.averagePrice || 0);
            } else if (shortQty > 0) {
                qty = shortQty;
                side = -1;
                avgPrice = Number(i.averageShortPrice || i.averagePrice || 0);
            }

            const marketValue = Number(i.marketValue ?? (qty * avgPrice * side * multiplier));
            const openPl = i.longOpenProfitLoss ?? i.shortOpenProfitLoss ?? (marketValue - qty * avgPrice * side * multiplier);

            return {
                id: symbol,
                symbol,
                qty,
                side,
                avgPrice,
                marketValue: Number(marketValue.toFixed(2)),
                pl: Number(Number(openPl || 0).toFixed(2)),
                currency: 'USD',
            };
        }).filter((p) => p.qty > 0);

        this.#CACHE_positions = result;

        // Subscribe all held position symbols so P&L and market value update live without opening each symbol.
        this.#removeListener(POSITION_SUB_GUID);
        const heldSymbols = result.map((p) => p.symbol).filter(Boolean);
        if (heldSymbols.length > 0) {
            this.#addListener(POSITION_SUB_GUID, heldSymbols, () => ({ guid: POSITION_SUB_GUID, callback: null }));
        }

        return result;
    }

    async editPositionBrackets(positionId, brackets) {
        await this.#ensureBrokerReady();
        const positionsList = Array.isArray(this.#CACHE_positions) ? this.#CACHE_positions : [];
        const p = positionsList.find((item) => item.id === positionId || item.symbol === positionId) ?? { symbol: positionId, qty: 1, side: 1 };
        const symbol = p.symbol || positionId;
        const qty = Number(p.qty ?? 1);

        const isLong = [1, 'BUY', 'long'].includes(p.side);
        const isOption = /\s/.test(symbol);
        const assetType = isOption ? 'OPTION' : 'EQUITY';
        const instruction = isOption ? (isLong ? 'SELL_TO_CLOSE' : 'BUY_TO_CLOSE') : (isLong ? 'SELL' : 'BUY');

        const tpPrice = brackets.takeProfit !== undefined ? Number(brackets.takeProfit).toFixed(2) : undefined;
        const slPrice = brackets.stopLoss !== undefined ? Number(brackets.stopLoss).toFixed(2) : undefined;
        p.takeProfit = tpPrice !== undefined ? Number(tpPrice) : undefined;
        p.stopLoss = slPrice !== undefined ? Number(slPrice) : undefined;

        const ordersList = Array.isArray(this.#CACHE_orders) ? this.#CACHE_orders : [];
        const existingOrders = ordersList.filter((order) => {
            const isMatch = order.parentId === positionId
                || order.symbol === symbol
                || order.orderLegCollection?.some((leg) => leg.instrument?.symbol === symbol);
            return isMatch && Number(order.status) === 6;
        });

        const tpOrder = existingOrders.find((order) => Number(order.type) === 1 || order.orderType === 'LIMIT' || order.type === 'LIMIT');
        const slOrder = existingOrders.find((order) => Number(order.type) === 3 || order.orderType === 'STOP' || order.type === 'STOP');

        if (tpPrice !== undefined && tpOrder) {
            const currentTpPrice = Number(tpOrder.price ?? tpOrder.limitPrice ?? 0);
            if (Math.abs(currentTpPrice - Number(tpPrice)) > 0.001) {
                tpOrder.price = Number(tpPrice);
                if (tpOrder.limitPrice !== undefined) tpOrder.limitPrice = Number(tpPrice);
                await this.modifyOrder(tpOrder);
            }
        }

        if (slPrice !== undefined && slOrder) {
            const currentSlPrice = Number(slOrder.stopPrice ?? slOrder.price ?? 0);
            if (Math.abs(currentSlPrice - Number(slPrice)) > 0.001) {
                slOrder.stopPrice = Number(slPrice);
                if (slOrder.price !== undefined && slOrder.stopPrice === undefined) slOrder.price = Number(slPrice);
                await this.modifyOrder(slOrder);
            }
        }

        if (existingOrders.length === 0 && (tpPrice !== undefined || slPrice !== undefined)) {
            const childStrategies = [];

            if (tpPrice !== undefined) {
                childStrategies.push({
                    orderType: 'LIMIT', session: 'SEAMLESS', duration: 'GOOD_TILL_CANCEL',
                    price: tpPrice,
                    orderStrategyType: 'SINGLE',
                    orderLegCollection: [{ instruction, quantity: qty, instrument: { symbol, assetType } }],
                });
            }

            if (slPrice !== undefined) {
                childStrategies.push({
                    orderType: 'STOP', session: 'NORMAL', duration: 'GOOD_TILL_CANCEL',
                    stopPrice: slPrice,
                    orderStrategyType: 'SINGLE',
                    orderLegCollection: [{ instruction, quantity: qty, instrument: { symbol, assetType } }],
                });
            }

            if (childStrategies.length > 0) {
                const schwabPayload = childStrategies.length > 1
                    ? { orderStrategyType: 'OCO', childOrderStrategies: childStrategies }
                    : childStrategies[0];

                const response = await fetch(`${this.#SERVER}/trader/v1/accounts/${this.#account}/orders`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify(schwabPayload),
                });

                if (!response.ok) {
                    const errorText = await response.text();
                    throw new Error(`editPositionBrackets E: (${response.status}): ${errorText}`);
                }
            }

            setTimeout(() => this.#HOST?.ordersFullUpdate(), 500);
        }

        this.#HOST?.positionUpdate(p);
    }

    async placeOrder(order) {
        await this.#ensureBrokerReady();
        if (order.isClose) {
            const positionsList = Array.isArray(this.#CACHE_positions) ? this.#CACHE_positions : [];
            const p = positionsList.find((item) => item.id === order.symbol) ?? { id: order.symbol, symbol: order.symbol, qty: 1, side: 1 };
            p.updateTime = Date.now();
            p.qty = 0;
            this.#HOST?.positionUpdate(p);
        }

        const schwabPayload = order_build(order);
        const response = await fetch(`${this.#SERVER}/trader/v1/accounts/${this.#account}/orders`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(schwabPayload),
        });

        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`place Order E: (${response.status}): ${errorText}`);
        }
        const location = response.headers.get('Location');
        if (location) {
            const parts = location.split('/').filter(Boolean);
            const orderId = parts[parts.length - 1];
            if (orderId) {
                order.id = String(orderId);
                order.status = 4;
                order.updateTime = Date.now();
                (this.#CACHE_orders ??= []).push(order);
                this.#HOST?.orderUpdate(order);
                return orderId;
            }
        }
    }

    async modifyOrder(order) {
        await this.#ensureBrokerReady();
        const oldOrderId = String(order.id);
        const schwabPayload = order_build(order);

        const response = await fetch(`${this.#SERVER}/trader/v1/accounts/${this.#account}/orders/${order.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(schwabPayload),
        });

        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`modify Order E: (${response.status}): ${errorText}`);
        }

        const location = response.headers.get('Location');
        if (location) {
            const parts = location.split('/').filter(Boolean);
            const newOrderId = parts[parts.length - 1];
            if (newOrderId) {
                this.#CACHE_orders ??= [];
                const oldOrderIndex = this.#CACHE_orders.findIndex((o) => o.id === oldOrderId);
                if (oldOrderIndex !== -1) {
                    const oldOrder = this.#CACHE_orders[oldOrderIndex];
                    oldOrder.status = 1;
                    this.#HOST?.orderUpdate(oldOrder);
                }

                const newOrder = { ...order, id: String(newOrderId), status: 4, updateTime: Date.now() };
                this.#CACHE_orders.push(newOrder);
                this.#HOST?.orderUpdate(newOrder);
            }
        }
    }

    async cancelOrder(orderId) {
        await this.#ensureBrokerReady();
        const response = await fetch(`${this.#SERVER}/trader/v1/accounts/${this.#account}/orders/${orderId}`, { method: 'DELETE' });
        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`cancel Order E: (${response.status}): ${errorText}`);
        }

        const order = (this.#CACHE_orders ?? []).find((o) => o.id === String(orderId));
        if (order) {
            order.status = 1;
            this.#HOST?.orderUpdate(order);
        }
    }

    accountManagerInfo() {
        return {
            accountTitle: 'Schwab',
            summary: [
                { text: t('总资产', 'Equity'), wValue: this.#liquidationValue, formatter: 'fixed', isDefault: true },
                { text: t('购买力', 'Buying Power'), wValue: this.#buyingPower, formatter: 'fixed', isDefault: true },
                { text: t('现金', 'Cash'), wValue: this.#cashBalance, formatter: 'fixed', isDefault: true },
            ],
            orderColumns: [
                { label: t('代码', 'Symbol'), formatter: 'symbol', id: 'symbol', dataFields: ['symbol'] },
                { label: t('状态', 'Status'), id: 'status', dataFields: ['status'], formatter: 'status' },
                { label: t('方向', 'Side'), id: 'side', dataFields: ['side'], formatter: 'side' },
                { label: t('数量', 'Qty'), alignment: 'right', id: 'qty', dataFields: ['qty'], formatter: 'formatQuantity' },
                { label: t('已成交', 'Filled'), alignment: 'right', id: 'filledQty', dataFields: ['filledQty'], formatter: 'formatQuantity' },
                { label: t('类型', 'Type'), id: 'type', dataFields: ['type', 'parentId'], formatter: 'type' },
                { label: t('限价', 'Limit Price'), alignment: 'right', id: 'limitPrice', dataFields: ['limitPrice'], formatter: 'formatPrice' },
                { label: t('止损价', 'Stop Price'), alignment: 'right', id: 'stopPrice', dataFields: ['stopPrice'], formatter: 'formatPrice' },
                { label: t('成交均价', 'Avg Fill'), alignment: 'right', id: 'avgPrice', dataFields: ['avgPrice'], formatter: 'formatPrice' },
                { label: t('订单号', 'Order ID'), id: 'id', dataFields: ['id'] },
            ],
            positionColumns: [
                { label: t('代码', 'Symbol'), formatter: 'symbol', id: 'symbol', dataFields: ['symbol'] },
                { label: t('方向', 'Side'), id: 'side', dataFields: ['side'], formatter: 'side' },
                { label: t('数量', 'Qty'), alignment: 'right', id: 'qty', dataFields: ['qty'], formatter: 'formatQuantity' },
                { label: t('持仓均价', 'Avg Price'), alignment: 'right', id: 'avgPrice', dataFields: ['avgPrice'], formatter: 'formatPrice' },
                { label: t('市值', 'Market Value'), alignment: 'right', id: 'marketValue', dataFields: ['marketValue', 'currency'], formatter: 'fixedInCurrency' },
                { label: t('浮动盈亏', 'P&L'), alignment: 'right', id: 'pl', dataFields: ['pl', 'currency'], formatter: 'profitInInstrumentCurrency' },
            ],
            pages: [],
        };
    }
}

function order_build(o) {
    const symbol = o.symbol;
    const qty = Number(o.qty ?? o.quantity ?? 1);
    const isBuy = Number(o.side) === 1;
    const isOption = /\s/.test(symbol);
    const assetType = isOption ? 'OPTION' : 'EQUITY';
    const session = isOption ? 'NORMAL' : (Number(o.type) === 1 ? 'SEAMLESS' : 'NORMAL');
    const instruction = isOption
        ? (isBuy ? 'BUY_TO_OPEN' : 'SELL_TO_CLOSE')
        : (isBuy ? 'BUY' : 'SELL');

    const typeMap = { 1: 'LIMIT', 2: 'MARKET', 3: 'STOP', 4: 'STOP_LIMIT' };
    const orderType = typeMap[o.type] ?? 'LIMIT';

    const orderPayload = {
        orderStrategyType: 'SINGLE',
        duration: 'DAY',
        session,
        orderType,
        orderLegCollection: [{
            instruction,
            quantity: qty,
            instrument: { symbol, assetType },
        }],
    };

    const typeNum = Number(o.type);
    const price = o.limitPrice ?? o.price;

    if (typeNum === 1 && price !== undefined) {
        orderPayload.price = Number(price).toFixed(2);
    } else if (typeNum === 3 && o.stopPrice !== undefined) {
        orderPayload.stopPrice = Number(o.stopPrice).toFixed(2);
    } else if (typeNum === 4) {
        if (o.stopPrice !== undefined) orderPayload.stopPrice = Number(o.stopPrice).toFixed(2);
        if (price !== undefined) orderPayload.price = Number(price).toFixed(2);
    }

    return orderPayload;
}

function findFirstKey(obj, targetKey) {
    if (obj === null || typeof obj !== 'object') return undefined;
    for (const key of Object.keys(obj)) {
        if (key === targetKey) return obj[key];
        if (typeof obj[key] === 'object' && obj[key] !== null) {
            const result = findFirstKey(obj[key], targetKey);
            if (result !== undefined) return result;
        }
    }
    return undefined;
}
