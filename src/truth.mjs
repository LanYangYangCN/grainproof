// L3 — 真值改写。本工具的核心主张是：
//
//   「你的查询值」和「你唯一可能想要的值」之间的差，可以由一个**机械改写**算出来，
//     不需要任何启发式。
//
// 改写规则只有一条：
//   把「与目标聚合所在分支无关的扇出 join」替换成 DISTINCT 半连接。
//
// 为什么这是对的：
//   - 半连接把每个父行的子行压成 1 行 → 不再复制父行（INTENT A：join 是为了过滤）
//   - 目标分支保持原样 → 子表自己的行各出现一次（INTENT B：join 是为了聚合子表）
//   - 二者不能同时被满足 → 一条查询里聚合两个扇出子表，数学上不可能正确
//
// 任何无法机械改写的形态（WHERE/GROUP BY 引用了被压掉的关系）一律弃权，不改写、不猜。

import { Unsupported, tokenize, kw } from './sql/tokenize.mjs';

export function q(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

export function renderOn(edge) {
  return edge.childCols
    .map((c, i) => `${q(edge.child)}.${q(c)} = ${q(edge.parent)}.${q(edge.parentCols[i])}`)
    .join(' AND ');
}

// WHERE 里出现的限定符
export function qualifiersIn(tokens) {
  const set = new Set();
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    if (tokens[i].type === 'ident' && tokens[i + 1].type === 'punct' && tokens[i + 1].value === '.') {
      set.add(tokens[i].value);
    }
  }
  return set;
}

// WHERE 里是否有未限定列（无法判断它属于哪张表 → 压掉关系后语义可能变）
export function hasBareColumnRef(tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident') continue;
    if (['and', 'or', 'not', 'is', 'null', 'in', 'between', 'like', 'true', 'false'].includes(kw(t))) continue;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    const isQualifier = next && next.type === 'punct' && next.value === '.';
    const isColumn = prev && prev.type === 'punct' && prev.value === '.';
    const isFunc = next && next.type === 'punct' && next.value === '(';
    if (!isQualifier && !isColumn && !isFunc) return t.value;
  }
  return null;
}

export function collapsedAliases(graph, targetAlias) {
  return new Set(graph.foreignFanoutEdges(targetAlias).map((e) => e.child));
}

// 纯 FROM 子句（不含 SELECT/WHERE/GROUP BY）
export function renderFrom(query, graph, targetAlias) {
  const collapsed = collapsedAliases(graph, targetAlias);
  if (collapsed.size > 0 && query.where) {
    for (const ql of qualifiersIn(query.where)) {
      if (collapsed.has(ql)) {
        throw new Unsupported(
          'TR001',
          `WHERE 引用了「${ql}」，而它必须被压平才能算真值：在这里过滤与复制纠缠在一起，拆不开`,
        );
      }
    }
    const bare = hasBareColumnRef(query.where);
    if (bare) {
      throw new Unsupported(
        'TR002',
        `WHERE 用了未限定的列「${bare}」：一旦某张表被压平，就无法判断它属于哪一边`,
      );
    }
  }
  for (const g of query.groupBy) {
    if (g.qualifier && collapsed.has(g.qualifier)) {
      throw new Unsupported(
        'TR003',
        `GROUP BY 引用了「${g.qualifier}」，而它是要被压平的扇出关系：按一个会被复制的关系统计分组，没有稳定的粒度`,
      );
    }
  }

  const parts = [`${q(query.relations[0].table)} AS ${q(query.relations[0].alias)}`];
  for (let i = 1; i < query.relations.length; i += 1) {
    const rel = query.relations[i];
    const edge = graph.edges[i - 1];
    const jt = rel.join === 'left' ? 'LEFT JOIN' : 'JOIN';
    if (collapsed.has(rel.alias)) {
      const cols = edge.childCols.map((c) => q(c)).join(', ');
      const on = edge.childCols
        .map((c, k) => `${q(rel.alias)}.${q(c)} = ${q(edge.parent)}.${q(edge.parentCols[k])}`)
        .join(' AND ');
      parts.push(`${jt} (SELECT DISTINCT ${cols} FROM ${q(rel.table)}) AS ${q(rel.alias)} ON ${on}`);
    } else {
      parts.push(`${jt} ${q(rel.table)} AS ${q(rel.alias)} ON ${renderOn(edge)}`);
    }
  }
  return { from: parts.join('\n  '), collapsed };
}

export function groupSelectList(query) {
  return query.groupBy.map((g, i) => `${g.qualifier ? `${q(g.qualifier)}.${q(g.name)}` : q(g.name)} AS ${q(`g${i}`)}`);
}

export function groupByClause(query) {
  if (!query.groupBy.length) return '';
  return `\nGROUP BY ${query.groupBy.map((g) => (g.qualifier ? `${q(g.qualifier)}.${q(g.name)}` : q(g.name))).join(', ')}`;
}

// 真值查询。aggIndices 缺省时取该目标上的全部聚合。
// opts.stripDistinct：修「DISTINCT 掩盖」时必须把 DISTINCT 去掉 ——
// 那正是问题所在：DISTINCT 让数字不再被放大，代价是它换成了另一个数。
export function buildTruthSql(query, graph, targetAlias, aggIndices, opts = {}) {
  const indices = Array.isArray(aggIndices) ? aggIndices : [aggIndices];
  const { from } = renderFrom(query, graph, targetAlias);
  const select = [
    ...groupSelectList(query),
    ...indices.map((idx, k) => `${renderAgg(query.items[idx], opts)} AS ${q(`a${k}`)}`),
  ];
  let sql = `SELECT ${select.join(', ')} FROM ${from}`;
  if (query.where) sql += `\nWHERE ${query.whereText}`;
  sql += groupByClause(query);
  return sql;
}

// 真值侧的行数：与真值查询同一个 FROM，只数行
export function buildTruthRowCountSql(query, graph, targetAlias) {
  const { from } = renderFrom(query, graph, targetAlias);
  const select = [...groupSelectList(query), 'COUNT(*) AS n'];
  let sql = `SELECT ${select.join(', ')} FROM ${from}`;
  if (query.where) sql += `\nWHERE ${query.whereText}`;
  sql += groupByClause(query);
  return sql;
}

// 原查询的 FROM（不压任何关系）
export function renderOriginalFrom(query, graph) {
  const parts = [`${q(query.relations[0].table)} AS ${q(query.relations[0].alias)}`];
  for (let i = 1; i < query.relations.length; i += 1) {
    const rel = query.relations[i];
    const edge = graph.edges[i - 1];
    const jt = rel.join === 'left' ? 'LEFT JOIN' : 'JOIN';
    parts.push(`${jt} ${q(rel.table)} AS ${q(rel.alias)} ON ${renderOn(edge)}`);
  }
  return parts.join('\n  ');
}

// 原查询的行数：同一 FROM，只数行
export function buildOriginalRowCountSql(query, graph) {
  const select = [...groupSelectList(query), 'COUNT(*) AS n'];
  let sql = `SELECT ${select.join(', ')} FROM ${renderOriginalFrom(query, graph)}`;
  if (query.where) sql += `\nWHERE ${query.whereText}`;
  sql += groupByClause(query);
  return sql;
}

export function renderAgg(item, opts = {}) {
  if (item.fn === 'count' && item.star) return 'COUNT(*)';
  const arg = item.arg.qualifier ? `${q(item.arg.qualifier)}.${q(item.arg.name)}` : q(item.arg.name);
  const d = item.distinct && !opts.stripDistinct ? 'DISTINCT ' : '';
  return `${item.fn.toUpperCase()}(${d}${arg})`;
}
