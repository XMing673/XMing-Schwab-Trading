import type { Env } from "./env.ts";
import { b64urlDecode, b64urlEncode, encoder, secretsEqual } from "./util.ts";

const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const MIN_PASSWORD_LENGTH = 12;
export const MIN_MCP_TOKEN_LENGTH = 32;

/** Returns a human-readable reason when the deployment is missing required secrets. */
export function configProblem(env: Env): string | null {
  if (!env.ACCESS_PASSWORD || env.ACCESS_PASSWORD.length < MIN_PASSWORD_LENGTH) {
    return `ACCESS_PASSWORD is not set or shorter than ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (!env.SCHWAB_CLIENT_ID || !env.SCHWAB_CLIENT_SECRET) {
    return "SCHWAB_CLIENT_ID and SCHWAB_CLIENT_SECRET are not set.";
  }
  return null;
}

function cookieName(secure: boolean): string {
  // The __Host- prefix pins the cookie to this exact host over HTTPS. Plain HTTP only happens in local dev.
  return secure ? "__Host-st_session" : "st_session";
}

let cachedKey: { material: string; key: CryptoKey } | null = null;

/**
 * The signing key is derived from the password and the Schwab client secret, so changing
 * either one signs everybody out, and a leaked cookie cannot be used to guess the password offline.
 */
async function sessionKey(env: Env): Promise<CryptoKey> {
  const material = `schwab-terminal-session-v1\u0000${env.ACCESS_PASSWORD}\u0000${env.SCHWAB_CLIENT_SECRET}`;
  if (cachedKey?.material === material) return cachedKey.key;
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(material));
  const key = await crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  cachedKey = { material, key };
  return key;
}

export async function createSessionCookie(env: Env, secure: boolean, now = Date.now()): Promise<string> {
  const payload = `v1.${Math.floor(now / 1000) + SESSION_TTL_SECONDS}`;
  const signature = await crypto.subtle.sign("HMAC", await sessionKey(env), encoder.encode(payload));
  const attributes = ["Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${SESSION_TTL_SECONDS}`];
  if (secure) attributes.push("Secure");
  return `${cookieName(secure)}=${payload}.${b64urlEncode(signature)}; ${attributes.join("; ")}`;
}

export function clearSessionCookie(secure: boolean): string {
  const attributes = ["Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) attributes.push("Secure");
  return `${cookieName(secure)}=; ${attributes.join("; ")}`;
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

export async function hasValidSession(request: Request, env: Env, secure: boolean, now = Date.now()): Promise<boolean> {
  const value = readCookie(request, cookieName(secure));
  if (!value) return false;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const expires = Number(parts[1]);
  if (!Number.isInteger(expires) || expires * 1000 <= now) return false;
  let signature: Uint8Array<ArrayBuffer>;
  try {
    signature = b64urlDecode(parts[2]!);
  } catch {
    return false;
  }
  return crypto.subtle.verify("HMAC", await sessionKey(env), signature, encoder.encode(`${parts[0]}.${parts[1]}`));
}

export function passwordMatches(env: Env, candidate: string): Promise<boolean> {
  return secretsEqual(candidate, env.ACCESS_PASSWORD ?? "");
}

export async function bearerMatches(request: Request, expected: string): Promise<boolean> {
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return false;
  return secretsEqual(match[1]!.trim(), expected);
}

/**
 * State-changing requests must come from our own pages, so another site cannot ride on the
 * visitor's session. Sec-Fetch-Site is set by the browser and cannot be forged by page
 * script; browsers too old to send it fall back to comparing the Origin header.
 */
export function isSameOriginWrite(request: Request, url: URL): boolean {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site !== null) return site === "same-origin";
  return request.headers.get("Origin") === url.origin;
}

export function loginPage(options: { error?: string; status?: number } = {}): Response {
  const error = options.error ? `<p class="error" role="alert">${escapeHtml(options.error)}</p>` : "";
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#131722">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<link rel="icon" type="image/png" href="/icons/icon-192.png">
<title>Schwab Terminal</title>
<style>
  :root { color-scheme: dark; }
  html, body { height: 100%; margin: 0; }
  body {
    display: flex; align-items: center; justify-content: center;
    background: #131722; color: #d1d4dc;
    font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  }
  form {
    box-sizing: border-box; width: min(22rem, calc(100vw - 2.5rem)); padding: 1.5rem;
    display: grid; gap: 0.95rem; background: #181c27; border: 1px solid #2e323d;
    border-radius: 12px; box-shadow: 0 16px 40px rgb(0 0 0 / 0.45);
  }
  h1 { font-size: 1.15rem; font-weight: 600; margin: 0 0 0.1rem; }
  label { font-size: 0.84rem; color: #9aa0ad; }
  input {
    width: 100%; box-sizing: border-box; padding: 0.7rem 0.8rem; margin-top: 0.35rem;
    font-size: 16px; color: inherit; background: #11141d; border: 1px solid #363a45; border-radius: 7px;
  }
  input:focus-visible, button:focus-visible { outline: 2px solid #2962ff; outline-offset: 1px; }
  button {
    padding: 0.72rem; font-size: 0.96rem; font-weight: 600; color: #fff;
    background: #2962ff; border: 0; border-radius: 7px; cursor: pointer;
  }
  button:hover { background: #1e53e5; }
  .error { margin: 0; color: #f77c80; font-size: 0.9rem; }
</style>
</head>
<body>
<form method="post" action="/auth/login">
  <h1>Schwab Terminal</h1>
  <label>Password / 访问密码
    <input type="password" name="password" autocomplete="current-password" required autofocus>
  </label>
  ${error}
  <button type="submit">Sign in / 登录</button>
</form>
</body>
</html>`;
  return new Response(html, {
    status: options.status ?? 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}
