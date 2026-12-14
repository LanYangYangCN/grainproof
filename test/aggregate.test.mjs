import test from 'node:test';
import assert from 'node:assert/strict';
import { run, aggBy, ruleIds, SHOP_DDL, SHOP_DATA } from './helpers.mjs';

test('SUM over the duplicated side is inflated with an exact delta', () => {
  const res = run(SHOP_DDL, SHOP_DATA, 'SELECT o.region, SUM(o.total) AS r FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  const a = aggBy(res, 'sum');
  assert.equal(a.status, 'inflated');
  assert.equal(a.rule, 'RG002');
  assert.equal(Number(a.user.n), 1300);
  assert.equal(Number(a.truth.n), 900);
  assert.equal(Number(a.delta.n), 400);
  assert.equal(res.conclusion, 'inflated');
  assert.equal(res.exitCode, 1);
});

test('COUNT(*) counts joined rows, not parent entities', () => {
  const res = run(SHOP_DDL, SHOP_DATA, 'SELECT o.region, COUNT(*) AS n FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  const a = aggBy(res, 'count', { star: true });
  assert.equal(a.status, 'inflated');
  assert.equal(Number(a.user.n), 5);
  assert.equal(Number(a.truth.n), 3);
  assert.ok(ruleIds(res).includes('RG015'));
});

test('AVG is inflated when the fan-out factor varies inside a group', () => {
  const res = run(SHOP_DDL, SHOP_DATA, 'SELECT o.region, AVG(o.total) AS a FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  const a = aggBy(res, 'avg');
  assert.equal(a.status, 'inflated');
  assert.equal(a.rule, 'RG003');
  // east: (100*3 + 200 + 300)/5 = 160, truth (100+200+300)/3 = 200
  assert.equal(Number(a.user.n), 160);
  assert.equal(Number(a.truth.n), 200);
  assert.equal(Number(a.delta.n), -40);
});

test('AVG is exact but flagged fragile when every parent is duplicated the same number of times', () => {
  const ddl = 'CREATE TABLE o (id INTEGER PRIMARY KEY, g TEXT, v INTEGER); CREATE TABLE c (id INTEGER PRIMARY KEY, oid INTEGER, q INTEGER);';
  const data = "INSERT INTO o VALUES (1,'x',10),(2,'x',20); INSERT INTO c VALUES (1,1,0),(2,1,0),(3,1,0),(4,2,0),(5,2,0),(6,2,0);";
  const res = run(ddl, data, 'SELECT o.g, AVG(o.v) AS a FROM o LEFT JOIN c ON c.oid = o.id GROUP BY o.g');
  const a = aggBy(res, 'avg');
  assert.equal(a.status, 'fragile');
  assert.equal(a.rule, 'RG004');
  assert.equal(res.conclusion, 'fragile');
  assert.equal(res.exitCode, 1);
});

test('SUM stays inflated even when the fan-out factor is constant', () => {
  const ddl = 'CREATE TABLE o (id INTEGER PRIMARY KEY, g TEXT, v INTEGER); CREATE TABLE c (id INTEGER PRIMARY KEY, oid INTEGER, q INTEGER);';
  const data = "INSERT INTO o VALUES (1,'x',10),(2,'x',20); INSERT INTO c VALUES (1,1,0),(2,1,0),(3,2,0),(4,2,0);";
  const res = run(ddl, data, 'SELECT o.g, SUM(o.v) AS s FROM o LEFT JOIN c ON c.oid = o.id GROUP BY o.g');
  assert.equal(aggBy(res, 'sum').status, 'inflated');
  assert.equal(Number(aggBy(res, 'sum').user.n), 60);
  assert.equal(Number(aggBy(res, 'sum').truth.n), 30);
});

test('MIN and MAX are invariant under duplication', () => {
  const res = run(SHOP_DDL, SHOP_DATA, 'SELECT o.region, MIN(o.total) AS lo, MAX(o.total) AS hi FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  assert.equal(aggBy(res, 'min').status, 'invariant');
  assert.equal(aggBy(res, 'max').status, 'invariant');
  assert.ok(ruleIds(res).includes('RG006'));
  assert.equal(res.conclusion, 'safe');
  assert.equal(res.exitCode, 0);
});

test('COUNT(DISTINCT) is invariant under duplication', () => {
  const res = run(SHOP_DDL, SHOP_DATA, 'SELECT o.region, COUNT(DISTINCT o.id) AS n FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  assert.equal(aggBy(res, 'count', { distinct: true }).status, 'invariant');
});

test('SUM(DISTINCT) is invariant but silently drops legitimate duplicates', () => {
  const ddl = 'CREATE TABLE o (id INTEGER PRIMARY KEY, g TEXT, v INTEGER); CREATE TABLE c (id INTEGER PRIMARY KEY, oid INTEGER);';
  // 两个订单金额相同：去重会吞掉一个
  const data = "INSERT INTO o VALUES (1,'x',100),(2,'x',100),(3,'x',50); INSERT INTO c VALUES (1,1),(2,1),(3,2),(4,3);";
  const res = run(ddl, data, 'SELECT o.g, SUM(DISTINCT o.v) AS s FROM o LEFT JOIN c ON c.oid = o.id GROUP BY o.g');
  const a = aggBy(res, 'sum', { distinct: true });
  assert.equal(a.status, 'invariant');
  assert.ok(ruleIds(res).includes('RG005'));
});

test('a query that joins a unique dimension is safe and exits 0', () => {
  const ddl = 'CREATE TABLE c (id INTEGER PRIMARY KEY, r TEXT); CREATE TABLE o (id INTEGER PRIMARY KEY, cid INTEGER, v INTEGER);';
  const data = "INSERT INTO c VALUES (1,'east'),(2,'west'); INSERT INTO o VALUES (1,1,10),(2,1,20),(3,2,30);";
  const res = run(ddl, data, 'SELECT c.r, SUM(o.v) AS s, COUNT(*) AS n FROM o JOIN c ON c.id = o.cid GROUP BY c.r');
  assert.equal(res.conclusion, 'safe');
  assert.equal(res.exitCode, 0);
  assert.ok(ruleIds(res).includes('RG007'));
});

test('two fan-out branches aggregated in one query raise RG010', () => {
  const ddl = 'CREATE TABLE o (id INTEGER PRIMARY KEY, g TEXT, v INTEGER); CREATE TABLE i (id INTEGER PRIMARY KEY, oid INTEGER, q INTEGER); CREATE TABLE t (oid INTEGER, tag TEXT, PRIMARY KEY (oid, tag));';
  const data = "INSERT INTO o VALUES (1,'x',130); INSERT INTO i VALUES (1,1,2),(2,1,1); INSERT INTO t VALUES (1,'a'),(1,'b'),(1,'c');";
  const res = run(ddl, data, 'SELECT o.g, SUM(o.v) AS s, SUM(i.q) AS q FROM o JOIN i ON i.oid = o.id JOIN t ON t.oid = o.id GROUP BY o.g');
  assert.ok(ruleIds(res).includes('RG010'));
  assert.equal(res.conclusion, 'inflated');
});

test('a REAL column gets no exact verdict', () => {
  const ddl = 'CREATE TABLE o (id INTEGER PRIMARY KEY, g TEXT, v REAL); CREATE TABLE c (id INTEGER PRIMARY KEY, oid INTEGER);';
  const data = "INSERT INTO o VALUES (1,'x',1.5),(2,'x',2.5); INSERT INTO c VALUES (1,1),(2,2);";
  const res = run(ddl, data, 'SELECT o.g, SUM(o.v) AS s FROM o LEFT JOIN c ON c.oid = o.id GROUP BY o.g');
  assert.equal(aggBy(res, 'sum').status, 'unknown');
  assert.equal(aggBy(res, 'sum').rule, 'RG016');
  assert.equal(res.exitCode, 3);
});

test('a joined table without any key raises RG009', () => {
  const ddl = 'CREATE TABLE o (id INTEGER PRIMARY KEY, g TEXT); CREATE TABLE c (oid INTEGER, q INTEGER);';
  const data = "INSERT INTO o VALUES (1,'x'); INSERT INTO c VALUES (1,5);";
  const res = run(ddl, data, 'SELECT o.g, SUM(c.q) AS s FROM o LEFT JOIN c ON c.oid = o.id GROUP BY o.g');
  assert.ok(ruleIds(res).includes('RG009'));
});

test('LEFT JOIN undone by a WHERE predicate raises RG008', () => {
  const res = run(SHOP_DDL, SHOP_DATA, 'SELECT o.region, COUNT(*) AS n FROM orders o LEFT JOIN items i ON i.order_id = o.id WHERE i.qty > 0 GROUP BY o.region');
  assert.ok(ruleIds(res).includes('RG008'));
});

test('non-uniform fan-out raises RG013 and names both bounds', () => {
  const res = run(SHOP_DDL, SHOP_DATA, 'SELECT o.region, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  const f = res.findings.find((x) => x.id === 'RG013');
  assert.ok(f);
  assert.match(f.message, /1\.5×/);
  assert.match(f.message, /1\.6667×/);
});

test('the verdict is driven by the worst aggregate, not the first', () => {
  const res = run(SHOP_DDL, SHOP_DATA, 'SELECT o.region, MIN(o.total) AS lo, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  assert.equal(res.aggregates[0].status, 'invariant');
  assert.equal(res.aggregates[1].status, 'inflated');
  assert.equal(res.conclusion, 'inflated');
});
