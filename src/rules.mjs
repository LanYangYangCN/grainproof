// L4 — 规则。每条规则必须有发射点、有真实见证、有唯一 ruleId。
// 禁止「非空/length>0」型断言：结论一律落到枚举值或 ruleId。

import { cmp, rat, sub, abs, eq, toNumber } from './bigrat.mjs';
import { describeMultiplier } from './fanout.mjs';

export const RULES = {
  RG001: { severity: 'info', title: 'fan-out edge' },
  RG002: { severity: 'error', title: 'SUM/COUNT inflated by fan-out' },
  RG003: { severity: 'error', title: 'AVG re-weighted by fan-out' },
  RG004: { severity: 'warning', title: 'aggregate is correct on this data but not provably safe' },
  RG005: { severity: 'error', title: 'DISTINCT hides fan-out instead of fixing it' },
  RG006: { severity: 'info', title: 'aggregate is invariant under duplication' },
  RG007: { severity: 'info', title: 'no other branch duplicates this relation' },
  RG008: { severity: 'warning', title: 'LEFT JOIN undone by a WHERE predicate' },
  RG009: { severity: 'unknown', title: 'join key has no uniqueness declaration' },
  RG010: { severity: 'error', title: 'two fan-out branches aggregated in one query' },
  RG011: { severity: 'unknown', title: 'join graph contains a cycle' },
  RG012: { severity: 'unknown', title: 'fact table has no single-column key' },
  RG013: { severity: 'warning', title: 'fan-out factor is not constant within groups' },
  RG014: { severity: 'unknown', title: 'query construct is not modelled' },
  RG015: { severity: 'info', title: 'COUNT(*) counts joined rows, not parent entities' },
  RG016: { severity: 'unknown', title: 'floating-point column: no exact verdict' },
  RG900: { severity: 'error', title: 'internal contradiction' },
};

function finding(id, message, extra = {}) {
  return { id, severity: RULES[id].severity, message, ...extra };
}

export function ruleFanoutEdges(ctx, multipliers) {
  const out = [];
  for (const e of ctx.graph.fanoutEdges()) {
    const detail = multipliers
      ? `每个 ${e.parent} 行在 ${e.childTable} 里匹配 ${describeMultiplier(multipliers.min)}–${describeMultiplier(multipliers.max)} 行`
      : `每个 ${e.parent} 行在 ${e.childTable} 里匹配多行`;
    out.push(
      finding(
        'RG001',
        `${e.parent}.${e.parentCols.join('+')} = ${e.child}.${e.childCols.join('+')} 不是唯一键：${detail}`,
        { edge: { child: e.child, parent: e.parent, table: e.childTable } },
      ),
    );
  }
  return out;
}

export function ruleAggregates(ctx, aggregates) {
  const out = [];
  for (const a of aggregates) {
    switch (a.status) {
      case 'inflated':
        if (a.fn === 'avg') {
          out.push(
            finding('RG003', `${a.text}：扇出把每个父行的权重乘以它自己的复制次数，平均值被加权。最差分组 ${a.worst.key}：查询给出 ${fmt(a.user)}，真值 ${fmt(a.truth)}，差 ${fmt(a.delta)}`, { aggregate: a.index }),
          );
        } else {
          out.push(
            finding('RG002', `${a.text}：重复行被逐行相加。最差分组 ${a.worst.key}：查询给出 ${fmt(a.user)}，真值 ${fmt(a.truth)}，差 ${fmt(a.delta)}`, { aggregate: a.index }),
          );
        }
        break;
      case 'fragile':
        out.push(
          finding('RG004', `${a.text}：在这份数据上等于真值，但 ${a.foreignFanout.map((f) => `${f.parent}→${f.child}`).join('、')} 会复制它的行；schema 没有唯一性约束能阻止它明天变错`, { aggregate: a.index }),
        );
        break;
      case 'invariant':
        out.push(finding(a.rule, `${a.text}：不受扇出影响（${a.rule === 'RG006' ? '该函数对重复不敏感' : '没有别的分支复制它的行'}）`, { aggregate: a.index }));
        break;
      case 'contradiction':
        out.push(finding('RG900', `${a.text}：被判为不变量却变了值 —— 判定器或改写器有 bug`, { aggregate: a.index }));
        break;
      default:
        out.push(finding(a.rule === 'RG016' ? 'RG016' : 'RG014', `${a.text}：${a.reason || '无法判定'}`, { aggregate: a.index }));
    }
  }
  return out;
}

