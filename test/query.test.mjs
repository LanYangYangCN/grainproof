import test from 'node:test';
import assert from 'node:assert/strict';
import { parseQuery } from '../src/query.mjs';
import { Unsupported } from '../src/sql/tokenize.mjs';

test('parses aggregates with aliases', () => {
  const q = parseQuery('SELECT o.region, SUM(o.total) AS revenue FROM orders o GROUP BY o.region');
  assert.equal(q.items.length, 2);
  assert.equal(q.items[1].kind, 'agg');
  assert.equal(q.items[1].fn, 'sum');
  assert.equal(q.items[1].alias, 'revenue');
  assert.deepEqual(q.groupBy, [{ qualifier: 'o', name: 'region' }]);
});

test('alias without AS is accepted after a closing paren', () => {
  const q = parseQuery('SELECT SUM(o.total) revenue FROM orders o');
  assert.equal(q.items[0].alias, 'revenue');
  assert.equal(q.items[0].fn, 'sum');
});

test('COUNT(*) is marked as star and has no argument', () => {
  const q = parseQuery('SELECT COUNT(*) FROM orders o');
  assert.equal(q.items[0].star, true);
  assert.equal(q.items[0].arg, null);
});

test('DISTINCT inside an aggregate is recorded', () => {
  const q = parseQuery('SELECT COUNT(DISTINCT o.id) FROM orders o');
  assert.equal(q.items[0].distinct, true);
  assert.equal(q.items[0].arg.name, 'id');
});

test('SELECT DISTINCT is recorded separately from aggregate DISTINCT', () => {
  const q = parseQuery('SELECT DISTINCT o.region FROM orders o');
  assert.equal(q.selectDistinct, true);
});

test('LEFT JOIN and INNER JOIN are distinguished', () => {
  const q = parseQuery('SELECT 1 FROM a x LEFT JOIN b y ON y.id = x.bid JOIN c z ON z.id = y.cid');
  assert.equal(q.relations[1].join, 'left');
  assert.equal(q.relations[2].join, 'inner');
});

test('ON with two equalities joined by AND is kept', () => {
  const q = parseQuery('SELECT 1 FROM a x JOIN b y ON y.p = x.p AND y.q = x.q');
  assert.equal(q.relations[1].on.length, 2);
});

test('CTE is refused', () => {
  assert.throws(() => parseQuery('WITH c AS (SELECT 1) SELECT * FROM c'), (e) => e.code === 'QY040');
});

test('UNION is refused', () => {
  assert.throws(() => parseQuery('SELECT 1 FROM a UNION SELECT 2 FROM b'), (e) => e.code === 'QY041');
});

test('HAVING is refused', () => {
  assert.throws(() => parseQuery('SELECT SUM(x) FROM a GROUP BY y HAVING SUM(x) > 1'), (e) => e.code === 'QY042');
});

test('subquery in FROM is refused', () => {
  assert.throws(() => parseQuery('SELECT 1 FROM (SELECT 1) t'), (e) => e.code === 'QY010');
});

test('RIGHT JOIN is refused', () => {
  assert.throws(() => parseQuery('SELECT 1 FROM a RIGHT JOIN b ON b.id = a.id'), (e) => e.code === 'QY015');
});

test('JOIN without ON is refused', () => {
  assert.throws(() => parseQuery('SELECT 1 FROM a JOIN b'), (e) => e.code === 'QY018');
});

test('OR inside ON is refused because a bound would need independence', () => {
  assert.throws(() => parseQuery('SELECT 1 FROM a JOIN b ON b.id = a.id OR b.x = a.x'), (e) => e.code === 'QY021');
});

test('non-equality ON is refused', () => {
  assert.throws(() => parseQuery('SELECT 1 FROM a JOIN b ON b.id > a.id'), (e) => e.code === 'QY022');
});

test('CASE inside an aggregate is refused', () => {
  assert.throws(() => parseQuery('SELECT SUM(CASE WHEN x > 0 THEN x ELSE 0 END) FROM a'), (e) => e instanceof Unsupported);
});

test('ORDER BY is refused with an explicit reason', () => {
  assert.throws(() => parseQuery('SELECT a FROM t ORDER BY a'), (e) => e.code === 'QY043');
});

test('LIMIT is refused with an explicit reason', () => {
  assert.throws(() => parseQuery('SELECT a FROM t LIMIT 5'), (e) => e.code === 'QY044');
});
