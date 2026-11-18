import type { SchwabReply } from "./gateway.ts";
import { decoder } from "./util.ts";

/**
 * A dependency-free MCP server over Streamable HTTP.
 *
 * It speaks both eras of the protocol on one endpoint:
 *  - modern (2026-07-28): stateless, every request carries its version in `_meta`
 *  - legacy (2025-11-25 and earlier): the `initialize` handshake, served without sessions
 */

export interface McpDeps {
  api(method: string, pathAndQuery: string, body?: unknown): Promise<SchwabReply>;
  status(): Promise<unknown>;
  allowTrading: boolean;
}

const MODERN_VERSIONS = ["2026-07-28"];
const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const ALL_VERSIONS = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];
const VERSION_META = "io.modelcontextprotocol/protocolVersion";
const SERVER_INFO = { name: "schwab-terminal", version: "0.1.0" };
const MAX_RESULT_CHARS = 400_000;

const E_PARSE = -32700;
const E_INVALID_REQUEST = -32600;
const E_METHOD_NOT_FOUND = -32601;
const E_INVALID_PARAMS = -32602;
const E_HEADER_MISMATCH = -32020;
const E_UNSUPPORTED_VERSION = -32022;

type Json = Record<string, unknown>;
type Args = Record<string, unknown>;

interface ToolResult {
  text: string;
  isError?: boolean;
}

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  trading?: boolean;
  run(args: Args, deps: McpDeps): Promise<ToolResult>;
}

class ToolInputError extends Error {}

// ---- Argument helpers ---------------------------------------------------------------------

function text(args: Args, name: string): string | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" && typeof value !== "number") throw new ToolInputError(`"${name}" must be a string`);
  return String(value);
}

function requiredText(args: Args, name: string): string {
  const value = text(args, name);
  if (value === undefined) throw new ToolInputError(`"${name}" is required`);
  return value;
}

function numeric(args: Args, name: string): number | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new ToolInputError(`"${name}" must be a number`);
  return parsed;
}

function accountHash(args: Args): string {
  const value = requiredText(args, "account_hash");
  if (!/^[A-Za-z0-9]+$/.test(value)) throw new ToolInputError(`"account_hash" must be the hashValue from list_accounts`);
  return value;
}

function orderId(args: Args): string {
  const value = requiredText(args, "order_id");
  if (!/^\d+$/.test(value)) throw new ToolInputError(`"order_id" must be numeric`);
  return value;
}

function oneOf(args: Args, name: string, allowed: string[], fallback?: string): string {
  const value = (text(args, name) ?? fallback)?.toUpperCase();
  if (value === undefined) throw new ToolInputError(`"${name}" is required`);
  if (!allowed.includes(value)) throw new ToolInputError(`"${name}" must be one of ${allowed.join(", ")}`);
  return value;
}

function query(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : "";
}

function fromReply(reply: SchwabReply): ToolResult {
  if (reply.status >= 200 && reply.status < 300) return { text: reply.body || "OK" };
  return { text: `Schwab API returned ${reply.status}: ${reply.body}`, isError: true };
}

const get = async (deps: McpDeps, path: string) => fromReply(await deps.api("GET", path));

// ---- Order building -----------------------------------------------------------------------

const INSTRUCTIONS = ["BUY", "SELL", "BUY_TO_OPEN", "BUY_TO_CLOSE", "SELL_TO_OPEN", "SELL_TO_CLOSE", "SELL_SHORT", "BUY_TO_COVER"];
const ORDER_TYPES = ["MARKET", "LIMIT", "STOP", "STOP_LIMIT"];

