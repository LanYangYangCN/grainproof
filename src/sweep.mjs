// L4 — 实验。同一段 SQL、同一份 DDL，只换数据，结论会不会翻转？
//
// 这个实验是本工具的立论证据：如果结论只由 SQL 文本和 schema 决定，
// 那么换数据不可能改变判定。它改变了 —— 所以「只读文本的检查器」在原理上
// 无法判定 AVG 是否安全。这不是竞品的实现问题，是问题本身的性质。

import { makeRng, seedFromString } from './rng.mjs';
import { analyze } from './engine.mjs';

export const SWEEP_DDL = `
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  region TEXT NOT NULL,
  total INTEGER NOT NULL
);
CREATE TABLE items (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  qty INTEGER NOT NULL
);
`;

export const SWEEP_SQL = `SELECT o.region, SUM(o.total) AS revenue, AVG(o.total) AS avg_total, COUNT(*) AS n
FROM orders o
LEFT JOIN items i ON i.order_id = o.id
GROUP BY o.region`;

// 三种「商品数分布」。差别只在每个订单有几行明细 —— 表结构、SQL、约束完全一样。
export const PROFILES = {
  constant: (rng) => 3,
  uniform: (rng) => rng.between(1, 5),
  skewed: (rng) => (rng.nextInt(10) === 0 ? rng.between(4, 8) : 1),
};

export function generateDataset(profile, seed, ordersPerRegion = 6) {
  const rng = makeRng(seed);
  const regions = ['east', 'west'];
  const orders = [];
  const items = [];
  let oid = 1;
  let iid = 1;
  for (const region of regions) {
    for (let k = 0; k < ordersPerRegion; k += 1) {
      const total = rng.between(10, 200);
      orders.push(`(${oid},'${region}',${total})`);
      const n = PROFILES[profile](rng);
      for (let j = 0; j < n; j += 1) {
        items.push(`(${iid},${oid},${rng.between(1, 9)})`);
        iid += 1;
      }
      oid += 1;
    }
  }
  const data = `INSERT INTO orders VALUES ${orders.join(',')};\nINSERT INTO items VALUES ${items.join(',')};\n`;
  return { data, orders: orders.length, items: items.length };
}

export function sweepExperiment({ profile, datasets = 60, seed = 'grainproof' }) {
  const tally = new Map();
  const byAgg = new Map();
  let firstFlip = null;
  let worst = null;
  for (let i = 0; i < datasets; i += 1) {
    const s = seedFromString(`${seed}:${profile}:${i}`);
    const { data } = generateDataset(profile, s);
    const res = analyze({ ddl: SWEEP_DDL, data, sql: SWEEP_SQL });
    tally.set(res.conclusion, (tally.get(res.conclusion) || 0) + 1);
    for (const a of res.aggregates) {
      const key = `${a.fn.toUpperCase()}${a.distinct ? '(DISTINCT)' : ''}${a.star ? '(*)' : ''}`;
      if (!byAgg.has(key)) byAgg.set(key, new Map());
      const m = byAgg.get(key);
      m.set(a.status, (m.get(a.status) || 0) + 1);
    }
    const avg = res.aggregates.find((a) => a.fn === 'avg');
    if (avg && avg.status === 'inflated') {
      const gap = avg.delta ? Math.abs(Number(avg.delta.n) / Number(avg.delta.d)) : 0;
      if (!worst || gap > worst.gap) worst = { gap, dataset: i, delta: avg.delta };
    }
    if (!firstFlip && avg) {
      firstFlip = { dataset: i, avgStatus: avg.status, conclusion: res.conclusion };
    }
  }
  return {
    profile,
    datasets,
    seed,
    tally: Object.fromEntries(tally),
    byAgg: Object.fromEntries([...byAgg].map(([k, v]) => [k, Object.fromEntries(v)])),
    worst,
    firstFlip,
  };
}

export function renderSweep(rows) {
  const lines = [];
  lines.push('同一段 SQL × 同一份 DDL × 只换数据');
  lines.push(`查询：${SWEEP_SQL.replace(/\s+/g, ' ').trim()}`);
  lines.push('');
  lines.push('分布        份数  结论分布');
  for (const r of rows) {
    const dist = Object.entries(r.tally)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ');
    lines.push(`  ${r.profile.padEnd(10)} ${String(r.datasets).padStart(4)}  ${dist}`);
  }
  lines.push('');
  lines.push('各聚合的状态分布（份数）');
  for (const r of rows) {
    for (const [agg, dist] of Object.entries(r.byAgg)) {
      const s = Object.entries(dist)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ');
      lines.push(`  ${r.profile.padEnd(10)} ${agg.padEnd(30)} ${s}`);
    }
  }
  const constant = rows.find((r) => r.profile === 'constant');
  const uniform = rows.find((r) => r.profile === 'uniform');
  if (constant && uniform) {
    const cAvg = constant.byAgg.AVG || {};
    const uAvg = uniform.byAgg.AVG || {};
    const cSafe = (cAvg.invariant || 0) + (cAvg.fragile || 0);
    const uBad = uAvg.inflated || 0;
    lines.push('');
    lines.push(`AVG：每个订单商品数恒定 → ${cSafe}/${constant.datasets} 份数据等于真值；`);
    lines.push(`     商品数 1–5 随机   → ${uBad}/${uniform.datasets} 份数据偏离真值。`);
    lines.push('     DDL、约束、SQL 文本一字未改，只换了数据。');
    if (uniform.worst) {
      const w = uniform.worst;
      lines.push(`     最大偏差出现在第 ${w.dataset} 份数据：AVG 差 ${Number(w.delta.n) / Number(w.delta.d)}`);
    }
    const cSum = constant.byAgg.SUM || {};
    const cCount = constant.byAgg['COUNT(*)'] || {};
    lines.push(`     （对照：SUM 在恒定分布下仍 ${cSum.inflated || 0}/${constant.datasets} 偏离，COUNT(*) 仍 ${cCount.inflated || 0}/${constant.datasets} 偏离 —— 恒定扇出救得了 AVG，救不了 SUM）`);
  }
  return lines.join('\n');
}
