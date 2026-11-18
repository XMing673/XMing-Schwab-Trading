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
