// Page logic for the terminal. Derived from Frontend/index.html of
// https://github.com/invmy/Schwab-trading-terminal (GPL-3.0); everything is same-origin here.
import { TradingAdapter } from './Adapter.js';

const zh = (localStorage.getItem('lang') || navigator.language || '').toLowerCase().startsWith('zh');
const t = (cn, en) => (zh ? cn : en);
const $ = (id) => document.getElementById(id);

const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isPhone = window.matchMedia('(max-width: 767px)').matches;

const STREAM_STALE_MS = 60_000;
const EXPIRY_WARNING_MS = 24 * 60 * 60 * 1000;

let adapter = null;
let status = null;

// ---- Theme ------------------------------------------------------------------------------

function currentTheme() {
    return localStorage.getItem('theme') === 'light' ? 'light' : 'dark';
}

// The chart's own toolbar colour in each theme. The page uses it everywhere the chart does not
// reach (see --chrome in app.css), so the edges of the screen match the chart.
const CHROME = { dark: '#0f0f0f', light: '#ffffff' };

function applyTheme(theme) {
    localStorage.setItem('theme', theme);
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]').content = CHROME[theme];
}

applyTheme(currentTheme());

// ---- Gateway status -----------------------------------------------------------------------

async function loadStatus() {
    const res = await fetch('/api/status', { cache: 'no-store' });
    if (res.status === 401) {
        location.href = '/auth/login';
        return new Promise(() => { });
    }
    if (!res.ok) throw new Error(`status ${res.status}`);
    status = await res.json();
    return status;
}

function showGate(title, text, action) {
    $('tv_chart_container').hidden = true;
    $('gate-title').textContent = title;
    $('gate-text').textContent = text;
    const link = $('gate-action');
    link.hidden = !action;
    if (action) {
        link.textContent = action.label;
        link.href = action.href;
    }
    $('gate').hidden = false;
}

// ---- Diagnostics --------------------------------------------------------------------------

// Phones and tablets have no console. These few lines say which browser is running and whether
// the chart library's files got through, short enough to read back or copy.
const diagnostics = { library: '', errors: [] };
let chartIsReady = false;

function noteError(text) {
    if (diagnostics.errors.length < 3) diagnostics.errors.push(String(text).slice(0, 120));
}

window.addEventListener('error', (e) => noteError(e.message || 'script error'));
window.addEventListener('unhandledrejection', (e) => noteError(e.reason?.message || e.reason || 'rejected promise'));

function engineName() {
    const ua = navigator.userAgent;
    const ios = /(?:iPhone|iPad|CPU) OS (\d+[_\d]*)/.exec(ua)?.[1]?.replace(/_/g, '.');
    const safari = /Version\/([\d.]+).*Safari/.exec(ua)?.[1];
    const chrome = /(?:Chrome|CriOS)\/([\d.]+)/.exec(ua)?.[1];
    const parts = [];
    if (ios) parts.push(`iOS ${ios}`);
    else if (isIOS) parts.push('iPadOS');
    if (chrome) parts.push(`Chrome ${chrome.split('.')[0]}`);
    else if (safari) parts.push(`Safari ${safari}`);
    return parts.join(' ') || ua.slice(0, 60);
}

function chartFrame() {
    return document.querySelector('#tv_chart_container iframe');
}

// Top / right / bottom / left space the system keeps for the status bar, the home indicator and
// the notch, in CSS pixels. Non-zero only in a home-screen app or on a notched phone.
function safeAreaInsets() {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;'
        + 'padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
    document.body.append(probe);
    const style = getComputedStyle(probe);
    const insets = [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft].map((v) => Math.round(parseFloat(v) || 0));
    probe.remove();
    return insets.join('/');
}

function diagnosticsText() {
    const frame = chartFrame();
    let frameState = 'none';
    if (frame) {
        try {
            const doc = frame.contentDocument;
            const kind = frame.getAttribute('src')?.startsWith('blob:') ? 'blob' : 'same-origin';
            frameState = `${kind}, ${doc?.scripts.length ?? '?'} scripts, ${doc?.body?.childElementCount ?? '?'} nodes`;
        } catch (err) {
            frameState = `blocked (${err.name})`;
        }
    }
    const lines = [
        `${engineName()} | ${standalone ? 'home screen' : 'browser tab'}`,
        `window ${innerWidth}x${innerHeight} | screen ${screen.width}x${screen.height} | insets ${safeAreaInsets()}`,
        `chart: ${chartIsReady ? 'ready' : window.tv ? 'loading' : 'not started'} | stream: ${$('conn').dataset.state}`,
        `frame: ${frameState}`,
    ];
    if (diagnostics.library) lines.push(`library: ${diagnostics.library}`);
    if (diagnostics.errors.length) lines.push(`errors: ${diagnostics.errors.join(' | ')}`);
    return lines.join('\n');
}

