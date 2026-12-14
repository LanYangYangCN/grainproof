// L4 — CLI。每个子命令的最后一行必须是「退出码 N」，由本层统一追加。
// 未知标志一律 usage(2)，不静默退化（否则 --jsno 会被当成 --json 用）。

import { readFileSync } from 'node:fs';
import { analyze, staticOnly } from './engine.mjs';
import { renderReport, renderJson, renderRules } from './report.mjs';
import { sweepExperiment, renderSweep, PROFILES } from './sweep.mjs';
import { buildTruthSql } from './truth.mjs';
import { Unsupported } from './sql/tokenize.mjs';
import { sqliteAvailable, sqliteVersion } from './execute.mjs';

export const VERSION = '0.1.0';

const FLAGS = {
  check: ['ddl', 'data', 'query', 'json'],
  explain: ['ddl', 'query', 'json'],
  fix: ['ddl', 'data', 'query'],
  rules: [],
  demo: ['datasets', 'seed'],
  version: [],
  help: [],
};

const USAGE = `grainproof ${VERSION} — 判定 SQL 聚合会不会被 join 扇出放大

用法：
  grainproof check   --ddl <schema.sql> --data <data.sql> --query <query.sql> [--json]
  grainproof explain --ddl <schema.sql> --query <query.sql>
  grainproof fix     --ddl <schema.sql> --data <data.sql> --query <query.sql>
  grainproof rules
  grainproof demo    [--datasets N] [--seed S]
  grainproof version

退出码：
  0  safe     每个聚合都可证明不受扇出影响
  1  不安全   至少一个聚合偏离真值（inflated），或对粒度敏感（fragile）
  2  usage    参数或文件有问题
  3  unknown  没有数据 / 不支持的 SQL / 缺唯一性声明 —— 弃权，不猜`;

export function parseArgs(argv) {
  const args = argv.slice();
  if (args.length === 0) return { cmd: 'help', opts: {}, error: null };
  const cmd = args[0];
  if (!Object.prototype.hasOwnProperty.call(FLAGS, cmd)) {
    return { cmd, opts: {}, error: `未知子命令 "${cmd}"` };
  }
  const opts = {};
  const allowed = FLAGS[cmd];
  for (let i = 1; i < args.length; i += 1) {
    const a = args[i];
    if (!a.startsWith('--')) return { cmd, opts: {}, error: `多余的参数 "${a}"` };
    const name = a.slice(2);
    if (!allowed.includes(name)) {
      return {
        cmd,
        opts: {},
        error: `子命令 ${cmd} 不接受 --${name}（接受：${allowed.length ? allowed.map((x) => `--${x}`).join(' ') : '无'}）`,
      };
    }
    const val = args[i + 1];
    if (val === undefined || val.startsWith('--')) {
      if (name === 'json') {
        opts.json = true;
        continue;
      }
      return { cmd, opts: {}, error: `--${name} 需要一个值` };
    }
    opts[name] = val;
    i += 1;
  }
  return { cmd, opts, error: null };
}

function readOrFail(path, what) {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    throw new UsageError(`读不到${what} ${path}：${err.code || err.message}`);
  }
}

export class UsageError extends Error {}

function lastLine(code) {
  return `退出码 ${code}`;
}