const ORDER_PROPERTIES = {
  account_hash: { type: "string", description: "hashValue from list_accounts" },
  symbol: { type: "string", description: "Ticker, or the full option symbol such as 'AAPL  261218C00200000'" },
  instruction: { type: "string", enum: INSTRUCTIONS },
  quantity: { type: "number", description: "Shares or contracts" },
  order_type: { type: "string", enum: ORDER_TYPES },
  limit_price: { type: "number", description: "Required for LIMIT and STOP_LIMIT" },
  stop_price: { type: "number", description: "Required for STOP and STOP_LIMIT" },
  duration: { type: "string", enum: ["DAY", "GOOD_TILL_CANCEL"], description: "Defaults to DAY" },
  session: { type: "string", enum: ["NORMAL", "AM", "PM", "SEAMLESS"], description: "Defaults to NORMAL" },
  asset_type: { type: "string", enum: ["EQUITY", "OPTION"], description: "Defaults to OPTION when the symbol contains a space" },
};

function buildOrder(args: Args): Json {
  const symbol = requiredText(args, "symbol").trim();
  const quantity = numeric(args, "quantity");
  if (quantity === undefined || quantity <= 0) throw new ToolInputError(`"quantity" must be a positive number`);
  const orderType = oneOf(args, "order_type", ORDER_TYPES);
  const limitPrice = numeric(args, "limit_price");
  const stopPrice = numeric(args, "stop_price");
  if ((orderType === "LIMIT" || orderType === "STOP_LIMIT") && (limitPrice === undefined || limitPrice <= 0)) {
    throw new ToolInputError(`"limit_price" is required for ${orderType} orders`);
  }
  if ((orderType === "STOP" || orderType === "STOP_LIMIT") && (stopPrice === undefined || stopPrice <= 0)) {
    throw new ToolInputError(`"stop_price" is required for ${orderType} orders`);
  }
  const order: Json = {
    orderStrategyType: "SINGLE",
    orderType,
    session: oneOf(args, "session", ["NORMAL", "AM", "PM", "SEAMLESS"], "NORMAL"),
    duration: oneOf(args, "duration", ["DAY", "GOOD_TILL_CANCEL"], "DAY"),
    orderLegCollection: [
      {
        instruction: oneOf(args, "instruction", INSTRUCTIONS),
        quantity,
        instrument: { symbol, assetType: oneOf(args, "asset_type", ["EQUITY", "OPTION"], /\s/.test(symbol) ? "OPTION" : "EQUITY") },
      },
    ],
  };
  if (orderType === "LIMIT" || orderType === "STOP_LIMIT") order.price = limitPrice!.toFixed(2);
  if (orderType === "STOP" || orderType === "STOP_LIMIT") order.stopPrice = stopPrice!.toFixed(2);
  return order;
}

function orderIdFromLocation(location: string | null): string | null {
  const last = location?.split("/").filter(Boolean).pop();
  return last && /^\d+$/.test(last) ? last : null;
}

// ---- Tools --------------------------------------------------------------------------------

const NO_ARGS = { type: "object", additionalProperties: false };

