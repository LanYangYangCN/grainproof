// 门禁：确定性压测。同一条命令跑 3 轮，stdout + stderr + 退出码必须逐字节相同。
//
// 为什么这条门禁值得存在：
//   本工具的输出里没有时间戳、没有临时路径、没有哈希顺序 —— 这是设计出来的，不是碰巧的。
//   一旦有人在报告里加一个 `new Date()`、或者把 Map 的迭代顺序当排序用，
//   逐字节比对会立刻红，而不是等到某天 CI 里"偶发不一致"。
//
// 同时压库级 API：analyze() 与 sweepExperiment() 各跑两遍，投影必须相同。
// CLI 只是外壳，真正的确定性在库里；只测外壳会漏掉 Map 顺序这类问题。

import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const BIN = join(ROOT, 'bin', 'grainproof.mjs');
const ROUNDS = 3;

const EX = (p) => join(ROOT, 'examples', p);

// 每条命令都是一次真实调用；参数里不带任何随机/时间量。
const COMMANDS = [
  ['version'],
  ['help'],
  ['rules'],
  ['check', '--ddl', EX('shop/schema.sql'), '--data', EX('shop/data.sql'), '--query', EX('shop/query.sql')],
  ['check', '--ddl', EX('shop/schema.sql'), '--data', EX('shop/data.sql'), '--query', EX('shop/query.sql'), '--json'],
  ['check', '--ddl', EX('dim/schema.sql'), '--data', EX('dim/data.sql'), '--query', EX('dim/query.sql')],
  ['check', '--ddl', EX('dim/schema.sql'), '--data', EX('dim/data.sql'), '--query', EX('dim/query.sql'), '--json'],
  ['check', '--ddl', EX('chasm/schema.sql'), '--data', EX('chasm/data.sql'), '--query', EX('chasm/query.sql')],
  ['explain', '--ddl', EX('shop/schema.sql'), '--query', EX('shop/query.sql')],
  ['explain', '--ddl', EX('shop/schema.sql'), '--query', EX('shop/query.sql'), '--json'],
  ['fix', '--ddl', EX('shop/schema.sql'), '--data', EX('shop/data.sql'), '--query', EX('shop/query.sql')],
  ['demo', '--datasets', '4', '--seed', 'stress'],
  // 两条失败路径也要稳定：用法错误与未知子命令
  ['check', '--ddl', EX('shop/schema.sql'), '--jsno'],
  ['frobnicate'],
];