export function ruleDistinctMask(ctx, aggregates) {
  const out = [];
  for (const a of aggregates) {
    if (!a.distinct || (a.fn !== 'sum' && a.fn !== 'avg')) continue;
    if (!a.worst || !a.worst.group) continue;
    const g = a.worst.group;
    if (!g.truthPlain || !g.truth || !g.truthPlain.exact || !g.truth.exact) continue;
    if (eq(g.truthPlain.exact, g.truth.exact)) continue;
    out.push(
      finding(
        'RG005',
        `${a.text}：DISTINCT 让扇出不再放大，但它同时吞掉了合法的重复值 —— 不去重的真值是 ${fmt(g.truthPlain.exact)}，去重后变成 ${fmt(g.truth.exact)}`,
        { aggregate: a.index },
      ),
    );
  }
  return out;
}

export function ruleChasm(ctx, aggregates) {
  const fanTargets = new Set();
  for (const a of aggregates) {
    if (a.status === 'inflated' || a.status === 'fragile') {
      if (a.foreignFanout.length > 0) fanTargets.add(a.targetAlias);
    }
  }
  const branches = new Set(ctx.graph.fanoutEdges().map((e) => e.child));
  if (branches.size >= 2 && fanTargets.size >= 2) {
    return [
      finding(
        'RG010',
        `一条查询同时聚合了两个扇出分支（${[...branches].join('、')}）：两个分支会互相笛卡尔相乘，任何单一 GROUP BY 都无法同时给出两个正确的数 —— 必须拆成两条查询或先各自预聚合`,
      ),
    ];
  }
  return [];
}

export function ruleLeftWhere(ctx) {
  if (!ctx.query.where) return [];
  const out = [];
  const quals = new Set();
  for (let i = 0; i + 1 < ctx.query.where.length; i += 1) {
    const t = ctx.query.where[i];
    if (t.type === 'ident' && ctx.query.where[i + 1].value === '.') quals.add(t.value);
  }
  for (const e of ctx.graph.edges) {
    if (e.joinType !== 'left') continue;
    if (quals.has(e.child)) {
      out.push(
        finding('RG008', `LEFT JOIN ${e.child} 之后又在 WHERE 里过滤 ${e.child} 的列：NULL 扩展行被 WHERE 判为 UNKNOWN 丢弃，外连接退化成内连接，父行会静默消失（这是与扇出方向相反的错）`),
      );
    }
  }
  return out;
}

export function ruleNoKey(ctx) {
  const out = [];
  for (const r of ctx.query.relations) {
    const table = ctx.schema.resolveName(r.table);
    if (!ctx.schema.hasAnyKey(table)) {
      out.push(finding('RG009', `表 ${table} 没有任何 PRIMARY KEY / UNIQUE 声明：无法判断 join 是否会放大，也无法确定它的粒度`));
    }
  }
  return out;
}

export function ruleNonUniform(ctx, multipliers, aggregates) {
  if (!multipliers || multipliers.uniform || multipliers.empty) return [];
  const sensitive = aggregates.filter((a) => a.status === 'inflated' || a.status === 'fragile');
  if (sensitive.length === 0) return [];
  return [
    finding(
      'RG013',
      `扇出因子在组内不恒定（最小 ${describeMultiplier(multipliers.min)}，最大 ${describeMultiplier(multipliers.max)}）：这意味着「把结果除以行数倍数」这种修法也不成立 —— 每个父行的权重不一样`,
    ),
  ];
}

export function ruleCountStar(ctx, aggregates) {
  const has = aggregates.some((a) => a.fn === 'count' && a.star && (a.status === 'inflated' || a.status === 'fragile'));
  if (!has) return [];
  return [
    finding('RG015', 'COUNT(*) 数的是连接之后的行数，不是父实体的个数；要数实体请用 COUNT(DISTINCT 父键)，但要先确认父键真的唯一'),
  ];
}

export function ruleFactKey(ctx) {
  const table = ctx.graph.tableOf(ctx.graph.root);
  const single = ctx.schema.uniqueKeys(table).filter((k) => k.length === 1);
  if (single.length > 0) return [];
  return [finding('RG012', `事实表 ${table} 没有单列主键：无法把膨胀归因到具体行，也无法给出最小见证`)];
}

function fmt(r) {
  if (r === null || r === undefined) return 'n/a';
  if (r.d === 1n) return String(r.n);
  const v = toNumber(r);
  return Number.isInteger(v) ? String(v) : v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
}

export { fmt };