const TOOLS: Tool[] = [
  {
    name: "get_status",
    title: "Gateway status",
    description: "Whether the gateway is connected to Schwab, when the Schwab authorization expires, and whether trading is enabled.",
    inputSchema: NO_ARGS,
    run: async (_args, deps) => ({ text: JSON.stringify({ ...(await deps.status() as Json), tradingEnabled: deps.allowTrading }) }),
  },
  {
    name: "list_accounts",
    title: "List accounts",
    description: "Lists linked Schwab accounts. Returns accountNumber and hashValue; other tools take the hashValue as account_hash.",
    inputSchema: NO_ARGS,
    run: (_args, deps) => get(deps, "/trader/v1/accounts/accountNumbers"),
  },
  {
    name: "get_account",
    title: "Account balances and positions",
    description: "Balances for one account, with its positions unless include_positions is false.",
    inputSchema: {
      type: "object",
      properties: {
        account_hash: { type: "string", description: "hashValue from list_accounts" },
        include_positions: { type: "boolean", description: "Defaults to true" },
      },
      required: ["account_hash"],
    },
    run: (args, deps) =>
      get(deps, `/trader/v1/accounts/${accountHash(args)}${args.include_positions === false ? "" : "?fields=positions"}`),
  },
  {
    name: "get_orders",
    title: "Recent orders",
    description: "Orders entered in the last N hours (default 24, max 1440) for one account, optionally filtered by status such as WORKING or FILLED.",
    inputSchema: {
      type: "object",
      properties: {
        account_hash: { type: "string", description: "hashValue from list_accounts" },
        hours: { type: "number", description: "Look-back window in hours. Defaults to 24." },
        status: { type: "string", description: "Schwab order status, e.g. WORKING, FILLED, CANCELED, REJECTED" },
      },
      required: ["account_hash"],
    },
    run: (args, deps) => {
      const hours = Math.min(Math.max(numeric(args, "hours") ?? 24, 1), 1440);
      const now = new Date();
      return get(
        deps,
        `/trader/v1/accounts/${accountHash(args)}/orders${query({
          fromEnteredTime: new Date(now.getTime() - hours * 3_600_000).toISOString(),
          toEnteredTime: now.toISOString(),
          status: text(args, "status")?.toUpperCase(),
        })}`,
      );
    },
  },
  {
    name: "get_order",
    title: "One order",
    description: "Full details of a single order, including its executions.",
    inputSchema: {
      type: "object",
      properties: { account_hash: { type: "string" }, order_id: { type: "string" } },
      required: ["account_hash", "order_id"],
    },
    run: (args, deps) => get(deps, `/trader/v1/accounts/${accountHash(args)}/orders/${orderId(args)}`),
  },
  {
    name: "get_quotes",
    title: "Quotes",
    description: "Current quotes for one or more symbols. Stocks, ETFs, option symbols and futures (e.g. /ES) are accepted.",
    inputSchema: {
      type: "object",
      properties: { symbols: { type: "array", items: { type: "string" }, minItems: 1, description: "Up to 50 symbols" } },
      required: ["symbols"],
    },
    run: (args, deps) => {
      const symbols = Array.isArray(args.symbols) ? args.symbols.map(String).map((s) => s.trim()).filter(Boolean) : [];
      if (symbols.length === 0 || symbols.length > 50) throw new ToolInputError(`"symbols" must list between 1 and 50 symbols`);
      return get(deps, `/marketdata/v1/quotes${query({ symbols: symbols.join(",") })}`);
    },
  },
  {
    name: "get_price_history",
    title: "Price history",
    description:
      "Historical candles. Valid combinations: period_type day (frequency_type minute; frequency 1, 5, 10, 15 or 30), month (daily or weekly), year or ytd (daily, weekly or monthly). Dates are epoch milliseconds.",
    inputSchema: {
      type: "object",
      properties: {
        symbol: { type: "string" },
        period_type: { type: "string", enum: ["day", "month", "year", "ytd"] },
        period: { type: "number" },
        frequency_type: { type: "string", enum: ["minute", "daily", "weekly", "monthly"] },
        frequency: { type: "number" },
        start_date: { type: "number", description: "Epoch milliseconds" },
        end_date: { type: "number", description: "Epoch milliseconds" },
        extended_hours: { type: "boolean" },
      },
      required: ["symbol"],
    },
    run: (args, deps) =>
      get(
        deps,
        `/marketdata/v1/pricehistory${query({
          symbol: requiredText(args, "symbol"),
          periodType: text(args, "period_type"),
          period: numeric(args, "period"),
          frequencyType: text(args, "frequency_type"),
          frequency: numeric(args, "frequency"),
          startDate: numeric(args, "start_date"),
          endDate: numeric(args, "end_date"),
          needExtendedHoursData: typeof args.extended_hours === "boolean" ? args.extended_hours : undefined,
        })}`,
      ),
  },
  {
    name: "search_instruments",
    title: "Search instruments",
    description: "Looks up instruments by ticker or by words in the description.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        projection: { type: "string", enum: ["symbol-search", "symbol-regex", "desc-search", "desc-regex", "search", "fundamental"], description: "Defaults to symbol-search" },
      },
      required: ["query"],
    },
    run: (args, deps) =>
      get(deps, `/marketdata/v1/instruments${query({ symbol: requiredText(args, "query"), projection: text(args, "projection") ?? "symbol-search" })}`),
  },
  {
    name: "get_option_expirations",
    title: "Option expirations",
    description: "Expiration dates available for an underlying symbol.",
    inputSchema: { type: "object", properties: { symbol: { type: "string" } }, required: ["symbol"] },
    run: (args, deps) => get(deps, `/marketdata/v1/expirationchain${query({ symbol: requiredText(args, "symbol") })}`),
  },
  {
    name: "get_option_chain",
    title: "Option chain",
    description: "Option chain for an underlying. Narrow it with from_date/to_date (YYYY-MM-DD) and strike_count; a full chain is very large.",
    inputSchema: {
      type: "object",
      properties: {
        symbol: { type: "string" },
        contract_type: { type: "string", enum: ["CALL", "PUT", "ALL"], description: "Defaults to ALL" },
        strike_count: { type: "number", description: "Strikes around the money. Defaults to 10." },
        from_date: { type: "string", description: "YYYY-MM-DD" },
        to_date: { type: "string", description: "YYYY-MM-DD" },
      },
      required: ["symbol"],
    },
    run: (args, deps) =>
      get(
        deps,
        `/marketdata/v1/chains${query({
          symbol: requiredText(args, "symbol"),
          contractType: oneOf(args, "contract_type", ["CALL", "PUT", "ALL"], "ALL"),
          strikeCount: numeric(args, "strike_count") ?? 10,
          fromDate: text(args, "from_date"),
          toDate: text(args, "to_date"),
          strategy: "SINGLE",
        })}`,
      ),
  },
  {
    name: "get_market_hours",
    title: "Market hours",
    description: "Trading hours for the given markets on a date (default today).",
    inputSchema: {
      type: "object",
      properties: {
        markets: { type: "array", items: { type: "string", enum: ["equity", "option", "bond", "future", "forex"] }, description: "Defaults to equity and option" },
        date: { type: "string", description: "YYYY-MM-DD" },
      },
    },
    run: (args, deps) => {
      const markets = Array.isArray(args.markets) && args.markets.length > 0 ? args.markets.map(String) : ["equity", "option"];
      return get(deps, `/marketdata/v1/markets${query({ markets: markets.join(","), date: text(args, "date") })}`);
    },
  },
  {
    name: "place_order",
    title: "Place order",
    description: "Places a single-leg order with real money. Returns the new order id. Confirm the details with the account owner before calling.",
    inputSchema: {
      type: "object",
      properties: ORDER_PROPERTIES,
      required: ["account_hash", "symbol", "instruction", "quantity", "order_type"],
    },
    trading: true,
    run: async (args, deps) => {
      const reply = await deps.api("POST", `/trader/v1/accounts/${accountHash(args)}/orders`, buildOrder(args));
      if (reply.status < 200 || reply.status >= 300) return fromReply(reply);
      return { text: JSON.stringify({ status: "accepted", order_id: orderIdFromLocation(reply.location) }) };
    },
  },
  {
    name: "replace_order",
    title: "Replace order",
    description: "Replaces a working order with new terms. Schwab cancels the old order and returns a new order id.",
    inputSchema: {
      type: "object",
      properties: { order_id: { type: "string", description: "The order to replace" }, ...ORDER_PROPERTIES },
      required: ["account_hash", "order_id", "symbol", "instruction", "quantity", "order_type"],
    },
    trading: true,
    run: async (args, deps) => {
      const reply = await deps.api("PUT", `/trader/v1/accounts/${accountHash(args)}/orders/${orderId(args)}`, buildOrder(args));
      if (reply.status < 200 || reply.status >= 300) return fromReply(reply);
      return { text: JSON.stringify({ status: "replaced", order_id: orderIdFromLocation(reply.location) }) };
    },
  },
  {
    name: "cancel_order",
    title: "Cancel order",
    description: "Cancels a working order.",
    inputSchema: {
      type: "object",
      properties: { account_hash: { type: "string" }, order_id: { type: "string" } },
      required: ["account_hash", "order_id"],
    },
    trading: true,
    run: async (args, deps) => {
      const reply = await deps.api("DELETE", `/trader/v1/accounts/${accountHash(args)}/orders/${orderId(args)}`);
      if (reply.status < 200 || reply.status >= 300) return fromReply(reply);
      return { text: JSON.stringify({ status: "cancel_requested", order_id: orderId(args) }) };
    },
  },
];

