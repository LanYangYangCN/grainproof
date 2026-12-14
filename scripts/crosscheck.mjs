// 门禁：外部基准。用 Python 的 `sqlite3` + `fractions` 独立重算每一个数，逐位比对。
//
// 独立性到底独立在哪，必须说清楚（否则这条门禁只是自证）：
//   - Python **不复用**本工具生成的任何 SQL：它从原始表把行读出来，
//     按 join 的定义算每个父行被复制几次 f_p，再按定义求和。
//     SUM_user = Σ f_p·x_p，SUM_truth = Σ x_p（只算被 join 保留下来的父行），
//     AVG = 两个精确分数相除。
//   - 算术基准是 `fractions.Fraction`，与 JS 侧 BigInt 有理数是两套独立实现。
//   - 所以它验证的是「SQL 生成 + 有理数算术」，**不**验证「真值改写这个设计对不对」
//     （后者由 witness.mjs 的恒等式自证 + 三条示例的语义解释负责）。
//
// Python 缺失 → 退出 3，绝不折叠成「跳过」（跳过会被读成「通过」）。

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildSchema,
  parseQuery,
  buildJoinGraph,
  openDb,
  measureBoth,
  analyze,
  ratToString,
} from '../src/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const EX = (p) => join(ROOT, 'examples', p);

// 每个 case 描述「一个目标关系上的聚合」。父表 / 分组列 / 值列 / 扇出分支都是人对示例语义的
// 独立理解，Python 侧照此从原始表重算 —— 不经过本工具的改写器。
const CASES = [
  {
    name: 'shop',
    ddl: EX('shop/schema.sql'),
    data: EX('shop/data.sql'),
    queryFile: EX('shop/query.sql'),
    parent: 'orders',
    pk: 'id',
    group: 'region',
    value: 'total',
    branches: [{ table: 'items', childCol: 'order_id', parentCol: 'id', join: 'left' }],
    aggs: ['sum', 'avg', 'count_star'],
  },
  {
    name: 'dim',
    ddl: EX('dim/schema.sql'),
    data: EX('dim/data.sql'),
    queryFile: EX('dim/query.sql'),
    parent: 'orders',
    pk: 'id',
    group: null,
    // 分组列不在父表上：经唯一键维表取（这一跳不放大，正是星型的意义）
    groupLookup: { table: 'customers', key: 'id', fk: 'customer_id', col: 'region' },
    value: 'total',
    branches: [{ table: 'customers', childCol: 'id', parentCol: 'customer_id', join: 'inner' }],
    aggs: ['sum', 'count_star'],
  },
  {
    name: 'chasm',
    ddl: EX('chasm/schema.sql'),
    data: EX('chasm/data.sql'),
    queryFile: EX('chasm/query.sql'),
    parent: 'orders',
    pk: 'id',
    group: 'region',
    value: 'total',
    branches: [
      { table: 'items', childCol: 'order_id', parentCol: 'id', join: 'inner' },
      { table: 'tags', childCol: 'order_id', parentCol: 'id', join: 'inner' },
    ],
    aggs: ['sum'],
  },
  {
    name: 'shop-total',
    ddl: EX('shop/schema.sql'),
    data: EX('shop/data.sql'),
    queryText:
      'SELECT SUM(o.total) AS s, AVG(o.total) AS a, COUNT(*) AS c FROM orders o LEFT JOIN items i ON i.order_id = o.id',
    parent: 'orders',
    pk: 'id',
    group: null,
    value: 'total',
    branches: [{ table: 'items', childCol: 'order_id', parentCol: 'id', join: 'left' }],
    aggs: ['sum', 'avg', 'count_star'],
  },
];

