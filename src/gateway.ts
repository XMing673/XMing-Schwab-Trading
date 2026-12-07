import { DurableObject } from "cloudflare:workers";
import { isDev, isReadOnly, type Env } from "./env.ts";
import { json, randomHex } from "./util.ts";
import { ChartStore } from "./storage.ts";
import { Streamer, type StreamerInfo, type StreamerStatus } from "./streamer.ts";
import { buildPushRequest, generateVapidKeys, isAllowedPushEndpoint, type VapidKeys } from "./webpush.ts";
import {
  classifyEvent, describeEvent, describeOrder, extractActivityEvents, inTradingWindow,
  type ActivityEvent, type Lang, type NotificationText, type NotifyKind,
} from "./activity.ts";

const DEFAULT_API_BASE = "https://api.schwabapi.com";
/** Schwab's refresh token lives 7 days from the OAuth login and cannot be extended. */
const REFRESH_TOKEN_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const ACCESS_TOKEN_MARGIN_MS = 120_000;
const UPSTREAM_TIMEOUT_MS = 15_000;
const OAUTH_STATE_TTL_MS = 10 * 60_000;
const THROTTLE_WINDOW_MS = 15 * 60_000;
const THROTTLE_MAX_FAILURES = 5;
const ALARM_ACTIVE_MS = 60_000;
const ALARM_IDLE_MS = 5 * 60_000;
const EXPIRY_WARNING_MS = 24 * 60 * 60 * 1000;
const STREAMER_INFO_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_PUSH_SUBSCRIPTIONS = 10;

interface Tokens {
  refreshToken: string;
  refreshExpiresAt: number;
  accessToken: string;
  accessExpiresAt: number;
}

export interface SchwabReply {
  status: number;
  body: string;
  location: string | null;
}

export interface GatewayStatus {
  schwab: { authenticated: boolean; refreshExpiresAt: string | null };
  streamer: StreamerStatus;
  push: { subscriptions: number; window: string };
}

class SchwabAuthError extends Error {}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The single stateful piece of the deployment. It holds the Schwab tokens, the one
 * streamer WebSocket, saved chart layouts and push subscriptions.
 */