function visibleTools(deps: McpDeps): Tool[] {
  return TOOLS.filter((tool) => !tool.trading || deps.allowTrading);
}

function describeTools(deps: McpDeps): Json[] {
  return visibleTools(deps).map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.trading
      ? { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
      : { readOnlyHint: true, openWorldHint: true },
  }));
}

function instructions(deps: McpDeps): string {
  return deps.allowTrading
    ? "Schwab brokerage gateway. Call list_accounts first to get an account_hash. Order tools act on a live account with real money."
    : "Schwab brokerage gateway, read-only. Call list_accounts first to get an account_hash. Order placement is disabled on this server.";
}

// ---- JSON-RPC plumbing --------------------------------------------------------------------

class RpcError extends Error {
  readonly code: number;
  readonly httpStatus: number;
  readonly data?: unknown;
  constructor(code: number, message: string, httpStatus = 200, data?: unknown) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.data = data;
  }
}

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function errorBody(id: unknown, error: RpcError): Json {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) },
  };
}

function asObject(value: unknown): Json | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}

/** Decodes the `=?base64?...?=` form MCP uses for header values that are not plain ASCII. */
function decodeHeaderValue(value: string): string {
  const match = /^=\?base64\?(.*)\?=$/.exec(value);
  if (!match) return value;
  try {
    return decoder.decode(Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0)));
  } catch {
    return value;
  }
}

