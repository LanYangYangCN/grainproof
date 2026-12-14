// L3 — 外部执行器。判定必须由「真的跑一遍」得出，不能由本工具自己推理出来。
//
// 用系统 sqlite3 CLI 当外部基准：它的 JOIN / GROUP BY / AVG 语义不是我们实现的，
// 所以「你的值是 X」这句话有独立来源。sqlite3 缺失时一律 unknown(3)，不降级成猜测。

import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export class ExecError extends Error {
  constructor(message, stderr) {
    super(message);
    this.name = 'ExecError';
    this.stderr = stderr;
  }
}

export function sqliteAvailable() {
  try {
    const out = execFileSync('sqlite3', ['--version'], { encoding: 'utf8' });
    return /\d+\.\d+\.\d+/.test(out);
  } catch {
    return false;
  }
}

// 只保留版本号本身：完整串里带编译哈希，换台机器就不同，示例无法逐字节复现
export function sqliteVersion() {
  try {
    const out = execFileSync('sqlite3', ['--version'], { encoding: 'utf8' }).trim();
    const m = out.match(/^(\d+\.\d+\.\d+)/);
    return m ? m[1] : out;
  } catch {
    return null;
  }
}

export function openDb(ddlSql, dataSql) {
  const dir = mkdtempSync(join(tmpdir(), 'grainproof-'));
  const path = join(dir, 'grain.sqlite');
  const script = `${ddlSql}\n;\n${dataSql || ''}\n`;
  try {
    execFileSync('sqlite3', [path], { input: script, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw new ExecError('failed to build the fixture database', String(err.stderr || err.message));
  }
  return {
    path,
    dir,
    close() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function runJson(db, sql) {
  let out;
  try {
    out = execFileSync('sqlite3', ['-json', db.path, sql], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    throw new ExecError(`sqlite3 rejected the query: ${firstLine(String(err.stderr || err.message))}`, String(err.stderr || ''));
  }
  const text = out.trim();
  if (text === '') return [];
  try {
    return JSON.parse(text);
  } catch {
    throw new ExecError(`sqlite3 returned non-JSON output: ${firstLine(text)}`, text);
  }
}

export function runScalar(db, sql) {
  const rows = runJson(db, sql);
  if (rows.length === 0) return null;
  const keys = Object.keys(rows[0]);
  return rows[0][keys[0]];
}

// 只读探针：表名、行数
export function tableRowCounts(db, tables) {
  const out = new Map();
  for (const t of tables) {
    const v = runScalar(db, `SELECT COUNT(*) AS n FROM "${t}"`);
    out.set(t, Number(v));
  }
  return out;
}

function firstLine(s) {
  return String(s).split('\n')[0].trim();
}

export function writeSqlFile(path, sql) {
  writeFileSync(path, sql, 'utf8');
  return path;
}
