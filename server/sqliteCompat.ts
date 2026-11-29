import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Database as SqlJsDatabase, SqlJsStatic, SqlValue } from 'sql.js';

export interface SqliteRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface SqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): SqliteRunResult;
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type NodeSqliteModule = {
  DatabaseSync: new (location: string) => SqliteDatabase;
};

let activeEngine: 'node:sqlite' | 'sql.js' | null = null;
let nodeSqliteMod: NodeSqliteModule | null = null;
let sqlJsStatic: SqlJsStatic | null = null;

function normalizeParams(params: unknown[]): SqlValue[] {
  return params.map((val) => {
    if (val === undefined || val === null) return null;
    if (typeof val === 'number' || typeof val === 'string') return val;
    if (typeof val === 'boolean') return val ? 1 : 0;
    if (val instanceof Uint8Array) return val;
    return String(val);
  });
}

function createSqlJsWrapper(dbPath: string, SQL: SqlJsStatic): SqliteDatabase {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const initialBytes = fs.existsSync(dbPath) ? fs.readFileSync(dbPath) : null;
  const rawDb: SqlJsDatabase = initialBytes && initialBytes.length > 0
    ? new SQL.Database(initialBytes)
    : new SQL.Database();
  let inTransaction = false;

  const persist = () => {
    const data = Buffer.from(rawDb.export());
    const tmpPath = `${dbPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, dbPath);
  };

  return {
    exec(sql: string) {
      const upper = sql.trim().toUpperCase();
      if (upper === 'BEGIN' || upper.startsWith('BEGIN ')) {
        inTransaction = true;
        rawDb.exec(sql);
        return;
      }
      if (upper === 'COMMIT' || upper.startsWith('COMMIT ') || upper === 'END' || upper.startsWith('END ')) {
        rawDb.exec(sql);
        inTransaction = false;
        persist();
        return;
      }
      if (upper === 'ROLLBACK' || upper.startsWith('ROLLBACK ')) {
        try {
          rawDb.exec(sql);
        } finally {
          inTransaction = false;
        }
        return;
      }
      rawDb.exec(sql);
      if (!inTransaction && /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|REPLACE)\b/i.test(sql)) {
        persist();
      }
    },
    prepare(sql: string): SqliteStatement {
      return {
        get(...params: unknown[]) {
          const stmt = rawDb.prepare(sql);
          try {
            const norm = normalizeParams(params);
            if (norm.length > 0) stmt.bind(norm);
            if (!stmt.step()) return undefined;
            return stmt.getAsObject();
          } finally {
            stmt.free();
          }
        },
        all(...params: unknown[]) {
          const stmt = rawDb.prepare(sql);
          const rows: Record<string, SqlValue>[] = [];
          try {
            const norm = normalizeParams(params);
            if (norm.length > 0) stmt.bind(norm);
            while (stmt.step()) {
              rows.push(stmt.getAsObject());
            }
            return rows;
          } finally {
            stmt.free();
          }
        },
        run(...params: unknown[]): SqliteRunResult {
          const norm = normalizeParams(params);
          rawDb.run(sql, norm);
          const changes = rawDb.getRowsModified();
          let lastInsertRowid = 0;
          const idStmt = rawDb.prepare('SELECT last_insert_rowid() AS id');
          try {
            if (idStmt.step()) {
              const row = idStmt.getAsObject();
              lastInsertRowid = Number(row.id || 0);
            }
          } finally {
            idStmt.free();
          }
          if (!inTransaction) {
            persist();
          }
          return { changes, lastInsertRowid };
        },
      };
    },
    close() {
      try {
        persist();
      } finally {
        rawDb.close();
      }
    },
  };
}

export async function initSqliteEngine(): Promise<'node:sqlite' | 'sql.js'> {
  if (activeEngine) return activeEngine;

  if (process.env.FORCE_SQLJS !== 'true') {
    try {
      const mod = (await import('node:sqlite')) as unknown as NodeSqliteModule;
      if (mod && typeof mod.DatabaseSync === 'function') {
        const probe = new mod.DatabaseSync(':memory:');
        probe.exec('SELECT 1;');
        probe.close();
        nodeSqliteMod = mod;
        activeEngine = 'node:sqlite';
        return activeEngine;
      }
    } catch {
      // node:sqlite is unavailable or requires flags (e.g., Node 20 or Node 22 < 22.13)
    }
  }

  const req = createRequire(import.meta.url);
  const wasmPath = req.resolve('sql.js/dist/sql-wasm.wasm');
  const initSqlJs = (await import('sql.js')).default;
  sqlJsStatic = await initSqlJs({
    locateFile: () => wasmPath,
  });
  activeEngine = 'sql.js';
  return activeEngine;
}

export function getActiveSqliteEngine(): 'node:sqlite' | 'sql.js' {
  return activeEngine ?? 'node:sqlite';
}

export function openSqliteDatabase(dbPath: string): SqliteDatabase {
  if (!activeEngine) {
    throw new Error('SQLite engine not initialized. Call initSqliteEngine() before opening databases.');
  }
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  if (activeEngine === 'node:sqlite' && nodeSqliteMod) {
    const db = new nodeSqliteMod.DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000;');
    return db;
  }
  if (!sqlJsStatic) {
    throw new Error('sql.js fallback failed to initialize.');
  }
  return createSqlJsWrapper(dbPath, sqlJsStatic);
}
