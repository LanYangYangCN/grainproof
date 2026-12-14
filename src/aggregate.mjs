// L3 — 聚合敏感度分类。把「口诀」换成可判定的条件。
//
// 业界流传的安全清单（「只有 COUNT DISTINCT / MIN / MAX 不受扇出影响」）是**不完整**的：
// 它没有说清 SUM 在什么条件下安全，也没说清 AVG 什么时候恰好正确。
// 本模块给的是三分：
//
//   invariant  —— 可证明安全：要么没有别的分支复制它的行，要么函数本身对重复不敏感
//   fragile    —— 这份数据上恰好等于真值，但构造对粒度敏感（schema 不保证）
//   inflated   —— 这份数据上就已经不等于真值
//
// fragile 是本工具存在的理由：静态分析只能给出 invariant / 「可能不安全」，
// 而 fragile 与 inflated 的分界**只有数据能决定**。

import { cmp, eq, rat, sub, abs, toNumber, isZero } from './bigrat.mjs';
import { measureBoth } from './measure.mjs';
import { Unsupported } from './sql/tokenize.mjs';

const DUPLICATION_INVARIANT = new Set(['min', 'max']);

function valuesEqual(a, b) {
  if (!a || !b) return false;
  if (a.kind === 'raw') return JSON.stringify(a.value) === JSON.stringify(b.value);
  if (a.exact === null || b.exact === null) {
    if (a.value === null && b.value === null) return true;
    return a.value === b.value;
  }
  return eq(a.exact, b.exact);
}

export function classify(item, foreignFanoutCount, hasFanout) {
  const fn = item.fn;
  if (DUPLICATION_INVARIANT.has(fn)) return 'invariant-function';
  if (item.distinct) return 'invariant-function';
  if (foreignFanoutCount === 0) return 'invariant-no-duplication';
  if (!hasFanout) return 'invariant-no-duplication';
  return 'sensitive';
}

export function analyzeAggregate(ctx, aggIndex) {
  const { db, query, graph, schema } = ctx;
  const item = query.items[aggIndex];

  let targetAlias = null;
  let column = null;
  if (item.kind === 'agg') {
    if (item.star) {
      targetAlias = graph.root;
    } else {
      const ref = graph.resolveColumn(item.arg);
      targetAlias = ref.alias;
      column = schema.column(ref.table, ref.column);
    }
  }

  const foreign = targetAlias ? graph.foreignFanoutEdges(targetAlias) : [];
  const hasFanout = graph.fanoutEdges().length > 0;
  const kind = classify(item, foreign.length, hasFanout);

  const base = {
    index: aggIndex,
    text: item.text,
    fn: item.fn,
    distinct: !!item.distinct,
    star: !!item.star,
    targetAlias,
    targetTable: targetAlias ? graph.tableOf(targetAlias) : null,
    foreignFanout: foreign.map((e) => ({ child: e.child, parent: e.parent })),
    kind,
    status: 'unknown',
    rule: null,
    user: null,
    truth: null,
    delta: null,
    ratio: null,
  };

  // 浮点列：求和本身就依赖顺序，不给精确判定（见 reductionproof）
  if (column && (item.fn === 'sum' || item.fn === 'avg') && !schema.isIntegerColumn(base.targetTable, column.name)) {
    return { ...base, status: 'unknown', rule: 'RG016', reason: `列 ${base.targetTable}.${column.name} 不是 INTEGER：浮点求和的位型依赖累加顺序，没有精确真值（金额请存整数分）` };
  }

  let measured;
  try {
    measured = measureBoth(db, query, graph, aggIndex, targetAlias);
  } catch (err) {
    if (err instanceof Unsupported) {
      return { ...base, status: 'unknown', rule: err.code, reason: err.message };
    }
    throw err;
  }

  const groups = measured.groups;
  let allEqual = true;
  let anyUnsafe = false;
  let worst = null;
  for (const g of groups) {
    const u = g.user;
    const t = g.truth;
    if (!u || !t) {
      allEqual = false;
      continue;
    }
    if (u.exact === null && u.kind !== 'raw') {
      return { ...base, status: 'unknown', rule: 'RG016', reason: '测出来的值不是安全整数（或是浮点），无法做精确比对' };
    }
    if (!valuesEqual(u, t)) allEqual = false;
    if (u.kind === 'int' && u.exact && t.exact) {
      const d = sub(u.exact, t.exact);
      if (worst === null || cmp(abs(d), abs(worst.delta)) > 0) {
        worst = { key: g.label || g.key, user: u.exact, truth: t.exact, delta: d, group: g };
      }
    } else if (u.kind === 'avg' && u.exact && t.exact) {
      const d = sub(u.exact, t.exact);
      if (worst === null || cmp(abs(d), abs(worst.delta)) > 0) {
        worst = { key: g.label || g.key, user: u.exact, truth: t.exact, delta: d, group: g };
      }
    }
  }

  if (kind === 'invariant-function' || kind === 'invariant-no-duplication') {
    // 理论说不会变；若真的变了，说明本工具的改写有 bug —— 必须报出来，不许吞掉
    if (!allEqual) {
      return { ...base, status: 'contradiction', rule: 'RG900', reason: 'an aggregate classified as invariant changed value; the truth rewrite or the classifier is wrong' };
    }
    return { ...base, status: 'invariant', rule: kind === 'invariant-function' ? 'RG006' : 'RG007', worst };
  }

  if (allEqual) {
    return { ...base, status: 'fragile', rule: 'RG004', worst };
  }
  return {
    ...base,
    status: 'inflated',
    rule: item.fn === 'avg' ? 'RG003' : 'RG002',
    worst,
    user: worst ? worst.user : null,
    truth: worst ? worst.truth : null,
    delta: worst ? worst.delta : null,
    ratio: worst && !isZero(worst.truth) ? { n: worst.user.n * worst.truth.d, d: worst.user.d * worst.truth.n } : null,
  };
}

export function analyzeAll(ctx) {
  const out = [];
  ctx.query.items.forEach((it, idx) => {
    if (it.kind !== 'agg') return;
    out.push(analyzeAggregate(ctx, idx));
  });
  return out;
}

export function formatRat(r) {
  if (!r) return 'n/a';
  if (r.d === 1n) return String(r.n);
  const v = toNumber(r);
  return Number.isInteger(v) ? String(v) : v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
}

export { rat };
