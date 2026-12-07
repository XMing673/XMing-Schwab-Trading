import { decoder, encoder } from "./util.ts";
import { QuoteSnapshotCache, SubscriptionRegistry, parseCommands, splitList, type StreamCommand } from "./subscriptions.ts";

export interface StreamerInfo {
  streamerSocketUrl: string;
  schwabClientCustomerId: string;
  schwabClientCorrelId: string;
  schwabClientChannel: string;
  schwabClientFunctionId: string;
}

export interface StreamerStatus {
  phase: string;
  connected: boolean;
  clients: number;
  subscribedKeys: number;
  readySince: string | null;
}

export interface StreamerDeps {
  getAccessToken(): Promise<string>;
  fetchStreamerInfo(): Promise<StreamerInfo>;
  /** True when the error means Schwab needs a fresh OAuth login. */
  isAuthError(error: unknown): boolean;
  /** True when the upstream connection should stay up with no browser attached (push notifications). */
  wantsBackground(): boolean;
  /** Receives every upstream message that mentions ACCT_ACTIVITY, already parsed. */
  onActivity(message: unknown): void;
  /** Clears any persisted streamerInfo cache when upstream rejects a login. */
  forgetStreamerInfo?(): void;
  wsUrlOverride?: string;
}

interface Client {
  controller: ReadableStreamDefaultController<Uint8Array>;
}

type Phase = "idle" | "connecting" | "login" | "ready";
type Timer = ReturnType<typeof setTimeout>;

const ACCOUNT_SERVICE = "ACCT_ACTIVITY";
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000];
const AUTH_RETRY_MS = 60_000;
const LOGIN_TIMEOUT_MS = 15_000;
const IDLE_GRACE_MS = 45_000;
/** Keeps SSE streams warm through edge proxies and lets the browser self-heal dropped subscriptions quickly. */
const TICK_MS = 10_000;
/** Schwab sends a heartbeat roughly every 10 seconds; this long without anything means the socket is dead. */
const UPSTREAM_SILENCE_MS = 35_000;
const CLIENT_HIGH_WATER_BYTES = 64 * 1024;
const CLIENT_MAX_BACKLOG_BYTES = 1024 * 1024;

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  "X-Accel-Buffering": "no",
};

function sseEvent(text: string): Uint8Array {
  const lines = text.split(/\r?\n/).map((line) => `data: ${line}`);
  return encoder.encode(`${lines.join("\n")}\n\n`);
}

/**
 * Owns the single WebSocket to Schwab's streamer and fans its messages out to every
 * browser connected over Server-Sent Events.
 */
export class Streamer {
  private readonly deps: StreamerDeps;
  private readonly clients = new Set<Client>();
  private readonly registry = new SubscriptionRegistry();
  private readonly quotes = new QuoteSnapshotCache();
  private ws: WebSocket | null = null;
  private phase: Phase = "idle";
  private info: StreamerInfo | null = null;
  private generation = 0;
  private requestId = 0;
  private retries = 0;
  private lastUpstreamAt = 0;
  private readySince = 0;
  private reconnectTimer: Timer | null = null;
  private loginTimer: Timer | null = null;
  private idleTimer: Timer | null = null;
  private tickTimer: Timer | null = null;

  constructor(deps: StreamerDeps) {
    this.deps = deps;
  }

