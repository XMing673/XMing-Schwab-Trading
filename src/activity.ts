/**
 * Turns Schwab's ACCT_ACTIVITY stream messages into notifications a person can read.
 */

export interface ActivityEvent {
  account: string;
  eventType: string;
  orderId: string;
}

export type NotifyKind = "filled" | "rejected";
export type Lang = "zh" | "en";

export interface NotificationText {
  title: string;
  body: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Pulls order events out of one streamer message. Unknown shapes yield an empty list. */
export function extractActivityEvents(message: unknown): ActivityEvent[] {
  const data = asRecord(message)?.data;
  if (!Array.isArray(data)) return [];
  const events: ActivityEvent[] = [];
  for (const entry of data) {
    const item = asRecord(entry);
    if (!item || item.service !== "ACCT_ACTIVITY" || !Array.isArray(item.content)) continue;
    for (const raw of item.content) {
      const content = asRecord(raw);
      if (!content) continue;
      let eventType = typeof content["2"] === "string" ? content["2"] : "";
      let orderId = "";
      if (typeof content["3"] === "string" && content["3"]) {
        try {
          const payload = asRecord(JSON.parse(content["3"]));
          if (payload) {
            orderId = String(payload.SchwabOrderID ?? payload.orderId ?? "");
            const baseType = asRecord(payload.BaseEvent)?.EventType;
            if (typeof baseType === "string" && baseType) eventType = baseType;
          }
        } catch {
          // not JSON; fall through with what we have
        }
      }
      if (!eventType || !orderId) continue;
      events.push({ account: String(content["1"] ?? ""), eventType, orderId });
    }
  }
  return events;
}

export function classifyEvent(eventType: string): NotifyKind | null {
  if (eventType === "OrderFillCompleted") return "filled";
  if (/reject/i.test(eventType)) return "rejected";
  return null;
}

const INSTRUCTIONS_ZH: Record<string, string> = {
  BUY: "买入",
  SELL: "卖出",
  BUY_TO_OPEN: "买入开仓",
  BUY_TO_CLOSE: "买入平仓",
  SELL_TO_OPEN: "卖出开仓",
  SELL_TO_CLOSE: "卖出平仓",
  SELL_SHORT: "卖空",
  BUY_TO_COVER: "买入回补",
};

function fillPrice(order: Record<string, unknown>): number | null {
  let quantity = 0;
  let notional = 0;
  const activities = Array.isArray(order.orderActivityCollection) ? order.orderActivityCollection : [];
  for (const activity of activities) {
    const legs = asRecord(activity)?.executionLegs;
    if (!Array.isArray(legs)) continue;
    for (const leg of legs) {
      const price = Number(asRecord(leg)?.price);
      const qty = Number(asRecord(leg)?.quantity);
      if (Number.isFinite(price) && Number.isFinite(qty) && qty > 0) {
        quantity += qty;
        notional += price * qty;
      }
    }
  }
  if (quantity > 0) return notional / quantity;
  const fallback = Number(order.price);
  return Number.isFinite(fallback) && fallback > 0 ? fallback : null;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

/** Describes an order fetched from /trader/v1/accounts/{hash}/orders/{id}. Returns null if it has no leg. */
export function describeOrder(order: unknown, kind: NotifyKind, lang: Lang): NotificationText | null {
  const record = asRecord(order);
  const leg = asRecord(Array.isArray(record?.orderLegCollection) ? record.orderLegCollection[0] : null);
  const instrument = asRecord(leg?.instrument);
  const symbol = typeof instrument?.symbol === "string" ? instrument.symbol : "";
  if (!record || !leg || !symbol) return null;

  const instruction = String(leg.instruction ?? "").toUpperCase();
  const isOption = String(instrument?.assetType ?? "").toUpperCase() === "OPTION";
  const filled = Number(record.filledQuantity);
  const quantity = kind === "filled" && Number.isFinite(filled) && filled > 0 ? filled : Number(record.quantity ?? leg.quantity ?? 0);
  const price = kind === "filled" ? fillPrice(record) : null;
  const priceText = price === null ? "" : ` @ ${price.toFixed(2)}`;

  if (lang === "zh") {
    const action = INSTRUCTIONS_ZH[instruction] ?? instruction;
    const unit = isOption ? "张" : "股";
    const reason = typeof record.statusDescription === "string" && record.statusDescription ? `：${record.statusDescription}` : "";
    return kind === "filled"
      ? { title: `成交 · ${symbol}`, body: `${action} ${formatNumber(quantity)} ${unit}${priceText}` }
      : { title: `订单被拒 · ${symbol}`, body: `${action} ${formatNumber(quantity)} ${unit}${reason}` };
  }
  const action = instruction.replace(/_/g, " ");
  const reason = typeof record.statusDescription === "string" && record.statusDescription ? `: ${record.statusDescription}` : "";
  return kind === "filled"
    ? { title: `Filled · ${symbol}`, body: `${action} ${formatNumber(quantity)}${priceText}` }
    : { title: `Order rejected · ${symbol}`, body: `${action} ${formatNumber(quantity)}${reason}` };
}

/** Used when the order details could not be fetched. */
export function describeEvent(event: ActivityEvent, kind: NotifyKind, lang: Lang): NotificationText {
  if (lang === "zh") {
    return kind === "filled"
      ? { title: "订单已成交", body: `订单号 ${event.orderId}` }
      : { title: "订单被拒", body: `订单号 ${event.orderId}` };
  }
  return kind === "filled"
    ? { title: "Order filled", body: `Order ${event.orderId}` }
    : { title: "Order rejected", body: `Order ${event.orderId}` };
}

/** Weekdays 07:00-20:05 New York time: the sessions in which Schwab's API accepts and fills orders. */
export function inTradingWindow(now: Date): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hourCycle: "h23",
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(now);
  let weekday = "";
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === "weekday") weekday = part.value;
    if (part.type === "hour") hour = Number(part.value);
    if (part.type === "minute") minute = Number(part.value);
  }
  if (weekday === "Sat" || weekday === "Sun") return false;
  const time = hour * 100 + minute;
  return time >= 700 && time <= 2005;
}
