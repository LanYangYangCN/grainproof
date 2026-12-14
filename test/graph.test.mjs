import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSchema } from '../src/schema.mjs';
import { parseQuery } from '../src/query.mjs';
import { buildJoinGraph } from '../src/graph.mjs';
import { Unsupported } from '../src/sql/tokenize.mjs';

const DDL = `
CREATE TABLE orders (id INTEGER PRIMARY KEY, region TEXT NOT NULL);
CREATE TABLE items (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, qty INTEGER NOT NULL);
CREATE TABLE customers (id INTEGER PRIMARY KEY, region TEXT NOT NULL);
`;

function graphOf(sql) {
  const schema = buildSchema(DDL);
  const query = parseQuery(sql);
  return { schema, query, graph: buildJoinGraph(schema, query) };
}

test('join on a non-unique column is fanning', () => {
  const { graph } = graphOf('SELECT 1 FROM orders o JOIN items i ON i.order_id = o.id');
  assert.equal(graph.edges[0].fanning, true);
  assert.equal(graph.edges[0].uniqueOnChild, false);
});

test('join on a unique column is key-preserving', () => {
  const { graph } = graphOf('SELECT 1 FROM orders o JOIN customers c ON c.id = o.id');
  assert.equal(graph.edges[0].fanning, false);
});

test('composite unique key is accepted as non-fanning', () => {
  const ddl = 'CREATE TABLE a (x INTEGER, y INTEGER, PRIMARY KEY (x, y)); CREATE TABLE b (p INTEGER, q INTEGER)';
  const schema = buildSchema(ddl);
  const query = parseQuery('SELECT 1 FROM b JOIN a ON a.x = b.p AND a.y = b.q');
  const g = buildJoinGraph(schema, query);
  assert.equal(g.edges[0].fanning, false);
});

test('foreignFanoutEdges excludes edges on the target branch', () => {
  const { graph } = graphOf('SELECT 1 FROM orders o JOIN items i ON i.order_id = o.id JOIN customers c ON c.id = o.id');
  assert.deepEqual(graph.foreignFanoutEdges('i').map((e) => e.child), []);
  assert.deepEqual(graph.foreignFanoutEdges('o').map((e) => e.child), ['i']);
});

test('self join with two aliases keeps both edges', () => {
  const { graph } = graphOf('SELECT 1 FROM orders o JOIN orders p ON p.id = o.id');
  assert.equal(graph.edges.length, 1);
  assert.equal(graph.edges[0].fanning, false);
});

test('a join attached to two relations is refused as a cycle', () => {
  const ddl = 'CREATE TABLE a (id INTEGER PRIMARY KEY); CREATE TABLE b (id INTEGER PRIMARY KEY, aid INTEGER); CREATE TABLE c (id INTEGER PRIMARY KEY, aid INTEGER, bid INTEGER)';
  const schema = buildSchema(ddl);
  const query = parseQuery('SELECT 1 FROM a JOIN b ON b.aid = a.id JOIN c ON c.aid = a.id AND c.bid = b.id');
  assert.throws(() => buildJoinGraph(schema, query), (e) => e.code === 'GR005');
});

test('a join referring to a later relation is refused', () => {
  const schema = buildSchema(DDL);
  const query = parseQuery('SELECT 1 FROM orders o JOIN items i ON i.order_id = c.id JOIN customers c ON c.id = o.id');
  assert.throws(() => buildJoinGraph(schema, query), (e) => e instanceof Unsupported);
});

test('unqualified ambiguous column is refused with both candidates listed', () => {
  const { graph } = graphOf('SELECT 1 FROM orders o JOIN customers c ON c.id = o.id');
  assert.throws(() => graph.resolveColumn({ qualifier: null, name: 'region' }), (e) => e.code === 'GR009' && /o, c/.test(e.message));
});

test('qualifier can be the table name when unambiguous', () => {
  const { graph } = graphOf('SELECT 1 FROM orders o JOIN items i ON i.order_id = o.id');
  const ref = graph.resolveColumn({ qualifier: 'items', name: 'qty' });
  assert.equal(ref.alias, 'i');
  assert.equal(ref.table, 'items');
});

test('pathTo walks back to the root', () => {
  const { graph } = graphOf('SELECT 1 FROM orders o JOIN items i ON i.order_id = o.id');
  assert.deepEqual(graph.edgesOnPath('i').map((e) => e.child), ['i']);
});
