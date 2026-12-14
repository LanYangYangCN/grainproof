// 门禁：变异测试。
//
// 只在**临时副本**里改源码，工作区一个字节都不动（检查脚本不得改变被检查对象）。
// 每条变异必须：
//   1. 基线先全绿（不绿则整道门禁无意义）；
//   2. 改完之后套件真的红；
//   3. 红的用例里必须包含 expect 指定的那一条 —— 红在别处等于变异没被解释清楚。
// 存活即失败：补断言，不删变异。

import { readFileSync, writeFileSync, mkdtempSync, cpSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

export const MUTATIONS = [
  { id: 'M01', file: 'src/bigrat.mjs', find: 'const g = gcd(n, d) || 1n;', replace: 'const g = 1n;', expect: 'rat normalises sign and reduces' },
  { id: 'M02', file: 'src/bigrat.mjs', find: 'const scaled = (a.n * scale * 2n + (a.n < 0n ? -a.d : a.d)) / (a.d * 2n);', replace: 'const scaled = (a.n * scale) / a.d;', expect: 'toFixed rounds half away from zero at the last digit only' },
  { id: 'M03', file: 'src/bigrat.mjs', find: 'return l < r ? -1 : l > r ? 1 : 0;', replace: 'return 0;', expect: 'cmp is a total order on rationals' },
  { id: 'M04', file: 'src/sql/tokenize.mjs', find: "if (src[i] === '.') throw new Unsupported('TX004'", replace: "if (false) throw new Unsupported('TX004'", expect: 'decimal literal is refused so that money stays integer' },
  { id: 'M05', file: 'src/sql/tokenize.mjs', find: "const glueRight = v === '.' || v === ',' || v === ')' || v === '(';", replace: "const glueRight = false;", expect: 'describeTokens glues dots and parens like real SQL' },
  { id: 'M06', file: 'src/sql/clauses.mjs', find: "throw new Unsupported('CL003', `duplicate clause ${marks[m].name}`);", replace: 'void 0;', expect: 'splitClauses refuses duplicated clauses' },
  { id: 'M07', file: 'src/ddl.mjs', find: 'uniques.push([colTok.value]);\n        notNull = true;', replace: 'notNull = true;', expect: 'inline PRIMARY KEY is recorded as a single-column unique set' },
  { id: 'M08', file: 'src/ddl.mjs', find: "if (w === 'check' || w === 'constraint') {", replace: 'if (false) {', expect: 'column-level CHECK is refused instead of being dropped' },
  { id: 'M09', file: 'src/query.mjs', find: "else if (depth === 0 && kw(t) === 'union') throw new Unsupported('QY041', 'UNION is not modelled');", replace: 'else if (false) throw new Unsupported(\'QY041\', \'UNION is not modelled\');', expect: 'UNION is refused' },
  { id: 'M10', file: 'src/query.mjs', find: "if (inner.length && kw(inner[0]) === 'distinct') {", replace: 'if (false) {', expect: 'DISTINCT inside an aggregate is recorded' },
  { id: 'M11', file: 'src/graph.mjs', find: 'fanning: !uniqueOnChild,', replace: 'fanning: false,', expect: 'join on a non-unique column is fanning' },
  { id: 'M12', file: 'src/graph.mjs', find: 'return edges.filter((e) => e.fanning && !onPath.has(e.child));', replace: 'return [];', expect: 'foreignFanoutEdges excludes edges on the target branch' },
  { id: 'M13', file: 'src/truth.mjs', find: 'if (collapsed.has(rel.alias)) {', replace: 'if (false) {', expect: 'a fan-out relation becomes a DISTINCT semi-join in the truth query' },
  { id: 'M14', file: 'src/truth.mjs', find: "throw new Unsupported(\n          'TR001',", replace: "throw new Error(\n          'TR001',", expect: 'WHERE on a collapsed relation is refused, not silently rewritten' },
  { id: 'M15', file: 'src/aggregate.mjs', find: "if (DUPLICATION_INVARIANT.has(fn)) return 'invariant-function';", replace: 'if (false) return \'invariant-function\';', expect: 'MIN and MAX are invariant under duplication' },
  { id: 'M16', file: 'src/aggregate.mjs', find: "return { ...base, status: 'fragile', rule: 'RG004', worst };", replace: "return { ...base, status: 'inflated', rule: 'RG004', worst };", expect: 'AVG is exact but flagged fragile when every parent is duplicated the same number of times' },
  { id: 'M17', file: 'src/measure.mjs', find: 'return { kind: \'avg\', value: null, exact: rat(BigInt(s), BigInt(c)), sum: s, count: c };', replace: 'return { kind: \'avg\', value: null, exact: rat(BigInt(s), BigInt(c + 1)), sum: s, count: c };', expect: 'AVG is inflated when the fan-out factor varies inside a group' },
  { id: 'M18', file: 'src/witness.mjs', find: 'const contribution = isCountStar ? rat(BigInt(f - 1)) : sub(rat(BigInt(sx)), x);', replace: 'const contribution = isCountStar ? rat(BigInt(f - 1)) : rat(BigInt(sx));', expect: 'the decomposition identity holds exactly for SUM' },
  { id: 'M19', file: 'src/rules.mjs', find: 'if (!multipliers || multipliers.uniform || multipliers.empty) return [];', replace: 'return [];', expect: 'non-uniform fan-out raises RG013 and names both bounds' },
  { id: 'M20', file: 'src/cli.mjs', find: 'if (!allowed.includes(name)) {', replace: 'if (false) {', expect: 'an unknown flag is a usage error, not silently ignored' },
  { id: 'M21', file: 'src/engine.mjs', find: "const exitCode = conclusion === 'safe' ? 0 : conclusion === 'unknown' ? 3 : 1;", replace: "const exitCode = conclusion === 'safe' ? 0 : conclusion === 'unknown' ? 0 : 1;", expect: 'a REAL column gets no exact verdict' },
  { id: 'M22', file: 'src/rules.mjs', find: 'if (branches.size >= 2 && fanTargets.size >= 2) {', replace: 'if (false) {', expect: 'two fan-out branches aggregated in one query raise RG010' },
  { id: 'M23', file: 'src/engine.mjs', find: "else if (findings.some((f) => f.id === 'RG005')) conclusion = 'masked';", replace: "else if (false) conclusion = 'masked';", expect: 'DISTINCT masking is its own conclusion, never "safe"' },
  { id: 'M24', file: 'src/witness.mjs', find: 'sql += query.groupBy.length ? `, ${q(targetAlias)}.${q(pk)}` : `\\nGROUP BY ${q(targetAlias)}.${q(pk)}`;', replace: "sql += query.groupBy.length ? `, ${q(targetAlias)}.${q(pk)}` : '';", expect: 'a query without GROUP BY still gets a per-parent decomposition' },
];

function runSuite(dir) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  // 显式列出测试文件：`node --test test/` 在部分版本被当成「一个名叫 test 的测试文件」
  const files = readdirSync(join(dir, 'test')).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => `test/${f}`);
  const r = spawnSync(process.execPath, ['--test', ...files], { cwd: dir, encoding: 'utf8', env, maxBuffer: 32 * 1024 * 1024 });
  const out = `${r.stdout}${r.stderr}`;
  const failing = [...out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1].trim());
  const tests = Number((out.match(/^# tests (\d+)$/m) || [])[1] || -1);
  const fail = Number((out.match(/^# fail (\d+)$/m) || [])[1] || -1);
  return { code: r.status, failing, tests, fail, out };
}

export function mutateAll({ verbose = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'grainproof-mutate-'));
  const results = [];
  try {
    for (const sub of ['src', 'test', 'bin', 'scripts', 'examples']) cpSync(join(ROOT, sub), join(dir, sub), { recursive: true });
    cpSync(join(ROOT, 'package.json'), join(dir, 'package.json'));

    const baseline = runSuite(dir);
    if (baseline.fail !== 0) {
      return { ok: false, baseline, results, message: `基线不是全绿（# tests ${baseline.tests} / # fail ${baseline.fail}），变异门禁无意义` };
    }

    for (const mu of MUTATIONS) {
      const path = join(dir, mu.file);
      if (!existsSync(path)) {
        results.push({ ...mu, status: 'missing-file' });
        continue;
      }
      const original = readFileSync(path, 'utf8');
      if (!original.includes(mu.find)) {
        results.push({ ...mu, status: 'stale-pattern' });
        continue;
      }
      writeFileSync(path, original.replace(mu.find, mu.replace), 'utf8');
      const r = runSuite(dir);
      writeFileSync(path, original, 'utf8'); // 立刻还原，下一条变异从干净状态开始
      const restored = readFileSync(path, 'utf8') === original;
      if (!restored) {
        results.push({ ...mu, status: 'restore-failed' });
        continue;
      }
      if (r.fail === 0) {
        results.push({ ...mu, status: 'survived', failing: r.failing });
      } else if (!r.failing.some((n) => n.includes(mu.expect))) {
        results.push({ ...mu, status: 'wrong-kill', failing: r.failing });
      } else {
        results.push({ ...mu, status: 'killed', failing: r.failing });
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const bad = results.filter((r) => r.status !== 'killed');
  return {
    ok: bad.length === 0,
    results,
    baseline: null,
    message: bad.length === 0 ? `${results.length} 条变异全部被杀死，零存活` : `${bad.length} 条变异有问题：${bad.map((b) => `${b.id}:${b.status}`).join(', ')}`,
  };
}

if (process.argv[1] && process.argv[1].endsWith('mutate.mjs')) {
  const r = mutateAll();
  for (const x of r.results) {
    const mark = x.status === 'killed' ? 'killed ' : x.status.padEnd(7);
    console.log(`${x.id} ${mark} ${x.file.padEnd(24)} expect=${x.expect}`);
    if (x.status !== 'killed' && x.failing) console.log(`     实际红在：${x.failing.slice(0, 3).join(' | ') || '(无)'}`);
  }
  console.log(r.message);
  console.log(r.ok ? '退出码 0' : '退出码 1');
  process.exitCode = r.ok ? 0 : 1;
}
