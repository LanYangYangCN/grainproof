import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSchema } from '../src/schema.mjs';
import { parseQuery } from '../src/query.mjs';
import { buildJoinGraph } from '../src/graph.mjs';
import { openDb } from '../src/execute.mjs';
import { decompose, topContributors } from '../src/witness.mjs';
import { SHOP_DDL, SHOP_DATA } from './helpers.mjs';

function ctxOf(sql) {
  const schema = buildSchema(SHOP_DDL);
  const query = parseQuery(sql);
  const graph = buildJoinGraph(schema, query);
  const db = openDb(SHOP_DDL, SHOP_DATA);
  return { ctx: { db, query, graph, schema }, db, query, graph };
}

test('the decomposition identity holds exactly for SUM', () => {
  const { ctx, db } = ctxOf('SELECT o.region, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  try {
    const d = decompose(ctx, 1, 'o');
    assert.equal(d.verified, true);
    for (const g of d.groups) {
      assert.equal(g.identity, true);
    }
  } finally {
    db.close();
  }
});

test('the decomposition names the exact parent rows and their multiplicities', () => {
  const { ctx, db } = ctxOf('SELECT o.region, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  try {
    const d = decompose(ctx, 1, 'o');
    const east = d.groups.find((g) => g.label === 'east');
    assert.equal(east.joined, 5);
    assert.equal(Number(east.user.n), 800);
    assert.equal(Number(east.truth.n), 600);
    assert.equal(Number(east.contribution.n), 200);
    const byPk = Object.fromEntries(east.rows.map((r) => [r.pk, r.f]));
    assert.deepEqual(byPk, { 1: 3, 2: 1, 3: 1 });
  } finally {
    db.close();
  }
});

test('contributions are sorted so the worst row comes first', () => {
  const { ctx, db } = ctxOf('SELECT o.region, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  try {
    const d = decompose(ctx, 1, 'o');
    const top = topContributors(d, 2);
    assert.equal(top[0].pk, 4);
    assert.equal(Number(top[0].contribution.n), 400);
    assert.equal(top[1].pk, 1);
  } finally {
    db.close();
  }
});

test('COUNT(*) decomposes as f-1 per parent', () => {
  const { ctx, db } = ctxOf('SELECT o.region, COUNT(*) AS n FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  try {
    const d = decompose(ctx, 1, 'o');
    assert.equal(d.verified, true);
    const east = d.groups.find((g) => g.label === 'east');
    assert.equal(Number(east.contribution.n), 2);
  } finally {
    db.close();
  }
});

test('AVG has no additive decomposition and returns null instead of a wrong one', () => {
  const { ctx, db } = ctxOf('SELECT o.region, AVG(o.total) AS a FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region');
  try {
    assert.equal(decompose(ctx, 1, 'o'), null);
  } finally {
    db.close();
  }
});

// 回归：没有 GROUP BY 时拼出来的 SQL 曾经缺 GROUP BY 关键字，
// 被 try/catch 静默吞成 null —— 最简单的那种查询反而拿不到归因。
test('a query without GROUP BY still gets a per-parent decomposition', () => {
  const { ctx, db } = ctxOf('SELECT SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id');
  try {
    const d = decompose(ctx, 0, 'o');
    assert.notEqual(d, null);
    assert.equal(d.verified, true);
    assert.equal(d.groups.length, 1);
    assert.equal(d.groups[0].label, '(全部行)');
    assert.equal(Number(d.groups[0].user.n), 2100);
    assert.equal(Number(d.groups[0].truth.n), 1500);
    assert.equal(Number(d.groups[0].contribution.n), 600);
    // 每个父行都在，按贡献降序：id=4（f=2, x=400）在前
    assert.equal(d.groups[0].rows.length, 5);
    assert.equal(d.groups[0].rows[0].pk, 4);
  } finally {
    db.close();
  }
});