const PY = `
import json, sqlite3, sys
from fractions import Fraction

spec = json.load(open(sys.argv[1], encoding='utf-8'))
out = {"python": sys.version.split()[0], "cases": [], "identity": []}

def frac_str(x):
    return "%d/%d" % (x.numerator, x.denominator)

for case in spec["cases"]:
    con = sqlite3.connect(":memory:")
    con.row_factory = sqlite3.Row
    con.executescript(open(case["ddl"], encoding='utf-8').read())
    con.executescript(open(case["data"], encoding='utf-8').read())
    rows = con.execute('SELECT * FROM "%s"' % case["parent"]).fetchall()
    gl = case.get("groupLookup")

    acc = {}
    order = []
    for r in rows:
        # 每个父行被复制几次：join 的定义，不是本工具的推理
        f = 1
        keep = True
        for b in case["branches"]:
            n = con.execute(
                'SELECT COUNT(*) FROM "%s" WHERE "%s" = ?' % (b["table"], b["childCol"]),
                (r[b["parentCol"]],),
            ).fetchone()[0]
            if b["join"] == "left":
                f *= max(1, n)
            else:
                if n == 0:
                    keep = False
                    break
                f *= n
        if not keep:
            continue  # 内连接把它整个丢掉了：两侧都不该有它
        if gl:
            g = con.execute(
                'SELECT "%s" FROM "%s" WHERE "%s" = ?' % (gl["col"], gl["table"], gl["key"]),
                (r[gl["fk"]],),
            ).fetchone()[0]
        elif case["group"]:
            g = r[case["group"]]
        else:
            g = None
        key = "" if g is None else str(g)
        if key not in acc:
            acc[key] = {"su": Fraction(0), "cu": 0, "st": Fraction(0), "ct": 0, "contrib": Fraction(0)}
            order.append(key)
        a = acc[key]
        x = Fraction(r[case["value"]])
        a["su"] += f * x
        a["cu"] += f
        a["st"] += x
        a["ct"] += 1
        a["contrib"] += x * (f - 1)

    aggs = []
    for fn in case["aggs"]:
        groups = []
        for key in sorted(order):
            a = acc[key]
            if fn == "sum":
                u, t = a["su"], a["st"]
            elif fn == "avg":
                u = a["su"] / a["cu"] if a["cu"] else None
                t = a["st"] / a["ct"] if a["ct"] else None
            else:
                u, t = Fraction(a["cu"]), Fraction(a["ct"])
            groups.append({
                "group": key,
                "user": None if u is None else frac_str(u),
                "truth": None if t is None else frac_str(t),
            })
        aggs.append({"fn": fn, "groups": groups})
    out["cases"].append({"name": case["name"], "aggs": aggs})
    if "sum" in case["aggs"]:
        for key in sorted(order):
            a = acc[key]
            out["identity"].append({
                "name": case["name"],
                "group": key,
                "contribution": frac_str(a["contrib"]),
                "observed": frac_str(a["su"] - a["st"]),
            })

print(json.dumps(out, ensure_ascii=False))
`;

function pythonCmd() {
  for (const bin of ['python3', '/usr/bin/python3']) {
    const r = spawnSync(bin, ['-c', 'import sqlite3, fractions; print("ok")'], { encoding: 'utf8' });
    if (r.status === 0 && /ok/.test(r.stdout)) return bin;
  }
  return null;
}

function aggLabel(item) {
  if (item.fn === 'count' && item.star) return 'count_star';
  if (item.distinct) return `${item.fn}_distinct`;
  return item.fn;
}

// 无 GROUP BY 时本工具印「(全部行)」，Python 侧是空串
function normGroup(label) {
  return label === '(全部行)' ? '' : label;
}

// 两侧都写成规范化的 n/d，避免「800 vs 800/1」这种纯格式差异被当成数值不一致
function fracStr(r) {
  return `${r.n}/${r.d}`;
}

