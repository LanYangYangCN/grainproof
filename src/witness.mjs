// L4 — 归因。扇出的膨胀不是黑箱，它可以**精确分解到每一行**：
//
//   SUM_user − SUM_truth = Σ_p  x_p · (f_p − 1)
//
// 其中 x_p 是父行自身的值，f_p 是它被复制的次数。这个恒等式是本工具最硬的证据：
// 它同时给出了「差多少」和「差在哪几行」，而且分解结果必须与实测差值逐位相等，
// 不相等就说明归因错了 —— 自己打自己。

import { rat, add, sub, mul, div, eq, cmp, abs, toNumber } from './bigrat.mjs';
import { runJson } from './execute.mjs';
import { q, groupSelectList, groupByClause, renderOriginalFrom } from './truth.mjs';
import { measureBoth } from './measure.mjs';

function singleKey(schema, table) {
  const keys = schema.uniqueKeys(table).filter((k) => k.length === 1);
  if (keys.length === 0) return null;
  return keys[0][0];
}

function labelOfRow(row) {
  const ks = Object.keys(row)
    .filter((k) => /^g\d+$/.test(k))
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  return ks.length === 0 ? '(全部行)' : ks.map((k) => String(row[k])).join(' / ');
}

function keyOfRow(row) {
  const ks = Object.keys(row)
    .filter((k) => /^g\d+$/.test(k))
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  return ks.length === 0 ? '\u0000total' : JSON.stringify(ks.map((k) => row[k]));
}

export function decompose(ctx, aggIndex, targetAlias) {
  const { db, query, graph, schema } = ctx;
  const item = query.items[aggIndex];
  const table = graph.tableOf(targetAlias);
  const pk = singleKey(schema, table);
  if (!pk) return null;

  const isCountStar = item.fn === 'count' && item.star;
  if (!isCountStar && !(item.fn === 'sum' && !item.distinct)) return null;
  if (!isCountStar && item.arg.qualifier !== targetAlias && item.arg.qualifier) return null;

  const arg = isCountStar ? null : `${q(targetAlias)}.${q(item.arg.name)}`;
  const select = [
    ...groupSelectList(query),
    `${q(targetAlias)}.${q(pk)} AS ${q('pk')}`,
    'COUNT(*) AS "f"',
    `${isCountStar ? 'COUNT(*)' : `SUM(${arg})`} AS "sx"`,
  ];
  let sql = `SELECT ${select.join(', ')} FROM ${renderOriginalFrom(query, graph)}`;
  if (query.where) sql += `\nWHERE ${query.whereText}`;
  // 没有 GROUP BY 时也必须按父键分组 —— 否则拼出来的 SQL 缺 GROUP BY 关键字，
  // 被下面的 try/catch 静默吞成 null，「差在哪几行」在最简单的那种查询上悄悄消失。
  sql += groupByClause(query);
  sql += query.groupBy.length ? `, ${q(targetAlias)}.${q(pk)}` : `\nGROUP BY ${q(targetAlias)}.${q(pk)}`;

  let rows;
  try {
    rows = runJson(db, sql);
  } catch {
    return null;
  }

  const byGroup = new Map();
  for (const r of rows) {
    const g = keyOfRow(r);
    const f = Number(r.f);
    const sx = Number(r.sx);
    if (!Number.isSafeInteger(f) || (isCountStar ? false : !Number.isSafeInteger(sx))) return null;
    const x = isCountStar ? rat(1n) : div(rat(BigInt(sx)), rat(BigInt(f)));
    const contribution = isCountStar ? rat(BigInt(f - 1)) : sub(rat(BigInt(sx)), x);
    if (!byGroup.has(g)) byGroup.set(g, { key: g, label: labelOfRow(r), rows: [], total: null, contribution: null, joined: 0 });
    const bucket = byGroup.get(g);
    bucket.rows.push({ pk: r.pk, f, x, contribution });
    bucket.joined += f;
    bucket.total = bucket.total === null ? rat(BigInt(sx)) : add(bucket.total, rat(BigInt(sx)));
    bucket.contribution = bucket.contribution === null ? contribution : add(bucket.contribution, contribution);
  }

  // 逐组核对恒等式：分解出的贡献之和必须等于实测差值
  let measured;
  try {
    measured = measureBoth(db, query, graph, aggIndex, targetAlias);
  } catch {
    return null;
  }
  const truthByGroup = new Map(measured.groups.map((g) => [g.key, g.truth]));

  const groups = [];
  let verified = true;
  for (const [k, bucket] of byGroup) {
    const t = truthByGroup.get(k);
    if (!t || !t.exact) {
      verified = false;
      groups.push({ ...bucket, truth: null, observed: null, identity: false });
      continue;
    }
    const observed = sub(bucket.total, t.exact);
    const identity = eq(bucket.contribution, observed);
    if (!identity) verified = false;
    groups.push({
      key: k,
      label: bucket.label,
      joined: bucket.joined,
      truthRows: t.kind === 'avg' ? t.count : null,
      user: bucket.total,
      truth: t.exact,
      observed,
      contribution: bucket.contribution,
      identity,
      rows: bucket.rows.sort((a, b) => cmp(abs(b.contribution), abs(a.contribution))),
    });
  }

  return { pk, groups, verified };
}

export function topContributors(decomposition, limit = 5) {
  if (!decomposition) return [];
  const all = [];
  for (const g of decomposition.groups) {
    for (const r of g.rows) all.push({ ...r, group: g.key });
  }
  all.sort((a, b) => cmp(abs(b.contribution), abs(a.contribution)));
  return all.slice(0, limit);
}