export class Gateway extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly store: ChartStore;
  private readonly streamer: Streamer;
  private tokens: Tokens | null;
  private refreshing: Promise<string> | null = null;
  private accountHashes: Map<string, string> | null = null;
  private pushCount: number;
  private readonly notified = new Set<string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS throttle (key TEXT PRIMARY KEY, fails INTEGER NOT NULL, window_start INTEGER NOT NULL)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, lang TEXT NOT NULL, created_at INTEGER NOT NULL)`);
    this.store = new ChartStore(this.sql);
    this.tokens = this.kvGet<Tokens>("tokens");
    this.pushCount = Number(this.sql.exec("SELECT COUNT(*) AS n FROM push_subscriptions").one().n);
    this.streamer = new Streamer({
      getAccessToken: () => this.getAccessToken(),
      fetchStreamerInfo: () => this.fetchStreamerInfo(),
      forgetStreamerInfo: () => this.kvDelete("streamer_info"),
      isAuthError: (error) => error instanceof SchwabAuthError,
      wantsBackground: () => this.wantsBackground(),
      onActivity: (message) => this.onActivity(message),
      wsUrlOverride: env.WS_URL || undefined,
    });
  }

  // ---- HTTP surface (already authenticated by the Worker) -------------------------------

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/stream") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      return this.streamer.open(request.signal);
    }
    if (path === "/command") {
      if (request.method !== "POST") return json({ error: "Only POST allowed" }, 405);
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      const result = this.streamer.command(body);
      return json(result.body, result.status);
    }
    if (path.startsWith("/storage/")) return this.store.handle(request, url);
    return this.proxy(request, url);
  }

  private async proxy(request: Request, url: URL): Promise<Response> {
    const denied = this.checkApiAccess(request.method, url.pathname);
    if (denied) return json({ error: denied.error }, denied.status);

    const hasBody = request.method === "POST" || request.method === "PUT";
    const body = hasBody ? await request.arrayBuffer() : null;
    let upstream: Response;
    try {
      upstream = await this.callSchwab(request.method, url.pathname + url.search, body, request.headers.get("Content-Type"));
    } catch (error) {
      if (error instanceof SchwabAuthError) return json({ error: "schwab_auth_required", message: error.message }, 503);
      return json({ error: "schwab_unreachable", message: errorMessage(error) }, 502);
    }

    const headers = new Headers({ "Cache-Control": "no-store" });
    for (const name of ["Content-Type", "Location", "Schwab-Client-CorrelId"]) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  }

  private checkApiAccess(method: string, pathname: string): { status: number; error: string } | null {
    const isTrader = pathname.startsWith("/trader/v1/");
    const isMarket = pathname.startsWith("/marketdata/v1/");
    if (!isTrader && !isMarket) return { status: 404, error: "Not Found" };
    if (method === "GET") return null;
    if (isMarket || !["POST", "PUT", "DELETE"].includes(method)) return { status: 405, error: "Method not allowed" };
    if (isReadOnly(this.env)) {
      return { status: 403, error: "Forbidden: ONLY_READ mode is active, non-GET methods on /trader/ are blocked." };
    }
    return null;
  }

  private async callSchwab(method: string, pathAndQuery: string, body: BodyInit | null, contentType?: string | null): Promise<Response> {
    const send = async () => {
      const headers = new Headers({ Authorization: `Bearer ${await this.getAccessToken()}`, Accept: "application/json" });
      if (body !== null) headers.set("Content-Type", contentType || "application/json");
      return fetch(this.apiBase() + pathAndQuery, { method, headers, body, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    };
    const response = await send();
    // A 401 on a read means the access token was revoked early. Refresh once and retry.
    // Writes are never retried, so an order can never be submitted twice.
    if (response.status === 401 && method === "GET" && this.tokens) {
      this.saveTokens({ ...this.tokens, accessExpiresAt: 0 });
      return send();
    }
    return response;
  }

  // ---- RPC used by the Worker -----------------------------------------------------------

  /** Calls the Schwab API on behalf of the MCP endpoint, under the same rules as the browser proxy. */
  async schwabApi(method: string, pathAndQuery: string, bodyJson?: string): Promise<SchwabReply> {
    const pathname = pathAndQuery.split("?")[0] ?? "";
    const denied = this.checkApiAccess(method, pathname);
    if (denied) return { status: denied.status, body: JSON.stringify({ error: denied.error }), location: null };
    try {
      const response = await this.callSchwab(method, pathAndQuery, bodyJson ?? null);
      return { status: response.status, body: await response.text(), location: response.headers.get("Location") };
    } catch (error) {
      const status = error instanceof SchwabAuthError ? 503 : 502;
      return { status, body: JSON.stringify({ error: errorMessage(error) }), location: null };
    }
  }

  async status(): Promise<GatewayStatus> {
    const now = Date.now();
    return {
      schwab: {
        authenticated: Boolean(this.tokens && now < this.tokens.refreshExpiresAt),
        refreshExpiresAt: this.tokens ? new Date(this.tokens.refreshExpiresAt).toISOString() : null,
      },
      streamer: this.streamer.status(),
      push: { subscriptions: this.pushCount, window: this.env.PUSH_WINDOW === "always" ? "always" : "market" },
    };
  }

  /** Brute-force guard: a key (an IP address) gets five wrong guesses per fifteen minutes. */
  async throttleCheck(key: string): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    const now = Date.now();
    const row = this.sql.exec("SELECT fails, window_start FROM throttle WHERE key = ?", key).toArray()[0];
    if (!row) return { allowed: true, retryAfterSeconds: 0 };
    const windowStart = Number(row.window_start);
    if (now - windowStart >= THROTTLE_WINDOW_MS) {
      this.sql.exec("DELETE FROM throttle WHERE key = ?", key);
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (Number(row.fails) < THROTTLE_MAX_FAILURES) return { allowed: true, retryAfterSeconds: 0 };
    return { allowed: false, retryAfterSeconds: Math.ceil((windowStart + THROTTLE_WINDOW_MS - now) / 1000) };
  }

  async throttleRecord(key: string, success: boolean): Promise<void> {
    const now = Date.now();
    if (success) {
      this.sql.exec("DELETE FROM throttle WHERE key = ?", key);
      return;
    }
    this.sql.exec("DELETE FROM throttle WHERE window_start < ?", now - THROTTLE_WINDOW_MS);
    this.sql.exec(
      "INSERT INTO throttle (key, fails, window_start) VALUES (?, 1, ?) ON CONFLICT (key) DO UPDATE SET fails = fails + 1",
      key, now,
    );
  }

  // ---- Schwab OAuth ---------------------------------------------------------------------

  async beginOAuth(redirectUri: string): Promise<string> {
    const state = randomHex(32);
    this.kvPut("oauth_state", { state, redirectUri, expiresAt: Date.now() + OAUTH_STATE_TTL_MS });
    const params = new URLSearchParams({
      response_type: "code",
      client_id: this.env.SCHWAB_CLIENT_ID ?? "",
      redirect_uri: redirectUri,
      state,
    });
    return `${this.apiBase()}/v1/oauth/authorize?${params}`;
  }

  async completeOAuth(code: string, state: string): Promise<{ ok: boolean; error?: string }> {
    const pending = this.kvGet<{ state: string; redirectUri: string; expiresAt: number }>("oauth_state");
    this.kvDelete("oauth_state");
    if (!pending || !state || pending.state !== state || Date.now() > pending.expiresAt) {
      return { ok: false, error: "The login attempt expired or did not start here. Open /oauth/login again." };
    }
    try {
      const result = await this.requestToken(
        new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: pending.redirectUri }),
      );
      if (!result.refresh_token) return { ok: false, error: "Schwab did not return a refresh token." };
      const now = Date.now();
      this.saveTokens({
        refreshToken: result.refresh_token,
        refreshExpiresAt: now + REFRESH_TOKEN_LIFETIME_MS,
        accessToken: result.access_token,
        accessExpiresAt: now + result.expires_in * 1000,
      });
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
    this.accountHashes = null;
    this.kvDelete("expiry_warned");
    this.kvDelete("streamer_info");
    this.streamer.reset();
    await this.superviseBackground();
    return { ok: true };
  }

  /** Forgets the Schwab tokens. The next API call will ask for a new OAuth login. */
  async disconnectSchwab(): Promise<void> {
    this.saveTokens(null);
    this.accountHashes = null;
    this.kvDelete("streamer_info");
    this.streamer.shutdown();
  }

  private async requestToken(params: URLSearchParams): Promise<{ access_token: string; refresh_token?: string; expires_in: number }> {
    const basic = btoa(`${this.env.SCHWAB_CLIENT_ID}:${this.env.SCHWAB_CLIENT_SECRET}`);
    const response = await fetch(`${this.apiBase()}/v1/oauth/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: params.toString(),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) {
      const message = `Schwab token endpoint returned ${response.status}: ${text.slice(0, 300)}`;
      if (response.status === 400 || response.status === 401) throw new SchwabAuthError(message);
      throw new Error(message);
    }
    const parsed = JSON.parse(text) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
    if (typeof parsed.access_token !== "string" || !parsed.access_token) throw new Error("Schwab token response had no access_token");
    return {
      access_token: parsed.access_token,
      refresh_token: typeof parsed.refresh_token === "string" ? parsed.refresh_token : undefined,
      expires_in: typeof parsed.expires_in === "number" ? parsed.expires_in : 1800,
    };
  }

  private async getAccessToken(): Promise<string> {
    const tokens = this.tokens;
    const now = Date.now();
    if (!tokens) throw new SchwabAuthError("Schwab is not connected. Open /oauth/login to authorize.");
    if (now >= tokens.refreshExpiresAt) throw new SchwabAuthError("The Schwab authorization expired after 7 days. Open /oauth/login again.");
    if (tokens.accessToken && now < tokens.accessExpiresAt - ACCESS_TOKEN_MARGIN_MS) return tokens.accessToken;
    // Concurrent callers share one refresh.
    this.refreshing ??= this.refreshAccessToken().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async refreshAccessToken(): Promise<string> {
    const current = this.tokens;
    if (!current) throw new SchwabAuthError("Schwab is not connected.");
    let result;
    try {
      result = await this.requestToken(new URLSearchParams({ grant_type: "refresh_token", refresh_token: current.refreshToken }));
    } catch (error) {
      // Schwab rejected the refresh token itself: only a new OAuth login helps.
      if (error instanceof SchwabAuthError) this.saveTokens(null);
      throw error;
    }
    const now = Date.now();
    this.saveTokens({
      refreshToken: result.refresh_token || current.refreshToken,
      refreshExpiresAt: current.refreshExpiresAt,
      accessToken: result.access_token,
      accessExpiresAt: now + result.expires_in * 1000,
    });
    return result.access_token;
  }

  private async fetchStreamerInfo(): Promise<StreamerInfo> {
    const cached = this.kvGet<{ info: StreamerInfo; expiresAt: number }>("streamer_info");
    if (cached && Date.now() < cached.expiresAt && cached.info?.streamerSocketUrl) {
      return cached.info;
    }
    const response = await this.callSchwab("GET", "/trader/v1/userPreference", null);
    if (!response.ok) throw new Error(`userPreference returned ${response.status}`);
    const data = (await response.json()) as { streamerInfo?: Array<Record<string, unknown>> };
    const info = data.streamerInfo?.[0];
    if (!info || typeof info.streamerSocketUrl !== "string") throw new Error("userPreference had no streamerInfo");
    const parsed: StreamerInfo = {
      streamerSocketUrl: info.streamerSocketUrl,
      schwabClientCustomerId: String(info.schwabClientCustomerId ?? ""),
      schwabClientCorrelId: String(info.schwabClientCorrelId ?? ""),
      schwabClientChannel: String(info.schwabClientChannel ?? info.schwabClientChannelId ?? "N9"),
      schwabClientFunctionId: String(info.schwabClientFunctionId ?? "APIAPP"),
    };
    this.kvPut("streamer_info", { info: parsed, expiresAt: Date.now() + STREAMER_INFO_TTL_MS });
    return parsed;
  }

  // ---- Push notifications ---------------------------------------------------------------

  async pushInfo(): Promise<{ publicKey: string; subscriptions: number }> {
    return { publicKey: (await this.vapid()).publicKey, subscriptions: this.pushCount };
  }

  async pushSubscribe(input: { endpoint: string; p256dh: string; auth: string; lang: string; origin: string }): Promise<{ ok: boolean; error?: string }> {
    if (!isAllowedPushEndpoint(input.endpoint, isDev(this.env))) return { ok: false, error: "Unsupported push service" };
    if (!input.p256dh || !input.auth) return { ok: false, error: "Subscription keys are missing" };
    const exists = this.sql.exec("SELECT 1 FROM push_subscriptions WHERE endpoint = ?", input.endpoint).toArray().length > 0;
    if (!exists && this.pushCount >= MAX_PUSH_SUBSCRIPTIONS) return { ok: false, error: "Too many devices are subscribed" };
    this.sql.exec(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, lang, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, lang = excluded.lang`,
      input.endpoint, input.p256dh, input.auth, input.lang.toLowerCase().startsWith("zh") ? "zh" : "en", Date.now(),
    );
    this.kvPut("origin", input.origin);
    this.recountPush();
    await this.superviseBackground();
    return { ok: true };
  }

  async pushUnsubscribe(endpoint: string): Promise<void> {
    this.sql.exec("DELETE FROM push_subscriptions WHERE endpoint = ?", endpoint);
    this.recountPush();
    this.streamer.supervise();
  }

  async pushTest(): Promise<{ sent: number; failed: number }> {
    return this.sendPush((lang) =>
      lang === "zh"
        ? { title: "Schwab Terminal", body: "推送已开启，成交后会在这里通知你。" }
        : { title: "Schwab Terminal", body: "Notifications are on. Fills will show up here." },
    );
  }

  private recountPush(): void {
    this.pushCount = Number(this.sql.exec("SELECT COUNT(*) AS n FROM push_subscriptions").one().n);
  }

  private async vapid(): Promise<VapidKeys> {
    const saved = this.kvGet<VapidKeys>("vapid");
    if (saved) return saved;
    const created = await generateVapidKeys();
    this.kvPut("vapid", created);
    return created;
  }

  private async sendPush(build: (lang: Lang) => NotificationText, tag?: string): Promise<{ sent: number; failed: number }> {
    const rows = this.sql.exec("SELECT endpoint, p256dh, auth, lang FROM push_subscriptions").toArray();
    if (rows.length === 0) return { sent: 0, failed: 0 };
    const vapid = await this.vapid();
    const subject = this.kvGet<string>("origin") ?? "https://localhost";
    let sent = 0;
    let failed = 0;
    await Promise.all(
      rows.map(async (row) => {
        const endpoint = String(row.endpoint);
        try {
          const text = build(row.lang === "zh" ? "zh" : "en");
          const request = await buildPushRequest(
            { endpoint, p256dh: String(row.p256dh), auth: String(row.auth) },
            JSON.stringify({ ...text, tag, url: "/" }),
            vapid,
            subject,
          );
          const response = await fetch(request.url, { ...request.init, signal: AbortSignal.timeout(10_000) });
          if (response.ok) {
            sent++;
            return;
          }
          failed++;
          if (response.status === 404 || response.status === 410) {
            // The device unsubscribed or removed the app.
            this.sql.exec("DELETE FROM push_subscriptions WHERE endpoint = ?", endpoint);
            this.recountPush();
          } else {
            console.warn(`push: ${new URL(endpoint).hostname} returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
          }
        } catch (error) {
          failed++;
          console.warn("push: delivery failed:", errorMessage(error));
        }
      }),
    );
    return { sent, failed };
  }

  private wantsBackground(): boolean {
    if (this.pushCount === 0 || !this.tokens || Date.now() >= this.tokens.refreshExpiresAt) return false;
    return this.env.PUSH_WINDOW === "always" || inTradingWindow(new Date());
  }

  override async alarm(): Promise<void> {
    try {
      await this.superviseBackground();
    } catch (error) {
      console.error("alarm failed:", errorMessage(error));
    }
  }

  /**
   * While any device wants notifications, an alarm wakes this object every minute during
   * trading hours so the Schwab connection survives restarts and idle eviction.
   */
  private async superviseBackground(): Promise<void> {
    this.streamer.supervise();
    if (this.pushCount === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(Date.now() + (this.wantsBackground() ? ALARM_ACTIVE_MS : ALARM_IDLE_MS));
    await this.warnBeforeExpiry();
  }

  private async warnBeforeExpiry(): Promise<void> {
    if (!this.tokens) return;
    const remaining = this.tokens.refreshExpiresAt - Date.now();
    if (remaining > EXPIRY_WARNING_MS) return;
    const stage = remaining > 0 ? "soon" : "expired";
    const marker = `${this.tokens.refreshExpiresAt}:${stage}`;
    if (this.kvGet<string>("expiry_warned") === marker) return;
    this.kvPut("expiry_warned", marker);
    const hours = Math.max(1, Math.round(remaining / 3_600_000));
    await this.sendPush((lang) => {
      if (stage === "expired") {
        return lang === "zh"
          ? { title: "Schwab 授权已过期", body: "打开应用重新登录 Schwab，否则行情和交易不可用。" }
          : { title: "Schwab authorization expired", body: "Open the app and sign in to Schwab again." };
      }
      return lang === "zh"
        ? { title: "Schwab 授权即将过期", body: `约 ${hours} 小时后过期，打开应用重新登录即可续期。` }
        : { title: "Schwab authorization expiring", body: `Expires in about ${hours} h. Open the app to sign in again.` };
    }, "schwab-auth");
  }

  private onActivity(message: unknown): void {
    if (this.pushCount === 0) return;
    for (const event of extractActivityEvents(message)) {
      const kind = classifyEvent(event.eventType);
      if (!kind) continue;
      const key = `${event.orderId}:${kind}`;
      if (this.notified.has(key)) continue;
      if (this.notified.size > 500) this.notified.clear();
      this.notified.add(key);
      this.ctx.waitUntil(this.notifyOrder(event, kind));
    }
  }

  private async notifyOrder(event: ActivityEvent, kind: NotifyKind): Promise<void> {
    let order: unknown = null;
    try {
      // Give Schwab a moment to attach the execution details to the order.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const hash = await this.accountHash(event.account);
      if (hash) {
        const response = await this.callSchwab("GET", `/trader/v1/accounts/${hash}/orders/${encodeURIComponent(event.orderId)}`, null);
        if (response.ok) order = await response.json();
      }
    } catch (error) {
      console.warn("push: could not load order details:", errorMessage(error));
    }
    await this.sendPush((lang) => (order ? describeOrder(order, kind, lang) : null) ?? describeEvent(event, kind, lang), `order-${event.orderId}`);
  }

  private async accountHash(accountNumber: string): Promise<string | null> {
    if (!this.accountHashes) {
      const response = await this.callSchwab("GET", "/trader/v1/accounts/accountNumbers", null);
      if (!response.ok) return null;
      const list = (await response.json()) as Array<{ accountNumber?: unknown; hashValue?: unknown }>;
      this.accountHashes = new Map(list.map((a) => [String(a.accountNumber ?? ""), String(a.hashValue ?? "")]));
    }
    const exact = this.accountHashes.get(accountNumber);
    if (exact) return exact;
    return this.accountHashes.size === 1 ? [...this.accountHashes.values()][0]! : null;
  }

  // ---- Small helpers --------------------------------------------------------------------

  private apiBase(): string {
    return (this.env.SCHWAB_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, "");
  }

  private saveTokens(tokens: Tokens | null): void {
    this.tokens = tokens;
    if (tokens) this.kvPut("tokens", tokens);
    else this.kvDelete("tokens");
  }

  private kvGet<T>(key: string): T | null {
    const row = this.sql.exec("SELECT value FROM kv WHERE key = ?", key).toArray()[0];
    return row ? (JSON.parse(String(row.value)) as T) : null;
  }

  private kvPut(key: string, value: unknown): void {
    this.sql.exec("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
  }

  private kvDelete(key: string): void {
    this.sql.exec("DELETE FROM kv WHERE key = ?", key);
  }
}
