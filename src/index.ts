import { isDev, isReadOnly, type Env } from "./env.ts";
import { json } from "./util.ts";
import {
  MIN_MCP_TOKEN_LENGTH, bearerMatches, clearSessionCookie, configProblem, createSessionCookie,
  hasValidSession, isSameOriginWrite, loginPage, passwordMatches,
} from "./auth.ts";
import { handleMcp } from "./mcp.ts";

export { Gateway } from "./gateway.ts";

const PUBLIC_FILES = new Set(["/manifest.webmanifest", "/sw.js", "/favicon.ico"]);
const HASHED_FILE = /\.[0-9a-f]{16,}\.[a-z0-9]+$/i;

// Everything the page loads comes from this origin, so nothing in it (including the charting
// library) can send account data anywhere else.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "frame-src 'self' blob:",
  "frame-ancestors 'self'",
  "form-action 'self'",
  "base-uri 'self'",
  "object-src 'none'",
].join("; ");

function gateway(env: Env) {
  // One instance for the whole deployment, pinned near Schwab's streamer servers in the eastern US.
  return env.GATEWAY.get(env.GATEWAY.idFromName("main"), { locationHint: "enam" });
}

function redirect(location: string, status = 302, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: { Location: location, "Cache-Control": "no-store", ...headers } });
}

function messagePage(title: string, message: string, status: number): Response {
  const escape = (text: string) => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#131722;color:#d1d4dc;font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:32rem;padding:1.5rem}h1{font-size:1.15rem}a{color:#5b9cf6}p{overflow-wrap:anywhere}</style></head>
<body><main><h1>${escape(title)}</h1><p>${escape(message)}</p><p><a href="/">Back / 返回</a></p></main></body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

function wantsHtml(request: Request): boolean {
  return request.method === "GET" && (request.headers.get("Accept") ?? "").includes("text/html");
}

async function handleLogin(request: Request, env: Env, url: URL, secure: boolean): Promise<Response> {
  if (request.method === "GET" || request.method === "HEAD") {
    return (await hasValidSession(request, env, secure)) ? redirect("/") : loginPage();
  }
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!isSameOriginWrite(request, url)) return json({ error: "Cross-site request blocked" }, 403);

  const stub = gateway(env);
  const key = `login:${request.headers.get("CF-Connecting-IP") ?? "local"}`;
  const gate = await stub.throttleCheck(key);
  if (!gate.allowed) {
    const minutes = Math.ceil(gate.retryAfterSeconds / 60);
    return loginPage({ status: 429, error: `Too many attempts. Try again in ${minutes} min. / 尝试次数过多，请 ${minutes} 分钟后再试。` });
  }

  let password = "";
  try {
    const value = (await request.formData()).get("password");
    if (typeof value === "string") password = value;
  } catch {
    // treated as a wrong password below
  }
  const correct = await passwordMatches(env, password);
  await stub.throttleRecord(key, correct);
  if (!correct) return loginPage({ status: 401, error: "Wrong password. / 密码错误。" });
  return redirect("/", 303, { "Set-Cookie": await createSessionCookie(env, secure) });
}

