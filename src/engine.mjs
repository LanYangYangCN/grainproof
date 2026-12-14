// L4 — 编排。把「解析 → 图 → 分类 → 度量 → 归因 → 规则」串起来，
// 并把任何一步的 Unsupported 折叠成 unknown(3)，绝不折叠成 safe(0)。

import { buildSchema } from './schema.mjs';
import { parseQuery } from './query.mjs';
import { buildJoinGraph } from './graph.mjs';
import { analyzeAll } from './aggregate.mjs';
import { rowMultipliers } from './fanout.mjs';
import { decompose, topContributors } from './witness.mjs';
import { openDb, sqliteVersion, ExecError } from './execute.mjs';
import { Unsupported } from './sql/tokenize.mjs';
import {
  ruleFanoutEdges,
  ruleAggregates,
  ruleDistinctMask,
  ruleChasm,
  ruleLeftWhere,
  ruleNoKey,
  ruleNonUniform,
  ruleCountStar,
  ruleFactKey,
  RULES,
} from './rules.mjs';

const SEVERITY_ORDER = ['error', 'warning', 'unknown', 'info'];

function sortFindings(findings) {
  return findings.slice().sort((a, b) => {
    const d = SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity);
    if (d !== 0) return d;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export function staticOnly({ ddl, sql }) {
  try {
    const schema = buildSchema(ddl);
    const query = parseQuery(sql);
    const graph = buildJoinGraph(schema, query);
    return {
      ok: true,
      schema,
      query,
      graph,
      verdict: 'unknown',
      conclusion: 'unknown',
      exitCode: 3,
      findings: [
        {
          id: 'RG014',
          severity: 'unknown',
          message: '没有提供数据：扇出因子与值倍数都依赖具体数据，静态分析只能给出「可能不安全」，本工具不把「可能」当结论',
        },
      ],
      aggregates: query.items
        .map((it, idx) => ({ it, idx }))
        .filter(({ it }) => it.kind === 'agg')
        .map(({ it, idx }) => ({
          index: idx,
          text: it.text,
          fn: it.fn,
          status: 'unknown',
          rule: 'RG014',
          reason: '没有数据：本工具不把「可能不安全」当结论',
        })),
      multipliers: null,
      decomposition: null,
      facts: { tables: schema.tables.map((t) => t.name), sqlite: sqliteVersion() },
    };
  } catch (err) {
    if (err instanceof Unsupported) {
      return {
        ok: false,
        verdict: 'unknown',
        conclusion: 'unknown',
        exitCode: 3,
        findings: [{ id: 'RG014', severity: 'unknown', message: err.message, code: err.code }],
        aggregates: [],
        multipliers: null,
        decomposition: null,
        facts: {},
      };
    }
    throw err;
  }
}

export function analyze({ ddl, data, sql }) {
  let schema;
  let query;
  let graph;
  try {
    schema = buildSchema(ddl);
    query = parseQuery(sql);
    graph = buildJoinGraph(schema, query);
  } catch (err) {
    if (err instanceof Unsupported) {
      return {
        ok: false,
        verdict: 'unknown',
        conclusion: 'unknown',
        exitCode: 3,
        findings: [{ id: 'RG014', severity: 'unknown', message: err.message, code: err.code }],
        aggregates: [],
        multipliers: null,
        decomposition: null,
        facts: { sqlite: sqliteVersion() },
      };
    }
    throw err;
  }

  const db = openDb(ddl, data || '');
  try {
    const ctx = { db, query, graph, schema };
    const aggregates = analyzeAll(ctx);

    let multipliers = null;
    try {
      const target = aggregates.length && aggregates[0].targetAlias ? aggregates[0].targetAlias : graph.root;
      multipliers = rowMultipliers(db, query, graph, target);
    } catch (err) {
      if (!(err instanceof Unsupported) && !(err instanceof ExecError)) throw err;
    }

    let decomposition = null;
    const witnessable = aggregates.filter((a) => a.status === 'inflated' && (a.fn === 'sum' || (a.fn === 'count' && a.star)));
    if (witnessable.length > 0) {
      try {
        decomposition = decompose(ctx, witnessable[0].index, witnessable[0].targetAlias);
      } catch {
        decomposition = null;
      }
    }

    const findings = sortFindings([
      ...ruleFanoutEdges(ctx, multipliers),
      ...ruleAggregates(ctx, aggregates),
      ...ruleDistinctMask(ctx, aggregates),
      ...ruleChasm(ctx, aggregates),
      ...ruleLeftWhere(ctx),
      ...ruleNoKey(ctx),
      ...ruleNonUniform(ctx, multipliers, aggregates),
      ...ruleCountStar(ctx, aggregates),
      ...ruleFactKey(ctx),
    ]);

    let conclusion;
    // 优先级：已证实的错 > 无法判定 > 安全。
    // masked 单列，是因为「聚合没被放大」和「这个数是对的」不是同一句话：
    // DISTINCT 挡住了扇出，同时把合法的重复值也吞掉了 —— 屏幕上的数字变了，而没有任何状态码会变。
    if (aggregates.some((a) => a.status === 'contradiction')) conclusion = 'unknown';
    else if (aggregates.some((a) => a.status === 'inflated')) conclusion = 'inflated';
    else if (aggregates.some((a) => a.status === 'fragile')) conclusion = 'fragile';
    else if (findings.some((f) => f.id === 'RG005')) conclusion = 'masked';
    else if (aggregates.some((a) => a.status === 'unknown')) conclusion = 'unknown';
    else conclusion = 'safe';

    const exitCode = conclusion === 'safe' ? 0 : conclusion === 'unknown' ? 3 : 1;

    return {
      ok: true,
      verdict: conclusion,
      conclusion,
      exitCode,
      query,
      graph,
      findings,
      aggregates,
      multipliers,
      decomposition,
      contributors: topContributors(decomposition, 5),
      facts: {
        tables: schema.tables.map((t) => t.name),
        sqlite: sqliteVersion(),
        joins: graph.edges.map((e) => ({
          child: e.child,
          parent: e.parent,
          unique: e.uniqueOnChild,
          fanning: e.fanning,
        })),
        groupBy: query.groupBy.map((g) => (g.qualifier ? `${g.qualifier}.${g.name}` : g.name)),
      },
      ruleCount: Object.keys(RULES).length,
    };
  } finally {
    db.close();
  }
}