function main() {
  const py = pythonCmd();
  if (!py) {
    console.log('本机没有可用的 python3（或缺少 sqlite3 / fractions 模块）：外部基准无法建立，本门禁弃权');
    console.log('退出码 3');
    return 3;
  }

  const dir = mkdtempSync(join(tmpdir(), 'grainproof-xcheck-'));
  const problems = [];
  let valuesCompared = 0;
  let identityCompared = 0;
  let outOfScope = 0;

  try {
    const specPath = join(dir, 'spec.json');
    const pyPath = join(dir, 'check.py');
    writeFileSync(
      specPath,
      JSON.stringify({
        cases: CASES.map((c) => ({
          name: c.name,
          ddl: c.ddl,
          data: c.data,
          parent: c.parent,
          pk: c.pk,
          group: c.group,
          groupLookup: c.groupLookup || null,
          value: c.value,
          branches: c.branches,
          aggs: c.aggs,
        })),
      }),
      'utf8',
    );
    writeFileSync(pyPath, PY, 'utf8');

    const run = spawnSync(py, [pyPath, specPath], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    if (run.status !== 0) {
      console.log(`Python 侧执行失败：${(run.stderr || run.stdout || '').split('\n')[0]}`);
      console.log('退出码 3');
      return 3;
    }
    const theirs = JSON.parse(run.stdout);

    for (const c of CASES) {
      const ddl = readFileSync(c.ddl, 'utf8');
      const data = readFileSync(c.data, 'utf8');
      const sql = c.queryText || readFileSync(c.queryFile, 'utf8');

      const schema = buildSchema(ddl);
      const query = parseQuery(sql);
      const graph = buildJoinGraph(schema, query);
      const target = graph.root;
      const onTarget = query.items
        .map((it, idx) => ({ it, idx }))
        .filter(({ it }) => it.kind === 'agg')
        .filter(({ it }) => (it.star ? graph.root : graph.resolveColumn(it.arg).alias) === target);

      // 守卫：spec 与查询文件必须描述同一个问题，否则比的是两件事
      if (onTarget.length !== c.aggs.length) {
        problems.push(`${c.name}：查询里 ${target} 上有 ${onTarget.length} 个聚合，spec 声明 ${c.aggs.length} 个`);
        continue;
      }
      onTarget.forEach(({ it }, k) => {
        if (aggLabel(it) !== c.aggs[k]) {
          problems.push(`${c.name}：第 ${k} 个聚合实际是 ${aggLabel(it)}，spec 声明 ${c.aggs[k]}`);
        }
      });
      const allAggs = query.items.filter((it) => it.kind === 'agg').length;
      outOfScope += allAggs - onTarget.length;

      const db = openDb(ddl, data);
      try {
        const theirsCase = theirs.cases.find((x) => x.name === c.name);
        for (let k = 0; k < onTarget.length; k += 1) {
          const { it, idx } = onTarget[k];
          const measured = measureBoth(db, query, graph, idx, target);
          const mine = new Map(measured.groups.map((g) => [normGroup(g.label), g]));

          const theirAgg = theirsCase.aggs[k];
          for (const tg of theirAgg.groups) {
            const g = mine.get(tg.group);
            if (!g) {
              problems.push(`${c.name}/${theirAgg.fn}/${tg.group || '(全部行)'}：本工具没有这个分组`);
              continue;
            }
            for (const side of ['user', 'truth']) {
              const mySide = g[side];
              const myVal = mySide && mySide.exact ? fracStr(mySide.exact) : null;
              if (myVal !== tg[side]) {
                problems.push(
                  `${c.name}/${theirAgg.fn}/${tg.group || '(全部行)'} 的 ${side}：本工具 ${myVal}，Python 独立重算 ${tg[side]}`,
                );
              } else {
                valuesCompared += 1;
              }
            }
          }
          if (mine.size !== theirAgg.groups.length) {
            problems.push(`${c.name}/${theirAgg.fn}：分组数 本工具 ${mine.size} vs Python ${theirAgg.groups.length}`);
          }
        }
      } finally {
        db.close();
      }

      // 恒等式：分解出的贡献之和必须等于 Python 独立算出的实测差值
      const res = analyze({ ddl, data, sql });
      const d = res.decomposition;
      const theirIds = theirs.identity.filter((x) => x.name === c.name);
      const inflatedSum = res.aggregates.some((a) => a.fn === 'sum' && a.status === 'inflated');
      if (inflatedSum && !d) problems.push(`${c.name}：SUM 已判为 inflated，却没有 decomposition（归因缺失）`);
      if (d) {
        if (theirIds.length === 0) {
          problems.push(`${c.name}：本工具有 decomposition，Python 侧没有对应的恒等式记录`);
        } else {
          const mineId = new Map(d.groups.map((g) => [normGroup(g.label), g]));
          for (const t of theirIds) {
            const g = mineId.get(t.group);
            if (!g) {
              problems.push(`${c.name}/${t.group || '(全部行)'}：恒等式分解里没有这个分组`);
              continue;
            }
            const myContribution = fracStr(g.contribution);
            if (myContribution !== t.contribution) {
              problems.push(`${c.name}/${t.group || '(全部行)'} 的贡献：本工具 ${myContribution}，Python ${t.contribution}`);
            } else {
              identityCompared += 1;
            }
            if (!g.identity) problems.push(`${c.name}/${t.group || '(全部行)'}：本工具的恒等式自检未通过`);
          }
          if (!d.verified) problems.push(`${c.name}：decomposition.verified 是 false`);
        }
      }
    }

    if (problems.length === 0) {
      console.log(
        `外部基准 python ${theirs.python} · ${CASES.length} 个用例 · 精确有理数逐位比对 ${valuesCompared} 项 + 恒等式 ${identityCompared} 项，全部一致` +
          (outOfScope ? `（另有 ${outOfScope} 个聚合不在目标关系上，不在本门禁范围）` : ''),
      );
      console.log('退出码 0');
      return 0;
    }
    for (const p of problems) console.log(`问题 ${p}`);
    console.log(`问题 ${problems.length} 条`);
    console.log('退出码 1');
    return 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

process.exitCode = main();