export function run(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  const write = (s) => io.out(s.endsWith('\n') ? s : `${s}\n`);

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    io.err(`${err.message}\n`);
    io.err(`${lastLine(2)}\n`);
    return 2;
  }
  const { cmd, opts, error } = parsed;
  if (error) {
    io.err(`${error}\n\n${USAGE}\n`);
    io.err(`${lastLine(2)}\n`);
    return 2;
  }

  try {
    switch (cmd) {
      case 'help':
        write(USAGE);
        write(lastLine(0));
        return 0;

      case 'version':
        write(`grainproof ${VERSION}`);
        write(lastLine(0));
        return 0;

      case 'rules':
        write(renderRules());
        write(lastLine(0));
        return 0;

      case 'explain': {
        const ddl = readOrFail(opts.ddl, ' DDL 文件');
        const sql = readOrFail(opts.query, '查询文件');
        const res = staticOnly({ ddl, sql });
        if (opts.json) {
          write(renderJson(res, { version: VERSION, sql }));
        } else {
          write(renderReport(res, { version: VERSION, sql }));
        }
        write(lastLine(res.exitCode));
        return res.exitCode;
      }

      case 'check': {
        if (!opts.ddl || !opts.data || !opts.query) throw new UsageError('check 需要 --ddl、--data、--query 三个参数');
        if (!sqliteAvailable()) throw new UsageError('本机没有 sqlite3，无法执行外部基准');
        const ddl = readOrFail(opts.ddl, ' DDL 文件');
        const data = readOrFail(opts.data, '数据文件');
        const sql = readOrFail(opts.query, '查询文件');
        const res = analyze({ ddl, data, sql });
        if (opts.json) write(renderJson(res, { version: VERSION, sql }));
        else write(renderReport(res, { version: VERSION, sql }));
        write(lastLine(res.exitCode));
        return res.exitCode;
      }

      case 'fix': {
        if (!opts.ddl || !opts.data || !opts.query) throw new UsageError('fix 需要 --ddl、--data、--query 三个参数');
        const ddl = readOrFail(opts.ddl, ' DDL 文件');
        const data = readOrFail(opts.data, '数据文件');
        const sql = readOrFail(opts.query, '查询文件');
        const res = analyze({ ddl, data, sql });
        // DISTINCT 掩盖也是「要修」的一种：它的修法是把 DISTINCT 去掉、再压平无关分支。
        // 只按 status 挑，会把一个报 error 的查询说成「没有需要修正的聚合」。
        const maskedIdx = new Set(res.findings.filter((f) => f.id === 'RG005').map((f) => f.aggregate));
        const bad = res.aggregates.filter(
          (a) => a.status === 'inflated' || a.status === 'fragile' || maskedIdx.has(a.index),
        );
        if (bad.length === 0) {
          write('没有需要修正的聚合。');
          write(lastLine(res.exitCode));
          return res.exitCode;
        }
        const lines = ['-- 修正方式：把与目标聚合无关的扇出分支压成 DISTINCT 半连接。'];
        lines.push('-- 同一目标上的多个聚合可以合进一条；目标不同（两个扇出分支）时必须拆开。');
        const byTarget = new Map();
        for (const a of bad) {
          const strip = maskedIdx.has(a.index);
          const key = `${a.targetAlias}\u0000${strip}`;
          if (!byTarget.has(key)) byTarget.set(key, { target: a.targetAlias, strip, list: [] });
          byTarget.get(key).list.push(a);
        }
        for (const { target, strip, list } of byTarget.values()) {
          lines.push('');
          const note = strip ? '（DISTINCT 掩盖：去掉 DISTINCT，再压平无关分支）' : '';
          lines.push(`-- 目标关系 ${target}：${list.map((a) => a.text).join('、')}（当前状态 ${list.map((a) => a.status).join('/')}）${note}`);
          lines.push(`${buildTruthSql(res.query, res.graph, target, list.map((a) => a.index), { stripDistinct: strip })};`);
        }
        write(lines.join('\n'));
        write(lastLine(1));
        return 1;
      }

      case 'demo': {
        const datasets = opts.datasets ? Number(opts.datasets) : 60;
        if (!Number.isInteger(datasets) || datasets <= 0) throw new UsageError('--datasets 必须是正整数');
        const seed = opts.seed || 'grainproof';
        const rows = Object.keys(PROFILES).map((p) => sweepExperiment({ profile: p, datasets, seed }));
        write(renderSweep(rows));
        write(lastLine(0));
        return 0;
      }

      default:
        io.err(`未知子命令 "${cmd}"\n\n${USAGE}\n`);
        io.err(`${lastLine(2)}\n`);
        return 2;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`${err.message}\n`);
      io.err(`${lastLine(2)}\n`);
      return 2;
    }
    if (err instanceof Unsupported) {
      io.err(`${err.code} ${err.message}\n`);
      io.err(`${lastLine(3)}\n`);
      return 3;
    }
    io.err(`${err.name || 'Error'}: ${err.message}\n`);
    io.err(`${lastLine(3)}\n`);
    return 3;
  }
}

export { USAGE, sqliteVersion };
