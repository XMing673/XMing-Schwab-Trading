/**
 * Tracks what the browser has asked the Schwab streamer for, so the same set can be
 * re-sent after the upstream WebSocket reconnects.
 *
 * Schwab's commands: SUBS replaces a service's keys, ADD appends keys, UNSUBS removes
 * keys, VIEW changes the field list.
 */

export interface StreamCommand {
  service: string;
  command: string;
  parameters: Record<string, unknown>;
}

export function parseCommand(input: unknown): StreamCommand | { error: string } {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { error: "Body must be a JSON object" };
  }
  const raw = input as Record<string, unknown>;
  const service = typeof raw.service === "string" ? raw.service.trim().toUpperCase() : "";
  const command = typeof raw.command === "string" ? raw.command.trim().toUpperCase() : "";
  if (!service || !command) return { error: "Mandatory fields 'service' and 'command' cannot be empty" };
  const params = raw.parameters;
  const parameters =
    params !== null && typeof params === "object" && !Array.isArray(params) ? { ...(params as Record<string, unknown>) } : {};
  return { service, command, parameters };
}

/** Accepts either one command object or `{ requests: [...] }` so multiple services can be updated in one round-trip. */
export function parseCommands(input: unknown): StreamCommand[] | { error: string } {
  if (input !== null && typeof input === "object" && !Array.isArray(input) && Array.isArray((input as Record<string, unknown>).requests)) {
    const list = (input as { requests: unknown[] }).requests;
    if (list.length === 0) return { error: "Field 'requests' cannot be empty" };
    const out: StreamCommand[] = [];
    for (const item of list) {
      const parsed = parseCommand(item);
      if ("error" in parsed) return parsed;
      out.push(parsed);
    }
    return out;
  }
  const single = parseCommand(input);
  return "error" in single ? single : [single];
}

/** Splits "a, b ,a" into ["a", "b"]. Inner spaces are kept: option symbols contain them. */
export function splitList(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed) seen.add(trimmed);
  }
  return [...seen];
}

function mergeFields(current: string, incoming: string[]): string {
  const all = new Set([...splitList(current), ...incoming]);
  return [...all].sort((a, b) => Number(a) - Number(b)).join(",");
}

export class SubscriptionRegistry {
  private readonly services = new Map<string, { keys: Set<string>; fields: string }>();

  /** Records a command. Returns false for commands that carry no subscription state. */
  apply(cmd: StreamCommand): boolean {
    const keys = splitList(cmd.parameters.keys);
    const fields = splitList(cmd.parameters.fields);
    const existing = this.services.get(cmd.service);

    switch (cmd.command) {
      case "SUBS":
        if (keys.length === 0) this.services.delete(cmd.service);
        else this.services.set(cmd.service, { keys: new Set(keys), fields: mergeFields("", fields) });
        return true;
      case "ADD":
        if (keys.length === 0) return true;
        if (existing) {
          for (const key of keys) existing.keys.add(key);
          existing.fields = mergeFields(existing.fields, fields);
        } else {
          this.services.set(cmd.service, { keys: new Set(keys), fields: mergeFields("", fields) });
        }
        return true;
      case "UNSUBS":
        if (!existing) return true;
        if (keys.length === 0) {
          this.services.delete(cmd.service);
          return true;
        }
        for (const key of keys) existing.keys.delete(key);
        if (existing.keys.size === 0) this.services.delete(cmd.service);
        return true;
      case "VIEW":
        if (existing && fields.length > 0) existing.fields = mergeFields("", fields);
        return true;
      default:
        return false;
    }
  }

  /** One SUBS command per service, enough to rebuild the upstream state from scratch. */
  snapshot(): StreamCommand[] {
    return [...this.services].map(([service, { keys, fields }]) => ({
      service,
      command: "SUBS",
      parameters: { keys: [...keys].join(","), fields },
    }));
  }

  has(service: string): boolean {
    return this.services.has(service);
  }

  serviceNames(): string[] {
    return [...this.services.keys()];
  }

  remove(service: string): void {
    this.services.delete(service);
  }

  clear(): void {
    this.services.clear();
  }

  get keyCount(): number {
    let total = 0;
    for (const { keys } of this.services.values()) total += keys.size;
    return total;
  }
}

/**
 * Keeps the latest merged LEVELONE_* fields per symbol in memory so newly opened or
 * refreshed tabs receive a current quote immediately without waiting for the next trade.
 */
export class QuoteSnapshotCache {
  private readonly services = new Map<string, Map<string, { timestamp: number; fields: Record<string, unknown> }>>();

  ingest(message: unknown): void {
    if (message === null || typeof message !== "object") return;
    const data = (message as { data?: unknown }).data;
    if (!Array.isArray(data)) return;
    for (const item of data) {
      if (item === null || typeof item !== "object") continue;
      const entry = item as { service?: unknown; timestamp?: unknown; content?: unknown };
      if (typeof entry.service !== "string" || !entry.service.startsWith("LEVELONE_") || !Array.isArray(entry.content)) continue;
      const ts = typeof entry.timestamp === "number" ? entry.timestamp : Date.now();
      let byKey = this.services.get(entry.service);
      if (!byKey) {
        byKey = new Map();
        this.services.set(entry.service, byKey);
      }
      for (const raw of entry.content) {
        if (raw === null || typeof raw !== "object") continue;
        const content = raw as Record<string, unknown>;
        const key = typeof content.key === "string" ? content.key : "";
        if (!key) continue;
        const prev = byKey.get(key);
        const fields = prev ? { ...prev.fields, ...content } : { ...content };
        byKey.set(key, { timestamp: ts, fields });
      }
    }
  }

  applyCommand(cmd: StreamCommand): void {
    if (!cmd.service.startsWith("LEVELONE_")) return;
    const byKey = this.services.get(cmd.service);
    if (!byKey) return;
    const keys = splitList(cmd.parameters.keys);
    if (cmd.command === "SUBS") {
      const keep = new Set(keys);
      for (const existingKey of byKey.keys()) {
        if (!keep.has(existingKey)) byKey.delete(existingKey);
      }
      if (byKey.size === 0) this.services.delete(cmd.service);
    } else if (cmd.command === "UNSUBS") {
      if (keys.length === 0) {
        this.services.delete(cmd.service);
        return;
      }
      for (const key of keys) byKey.delete(key);
      if (byKey.size === 0) this.services.delete(cmd.service);
    }
  }

  removeService(service: string): void {
    this.services.delete(service);
  }

  clear(): void {
    this.services.clear();
  }

  snapshotPayload(filterService?: string, filterKeys?: string[]): { data: Array<Record<string, unknown>> } | null {
    const data: Array<Record<string, unknown>> = [];
    const wantedKeys = filterKeys && filterKeys.length > 0 ? new Set(filterKeys) : null;
    for (const [service, byKey] of this.services) {
      if (filterService && service !== filterService) continue;
      let latestTs = 0;
      const content: Array<Record<string, unknown>> = [];
      for (const [key, entry] of byKey) {
        if (wantedKeys && !wantedKeys.has(key)) continue;
        if (entry.timestamp > latestTs) latestTs = entry.timestamp;
        content.push(entry.fields);
      }
      if (content.length > 0) {
        data.push({ service, timestamp: latestTs || Date.now(), command: "SUBS", content });
      }
    }
    return data.length > 0 ? { data } : null;
  }
}
