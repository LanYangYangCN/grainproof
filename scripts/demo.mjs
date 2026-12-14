// 门禁：脚本化演示。10 个场景，每个场景都断言到**具体数值或 ruleId**。
//
// 为什么不用「输出非空」当断言：
//   这个工具的每一句话都声称有证据。演示脚本是唯一能证明「声称的东西真的成立」的地方，
//   所以每条断言都必须能失败 —— 断言 `查询 1300 · 真值 900`，而不是「包含 inflated」。
//
// 场景 6 和 7 会把 fix 打印出来的 SQL **真的执行一遍**，用结果对真值 ——
// 只检查「打印了一段 SQL」等于没检查。

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  analyze,
  openDb,
  runJson,
  sweepExperiment,
  SWEEP_DDL,
  SWEEP_SQL,
  PROFILES,
  measureBoth,
  buildSchema,
  parseQuery,
  buildJoinGraph,
  ratToString,
} from '../src/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const BIN = join(ROOT, 'bin', 'grainproof.mjs');
const EX = (p) => join(ROOT, 'examples', p);

let passed = 0;
const failures = [];

function check(cond, label) {
  if (cond) {
    passed += 1;
    console.log(`  \u2713 ${label}`);
  } else {
    failures.push(label);
    console.log(`  \u2717 ${label}`);
  }
}

function section(n, title) {
  console.log(`\n${n}/10 ${title}`);
}

function run(args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, encoding: 'utf8', env, maxBuffer: 32 * 1024 * 1024 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function agg(res, fn, star = false) {
  return res.aggregates.find((a) => a.fn === fn && !!a.star === star);
}

// 从 fix 的输出里取出可执行的那条 SQL（去掉注释行与末行退出码）
function sqlOf(out) {
  return out
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('--') && !/^退出码 \d+$/.test(l.trim()))
    .join('\n')
    .trim()
    .replace(/;$/, '');
}

function tempFixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'grainproof-demo-'));
  const paths = {};
  for (const [name, text] of Object.entries(files)) {
    const p = join(dir, name);
    writeFileSync(p, text, 'utf8');
    paths[name] = p;
  }
  return { dir, paths, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

console.log('grainproof 演示 — 10 个场景，每条断言都落到具体数值或 ruleId');

// ── 1. 扇出：差多少、差几倍、差在哪几行 ───────────────────────────────
section(1, '扇出：同一个数被加了几次');
{
  const r = run(['check', '--ddl', EX('shop/schema.sql'), '--data', EX('shop/data.sql'), '--query', EX('shop/query.sql')]);
  const res = analyze({
    ddl: readFileSync(EX('shop/schema.sql'), 'utf8'),
    data: readFileSync(EX('shop/data.sql'), 'utf8'),
    sql: readFileSync(EX('shop/query.sql'), 'utf8'),
  });
  check(r.code === 1, '退出码是 1（不安全）');
  check(/结论 inflated/.test(r.out), '结论行是 inflated');
  check(r.out.includes('查询 1300 · 真值 900 · 差 +400'), '屏幕上的 SUM 是 1300 / 900 / +400');
  check(r.out.includes('查询 160 · 真值 200 · 差 -40'), '屏幕上的 AVG 是 160 / 200 / -40');
  check(r.out.includes('查询 5 · 真值 3 · 差 +2'), '屏幕上的 COUNT(*) 是 5 / 3 / +2');
  check(res.decomposition.verified === true, '归因恒等式自检通过（贡献之和 = 实测差值）');
  check(res.contributors[0].pk === 4 && Number(res.contributors[0].contribution.n) === 400, '最大贡献来自 id=4（f=2，x=400，贡献 400）');
  const west = res.decomposition.groups.find((g) => g.label === 'west');
  check(ratToString(west.contribution) === ratToString(west.observed), 'west 分组：分解贡献与实测差值逐位相等');
}

// ── 2. 星型连接：唯一键让它安全 ──────────────────────────────────────
section(2, '星型连接：唯一键把扇出挡在门外');
{
  const r = run(['check', '--ddl', EX('dim/schema.sql'), '--data', EX('dim/data.sql'), '--query', EX('dim/query.sql')]);
  check(r.code === 0, '退出码是 0（safe）');
  check(/结论 safe/.test(r.out), '结论行是 safe');
  check((r.out.match(/RG007/g) || []).length === 2, '两个聚合各发一条 RG007（无分支复制）');
  check(!/\[error\]/.test(r.out), '没有任何 error 级发现');
  check(r.out.includes('行倍数 1×–1×（恒定）'), '行倍数是 1×（唯一键：不放大）');
}

// ── 3. 一条查询聚合两个扇出分支 ──────────────────────────────────────
section(3, '两个扇出分支：数学上不可能同时正确');
{
  const r = run(['check', '--ddl', EX('chasm/schema.sql'), '--data', EX('chasm/data.sql'), '--query', EX('chasm/query.sql')]);
  check(r.code === 1, '退出码是 1');
  check(/\[error\] RG010/.test(r.out), '发出 RG010（两个扇出分支互相笛卡尔相乘）');
  check((r.out.match(/RG001/g) || []).length === 2, '两条 RG001（两个 join 都不唯一）');
  check(r.out.includes('查询 980 · 真值 330 · 差 +650'), 'SUM(o.total) 是 980 / 330 / +650');
  check(r.out.includes('行倍数 3.5×–3.5×（恒定）'), '行倍数恒定 3.5×（两个分支 2× 与 2× 相乘再平均）');
}

// ── 4. 没有数据：弃权，不猜 ─────────────────────────────────────────
section(4, '没有数据：退出码 3，而不是「看起来没问题」');
{
  const r = run(['explain', '--ddl', EX('shop/schema.sql'), '--query', EX('shop/query.sql')]);
  check(r.code === 3, '退出码是 3（unknown）');
  check(/结论 unknown/.test(r.out), '结论行是 unknown');
  check(/\[unknown\] RG014/.test(r.out), '发出 RG014 并说明为什么不算');
  check((r.out.match(/unknown    没有数据/g) || []).length === 3, '三个聚合全部标 unknown，没有一个被放行');
}

// ── 5. AVG 的安全性由数据决定（这是整个项目的立论） ────────────────
section(5, 'AVG 的安全性由数据决定：DDL 与 SQL 一字未改，只换数据');
{
  const constant = sweepExperiment({ profile: 'constant', datasets: 12, seed: 'demo' });
  const uniform = sweepExperiment({ profile: 'uniform', datasets: 12, seed: 'demo' });
  const cAvg = constant.byAgg.AVG || {};
  const uAvg = uniform.byAgg.AVG || {};
  const cSum = constant.byAgg.SUM || {};

  check((cAvg.inflated || 0) === 0, '商品数恒定时，AVG 没有一次偏离真值');
  check((cAvg.fragile || 0) + (cAvg.invariant || 0) === 12, '恒定时 12/12 份数据的 AVG 等于真值（fragile 或 invariant）');
  check((uAvg.inflated || 0) === 12, '商品数 1–5 随机时，12/12 份数据的 AVG 偏离真值');
  check((cSum.inflated || 0) === 12, '对照：同一份恒定数据里 SUM 仍然 12/12 偏离 —— 恒定扇出救不了 SUM');
  check(constant.seed === uniform.seed && constant.datasets === uniform.datasets, '两次实验只差 profile 一个参数');
  check(SWEEP_DDL.includes('CREATE TABLE orders') && SWEEP_SQL.includes('AVG(o.total)'), '两次实验共用同一份 DDL 与同一段 SQL');
  check(Object.keys(PROFILES).length === 3, '三种分布：constant / uniform / skewed');
}

// ── 6. 修正不是打印一段 SQL，而是真的跑出真值 ────────────────────────
section(6, 'fix：把无关分支压成半连接，然后真的执行它');
{
  const r = run(['fix', '--ddl', EX('shop/schema.sql'), '--data', EX('shop/data.sql'), '--query', EX('shop/query.sql')]);
  check(r.code === 1, '退出码是 1（确实有要修的东西）');
  const sql = sqlOf(r.out);
  check(sql.includes('SELECT DISTINCT "order_id" FROM "items"'), '改写里出现了 DISTINCT 半连接');
  check(sql.includes('LEFT JOIN'), '保留了 LEFT JOIN 语义（不把外连接降级成内连接）');

  const db = openDb(
    readFileSync(EX('shop/schema.sql'), 'utf8'),
    readFileSync(EX('shop/data.sql'), 'utf8'),
  );
  try {
    const rows = runJson(db, sql);
    const byGroup = Object.fromEntries(rows.map((x) => [x.g0, x]));
    check(Number(byGroup.east.a0) === 600 && Number(byGroup.east.a1) === 200 && Number(byGroup.east.a2) === 3, 'east：改写后 600 / 200 / 3（真值）');
    check(Number(byGroup.west.a0) === 900 && Number(byGroup.west.a1) === 450 && Number(byGroup.west.a2) === 2, 'west：改写后 900 / 450 / 2（真值）');
    check(Number(byGroup.west.a0) !== 1300, '改写确实改变了数字（不是原查询换个写法）');
  } finally {
    db.close();
  }
}

// ── 7. DISTINCT 掩盖：数字对了，意思错了 ─────────────────────────────
section(7, 'DISTINCT 掩盖：它挡住了扇出，也吞掉了合法的重复值');
{
  const t = tempFixture({
    'schema.sql':
      'CREATE TABLE orders (id INTEGER PRIMARY KEY, region TEXT NOT NULL, total INTEGER NOT NULL);\nCREATE TABLE items (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), qty INTEGER NOT NULL);',
    'data.sql': "INSERT INTO orders VALUES (1,'east',100),(2,'east',100),(3,'east',300);\nINSERT INTO items VALUES (11,1,5),(12,1,7);",
    'query.sql': 'SELECT o.region, SUM(DISTINCT o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region',
  });
  try {
    const args = ['--ddl', t.paths['schema.sql'], '--data', t.paths['data.sql'], '--query', t.paths['query.sql']];
    const r = run(['check', ...args]);
    check(r.code === 1, '退出码是 1（不是 0）');
    check(/结论 masked/.test(r.out), '结论是 masked —— 不是 safe');
    check(!/结论 safe/.test(r.out), '屏幕上没有出现「结论 safe」');
    check(/\[error\] RG005/.test(r.out), '发出 RG005（error 级）');
    check(r.out.includes('不去重的真值是 500，去重后变成 400'), 'RG005 说清了它吞掉了什么（500 → 400）');

    const f = run(['fix', ...args]);
    const sql = sqlOf(f.out);
    check(!/DISTINCT "o"\."total"/.test(sql), '改写把聚合上的 DISTINCT 去掉了');
    const db = openDb(
      readFileSync(t.paths['schema.sql'], 'utf8'),
      readFileSync(t.paths['data.sql'], 'utf8'),
    );
    try {
      const rows = runJson(db, sql);
      check(rows.length === 1 && Number(rows[0].a0) === 500, '改写后真的得到 500（订单总额），而不是 400');
    } finally {
      db.close();
    }
  } finally {
    t.cleanup();
  }
}

// ── 8. LEFT JOIN 被 WHERE 撤销：方向相反的错 ────────────────────────
section(8, 'LEFT JOIN 被 WHERE 撤销：父行会静默消失');
{
  const t = tempFixture({
    'q.sql': 'SELECT o.region, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id WHERE i.qty > 0 GROUP BY o.region',
  });
  try {
    const r = run(['check', '--ddl', EX('shop/schema.sql'), '--data', EX('shop/data.sql'), '--query', t.paths['q.sql']]);
    check(r.code === 3, '退出码是 3（过滤与复制纠缠在一起，算不出真值就弃权）');
    check(/\[warning\] RG008/.test(r.out), '发出 RG008（外连接退化成内连接）');
    check(/\[unknown\] RG014/.test(r.out), 'RG014 说明为什么算不出来');
    check(r.out.includes('过滤与复制纠缠在一起'), '屏幕上给的是中文原因，不是内部错误码');
  } finally {
    t.cleanup();
  }
}

// ── 9. 浮点列：没有精确真值就弃权 ──────────────────────────────────
section(9, '浮点列：求和依赖累加顺序，所以没有精确真值');
{
  const t = tempFixture({
    'schema.sql':
      'CREATE TABLE orders (id INTEGER PRIMARY KEY, region TEXT NOT NULL, total REAL NOT NULL);\nCREATE TABLE items (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), qty INTEGER NOT NULL);',
    'data.sql': "INSERT INTO orders VALUES (1,'east',100.5),(2,'east',200.25);\nINSERT INTO items VALUES (11,1,5),(12,2,0);",
    'query.sql': 'SELECT o.region, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region',
  });
  try {
    const r = run(['check', '--ddl', t.paths['schema.sql'], '--data', t.paths['data.sql'], '--query', t.paths['query.sql']]);
    check(r.code === 3, '退出码是 3（unknown）');
    check(/\[unknown\] RG016/.test(r.out), '发出 RG016');
    check(r.out.includes('不是 INTEGER'), '屏幕上说明原因是列类型，而不是「不支持」');
  } finally {
    t.cleanup();
  }
}

// ── 10. 唯一性声明决定结论 ─────────────────────────────────────────
section(10, '同一段 SQL：补上唯一性声明，结论从「弃权」变成「可证明安全」');
{
  const dataSql = "INSERT INTO customers VALUES (1,'east'),(2,'west');\nINSERT INTO orders VALUES (10,1,100),(11,1,200),(12,2,300);";
  const querySql = 'SELECT c.region, SUM(o.total) AS s FROM orders o JOIN customers c ON c.id = o.customer_id GROUP BY c.region';
  const noKey = tempFixture({
    'schema.sql':
      'CREATE TABLE customers (id INTEGER NOT NULL, region TEXT NOT NULL);\nCREATE TABLE orders (id INTEGER NOT NULL, customer_id INTEGER NOT NULL, total INTEGER NOT NULL);',
    'data.sql': dataSql,
    'query.sql': querySql,
  });
  const withKey = tempFixture({
    'schema.sql':
      'CREATE TABLE customers (id INTEGER PRIMARY KEY, region TEXT NOT NULL);\nCREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), total INTEGER NOT NULL);',
    'data.sql': dataSql,
    'query.sql': querySql,
  });
  try {
    const a = run(['check', '--ddl', noKey.paths['schema.sql'], '--data', noKey.paths['data.sql'], '--query', noKey.paths['query.sql']]);
    check(a.code === 3, '没有唯一性声明：退出码 3（弃权，不猜）');
    check(/结论 unknown/.test(a.out), '结论是 unknown —— 连「恰好对」都不敢说');
    check(/\[unknown\] RG009/.test(a.out), '发出 RG009（join 键没有唯一性声明）');
    check(/\[unknown\] RG012/.test(a.out), '发出 RG012（事实表没有单列主键，无法归因到行）');

    const b = run(['check', '--ddl', withKey.paths['schema.sql'], '--data', withKey.paths['data.sql'], '--query', withKey.paths['query.sql']]);
    check(b.code === 0, '补上 PRIMARY KEY：退出码 0（safe）');
    check(/结论 safe/.test(b.out), '结论变成 safe');
    check(!/RG009/.test(b.out), 'RG009 消失');
  } finally {
    noKey.cleanup();
    withKey.cleanup();
  }
}

console.log('');
if (failures.length === 0) {
  console.log(`10 个场景 · 断言 ${passed} 项全部通过`);
  console.log('退出码 0');
  process.exitCode = 0;
} else {
  for (const f of failures) console.log(`失败 ${f}`);
  console.log(`断言 ${passed + failures.length} 项，失败 ${failures.length} 项`);
  console.log('退出码 1');
  process.exitCode = 1;
}