function once(args, opts = {}) {
  const env = { ...process.env, ...(opts.env || {}) };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: opts.cwd || ROOT,
    encoding: 'utf8',
    env,
    maxBuffer: 32 * 1024 * 1024,
  });
  // 退出码单独编码，避免「输出相同但退出码不同」被判成一致
  return `exit=${r.status}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
}

function firstDiff(a, b) {
  const la = a.split('\n');
  const lb = b.split('\n');
  for (let i = 0; i < Math.max(la.length, lb.length); i += 1) {
    if (la[i] !== lb[i]) {
      return { line: i + 1, a: la[i] ?? '(缺行)', b: lb[i] ?? '(缺行)' };
    }
  }
  return null;
}

function main() {
  const problems = [];
  let compared = 0;

  for (const args of COMMANDS) {
    const label = `grainproof ${args.join(' ')}`;
    const runs = [];
    for (let i = 0; i < ROUNDS; i += 1) runs.push(once(args));
    for (let i = 1; i < ROUNDS; i += 1) {
      compared += 1;
      if (runs[i] !== runs[0]) {
        const d = firstDiff(runs[0], runs[i]);
        problems.push(
          `${label}\n    第 1 轮与第 ${i + 1} 轮不同（第 ${d ? d.line : '?'} 行）\n    第 1 轮：${JSON.stringify(d ? d.a : '')}\n    第 ${i + 1} 轮：${JSON.stringify(d ? d.b : '')}`,
        );
      }
    }
    if (runs[0].startsWith('exit=null')) problems.push(`${label} 没有正常退出（进程被信号终止）`);
  }

  // 库级重跑：CLI 外壳相同不代表库里确定
  return { problems, compared, commands: COMMANDS.length };
}

async function libraryChecks() {
  const problems = [];
  const { analyze, sweepExperiment } = await import(join(ROOT, 'src', 'index.mjs'));

  const read = (p) => readFileSync(join(ROOT, 'examples', p), 'utf8');
  const input = {
    ddl: read('shop/schema.sql'),
    data: read('shop/data.sql'),
    sql: read('shop/query.sql'),
  };

  const project = (res) =>
    JSON.stringify({
      conclusion: res.conclusion,
      exitCode: res.exitCode,
      findings: res.findings.map((f) => [f.id, f.severity]),
      aggregates: res.aggregates.map((a) => [a.index, a.status, a.rule, a.user && `${a.user.n}/${a.user.d}`, a.truth && `${a.truth.n}/${a.truth.d}`]),
      multipliers: res.multipliers && [res.multipliers.uniform, String(res.multipliers.min.n), String(res.multipliers.max.d)],
      verified: res.decomposition && res.decomposition.verified,
    });

  const a1 = project(analyze(input));
  const a2 = project(analyze(input));
  if (a1 !== a2) problems.push('analyze() 两次调用给出不同的投影');

  // 有理数的 n/d 是 BigInt —— JSON.stringify 直接抛 TypeError，所以统一转成字符串
  const bigintSafe = (k, v) => (typeof v === 'bigint' ? `${v}n` : v);
  const s1 = JSON.stringify(sweepExperiment({ profile: 'skewed', datasets: 4, seed: 'stress' }), bigintSafe);
  const s2 = JSON.stringify(sweepExperiment({ profile: 'skewed', datasets: 4, seed: 'stress' }), bigintSafe);
  if (s1 !== s2) problems.push('sweepExperiment() 同 seed 两次调用给出不同结果');

  const s3 = JSON.stringify(sweepExperiment({ profile: 'skewed', datasets: 4, seed: 'other' }), bigintSafe);
  if (s1 === s3) problems.push('换 seed 后 sweepExperiment() 结果没变 —— 随机性没接进去（实验不可信）');

  return { problems, checks: 3 };
}

// 受控实验：证明这道门禁不是「只会亮绿灯的机器」。
//   1) 比对器自测 —— 只差 stdout 一行 / 只差退出码 / 完全相同，三种合成对必须给出正确判决；
//   2) 环境扰动 —— 同一条命令换 cwd 与 TMPDIR，输出必须一字不差
//      （否则说明报告里混进了临时路径，而那正是「换台机器就不一样」的根源）。
function controlledExperiment() {
  const problems = [];
  const base = 'exit=0\n--- stdout ---\nA\n--- stderr ---\n';
  const synthetic = [
    { name: '只差 stdout 一行', text: 'exit=0\n--- stdout ---\nB\n--- stderr ---\n', differ: true },
    { name: '只差退出码', text: 'exit=1\n--- stdout ---\nA\n--- stderr ---\n', differ: true },
    { name: '完全相同', text: base, differ: false },
  ];
  for (const c of synthetic) {
    const differ = c.text !== base;
    if (differ !== c.differ) problems.push(`比对器自测失败（${c.name}）：期望判为不同=${c.differ}，实得 ${differ}`);
    if (differ && firstDiff(base, c.text) === null) problems.push(`比对器自测失败（${c.name}）：判为不同却说不出第一个不同行`);
  }

  const args = ['check', '--ddl', EX('shop/schema.sql'), '--data', EX('shop/data.sql'), '--query', EX('shop/query.sql')];
  const tmp = mkdtempSync(join(tmpdir(), 'grainproof-stress-'));
  try {
    const here = once(args);
    const elsewhere = once(args, { cwd: tmp, env: { TMPDIR: tmp } });
    if (here !== elsewhere) {
      const d = firstDiff(here, elsewhere);
      problems.push(`换 cwd/TMPDIR 后输出变了（第 ${d ? d.line : '?'} 行）：${JSON.stringify(d ? d.a : '')} → ${JSON.stringify(d ? d.b : '')}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { problems, checks: synthetic.length + 1 };
}

const cli = main();
const lib = await libraryChecks();
const ctrl = controlledExperiment();
const problems = [...cli.problems, ...lib.problems, ...ctrl.problems];

if (problems.length === 0) {
  console.log(
    `${cli.commands} 条命令 × ${ROUNDS} 轮逐字节相同（比对 ${cli.compared} 次）· 库级重跑 ${lib.checks} 项一致 · 受控实验 ${ctrl.checks} 项通过（比对器会红，换 cwd/TMPDIR 不变）`,
  );
  console.log('退出码 0');
  process.exitCode = 0;
} else {
  for (const p of problems) console.log(`问题 ${p}`);
  console.log(`问题 ${problems.length} 条`);
  console.log('退出码 1');
  process.exitCode = 1;
}
