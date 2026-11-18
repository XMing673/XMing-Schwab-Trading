import { json } from "./util.ts";

/**
 * TradingView's "charts storage" REST API (version 1.1), backed by the Durable Object's SQLite.
 * Covers chart layouts, study templates, drawing templates and per-layout drawings.
 */

const MAX_CONTENT_BYTES = 1_800_000; // SQLite rows in a Durable Object are capped at 2 MB.

const ok = (extra: Record<string, unknown> = {}) => json({ status: "ok", ...extra });
const fail = (message: string) => json({ status: "error", message });

async function gzip(text: string): Promise<ArrayBuffer> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

async function gunzip(data: ArrayBuffer): Promise<string> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}

function formText(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
}

export class ChartStore {
  private readonly sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS charts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client TEXT NOT NULL, user TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '', symbol TEXT NOT NULL DEFAULT '', resolution TEXT NOT NULL DEFAULT '',
      content BLOB NOT NULL, updated_at INTEGER NOT NULL)`);
    sql.exec(`CREATE INDEX IF NOT EXISTS charts_owner ON charts (client, user)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS study_templates (
      client TEXT NOT NULL, user TEXT NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL,
      PRIMARY KEY (client, user, name))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS drawing_templates (
      client TEXT NOT NULL, user TEXT NOT NULL, tool TEXT NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL,
      PRIMARY KEY (client, user, tool, name))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS drawings (
      client TEXT NOT NULL, user TEXT NOT NULL, layout TEXT NOT NULL, chart TEXT NOT NULL,
      kind TEXT NOT NULL, item_id TEXT NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY (client, user, layout, chart, kind, item_id))`);
  }

  async handle(request: Request, url: URL): Promise<Response> {
    const match = /^\/storage\/1\.1\/(charts|study_templates|drawing_templates|drawings)$/.exec(url.pathname);
    if (!match) return json({ status: "error", message: "Not found" }, 404);
    const client = url.searchParams.get("client") ?? "";
    const user = url.searchParams.get("user") ?? "";
    if (!client) return fail("Wrong client id");
    if (!user) return fail("Wrong user id");
    if (!["GET", "POST", "DELETE"].includes(request.method)) return fail("Wrong request");

    try {
      switch (match[1]) {
        case "charts":
          return await this.charts(request, url, client, user);
        case "study_templates":
          return await this.studyTemplates(request, url, client, user);
        case "drawing_templates":
          return await this.drawingTemplates(request, url, client, user);
        default:
          return await this.drawings(request, url, client, user);
      }
    } catch (error) {
      console.error("storage error:", error instanceof Error ? error.message : String(error));
      return fail("Storage error");
    }
  }

  private async charts(request: Request, url: URL, client: string, user: string): Promise<Response> {
    const chartId = url.searchParams.get("chart") ?? "";

    if (request.method === "GET") {
      if (!chartId) {
        const rows = this.sql
          .exec("SELECT id, name, symbol, resolution, updated_at FROM charts WHERE client = ? AND user = ? ORDER BY updated_at DESC", client, user)
          .toArray();
        return ok({
          data: rows.map((r) => ({ id: r.id, name: r.name, symbol: r.symbol, resolution: r.resolution, timestamp: r.updated_at })),
        });
      }
      const row = this.sql
        .exec("SELECT id, name, content, updated_at FROM charts WHERE client = ? AND user = ? AND id = ?", client, user, Number(chartId))
        .toArray()[0];
      if (!row) return fail("Chart not found");
      const content = await gunzip(row.content as ArrayBuffer);
      return ok({ data: { id: row.id, name: row.name, timestamp: row.updated_at, content } });
    }

    if (request.method === "DELETE") {
      if (!chartId) return fail("Wrong chart id");
      const cursor = this.sql.exec("DELETE FROM charts WHERE client = ? AND user = ? AND id = ?", client, user, Number(chartId));
      if (cursor.rowsWritten === 0) return fail("Chart not found");
      this.sql.exec("DELETE FROM drawings WHERE client = ? AND user = ? AND layout = ?", client, user, chartId);
      return ok();
    }

    const form = await request.formData();
    const content = formText(form, "content");
    if (!content) return fail("No content to save");
    const packed = await gzip(content);
    if (packed.byteLength > MAX_CONTENT_BYTES) return fail("Chart layout is too large to save");
    const name = formText(form, "name");
    const symbol = formText(form, "symbol");
    const resolution = formText(form, "resolution");
    const now = Math.floor(Date.now() / 1000);

    if (!chartId) {
      const row = this.sql
        .exec(
          "INSERT INTO charts (client, user, name, symbol, resolution, content, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
          client, user, name, symbol, resolution, packed, now,
        )
        .one();
      return ok({ id: row.id });
    }
    const cursor = this.sql.exec(
      "UPDATE charts SET name = ?, symbol = ?, resolution = ?, content = ?, updated_at = ? WHERE client = ? AND user = ? AND id = ?",
      name, symbol, resolution, packed, now, client, user, Number(chartId),
    );
    return cursor.rowsWritten === 0 ? fail("Chart not found") : ok();
  }

  private async studyTemplates(request: Request, url: URL, client: string, user: string): Promise<Response> {
    const template = url.searchParams.get("template") ?? "";

    if (request.method === "GET") {
      if (!template) {
        const rows = this.sql.exec("SELECT name FROM study_templates WHERE client = ? AND user = ? ORDER BY name", client, user).toArray();
        return ok({ data: rows.map((r) => ({ name: r.name })) });
      }
      const row = this.sql
        .exec("SELECT name, content FROM study_templates WHERE client = ? AND user = ? AND name = ?", client, user, template)
        .toArray()[0];
      return row ? ok({ data: { name: row.name, content: row.content } }) : fail("StudyTemplate not found");
    }

    if (request.method === "DELETE") {
      const cursor = this.sql.exec("DELETE FROM study_templates WHERE client = ? AND user = ? AND name = ?", client, user, template);
      return cursor.rowsWritten === 0 ? fail("StudyTemplate not found") : ok();
    }

    const form = await request.formData();
    const name = formText(form, "name");
    const content = formText(form, "content");
    if (!content) return fail("No content to save");
    if (!name) return fail("Name of template should not be empty");
    if (content.length > MAX_CONTENT_BYTES) return fail("Template is too large to save");
    this.sql.exec(
      "INSERT INTO study_templates (client, user, name, content) VALUES (?, ?, ?, ?) ON CONFLICT (client, user, name) DO UPDATE SET content = excluded.content",
      client, user, name, content,
    );
    return ok();
  }

  private async drawingTemplates(request: Request, url: URL, client: string, user: string): Promise<Response> {
    const tool = url.searchParams.get("tool") ?? "";
    const name = url.searchParams.get("name") ?? "";

    if (request.method === "GET") {
      if (!name) {
        const rows = this.sql
          .exec("SELECT name FROM drawing_templates WHERE client = ? AND user = ? AND tool = ? ORDER BY name", client, user, tool)
          .toArray();
        return ok({ data: rows.map((r) => r.name) });
      }
      const row = this.sql
        .exec("SELECT name, content FROM drawing_templates WHERE client = ? AND user = ? AND tool = ? AND name = ?", client, user, tool, name)
        .toArray()[0];
      return row ? ok({ data: { name: row.name, content: row.content } }) : fail("Drawing Template not found");
    }

    if (request.method === "DELETE") {
      const cursor = this.sql.exec(
        "DELETE FROM drawing_templates WHERE client = ? AND user = ? AND tool = ? AND name = ?",
        client, user, tool, name,
      );
      return cursor.rowsWritten === 0 ? fail("Drawing Template not found") : ok();
    }

    const form = await request.formData();
    const content = formText(form, "content");
    if (!content) return fail("No content to save");
    if (!name) return fail("Name of template should not be empty");
    if (content.length > MAX_CONTENT_BYTES) return fail("Template is too large to save");
    this.sql.exec(
      "INSERT INTO drawing_templates (client, user, tool, name, content) VALUES (?, ?, ?, ?, ?) ON CONFLICT (client, user, tool, name) DO UPDATE SET content = excluded.content",
      client, user, tool, name, content,
    );
    return ok();
  }

  /**
   * Drawings are saved as deltas: each POST carries only the drawings that changed, with
   * null meaning "deleted". They are stored one row per drawing and reassembled on load.
   */
  private async drawings(request: Request, url: URL, client: string, user: string): Promise<Response> {
    const layout = url.searchParams.get("layout") ?? "";
    const chart = url.searchParams.get("chart") ?? "";

    if (request.method === "GET") {
      const rows = this.sql
        .exec("SELECT kind, item_id, state FROM drawings WHERE client = ? AND user = ? AND layout = ? AND chart = ?", client, user, layout, chart)
        .toArray();
      const state: { sources: Record<string, unknown>; drawing_groups: Record<string, unknown>; clientId: string } = {
        sources: {},
        drawing_groups: {},
        clientId: client,
      };
      for (const row of rows) {
        const target = row.kind === "g" ? state.drawing_groups : state.sources;
        target[row.item_id as string] = JSON.parse(row.state as string);
      }
      return ok({ data: { state: JSON.stringify(state) } });
    }

    if (request.method === "DELETE") {
      this.sql.exec("DELETE FROM drawings WHERE client = ? AND user = ? AND layout = ? AND chart = ?", client, user, layout, chart);
      return ok();
    }

    if (!layout) return fail("Unnamed chart cannot be saved");
    const form = await request.formData();
    let state: { sources?: Record<string, unknown> | null; drawing_groups?: Record<string, unknown> | null };
    try {
      state = JSON.parse(formText(form, "state") || "{}");
    } catch {
      return fail("Invalid drawings state");
    }
    this.mergeDrawings(client, user, layout, chart, "s", state.sources);
    this.mergeDrawings(client, user, layout, chart, "g", state.drawing_groups);
    return ok();
  }

  private mergeDrawings(
    client: string, user: string, layout: string, chart: string, kind: "s" | "g",
    items: Record<string, unknown> | null | undefined,
  ): void {
    if (!items || typeof items !== "object") return;
    for (const [id, value] of Object.entries(items)) {
      if (value === null || value === undefined) {
        this.sql.exec(
          "DELETE FROM drawings WHERE client = ? AND user = ? AND layout = ? AND chart = ? AND kind = ? AND item_id = ?",
          client, user, layout, chart, kind, id,
        );
        continue;
      }
      const serialized = JSON.stringify(value);
      if (serialized.length > MAX_CONTENT_BYTES) continue;
      this.sql.exec(
        `INSERT INTO drawings (client, user, layout, chart, kind, item_id, state) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (client, user, layout, chart, kind, item_id) DO UPDATE SET state = excluded.state`,
        client, user, layout, chart, kind, id, serialized,
      );
    }
  }
}