async function handleMcpRoute(request: Request, env: Env, url: URL): Promise<Response> {
  if (!env.MCP_TOKEN || env.MCP_TOKEN.length < MIN_MCP_TOKEN_LENGTH) return json({ error: "Not Found" }, 404);
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== url.origin) return json({ error: "Origin not allowed" }, 403);
  if (!(await bearerMatches(request, env.MCP_TOKEN))) {
    return json({ error: "Unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
  }
  const problem = configProblem(env);
  if (problem) return json({ error: problem }, 503);

  const stub = gateway(env);
  const tradingAllowed = env.MCP_ALLOW_TRADING === "true" && !isReadOnly(env);
  return handleMcp(request, {
    allowTrading: tradingAllowed,
    api: (method, pathAndQuery, body) => stub.schwabApi(method, pathAndQuery, body === undefined ? undefined : JSON.stringify(body)),
    status: async () => (await stub.status()).schwab,
  });
}

/**
 * Serves the TradingView library. Files placed in public/charting_library win; anything
 * missing is fetched from TV_LIBRARY_ORIGIN, so the browser only ever talks to this origin.
 */
async function serveLibrary(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Method not allowed" }, 405);
  const local = await env.ASSETS.fetch(request);
  if (local.status !== 404) return local;
  if (!env.TV_LIBRARY_ORIGIN) {
    return json({ error: "Charting library not found. Put it in public/charting_library or set TV_LIBRARY_ORIGIN." }, 404);
  }

  const base = new URL(env.TV_LIBRARY_ORIGIN);
  const target = new URL(url.pathname, base);
  if (target.origin !== base.origin || !target.pathname.startsWith("/charting_library/")) return json({ error: "Not Found" }, 404);

  // A fresh request: the visitor's cookies and headers never leave this origin.
  const headers = new Headers({ Accept: request.headers.get("Accept") ?? "*/*" });
  const conditional = request.headers.get("If-None-Match");
  if (conditional) headers.set("If-None-Match", conditional);
  const isHashed = HASHED_FILE.test(url.pathname);
  const upstream = await fetch(target, {
    method: request.method,
    headers,
    cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": isHashed ? 86_400 * 30 : 86_400, "300-599": 0 } },
  });

  const out = new Headers();
  for (const name of ["Content-Type", "ETag", "Last-Modified"]) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  if (upstream.ok || upstream.status === 304) {
    out.set("Cache-Control", isHashed ? "private, max-age=31536000, immutable" : "private, max-age=3600");
  } else {
    out.set("Cache-Control", "no-store");
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

async function handlePush(request: Request, env: Env, url: URL): Promise<Response> {
  const stub = gateway(env);
  if (url.pathname === "/api/push/config" && request.method === "GET") return json(await stub.pushInfo());
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await request.json();
    if (parsed !== null && typeof parsed === "object") body = parsed as Record<string, unknown>;
  } catch {
    // an empty body is fine for /test
  }
  const endpoint = typeof body.endpoint === "string" ? body.endpoint : "";

  switch (url.pathname) {
    case "/api/push/subscribe": {
      const keys = (body.keys ?? {}) as Record<string, unknown>;
      const result = await stub.pushSubscribe({
        endpoint,
        p256dh: typeof keys.p256dh === "string" ? keys.p256dh : "",
        auth: typeof keys.auth === "string" ? keys.auth : "",
        lang: typeof body.lang === "string" ? body.lang : "en",
        origin: url.origin,
      });
      return json(result, result.ok ? 200 : 400);
    }
    case "/api/push/unsubscribe":
      await stub.pushUnsubscribe(endpoint);
      return json({ ok: true });
    case "/api/push/test":
      return json(await stub.pushTest());
    default:
      return json({ error: "Not Found" }, 404);
  }
}

async function route(request: Request, env: Env, url: URL, secure: boolean): Promise<Response> {
  const path = url.pathname;
  const isRead = request.method === "GET" || request.method === "HEAD";

  // Files a phone needs before anyone has signed in. None of them contain secrets.
  if (isRead && (PUBLIC_FILES.has(path) || /^\/icons\/[\w.-]+\.png$/.test(path))) return env.ASSETS.fetch(request);

  if (path === "/mcp") return handleMcpRoute(request, env, url);

  const problem = configProblem(env);
  if (problem) return messagePage("Setup incomplete / 配置未完成", `${problem} Set the secrets with "wrangler secret put" and reload.`, 503);

  if (path === "/auth/login") return handleLogin(request, env, url, secure);

  if (!(await hasValidSession(request, env, secure))) {
    return wantsHtml(request) ? redirect("/auth/login") : json({ error: "unauthorized" }, 401);
  }
  if (!isRead && !isSameOriginWrite(request, url)) return json({ error: "Cross-site request blocked" }, 403);

  const stub = gateway(env);

  switch (path) {
    case "/auth/logout":
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      return redirect("/auth/login", 303, { "Set-Cookie": clearSessionCookie(secure) });
    case "/oauth/login":
      if (!isRead) return json({ error: "Method not allowed" }, 405);
      return redirect(await stub.beginOAuth(`${url.origin}/oauth/callback`));
    case "/oauth/callback": {
      if (!isRead) return json({ error: "Method not allowed" }, 405);
      const code = url.searchParams.get("code");
      if (!code) {
        return messagePage("Schwab login failed / Schwab 登录失败", url.searchParams.get("error_description") ?? url.searchParams.get("error") ?? "Schwab returned no authorization code.", 400);
      }
      const result = await stub.completeOAuth(code, url.searchParams.get("state") ?? "");
      return result.ok ? redirect("/") : messagePage("Schwab login failed / Schwab 登录失败", result.error ?? "Unknown error", 400);
    }
    case "/oauth/disconnect":
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      await stub.disconnectSchwab();
      return json({ ok: true });
    case "/api/status":
      if (!isRead) return json({ error: "Method not allowed" }, 405);
      return json({ gateway: "schwab-terminal", onlyRead: isReadOnly(env), dev: isDev(env), ...(await stub.status()) });
    case "/stream":
    case "/command":
      return stub.fetch(request);
  }

  if (path.startsWith("/api/push/")) return handlePush(request, env, url);
  if (path.startsWith("/storage/") || path.startsWith("/marketdata/") || path.startsWith("/trader/")) return stub.fetch(request);
  if (path.startsWith("/charting_library/")) return serveLibrary(request, env, url);
  if (!isRead) return json({ error: "Not Found" }, 404);
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const secure = url.protocol === "https:";
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (!secure && !local) {
      if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "HTTPS required" }, 400);
      url.protocol = "https:";
      return redirect(url.toString(), 301);
    }

    let response: Response;
    try {
      response = await route(request, env, url, secure);
    } catch (error) {
      console.error("unhandled error:", error instanceof Error ? (error.stack ?? error.message) : String(error));
      response = json({ error: "Internal error" }, 500);
    }

    const out = new Response(response.body, response);
    out.headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
    out.headers.set("X-Content-Type-Options", "nosniff");
    // Not "no-referrer": that policy makes browsers send "Origin: null" on same-origin POSTs.
    out.headers.set("Referrer-Policy", "same-origin");
    if (secure) out.headers.set("Strict-Transport-Security", "max-age=31536000");
    return out;
  },
} satisfies ExportedHandler<Env>;
