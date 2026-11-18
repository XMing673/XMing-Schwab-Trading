import type { Gateway } from "./gateway.ts";

export interface Env {
  ASSETS: Fetcher;
  GATEWAY: DurableObjectNamespace<Gateway>;

  /** Secrets. */
  SCHWAB_CLIENT_ID?: string;
  SCHWAB_CLIENT_SECRET?: string;
  /** Password for the browser login. At least 12 characters. */
  ACCESS_PASSWORD?: string;
  /** Bearer token for the MCP endpoint. At least 32 characters. Leave unset to disable /mcp. */
  MCP_TOKEN?: string;

  /** Plain vars. */
  /** "false" allows order placement; anything else keeps /trader read-only. */
  ONLY_READ?: string;
  /** "true" exposes order tools over MCP. Also requires ONLY_READ=false. */
  MCP_ALLOW_TRADING?: string;
  /** Where /charting_library/* is fetched from when the files are not in public/. */
  TV_LIBRARY_ORIGIN?: string;
  /** "market" (default): weekdays 07:00-20:00 New York time. "always": around the clock. */
  PUSH_WINDOW?: string;
  /** Overrides the streamer WebSocket URL from Schwab's userPreference. */
  WS_URL?: string;
  /** Development only: points the gateway at a mock Schwab API. */
  SCHWAB_API_BASE?: string;
}

export function isReadOnly(env: Env): boolean {
  return env.ONLY_READ !== "false" && env.ONLY_READ !== "0";
}

export function isDev(env: Env): boolean {
  return Boolean(env.SCHWAB_API_BASE);
}
