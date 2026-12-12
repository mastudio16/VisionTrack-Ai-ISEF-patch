import pg from "pg";
import bcrypt from "bcryptjs";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const { Pool } = pg;

type LocalRow = Record<string, unknown>;
type LocalStore = Record<string, LocalRow[]>;

const localDbPath = process.env["LOCAL_DB_FILE"]
  ? path.resolve(process.env["LOCAL_DB_FILE"])
  : path.resolve(process.cwd(), ".vt-local-db.json");

function readLocalStore(): LocalStore {
  if (!existsSync(localDbPath)) return seedLocalStore();
  try {
    return JSON.parse(readFileSync(localDbPath, "utf8")) as LocalStore;
  } catch {
    return seedLocalStore();
  }
}

function seedLocalStore(): LocalStore {
  const store: LocalStore = {
    users: [
      { id: 1, name: "VisionTrack Demo Admin", email: "admin@visiontrackai.site", role: "admin", password_hash: bcrypt.hashSync("Admin@123", 12), created_at: new Date().toISOString() },
      { id: 2, name: "VisionTrack Demo Operator", email: "operator@visiontrackai.site", role: "operator", password_hash: bcrypt.hashSync("Operator@123", 12), created_at: new Date().toISOString() },
      { id: 3, name: "VisionTrack Demo Guardian", email: "guardian@visiontrackai.site", role: "guardian", password_hash: bcrypt.hashSync("User@123", 12), created_at: new Date().toISOString() },
    ],
    missing_persons: [
      { id: 1, demo_slug: "demo-amina", case_code: "VT-3101", name: "Amina Hassan", age: 14, last_seen_location: "Ramses Square, Cairo", last_seen_lat: 30.0626, last_seen_lng: 31.2461, description: "Fictional demo record.", status: "active", guardian_id: 3, priority: 5, created_at: new Date().toISOString() },
      { id: 2, demo_slug: "demo-omar", case_code: "VT-3102", name: "Omar Nabil", age: 67, last_seen_location: "Garden City, Cairo", last_seen_lat: 30.0318, last_seen_lng: 31.2314, description: "Fictional demo record.", status: "active", guardian_id: 3, priority: 10, created_at: new Date().toISOString() },
      { id: 3, demo_slug: "demo-mariam", case_code: "VT-3103", name: "Mariam Saleh", age: 22, last_seen_location: "Zamalek, Cairo", last_seen_lat: 30.0612, last_seen_lng: 31.2197, description: "Fictional demo record.", status: "active", guardian_id: 3, priority: 3, created_at: new Date().toISOString() },
    ],
    hardware_nodes: [
      { id: 1, node_id: "VisionBox-01", node_type: "fixed_box", location_name: "Ramses Square", lat: 30.0626, lng: 31.2461, status: "offline" },
      { id: 2, node_id: "VisionBox-02", node_type: "fixed_box", location_name: "Garden City Camera", lat: 30.0318, lng: 31.2314, status: "offline" },
      { id: 3, node_id: "VisionDrone-02", node_type: "drone", location_name: "Garden City search zone", lat: 30.0318, lng: 31.2314, status: "offline" },
      { id: 4, node_id: "GuardianTag-03", node_type: "wearable", location_name: "Zamalek promenade", lat: 30.0612, lng: 31.2197, status: "offline" },
    ],
    hardware_node_health: [],
    hardware_camera_zones: [],
    vision_track_states: [],
    detections: [],
    users_devices: [],
    contact_submissions: [],
    traffic_analyses: [],
  };
  mkdirSync(path.dirname(localDbPath), { recursive: true });
  writeFileSync(localDbPath, JSON.stringify(store, null, 2), "utf8");
  return store;
}

let localStore = readLocalStore();

function persistLocalStore() {
  mkdirSync(path.dirname(localDbPath), { recursive: true });
  writeFileSync(localDbPath, JSON.stringify(localStore, null, 2), "utf8");
}

