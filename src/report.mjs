// L4 — 渲染。屏幕上说的每一句话都必须由同一份数据推出（跨行一致性），
// 最后一行永远是「退出码 N」，由 CLI 层统一追加 —— 不允许夹在报告体中间。

import { toNumber } from './bigrat.mjs';
import { describeMultiplier } from './fanout.mjs';
import { RULES } from './rules.mjs';

function num(r) {
  if (r === null || r === undefined) return 'n/a';
  if (r.d === 1n) return String(r.n);
  const v = toNumber(r);
  if (Number.isInteger(v)) return String(v);
  return v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

function ratio(r) {
  if (!r) return 'n/a';
  const v = toNumber({ n: r.n, d: r.d });
  return `${v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}×`;
}

const STATUS_LABEL = {
  invariant: 'invariant',
  fragile: 'fragile  ',
  inflated: 'inflated ',
  unknown: 'unknown  ',
  contradiction: 'BROKEN   ',
};

export function renderReport(result, meta = {}) {
  const lines = [];
  lines.push(`grainproof ${meta.version || ''} — 粒度安全性判定`.replace(/\s+—/, ' —'));
  if (meta.sql) lines.push(`查询：${meta.sql.replace(/\s+/g, ' ').trim()}`);
  if (result.facts && result.facts.tables) {
    lines.push(`表：${result.facts.tables.join(', ')} · sqlite ${result.facts.sqlite || 'n/a'}`);
  }
  lines.push('');

  if (!result.aggregates || result.aggregates.length === 0) {
    lines.push('聚合判定');
    lines.push('  （没有可判定的聚合）');
    lines.push('');
  } else {
    lines.push('聚合判定');
    for (const a of result.aggregates) {
      const label = STATUS_LABEL[a.status] || a.status;
      let detail = '';
      if (a.status === 'inflated' && a.user && a.truth) {
        detail = `查询 ${num(a.user)} · 真值 ${num(a.truth)} · 差 ${a.delta.n > 0n ? '+' : ''}${num(a.delta)} · ${ratio(a.ratio)}`;
      } else if (a.status === 'fragile') {
        detail = '等于真值，但构造对粒度敏感';
      } else if (a.status === 'invariant') {
        detail = a.rule === 'RG006' ? '对重复不敏感' : '无分支复制它的行';
      } else if (a.status === 'unknown') {
        detail = a.reason || '无法判定';
      } else if (a.status === 'contradiction') {
        detail = a.reason || '内部矛盾';
      }
      lines.push(`  a${a.index}  ${pad(a.text, 28)}  ${label}  ${detail}`);
    }
    lines.push('');
  }

  if (result.multipliers && !result.multipliers.empty) {
    lines.push('扇出');
    const m = result.multipliers;
    const shape = m.uniform ? '恒定' : '不恒定';
    lines.push(`  行倍数 ${describeMultiplier(m.min)}–${describeMultiplier(m.max)}（${shape}）· 平均 ${describeMultiplier(m.avg)}`);
    for (const e of result.facts.joins || []) {
      lines.push(`  ${e.parent}→${e.child}  ${e.unique ? '唯一键：不放大' : '非唯一：放大'}`);
    }
    lines.push('');
  }

  if (result.decomposition) {
    const d = result.decomposition;
    lines.push(`归因（恒等式 SUM_user − SUM_truth = Σ x·(f−1) ${d.verified ? '已验证' : '未通过'}）`);
    for (const g of d.groups.slice(0, 3)) {
      lines.push(`  分组 ${g.label || g.key}：行 ${g.joined} · 用户值 ${num(g.user)} · 真值 ${num(g.truth)} · 贡献 ${num(g.contribution)}`);
    }
    for (const c of result.contributors.slice(0, 5)) {
      lines.push(`  ${d.pk}=${c.pk}  f=${c.f}  x=${num(c.x)}  贡献 ${c.contribution.n > 0n ? '+' : ''}${num(c.contribution)}`);
    }
    lines.push('');
  }

  lines.push('发现');
  if (!result.findings || result.findings.length === 0) {
    lines.push('  （无）');
  } else {
    for (const f of result.findings) {
      lines.push(`  [${f.severity}] ${f.id} ${f.message}`);
    }
  }
  lines.push('');
  lines.push(`规则 ${Object.keys(RULES).length} 条 · 结论 ${result.conclusion}`);
  return lines.join('\n');
}

function pad(s, n) {
  const w = [...String(s)].length;
  return w >= n ? String(s) : String(s) + ' '.repeat(n - w);
}

export function renderJson(result, meta = {}) {
  return JSON.stringify(
    {
      tool: 'grainproof',
      version: meta.version || null,
      query: meta.sql ? meta.sql.replace(/\s+/g, ' ').trim() : null,
      conclusion: result.conclusion,
      exitCode: result.exitCode,
      findings: (result.findings || []).map((f) => ({ id: f.id, severity: f.severity, message: f.message })),
      aggregates: (result.aggregates || []).map((a) => ({
        index: a.index,
        text: a.text,
        status: a.status,
        rule: a.rule,
        user: a.user ? num(a.user) : null,
        truth: a.truth ? num(a.truth) : null,
        delta: a.delta ? num(a.delta) : null,
        ratio: a.ratio ? ratio(a.ratio) : null,
      })),
      joins: (result.facts && result.facts.joins) || [],
      multipliers: result.multipliers
        ? {
            min: describeMultiplier(result.multipliers.min),
            max: describeMultiplier(result.multipliers.max),
            uniform: result.multipliers.uniform,
          }
        : null,
      decompositionVerified: result.decomposition ? result.decomposition.verified : null,
    },
    null,
    2,
  );
}

export function renderRules() {
  // 头部的数字必须由 RULES 自己算出来 —— 写死一个数就会和下面那张表互相否定
  const selfProof = Object.keys(RULES).filter((id) => /^RG9\d\d$/.test(id)).length;
  const judged = Object.keys(RULES).length - selfProof;
  const lines = [`规则表（${judged} 条判定 + ${selfProof} 条自证）`];
  for (const [id, r] of Object.entries(RULES)) {
    lines.push(`  ${id}  ${r.severity.padEnd(7)}  ${r.title}`);
  }
  return lines.join('\n');
}