// Re-requests, from inside the chart frame, the first script that frame asked for. This is the
// request that matters: a frame whose requests do not carry the sign-in gets 401 here even
// while this page itself is signed in. Returns the HTTP status, or 0 for a network failure.
async function probeLibrary() {
    let from = window;
    let url = '/charting_library/charting_library.esm.js';
    try {
        const frame = chartFrame();
        const script = frame?.contentDocument?.querySelector('script[src]');
        if (script && typeof frame.contentWindow.fetch === 'function') {
            from = frame.contentWindow;
            url = script.src;
        }
    } catch {
        // The frame is not readable from here; ask from this page instead.
    }
    const name = new URL(url, location.href).pathname.split('/').pop().slice(0, 28);
    try {
        const res = await from.fetch(url, { method: 'HEAD', cache: 'no-store' });
        diagnostics.library = `${name} ${res.status}${from === window ? ' (asked from the page)' : ''}`;
        return res.status;
    } catch (err) {
        diagnostics.library = `${name} ${err.name}`;
        return 0;
    }
}

const CHART_SLOW_MS = 20_000;
let chartWatchdog = null;

// If the chart is still not up after a while, say so instead of leaving a blank screen.
function watchChartLoad() {
    clearTimeout(chartWatchdog);
    chartWatchdog = setTimeout(async () => {
        if (chartIsReady) return;
        const libraryStatus = await probeLibrary();
        if (chartIsReady) return;
        $('slow-title').textContent = t('图表还没有加载出来', 'The chart has not loaded yet');
        $('slow-text').textContent =
            libraryStatus === 401 ? t('图表库的请求没有带上登录状态。请退出后重新登录再试。', 'The chart library\'s requests are not signed in. Sign out, sign in again and retry.')
            : libraryStatus === 404 ? t('没有找到图表库文件，请检查部署里的 TV_LIBRARY_ORIGIN 设置。', 'The chart library files were not found. Check TV_LIBRARY_ORIGIN in the deployment.')
            : libraryStatus === 0 ? t('连不上服务器，请检查网络后重新加载。', 'The server cannot be reached. Check the connection and reload.')
            : t('网络较慢时可以再等一会儿，也可以重新加载。', 'On a slow connection it may just need longer. You can also reload.');
        $('slow-retry').textContent = t('重新加载', 'Reload');
        $('slow-menu').textContent = t('设置', 'Settings');
        $('slow-diag').textContent = diagnosticsText();
        $('slow').hidden = false;
    }, CHART_SLOW_MS);
}

function chartLoaded() {
    chartIsReady = true;
    clearTimeout(chartWatchdog);
    $('slow').hidden = true;
    delete $('tv_chart_container').dataset.note;
}

function describeRemaining(ms) {
    if (ms <= 0) return t('已过期', 'Expired');
    const hours = Math.floor(ms / 3_600_000);
    const days = Math.floor(hours / 24);
    if (days >= 1) return t(`剩余 ${days} 天 ${hours % 24} 小时`, `${days} d ${hours % 24} h left`);
    if (hours >= 1) return t(`剩余 ${hours} 小时`, `${hours} h left`);
    return t('不足 1 小时', 'Less than 1 h left');
}

function authRemaining() {
    const expires = status?.schwab?.refreshExpiresAt;
    return expires ? new Date(expires).getTime() - Date.now() : 0;
}

// ---- Stream to the gateway ----------------------------------------------------------------

let source = null;
let streamOpens = 0;
let lastStreamEvent = 0;

const CONNECTION_TEXT = {
    connecting: () => t('正在连接 Schwab…', 'Connecting to Schwab…'),
    live: () => t('实时行情已连接', 'Live data connected'),
    offline: () => t('连接中断，正在重连…', 'Connection lost, retrying…'),
};

function setConnection(state) {
    $('conn').dataset.state = state;
    $('conn-text').textContent = CONNECTION_TEXT[state]();
}

