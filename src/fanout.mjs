// L3 — 行倍数。回答的是「这份数据上，join 到底把行复制了几次」。
//
// 关键事实（本工具的立论之一）：
//   行倍数 ≠ 值倍数。SUM 的膨胀取决于每个父行被复制的次数是否相同；
//   不均匀时，连「除以行倍数」这种修法也不成立。
// 所以本模块只报行倍数，不拿它去修正任何值 —— 修正只能靠真值改写。

import { rat, add, div, cmp, toNumber } from './bigrat.mjs';
import { runJson } from './execute.mjs';
import { buildOriginalRowCountSql, buildTruthRowCountSql } from './truth.mjs';

function groupKeys(row) {
  return Object.keys(row)
    .filter((k) => /^g\d+$/.test(k))
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

function keyOf(row) {
  const ks = groupKeys(row);
  if (ks.length === 0) return '\u0000total';
  return JSON.stringify(ks.map((k) => row[k]));
}

function labelsOf(row) {
  const ks = groupKeys(row);
  return ks.map((k) => row[k]);
}

export function rowMultipliers(db, query, graph, targetAlias) {
  const origRows = runJson(db, buildOriginalRowCountSql(query, graph));
  const truthRows = runJson(db, buildTruthRowCountSql(query, graph, targetAlias));

  const truthMap = new Map(truthRows.map((r) => [keyOf(r), r]));
  const perGroup = [];
  for (const r of origRows) {
    const k = keyOf(r);
    const t = truthMap.get(k);
    const joined = Number(r.n);
    const truth = t ? Number(t.n) : 0;
    perGroup.push({
      key: k,
      labels: labelsOf(r),
      joined,
      truth,
      m: truth === 0 ? null : rat(BigInt(joined), BigInt(truth)),
    });
  }

  const valid = perGroup.filter((g) => g.m);
  if (valid.length === 0) {
    return { perGroup, min: null, max: null, uniform: false, allOne: false, empty: true };
  }
  let min = valid[0].m;
  let max = valid[0].m;
  let sum = null;
  for (const g of valid) {
    if (cmp(g.m, min) < 0) min = g.m;
    if (cmp(g.m, max) > 0) max = g.m;
    sum = sum === null ? g.m : add(sum, g.m);
  }
  const uniform = cmp(min, max) === 0;
  const allOne = cmp(max, rat(1n)) === 0;
  return { perGroup, min, max, avg: div(sum, rat(BigInt(valid.length))), uniform, allOne, empty: false };
}

export function describeMultiplier(m) {
  return m === null ? 'n/a' : `${toNumber(m).toFixed(4).replace(/\.?0+$/, '')}×`;
}