  /**
   * Attaches a browser. The returned response stays open until the browser goes away,
   * which shows up as the request's abort signal or as a failed write, whichever comes first.
   */
  open(signal?: AbortSignal): Response {
    const holder: { client: Client | null } = { client: null };
    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          holder.client = { controller };
          this.clients.add(holder.client);
        },
        cancel: () => {
          if (holder.client) this.drop(holder.client, false);
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: CLIENT_HIGH_WATER_BYTES }),
    );

    this.clearTimer("idleTimer");
    this.startTick();
    const client = holder.client!;
    signal?.addEventListener("abort", () => this.drop(client, true));
    this.write(client, sseEvent(JSON.stringify({ status: "sse_connected" })));
    if (this.phase === "ready") {
      this.write(client, sseEvent(JSON.stringify({ status: "schwab_ws_connected_and_logged_in" })));
      const snapshot = this.quotes.snapshotPayload();
      if (snapshot) this.write(client, sseEvent(JSON.stringify(snapshot)));
    } else {
      void this.connect();
    }
    return new Response(stream, { headers: SSE_HEADERS });
  }

  /** Handles one or a batch of subscription commands from the browser. */
  command(input: unknown): { status: number; body: Record<string, unknown> } {
    const cmds = parseCommands(input);
    if ("error" in cmds) return { status: 400, body: { error: cmds.error } };
    if (cmds.some((cmd) => cmd.service === "ADMIN")) {
      return { status: 403, body: { error: "ADMIN commands are managed by the gateway" } };
    }

    let anyTracked = false;
    for (const cmd of cmds) {
      if (this.registry.apply(cmd)) anyTracked = true;
      this.quotes.applyCommand(cmd);
    }
    if (this.phase === "ready" && this.ws) {
      this.sendRequests(this.ws, cmds);
      if (this.clients.size > 0) {
        for (const cmd of cmds) {
          if ((cmd.command === "ADD" || cmd.command === "SUBS") && cmd.service.startsWith("LEVELONE_")) {
            const snap = this.quotes.snapshotPayload(cmd.service, splitList(cmd.parameters.keys));
            if (snap) this.broadcast(sseEvent(JSON.stringify(snap)));
          }
        }
      }
      return { status: 200, body: { status: "command_sent" } };
    }
    if (!anyTracked) {
      return { status: 503, body: { error: "Schwab WebSocket is not logged in yet, please wait" } };
    }
    // Subscriptions are remembered and sent as soon as the login completes.
    void this.connect();
    return { status: 200, body: { status: "command_queued" } };
  }

  /** Called periodically by the Durable Object alarm to keep the background connection honest. */
  supervise(): void {
    if (this.shouldHold()) {
      this.startTick();
      if (this.phase === "idle" && !this.reconnectTimer) void this.connect();
    } else if (this.phase !== "idle" || this.tickTimer) {
      this.shutdown();
    }
  }

  /** Drops the upstream connection and forgets everything. Browsers reconnect on their own. */
  shutdown(): void {
    this.generation++;
    for (const name of ["reconnectTimer", "loginTimer", "idleTimer"] as const) this.clearTimer(name);
    if (this.tickTimer && this.clients.size === 0) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    this.phase = "idle";
    this.retries = 0;
    this.registry.clear();
    this.quotes.clear();
    if (ws) {
      try {
        ws.close(1000, "idle");
      } catch {
        // already closed
      }
    }
  }

  /** Forces a new streamer login, e.g. after the Schwab account was re-authorized. */
  reset(): void {
    const keep = this.registry.snapshot();
    this.shutdown();
    this.info = null;
    for (const cmd of keep) this.registry.apply(cmd);
    if (this.shouldHold()) void this.connect();
  }

  status(): StreamerStatus {
    return {
      phase: this.phase,
      connected: this.phase === "ready",
      clients: this.clients.size,
      subscribedKeys: this.registry.keyCount,
      readySince: this.phase === "ready" ? new Date(this.readySince).toISOString() : null,
    };
  }

  // ---------------------------------------------------------------------------------------

  private shouldHold(): boolean {
    return this.clients.size > 0 || this.deps.wantsBackground();
  }

  private async connect(): Promise<void> {
    if (this.phase !== "idle" || !this.shouldHold()) return;
    this.phase = "connecting";
    this.clearTimer("reconnectTimer");
    const generation = ++this.generation;

    let ws: WebSocket;
    let info: StreamerInfo;
    let token: string;
    try {
      info = this.info ?? (await this.deps.fetchStreamerInfo());
      token = await this.deps.getAccessToken();
      if (generation !== this.generation) return;
      this.info = info;
      ws = new WebSocket(this.deps.wsUrlOverride || info.streamerSocketUrl);
    } catch (error) {
      if (generation !== this.generation) return;
      this.phase = "idle";
      const authProblem = this.deps.isAuthError(error);
      if (authProblem) this.broadcastStatus("schwab_auth_required");
      else console.warn("streamer: connect failed:", error instanceof Error ? error.message : String(error));
      this.scheduleReconnect(authProblem ? AUTH_RETRY_MS : undefined);
      return;
    }

    this.ws = ws;
    this.loginTimer = setTimeout(() => this.fail(ws, "login timed out", true), LOGIN_TIMEOUT_MS);

    ws.addEventListener("open", () => {
      if (this.ws !== ws) return;
      this.phase = "login";
      ws.send(
        JSON.stringify({
          requests: [
            {
              service: "ADMIN",
              command: "LOGIN",
              requestid: String(this.requestId++),
              SchwabClientCustomerId: info.schwabClientCustomerId,
              SchwabClientCorrelId: info.schwabClientCorrelId,
              parameters: {
                Authorization: token,
                SchwabClientChannel: info.schwabClientChannel,
                SchwabClientFunctionId: info.schwabClientFunctionId,
              },
            },
          ],
        }),
      );
    });

    ws.addEventListener("message", (event) => {
      if (this.ws !== ws) return;
      const text = typeof event.data === "string" ? event.data : decoder.decode(event.data as ArrayBuffer);
      this.lastUpstreamAt = Date.now();
      if (this.phase !== "ready") {
        this.handleLoginReply(ws, text);
        return;
      }
      if (text.startsWith('{"notify"')) {
        // Pure heartbeat frames carry only {"notify":[{"heartbeat":"..."}]}.
        // ADMIN notifications (e.g. code 30 stop-streaming or session close) must trigger a reconnect.
        if (text.includes('"service"') || text.includes('"code"')) {
          try {
            const parsed = JSON.parse(text) as { notify?: Array<{ service?: string; content?: { code?: unknown; msg?: unknown } }> };
            const adminNotice = parsed.notify?.find((n) => n.service === "ADMIN" || (n.content && n.content.code !== undefined && n.content.code !== 0));
            if (adminNotice) {
              this.fail(ws, `upstream notify (${String(adminNotice.content?.code ?? "admin")})`, false);
              return;
            }
          } catch {
            // ignore malformed notify
          }
        }
        return;
      }
      const hasActivity = text.includes(ACCOUNT_SERVICE);
      const hasLevelOne = text.includes('"LEVELONE_');
      if (hasActivity || hasLevelOne) {
        try {
          const parsed: unknown = JSON.parse(text);
          if (hasLevelOne) this.quotes.ingest(parsed);
          if (hasActivity) this.deps.onActivity(parsed);
        } catch (error) {
          console.warn("streamer: upstream message parse failed:", error instanceof Error ? error.message : String(error));
        }
      }
      if (this.clients.size > 0) this.broadcast(sseEvent(text));
    });

    ws.addEventListener("close", () => this.fail(ws, "closed", false));
    ws.addEventListener("error", () => this.fail(ws, "socket error", false));
  }

  private handleLoginReply(ws: WebSocket, text: string): void {
    let code: unknown;
    try {
      const parsed = JSON.parse(text) as { response?: Array<{ service?: string; command?: string; content?: { code?: unknown } }> };
      const reply = parsed.response?.find((r) => r.service === "ADMIN" && r.command === "LOGIN");
      if (!reply) return; // something else arrived first; keep waiting
      code = reply.content?.code;
    } catch {
      return;
    }
    if (code !== 0) {
      console.warn(`streamer: Schwab denied the login (code ${String(code)})`);
      this.fail(ws, "login denied", true);
      return;
    }

    this.clearTimer("loginTimer");
    this.phase = "ready";
    this.retries = 0;
    this.readySince = Date.now();
    if (!this.registry.has(ACCOUNT_SERVICE)) {
      this.registry.apply({
        service: ACCOUNT_SERVICE,
        command: "SUBS",
        parameters: { keys: "Account Activity", fields: "0,1,2,3" },
      });
    }
    this.sendRequests(ws, this.registry.snapshot());
    this.broadcastStatus("schwab_ws_connected_and_logged_in");
  }

  private sendRequests(ws: WebSocket, cmds: StreamCommand[]): void {
    if (cmds.length === 0) return;
    try {
      ws.send(
        JSON.stringify({
          requests: cmds.map((cmd) => ({
            service: cmd.service,
            command: cmd.command,
            requestid: String(this.requestId++),
            SchwabClientCustomerId: this.info?.schwabClientCustomerId ?? "",
            SchwabClientCorrelId: this.info?.schwabClientCorrelId ?? "",
            parameters: cmd.parameters,
          })),
        }),
      );
    } catch {
      this.fail(ws, "send failed", false);
    }
  }

  private fail(ws: WebSocket, reason: string, forgetInfo: boolean): void {
    if (this.ws !== ws) return;
    const wasReady = this.phase === "ready";
    this.ws = null;
    this.phase = "idle";
    this.quotes.clear();
    this.clearTimer("loginTimer");
    if (forgetInfo) {
      this.info = null;
      this.deps.forgetStreamerInfo?.();
    }
    try {
      ws.close(1000, "reconnect");
    } catch {
      // already closed
    }
    if (wasReady) this.broadcastStatus("schwab_ws_disconnected");
    if (reason !== "closed" || wasReady) console.warn(`streamer: upstream ${reason}`);
    this.scheduleReconnect();
  }

  private scheduleReconnect(delayMs?: number): void {
    if (this.reconnectTimer || !this.shouldHold()) return;
    const delay = delayMs ?? RECONNECT_BACKOFF_MS[Math.min(this.retries, RECONNECT_BACKOFF_MS.length - 1)]!;
    this.retries++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private startTick(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
  }

  private marketKeyCount(): number {
    let total = 0;
    for (const cmd of this.registry.snapshot()) {
      if (cmd.service === ACCOUNT_SERVICE) continue;
      total += splitList(cmd.parameters.keys).length;
    }
    return total;
  }

  private tick(): void {
    if (this.clients.size > 0) {
      this.broadcast(
        sseEvent(
          JSON.stringify({
            status: "ping",
            connected: this.phase === "ready",
            subscribedKeys: this.marketKeyCount(),
          }),
        ),
      );
    }
    if (this.phase === "ready" && this.ws && Date.now() - this.lastUpstreamAt > UPSTREAM_SILENCE_MS) {
      this.fail(this.ws, "went silent", false);
    }
    if (!this.shouldHold()) {
      if (!this.idleTimer) this.shutdown();
    } else if (this.phase === "idle" && !this.reconnectTimer) {
      void this.connect();
    }
    if (this.clients.size === 0 && this.phase === "idle" && !this.reconnectTimer && this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private onLastClientGone(): void {
    this.clearTimer("idleTimer");
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.clients.size > 0) return;
      if (this.deps.wantsBackground()) this.releaseMarketData();
      else this.shutdown();
    }, IDLE_GRACE_MS);
  }

  /** Nobody is watching quotes any more; keep only account activity flowing. */
  private releaseMarketData(): void {
    const unsubs: StreamCommand[] = [];
    for (const service of this.registry.serviceNames()) {
      if (service === ACCOUNT_SERVICE) continue;
      const cmd: StreamCommand = { service, command: "UNSUBS", parameters: {} };
      const keys = this.registry.snapshot().find((s) => s.service === service)?.parameters.keys;
      if (typeof keys === "string") cmd.parameters = { keys };
      unsubs.push(cmd);
      this.registry.remove(service);
      this.quotes.removeService(service);
    }
    if (this.phase === "ready" && this.ws && unsubs.length > 0) this.sendRequests(this.ws, unsubs);
  }

  private broadcastStatus(status: string): void {
    this.broadcast(sseEvent(JSON.stringify({ status })));
  }

  private broadcast(chunk: Uint8Array): void {
    for (const client of [...this.clients]) this.write(client, chunk);
  }

  private write(client: Client, chunk: Uint8Array): void {
    try {
      const room = client.controller.desiredSize;
      if (room !== null && room < -CLIENT_MAX_BACKLOG_BYTES) throw new Error("client too slow");
      client.controller.enqueue(chunk);
    } catch {
      this.drop(client, true);
    }
  }

  private drop(client: Client, close: boolean): void {
    if (!this.clients.delete(client)) return;
    if (close) {
      try {
        client.controller.close();
      } catch {
        // already closed
      }
    }
    if (this.clients.size === 0) this.onLastClientGone();
  }

  private clearTimer(name: "reconnectTimer" | "loginTimer" | "idleTimer"): void {
    const timer = this[name];
    if (timer) clearTimeout(timer);
    this[name] = null;
  }
}