function openStream() {
    source?.close();
    lastStreamEvent = Date.now();
    source = new EventSource('/stream');
    source.onopen = () => {
        // After the first connection, every reopen means the gateway may have lost our subscriptions.
        if (streamOpens++ > 0) adapter?.resubscribeAll();
    };
    source.onmessage = (e) => {
        lastStreamEvent = Date.now();
        let data;
        try {
            data = JSON.parse(e.data);
        } catch {
            return;
        }
        if (data.status === 'schwab_auth_required') {
            showGate(
                t('需要重新登录 Schwab', 'Schwab sign-in required'),
                t('Schwab 的授权已失效（每 7 天需要重新登录一次）。', 'The Schwab authorization is no longer valid. It has to be renewed every 7 days.'),
                { label: t('登录 Schwab', 'Sign in to Schwab'), href: '/oauth/login' },
            );
            return;
        }
        if (data.status === 'schwab_ws_connected_and_logged_in') setConnection('live');
        else if (data.status === 'schwab_ws_disconnected') setConnection('offline');
        window.dispatchEvent(new CustomEvent('sse-message', { detail: data }));
    };
    source.onerror = () => {
        setConnection('offline');
        // The browser retries on its own unless the server answered with an error such as 401.
        if (source.readyState === EventSource.CLOSED) loadStatus().catch(() => { });
    };
}

function reviveStream() {
    const stale = Date.now() - lastStreamEvent > STREAM_STALE_MS;
    if (!source || source.readyState === EventSource.CLOSED || stale) openStream();
}

// iOS suspends a home-screen app in the background; reconnect and reload the account on return.
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !adapter) return;
    reviveStream();
    adapter.refreshAccount();
    loadStatus().then(() => $('menu').open && renderMenu()).catch(() => { });
});
window.addEventListener('pageshow', (e) => {
    if (e.persisted && adapter) reviveStream();
});
setInterval(() => {
    if (adapter && document.visibilityState === 'visible') reviveStream();
}, 15_000);

// ---- Push notifications -------------------------------------------------------------------

const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('service worker:', err));
}

function keyBytes(base64url) {
    const base64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
    return Uint8Array.from(atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4)), (c) => c.charCodeAt(0));
}

function sameKey(buffer, bytes) {
    if (!buffer) return false;
    const current = new Uint8Array(buffer);
    return current.length === bytes.length && current.every((b, i) => b === bytes[i]);
}

// The push service is only asked once notifications have been allowed. Before that there is
// nothing to find, and some WebKit builds fail badly on the lookup itself.
async function currentSubscription() {
    if (!pushSupported || Notification.permission !== 'granted') return null;
    const registration = await navigator.serviceWorker.getRegistration();
    return registration ? registration.pushManager.getSubscription() : null;
}

async function post(path, body) {
    const res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
}

async function enablePush() {
    // Must be the first thing that happens after the tap, or iOS refuses to show the prompt.
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
        throw new Error(t('通知权限被拒绝，请到系统设置里为本应用开启通知。', 'Notifications are blocked. Allow them for this app in system settings.'));
    }
    const registration = await navigator.serviceWorker.ready;
    const { publicKey } = await (await fetch('/api/push/config', { cache: 'no-store' })).json();
    const serverKey = keyBytes(publicKey);
    let subscription = await registration.pushManager.getSubscription();
    if (subscription && !sameKey(subscription.options.applicationServerKey, serverKey)) {
        await subscription.unsubscribe();
        subscription = null;
    }
    subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: serverKey });
    await post('/api/push/subscribe', { ...subscription.toJSON(), lang: zh ? 'zh' : 'en' });
    await post('/api/push/test');
}

async function disablePush() {
    const subscription = await currentSubscription();
    if (!subscription) return;
    await post('/api/push/unsubscribe', { endpoint: subscription.endpoint });
    await subscription.unsubscribe();
}

// ---- Menu ---------------------------------------------------------------------------------

function renderMenuStatus() {
    $('menu-title').textContent = t('设置', 'Settings');
    $('menu-close').setAttribute('aria-label', t('关闭', 'Close'));

    const remaining = authRemaining();
    $('auth-label').textContent = t('Schwab 授权', 'Schwab authorization');
    $('auth-value').textContent = describeRemaining(remaining);
    $('auth-value').classList.toggle('warn', remaining < EXPIRY_WARNING_MS);
    $('auth-renew').textContent = t('重新登录', 'Renew');

    $('mode-label').textContent = t('交易模式', 'Trading');
    $('mode-value').textContent = status?.onlyRead
        ? t('只读（下单已禁用）', 'Read-only (orders disabled)')
        : t('可下单', 'Orders enabled');

    $('diag-title').textContent = t('诊断信息', 'Diagnostics');
    $('diag-text').textContent = diagnosticsText();
}

