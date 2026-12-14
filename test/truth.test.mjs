import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSchema } from '../src/schema.mjs';
import { parseQuery } from '../src/query.mjs';
import { buildJoinGraph } from '../src/graph.mjs';
import { buildTruthSql, renderFrom, renderOriginalFrom } from '../src/truth.mjs';
import { openDb, runJson } from '../src/execute.mjs';
import { Unsupported } from '../src/sql/tokenize.mjs';
import { SHOP_DDL, SHOP_DATA } from './helpers.mjs';

function setup(sql, ddl = SHOP_DDL) {
  const schema = buildSchema(ddl);
  const query = parseQuery(sql);
  const graph = buildJoinGraph(schema, query);
  return { schema, query, graph };
}

test('a fan-out relation becomes a DISTINCT semi-join in the truth query', () => {
  const { query, graph } = setup('SELECT o.region, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  const sql = buildTruthSql(query, graph, 'o', 1);
  assert.match(sql, /LEFT JOIN \(SELECT DISTINCT "order_id" FROM "items"\) AS "i"/);
  assert.match(sql, /GROUP BY "o"\."region"/);
});

test('the truth query actually returns the deduplicated total', () => {
  const { query, graph } = setup('SELECT o.region, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  const db = openDb(SHOP_DDL, SHOP_DATA);
  try {
    const rows = runJson(db, buildTruthSql(query, graph, 'o', 1));
    const byRegion = Object.fromEntries(rows.map((r) => [r.g0, r.a0]));
    assert.equal(byRegion.east, 600);
    assert.equal(byRegion.west, 900);
  } finally {
    db.close();
  }
});

test('the original query really is inflated on the same data', () => {
  const { query, graph } = setup('SELECT o.region, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  const db = openDb(SHOP_DDL, SHOP_DATA);
  try {
    const rows = runJson(db, buildTruthSql(query, graph, 'o', 1).replace('(SELECT DISTINCT "order_id" FROM "items") AS "i"', '"items" AS "i"'));
    const byRegion = Object.fromEntries(rows.map((r) => [r.g0, r.a0]));
    assert.equal(byRegion.east, 800);
    assert.equal(byRegion.west, 1300);
  } finally {
    db.close();
  }
});

test('a unique-key join is not collapsed', () => {
  const ddl = 'CREATE TABLE c (id INTEGER PRIMARY KEY, r TEXT); CREATE TABLE o (id INTEGER PRIMARY KEY, cid INTEGER, v INTEGER);';
  const { query, graph } = setup('SELECT c.r, SUM(o.v) AS s FROM o JOIN c ON c.id = o.cid GROUP BY c.r', ddl);
  const { from } = renderFrom(query, graph, 'o');
  assert.ok(!from.includes('SELECT DISTINCT'));
});

test('aggregating the child keeps that branch intact and collapses the others', () => {
  const ddl = 'CREATE TABLE o (id INTEGER PRIMARY KEY, g TEXT); CREATE TABLE i (id INTEGER PRIMARY KEY, oid INTEGER, q INTEGER); CREATE TABLE t (oid INTEGER, tag TEXT, PRIMARY KEY (oid, tag));';
  const { query, graph } = setup('SELECT o.g, SUM(i.q) AS q FROM o JOIN i ON i.oid = o.id JOIN t ON t.oid = o.id GROUP BY o.g', ddl);
  const { from, collapsed } = renderFrom(query, graph, 'i');
  assert.deepEqual([...collapsed], ['t']);
  assert.match(from, /JOIN "i" AS "i" ON/);
  assert.match(from, /\(SELECT DISTINCT "oid" FROM "t"\)/);
});

test('WHERE on a collapsed relation is refused, not silently rewritten', () => {
  const { query, graph } = setup('SELECT o.region, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id WHERE i.qty > 3 GROUP BY o.region');
  assert.throws(() => renderFrom(query, graph, 'o'), (e) => e instanceof Unsupported && e.code === 'TR001');
});

test('unqualified WHERE column is refused once a relation is collapsed', () => {
  const { query, graph } = setup('SELECT o.region, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id WHERE region = \'east\' GROUP BY o.region');
  assert.throws(() => renderFrom(query, graph, 'o'), (e) => e.code === 'TR002');
});

test('GROUP BY on a collapsed relation is refused', () => {
  const { query, graph } = setup('SELECT i.qty, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY i.qty');
  assert.throws(() => renderFrom(query, graph, 'o'), (e) => e.code === 'TR003');
});

test('renderOriginalFrom keeps every relation as-is', () => {
  const { query, graph } = setup('SELECT o.region, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  const from = renderOriginalFrom(query, graph);
  assert.ok(!from.includes('SELECT DISTINCT'));
  assert.match(from, /LEFT JOIN "items" AS "i" ON "i"\."order_id" = "o"\."id"/);
});