function nextId(table: string): number {
  const rows = localStore[table] ?? [];
  return rows.reduce((max, row) => Math.max(max, typeof row["id"] === "number" ? row["id"] as number : 0), 0) + 1;
}

function tableFromSql(sql: string): string | null {
  const match = /(?:FROM|INTO|UPDATE)\s+(?:ONLY\s+)?([a-zA-Z_][a-zA-Z0-9_]*)/i.exec(sql);
  return match?.[1]?.toLowerCase() ?? null;
}

function applyWhere(rows: LocalRow[], sql: string, params: unknown[]): LocalRow[] {
  let filtered = rows;
  for (let index = 0; index < params.length; index += 1) {
    const param = `$${index + 1}`;
    if (!sql.includes(param)) continue;
    const before = sql.slice(0, sql.indexOf(param));
    const columnMatch = /([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:=|IN)\s*[^)]*$/.exec(before);
    const column = columnMatch?.[1]?.toLowerCase();
    if (column) filtered = filtered.filter((row) => row[column] === params[index]);
  }
  return filtered;
}

async function localQuery<T = any>(text: string, params: unknown[] = []) {
  const sql = text.replace(/\s+/g, " ").trim();
  const upper = sql.toUpperCase();

  if (/^SELECT\s+1(?:\b|;)/i.test(sql)) {
    return { rows: [{ "1": 1 }] as unknown as T[], rowCount: 1 };
  }
  if (/^BEGIN|^COMMIT|^ROLLBACK/i.test(upper)) {
    return { rows: [] as T[], rowCount: 0 };
  }
  if (/^SELECT\s+EXISTS/i.test(sql)) {
    return { rows: [{ exists: false }] as unknown as T[], rowCount: 1 };
  }

  if (/^SELECT/i.test(sql)) {
    const table = tableFromSql(sql);
    if (!table) return { rows: [] as T[], rowCount: 0 };
    let rows = applyWhere(localStore[table] ?? [], sql, params);
    if (/WHERE\s+node_id\s*=\s*\$[0-9]+/i.test(sql) && params[0]) {
      rows = rows.filter((row) => row["node_id"] === params[0]);
    }
    if (/WHERE\s+email\s*=\s*\$[0-9]+/i.test(sql) && params[0]) {
      rows = rows.filter((row) => row["email"] === params[0]);
    }
    if (/WHERE\s+id\s*=\s*\$[0-9]+/i.test(sql) && params[0]) {
      rows = rows.filter((row) => Number(row["id"]) === Number(params[0]));
    }
    const limitMatch = /LIMIT\s+(\d+)/i.exec(sql);
    if (limitMatch) rows = rows.slice(0, Number(limitMatch[1]));
    const columnBlock = sql.slice(/SELECT/i.exec(sql)!.index + 6, /FROM/i.exec(sql)?.index ?? sql.length).trim();
    if (!columnBlock.includes("*") && columnBlock.length < 500) {
      const columns = columnBlock.split(",").map((part) => {
        const aliases = /\bAS\s+([a-zA-Z_][a-zA-Z0-9_]*)/i.exec(part);
        if (aliases) return aliases[1];
        const simple = /([a-zA-Z_][a-zA-Z0-9_]*)\s*$/.exec(part);
        return simple?.[1] ?? "";
      }).filter(Boolean);
      if (columns.length && !columns.some((column) => column?.toLowerCase() === "exists")) {
        rows = rows.map((row) => Object.fromEntries(columns.filter((column): column is string => !!column).map((column) => [column, row[column] ?? row[column.toLowerCase()]])));
      }
    }
    return { rows: rows as unknown as T[], rowCount: rows.length };
  }

  const insertMatch = /INSERT\s+INTO\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([^)]+)\)/i.exec(sql);
  if (insertMatch) {
    const table = (insertMatch[1] ?? "").toLowerCase();
    const columns = (insertMatch[2] ?? "").split(",").map((column) => column.trim().split(/\s+/)[0]?.replace(/["`]/g, "") ?? "");
    const row: LocalRow = {};
    columns.forEach((column, index) => {
      if (params[index] !== undefined) row[column] = params[index] instanceof Date ? params[index].toISOString() : params[index];
    });
    if (row["id"] === undefined) row["id"] = nextId(table);
    for (const column of ["created_at", "updated_at", "detected_at", "last_seen"]) {
      if (columns.includes(column) && row[column] === undefined) row[column] = new Date().toISOString();
    }
    localStore[table] ??= [];
    const conflictMatch = /ON\s+CONFLICT\s*\(([^)]+)\)/i.exec(sql);
    const conflictColumn = conflictMatch?.[1]?.trim().split(",")[0]?.trim();
    const existingIndex = conflictColumn
      ? localStore[table].findIndex((item) => conflictColumn && item[conflictColumn] === row[conflictColumn])
      : -1;
    if (existingIndex >= 0) {
      localStore[table][existingIndex] = { ...localStore[table][existingIndex], ...row };
    } else {
      localStore[table].push(row);
    }
    persistLocalStore();
    return { rows: [row] as unknown as T[], rowCount: 1 };
  }

  const updateMatch = /UPDATE\s+([a-zA-Z_][a-zA-Z0-9_]*)/i.exec(sql);
  if (updateMatch) {
    const table = (updateMatch[1] ?? "").toLowerCase();
    let rows = applyWhere(localStore[table] ?? [], sql, params);
    rows.forEach((row) => {
      const setBlock = sql.slice(sql.indexOf("SET") + 3, /WHERE/i.test(sql) ? sql.search(/WHERE/i) : sql.length);
      setBlock.split(",").forEach((assignment) => {
        const match = /^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(.*)$/.exec(assignment);
        if (!match) return;
        const paramMatch = /\$(\d+)/.exec(match[2] ?? "");
        if (paramMatch) {
          const paramIndex = Number(paramMatch[1]) - 1;
          const key = match[1];
          if (key) row[key] = params[paramIndex] instanceof Date ? params[paramIndex].toISOString() : params[paramIndex];
        }
      });
    });
    persistLocalStore();
    return { rows: [] as T[], rowCount: rows.length };
  }

  const deleteMatch = /DELETE\s+FROM\s+([a-zA-Z_][a-zA-Z0-9_]*)/i.exec(sql);
  if (deleteMatch) {
    const table = (deleteMatch[1] ?? "").toLowerCase();
    const before = localStore[table] ?? [];
    const kept = before.filter((row) => !applyWhere([row], sql, params).length);
    localStore[table] = kept;
    persistLocalStore();
    return { rows: [] as T[], rowCount: before.length - kept.length };
  }

  return { rows: [] as T[], rowCount: 0 };
}

const localPool = {
  async query<T = any>(text: string, params: unknown[] = []) {
    return localQuery<T>(text, params);
  },
  async connect() {
    return {
      query: localQuery,
      release() {},
    };
  },
  on() {},
  async end() {},
};

type LocalQueryResult<T> = { rows: T[]; rowCount: number | null };
type LocalPoolLike = {
  query<T = any>(text: string, params?: unknown[]): Promise<LocalQueryResult<T>>;
  connect(): Promise<{
    query<T = any>(text: string, params?: unknown[]): Promise<LocalQueryResult<T>>;
    release(): void;
  }>;
  on(event: "error", listener: (error: Error) => void): void;
  end(): Promise<void>;
};

let pool: LocalPoolLike;
let closePool: () => Promise<void>;

if (!process.env["DATABASE_URL"]) {
  console.log(`Local JSON database fallback: ${localDbPath}`);
  pool = localPool as unknown as LocalPoolLike;
  closePool = async () => {};
} else {
  const postgresPool = new Pool({
    connectionString: process.env["DATABASE_URL"],
    max: 10,
    idleTimeoutMillis: 30_000,
  });
  postgresPool.on("error", (error) => {
    console.error("Unexpected PostgreSQL pool error:", error.message);
  });
  pool = postgresPool as unknown as LocalPoolLike;
  closePool = async () => {
    await postgresPool.end();
  };
}

export { pool, closePool };