let pushRowRender = 0;

// Fills in the notification row. Runs to completion without waiting unless notifications are
// already allowed, and whatever the push service does, the rest of the panel is unaffected.
async function renderPushRow() {
    const render = ++pushRowRender;
    $('push-label').textContent = t('成交通知', 'Fill notifications');
    const toggle = $('push-toggle');
    const hint = $('push-hint');
    const test = $('push-test');
    test.textContent = t('发送测试通知', 'Send a test notification');

    if (!pushSupported) {
        $('push-value').textContent = t('此处不可用', 'Not available here');
        toggle.hidden = true;
        test.hidden = true;
        hint.hidden = false;
        hint.textContent = isIOS && !standalone
            ? t('在 Safari 里点“分享 → 添加到主屏幕”，再从主屏幕打开本应用即可开启（需要 iOS 16.4 或更高版本）。',
                'In Safari tap Share → Add to Home Screen, then open the app from the Home Screen (iOS 16.4 or later).')
            : t('这个浏览器不支持推送通知。', 'This browser does not support push notifications.');
        return;
    }

    let subscribed = false;
    if (Notification.permission === 'granted') {
        try {
            subscribed = Boolean(await currentSubscription());
        } catch (err) {
            console.warn('push state:', err);
        }
        if (render !== pushRowRender) return; // a newer render has taken over
    }
    $('push-value').textContent = subscribed ? t('已开启', 'On') : t('未开启', 'Off');
    toggle.hidden = false;
    toggle.textContent = subscribed ? t('关闭', 'Turn off') : t('开启', 'Turn on');
    toggle.dataset.subscribed = subscribed ? '1' : '';
    test.hidden = !subscribed;
    hint.hidden = !subscribed;
    hint.textContent = status?.push?.window === 'always'
        ? t('后台全天保持连接，成交和订单被拒时推送。', 'The gateway stays connected around the clock and notifies on fills and rejections.')
        : t('美东时间工作日 07:00–20:00 保持后台连接，成交和订单被拒时推送。', 'The gateway stays connected on weekdays 07:00–20:00 New York time and notifies on fills and rejections.');
}

async function renderMenu() {
    renderMenuStatus();
    await renderPushRow();
}

async function runMenuAction(button, action) {
    const hint = $('push-hint');
    button.disabled = true;
    try {
        await action();
        await loadStatus();
        await renderMenu();
    } catch (err) {
        await renderMenu().catch(() => { });
        hint.hidden = false;
        hint.textContent = err.message || String(err);
    } finally {
        button.disabled = false;
    }
}

$('menu-close').addEventListener('click', () => $('menu').close());
$('menu').addEventListener('click', (e) => {
    if (e.target === $('menu')) $('menu').close(); // tap on the backdrop
});
$('push-toggle').addEventListener('click', (e) => {
    const button = e.currentTarget;
    runMenuAction(button, button.dataset.subscribed ? disablePush : enablePush);
});
$('push-test').addEventListener('click', (e) => runMenuAction(e.currentTarget, () => post('/api/push/test')));
$('theme-toggle').addEventListener('click', () => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    window.tv?.changeTheme(next);
});
$('theme-toggle').textContent = t('切换深色 / 浅色', 'Switch light / dark');
$('bar-menu').textContent = t('设置', 'Settings');
$('bar-menu').addEventListener('click', openMenu);
$('slow-retry').addEventListener('click', () => location.reload());
$('slow-menu').addEventListener('click', openMenu);
$('diag').addEventListener('toggle', async () => {
    if (!$('diag').open) return;
    $('diag-text').textContent = diagnosticsText();
    await probeLibrary();
    $('diag-text').textContent = diagnosticsText();
});
$('logout').textContent = t('退出登录', 'Sign out');

// Signing out, renewing Schwab and the theme all live in this panel, so it opens before
// anything asynchronous gets a chance to fail.
function openMenu() {
    renderMenuStatus();
    const pushRow = renderPushRow();
    if (!$('menu').open) $('menu').showModal();
    return pushRow;
}