async function callTool(params: Json, deps: McpDeps): Promise<Json> {
  const name = typeof params.name === "string" ? params.name : "";
  const tool = visibleTools(deps).find((t) => t.name === name);
  if (!tool) throw new RpcError(E_INVALID_PARAMS, `Unknown tool: ${name}`);
  const args = params.arguments === undefined ? {} : asObject(params.arguments);
  if (!args) throw new RpcError(E_INVALID_PARAMS, "Tool arguments must be an object");
  let result: ToolResult;
  try {
    result = await tool.run(args, deps);
  } catch (error) {
    if (!(error instanceof ToolInputError)) console.error(`mcp: tool ${name} failed:`, error instanceof Error ? error.message : String(error));
    result = { text: error instanceof Error ? error.message : String(error), isError: true };
  }
  const body = result.text.length > MAX_RESULT_CHARS
    ? `${result.text.slice(0, MAX_RESULT_CHARS)}\n[truncated: the response was ${result.text.length} characters; narrow the request]`
    : result.text;
  return { content: [{ type: "text", text: body }], isError: Boolean(result.isError) };
}

async function dispatch(method: string, params: Json, deps: McpDeps, modern: boolean): Promise<Json> {
  switch (method) {
    case "tools/list":
      return { tools: describeTools(deps) };
    case "tools/call":
      return callTool(params, deps);
    case "ping":
      return {};
    case "server/discover":
      if (!modern) break;
      return {
        supportedVersions: ALL_VERSIONS,
        capabilities: { tools: {} },
        instructions: instructions(deps),
        _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO },
      };
    case "initialize": {
      if (modern) break;
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      return {
        protocolVersion: LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: instructions(deps),
      };
    }
  }
  throw new RpcError(E_METHOD_NOT_FOUND, `Method not found: ${method}`, modern ? 404 : 200);
}

