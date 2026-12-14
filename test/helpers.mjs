// 测试公共件：把「一份 DDL + 一份数据 + 一条查询」跑成一次完整判定。
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyze } from '../src/engine.mjs';

export const SHOP_DDL = `
CREATE TABLE orders (id INTEGER PRIMARY KEY, region TEXT NOT NULL, total INTEGER NOT NULL);
CREATE TABLE items (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), qty INTEGER NOT NULL);
`;

export const SHOP_DATA = `
INSERT INTO orders VALUES (1,'east',100),(2,'east',200),(3,'east',300),(4,'west',400),(5,'west',500);
INSERT INTO items VALUES (11,1,5),(12,1,7),(13,1,9),(14,2,1),(15,4,2),(16,4,3);
`;

export function run(ddl, data, sql) {
  return analyze({ ddl, data, sql });
}

export function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'grainproof-test-'));
  return {
    dir,
    file(name, content) {
      const p = join(dir, name);
      writeFileSync(p, content, 'utf8');
      return p;
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function aggBy(res, fn, opts = {}) {
  return res.aggregates.find((a) => a.fn === fn && (opts.distinct === undefined || a.distinct === opts.distinct) && (opts.star === undefined || a.star === opts.star));
}

export function ruleIds(res) {
  return res.findings.map((f) => f.id);
}