// ---- Chart --------------------------------------------------------------------------------

function tradingViewLocale() {
    const saved = localStorage.getItem('lang');
    if (saved) return saved;
    const lang = (navigator.language || 'en').toLowerCase();
    if (lang.startsWith('zh')) return /tw|hk|hant/.test(lang) ? 'zh_TW' : 'zh';
    const supported = ['en', 'ja', 'ko', 'de', 'fr', 'es', 'it', 'pt', 'ru', 'tr', 'vi', 'th', 'pl', 'ar'];
    return supported.find((code) => lang.startsWith(code)) ?? 'en';
}

// On a phone the chart gets the whole screen: the drawing toolbar, the watchlist panel and the
// account panel start closed and can be opened from the chart's own buttons.
const PHONE_ENABLED = ['hide_left_toolbar_by_default', 'hide_right_toolbar'];
const PHONE_DISABLED = ['open_account_manager', 'header_fullscreen_button'];

// By default the library builds its iframe from a blob: URL. WebKit (Safari, and every browser
// on iOS) does not send SameSite=Lax or Strict cookies with requests made from a blob: document,
// so behind the sign-in the library's own files come back 401 and the chart stays blank. This
// flag makes the library load charting_library/sameorigin.html instead. Measured in Safari 27.3.
const IFRAME_FEATURES = ['iframe_loading_same_origin'];

async function startTerminal() {
    const { widget } = await import('/charting_library/charting_library.esm.js');
    adapter = new TradingAdapter('');
    if (isPhone) {
        document.body.classList.add('phone');
        $('bar').hidden = false;
    }
    setConnection('connecting');
    openStream();
    $('tv_chart_container').dataset.note = t('正在加载图表…', 'Loading the chart…');
    watchChartLoad();

    window.tv = new widget({
        library_path: '/charting_library/',
        container: 'tv_chart_container',
        locale: tradingViewLocale(),
        theme: currentTheme(),
        loading_screen: { backgroundColor: CHROME[currentTheme()] },
        symbol: 'SPY',
        interval: 'D',
        symbol_search_request_delay: 1000,
        debug: false,
        debug_broker: false,
        // The container, not the widget, decides the size, so the safe-area insets are respected.
        fullscreen: false,
        autosize: true,
        workers: true,

        disabled_features: ['show_symbol_logos', 'dom_widget', 'chart_template_storage', ...(isPhone ? PHONE_DISABLED : [])],
        enabled_features: [...IFRAME_FEATURES, ...(isPhone ? PHONE_ENABLED : []), 'header_saveload', 'study_templates', 'drawing_templates', 'saveload_separate_drawings_storage', 'move_logo_to_main_pane', 'chart_style_hilo', 'chart_style_hilo_last_price', 'prefer_quote_short_name', 'display_legend_on_all_charts', 'display_data_mode', 'hide_price_scale_global_last_bar_value', 'pre_post_market_sessions', 'show_average_close_price_line_and_label', 'chart_drag_export', 'pre_post_market_price_line', 'legend_last_day_change', 'no_min_chart_width', 'low_density_bars', 'show_buy_sell_buttons_on_unsupported_resolution'],

        auto_save_delay: 30,
        load_last_chart: true,
        // Layouts, templates and drawings are stored by this deployment, not by a third party.
        charts_storage_url: `${location.origin}/storage`,
        charts_storage_api_version: '1.1',
        client_id: 'schwab-terminal',
        user_id: 'owner',

        datafeed: adapter,
        widgetbar: { watchlist: true, datawindow: true, details: true, news: false },
        broker_factory: (host) => adapter.broker(host),
        broker_config: {
            configFlags: {
                supportLevel2Data: false,
                supportOrdersHistory: false,
                supportReversePosition: false,
                supportMarketBrackets: false,
                supportOnlyPairPositionBrackets: true,
                supportPositionBrackets: true,
            },
        },
    });

    window.tv.headerReady().then(async () => {
        const button = window.tv.createButton({ align: 'right' });
        button.textContent = t('设置', 'Settings');
        button.setAttribute('title', t('授权、通知、主题', 'Authorization, notifications, theme'));
        button.style.cursor = 'pointer';
        button.addEventListener('click', openMenu);
        window.watchlistApi = await window.tv.watchList();
    });

    window.tv.chartReady().then(() => {
        chartLoaded();
        window.tv.subscribe('activeChartChanged', (chartIndex) => {
            loadOptionExpirations(window.tv.chart(chartIndex).symbol());
        });
        window.tv.activeChart().onSymbolChanged().subscribe(null, (symbolInfo) => {
            loadOptionExpirations(symbolInfo.name);
        });
        window.tv.subscribe('onAutoSaveNeeded', () => {
            setTimeout(() => window.tv.saveChartToServer(), 0);
        });
        if (authRemaining() < EXPIRY_WARNING_MS) openMenu();
    });
}