/** Checks the header/body agreement the modern transport requires. Throws on any mismatch. */
function validateModern(request: Request, method: string, params: Json, bodyVersion: string | undefined): void {
  const headerVersion = request.headers.get("MCP-Protocol-Version");
  if (!bodyVersion) {
    throw new RpcError(E_HEADER_MISMATCH, `Header mismatch: request body is missing _meta["${VERSION_META}"]`, 400);
  }
  if (!headerVersion || headerVersion !== bodyVersion) {
    throw new RpcError(E_HEADER_MISMATCH, `Header mismatch: MCP-Protocol-Version header '${headerVersion ?? ""}' does not match body value '${bodyVersion}'`, 400);
  }
  if (!MODERN_VERSIONS.includes(bodyVersion)) {
    throw new RpcError(E_UNSUPPORTED_VERSION, "Unsupported protocol version", 400, { supported: ALL_VERSIONS, requested: bodyVersion });
  }
  const headerMethod = request.headers.get("Mcp-Method");
  if (headerMethod !== method) {
    throw new RpcError(E_HEADER_MISMATCH, `Header mismatch: Mcp-Method header '${headerMethod ?? ""}' does not match body value '${method}'`, 400);
  }
  if (method === "tools/call") {
    const headerName = request.headers.get("Mcp-Name");
    const bodyName = typeof params.name === "string" ? params.name : "";
    if (headerName === null || decodeHeaderValue(headerName) !== bodyName) {
      throw new RpcError(E_HEADER_MISMATCH, `Header mismatch: Mcp-Name header '${headerName ?? ""}' does not match body value '${bodyName}'`, 400);
    }
  }
}

async function handleMessage(request: Request, message: unknown, deps: McpDeps): Promise<{ status: number; body: Json | null }> {
  const msg = asObject(message);
  if (!msg || msg.jsonrpc !== "2.0") {
    return { status: 400, body: errorBody(null, new RpcError(E_INVALID_REQUEST, "Invalid JSON-RPC message")) };
  }
  if (typeof msg.method !== "string") return { status: 202, body: null }; // a stray response from the client
  const isNotification = !("id" in msg) || msg.id === undefined;
  if (isNotification) return { status: 202, body: null };

  const params = asObject(msg.params) ?? {};
  const bodyVersion = asObject(params._meta)?.[VERSION_META];
  const headerVersion = request.headers.get("MCP-Protocol-Version");
  const modern = typeof bodyVersion === "string" || (headerVersion !== null && MODERN_VERSIONS.includes(headerVersion));

  try {
    if (modern) validateModern(request, msg.method, params, typeof bodyVersion === "string" ? bodyVersion : undefined);
    const result = await dispatch(msg.method, params, deps, modern);
    return { status: 200, body: { jsonrpc: "2.0", id: msg.id, result: modern ? { resultType: "complete", ...result } : result } };
  } catch (error) {
    if (error instanceof RpcError) return { status: error.httpStatus, body: errorBody(msg.id, error) };
    console.error("mcp: internal error:", error instanceof Error ? error.message : String(error));
    return { status: 500, body: errorBody(msg.id, new RpcError(-32603, "Internal error")) };
  }
}

export async function handleMcp(request: Request, deps: McpDeps): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return reply(errorBody(null, new RpcError(E_PARSE, "Parse error")), 400);
  }

  // Batches only exist in the oldest legacy revisions.
  if (Array.isArray(payload)) {
    if (payload.length === 0) return reply(errorBody(null, new RpcError(E_INVALID_REQUEST, "Empty batch")), 400);
    const results = await Promise.all(payload.map((item) => handleMessage(request, item, deps)));
    const bodies = results.map((r) => r.body).filter((b): b is Json => b !== null);
    return bodies.length === 0 ? new Response(null, { status: 202 }) : reply(bodies);
  }

  const result = await handleMessage(request, payload, deps);
  return result.body === null ? new Response(null, { status: result.status }) : reply(result.body, result.status);
}
