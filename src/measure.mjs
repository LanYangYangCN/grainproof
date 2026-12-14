// L3 — 度量。每个聚合在「原查询」和「真值改写」两侧各测一次，都测成精确有理数。
//
// 为什么不用 AVG 的返回值：SQLite 的 AVG 是浮点除法，两条路径的舍入可能不同，
// 一比就假。所以 AVG 一律拆成 SUM / COUNT，两侧都是整数，比值是精确有理数。
//
// 超过 2^53 的整数在 JSON 往返里已经失真 —— 直接 unknown，不冒充精确。

import { rat } from './bigrat.mjs';
import { runJson } from './execute.mjs';
import { q, groupSelectList, groupByClause, renderFrom, renderOriginalFrom } from './truth.mjs';

const SAFE_INT = Number.MAX_SAFE_INTEGER;

function argSql(item) {
  const a = item.arg;
  return a.qualifier ? `${q(a.qualifier)}.${q(a.name)}` : q(a.name);
}

// 返回该聚合的度量表达式
export function measureColumns(item) {
  if (item.fn === 'count' && item.star) return { exprs: ['COUNT(*)'], kind: 'int' };
  if (item.fn === 'avg') return { exprs: [`SUM(${argSql(item)})`, `COUNT(${argSql(item)})`], kind: 'avg' };
  if (item.fn === 'min' || item.fn === 'max') {
    return { exprs: [`${item.fn.toUpperCase()}(${argSql(item)})`], kind: 'raw' };
  }
  if (item.distinct) return { exprs: [`${item.fn.toUpperCase()}(DISTINCT ${argSql(item)})`], kind: 'int' };
  return { exprs: [`${item.fn.toUpperCase()}(${argSql(item)})`], kind: 'int' };
}

function buildMeasureSql(query, from, exprs) {
  const select = [...groupSelectList(query), ...exprs.map((e, i) => `${e} AS ${q(`m${i}`)}`)];
  let sql = `SELECT ${select.join(', ')} FROM ${from}`;
  if (query.where) sql += `\nWHERE ${query.whereText}`;
  sql += groupByClause(query);
  return sql;
}

function groupKey(row) {
  const ks = Object.keys(row)
    .filter((k) => /^g\d+$/.test(k))
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  if (ks.length === 0) return '\u0000total';
  return JSON.stringify(ks.map((k) => row[k]));
}

function groupLabel(row) {
  const ks = Object.keys(row)
    .filter((k) => /^g\d+$/.test(k))
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  if (ks.length === 0) return '(全部行)';
  return ks.map((k) => String(row[k])).join(' / ');
}

function toExact(kind, row) {
  if (kind === 'raw') {
    const v = row.m0;
    return { kind: 'raw', value: v === undefined ? null : v, exact: null };
  }
  if (kind === 'avg') {
    const s = row.m0;
    const c = row.m1;
    if (s === null || c === null || c === 0) return { kind: 'avg', value: null, exact: null, empty: true };
    if (!Number.isSafeInteger(s) || !Number.isSafeInteger(c)) {
      return { kind: 'avg', value: null, exact: null, unsafe: true };
    }
    return { kind: 'avg', value: null, exact: rat(BigInt(s), BigInt(c)), sum: s, count: c };
  }
  const v = row.m0;
  if (v === null || v === undefined) return { kind: 'int', value: null, exact: null };
  if (!Number.isSafeInteger(v)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      return { kind: 'int', value: v, exact: null, nonInteger: true };
    }
    return { kind: 'int', value: v, exact: null, unsafe: true };
  }
  return { kind: 'int', value: v, exact: rat(BigInt(v)) };
}

function measureSide(db, query, from, exprs, kind) {
  const rows = runJson(db, buildMeasureSql(query, from, exprs));
  const map = new Map();
  for (const r of rows) {
    const ex = toExact(kind, r);
    ex.label = groupLabel(r);
    map.set(groupKey(r), ex);
  }
  return map;
}

export function measureBoth(db, query, graph, aggIndex, targetAlias) {
  const item = query.items[aggIndex];
  const { exprs, kind } = measureColumns(item);
  const userFrom = renderOriginalFrom(query, graph);
  const truthFrom = renderFrom(query, graph, targetAlias).from;
  const user = measureSide(db, query, userFrom, exprs, kind);
  const truth = measureSide(db, query, truthFrom, exprs, kind);

  // DISTINCT 聚合额外测一次「不去重」的真值：用来揭示 DISTINCT 吞掉了合法重复值
  let truthPlain = null;
  if (item.distinct) {
    const plainExprs = item.fn === 'avg' ? [`SUM(${argSql(item)})`, `COUNT(${argSql(item)})`] : [`${item.fn.toUpperCase()}(${argSql(item)})`];
    truthPlain = measureSide(db, query, truthFrom, plainExprs, kind);
  }

  const keys = [...new Set([...user.keys(), ...truth.keys()])];
  const groups = keys.map((k) => {
    const u = user.get(k) || null;
    const t = truth.get(k) || null;
    const any = u || t;
    return { key: k, label: any && any.label ? any.label : k, user: u, truth: t, truthPlain: truthPlain ? truthPlain.get(k) || null : null };
  });
  return { groups, kind, exprs };
}

export { SAFE_INT };