// ---- Option expirations dropdown ----------------------------------------------------------

let optionsDropdown = null;
let optionsRequest = 0;
const expirationCache = new Map();

async function loadOptionExpirations(symbol) {
    const request = ++optionsRequest;
    optionsDropdown?.remove();
    optionsDropdown = null;
    if (!/^[A-Za-z]+$/.test(symbol)) return;

    try {
        let data = expirationCache.get(symbol);
        if (!data) {
            const res = await fetch(`/marketdata/v1/expirationchain?symbol=${encodeURIComponent(symbol)}`);
            if (!res.ok) throw new Error(`get options chain E: ${res.status}`);
            data = await res.json();
            if (!Array.isArray(data?.expirationList) || data.expirationList.length === 0) return;
            expirationCache.set(symbol, data);
        }

        const dates = data.expirationList.map((item) => {
            const weekly = item.expirationType && item.expirationType.toUpperCase() === 'W';
            return `${item.expirationDate} - Days ${item.daysToExpiration} ${weekly ? ` (${item.expirationType})` : ''}`;
        });
        const dropdown = await window.tv.createDropdown({
            title: `${symbol} (OPTIONS)`,
            align: 'left',
            items: dates.map((date) => ({ title: date, onSelect: () => optionsToWatchlist(date, symbol) })),
        });
        // A newer symbol change may have finished first; keep only the latest dropdown.
        if (request !== optionsRequest) {
            dropdown.remove();
            return;
        }
        optionsDropdown = dropdown;
    } catch (error) {
        console.error(`[${symbol}] options error:`, error);
    }
}

async function optionsToWatchlist(dateString, symbol) {
    try {
        const targetDate = dateString.match(/\d{4}-\d{2}-\d{2}/)?.[0];
        if (!targetDate) return;

        const params = new URLSearchParams({
            symbol,
            contractType: 'ALL',
            strikeCount: '20',
            fromDate: targetDate,
            toDate: targetDate,
            includeUnderlyingQuote: 'false',
            strategy: 'SINGLE',
        });
        const res = await fetch(`/marketdata/v1/chains?${params}`);
        if (!res.ok) throw new Error(`option HTTP error: status ${res.status}`);
        const data = await res.json();

        const extract = (expDateMap) =>
            Object.values(expDateMap || {})
                .flatMap(Object.values)
                .flat()
                .map((opt) => opt?.symbol?.trim())
                .filter(Boolean);
        const list = ['###CALL', ...extract(data?.callExpDateMap), '###PUT', ...extract(data?.putExpDateMap)];

        const LIST_ID = 'OPTION_WATCHLIST';
        const rawLists = await window.watchlistApi.getAllLists();
        const allLists = Array.isArray(rawLists) ? rawLists : Object.values(rawLists ?? {});
        const exists = allLists.some((item) => (typeof item === 'string' ? item : item.id) === LIST_ID);
        if (exists) await window.watchlistApi.updateList(LIST_ID, list);
        else await window.watchlistApi.createList('OPTIONS', list, LIST_ID);
        await window.watchlistApi.setActiveList(LIST_ID);
    } catch (error) {
        console.error('option_to_watchlist error:', error);
    }
}

// ---- Start --------------------------------------------------------------------------------

try {
    await loadStatus();
    if (!status.schwab.authenticated) {
        showGate(
            t('连接 Schwab 账户', 'Connect your Schwab account'),
            t('登录 Schwab 并授权后即可使用。授权有效期 7 天，到期前会提醒你续期。',
                'Sign in to Schwab and approve access to continue. The authorization lasts 7 days; you will be reminded before it runs out.'),
            { label: t('登录 Schwab', 'Sign in to Schwab'), href: '/oauth/login' },
        );
    } else {
        await startTerminal();
    }
} catch (error) {
    console.error(error);
    showGate(t('加载失败', 'Could not start'), String(error?.message || error), { label: t('重试', 'Retry'), href: '/' });
}
