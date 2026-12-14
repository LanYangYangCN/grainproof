// L2 — join 图。把 FROM 的线性链变成一棵树，并判定每条边「会不会放大行数」。
//
// 判定只看一件事：被连进来的那张表，在 ON 用到的列上是否唯一。
//   唯一   → 每个左行最多匹配 1 行 → 不放大（key-preserving）
//   不唯一 → 每个左行匹配 f 行     → 放大 f 倍
// 这不是启发式，是 join 的定义。放大倍数 f 需要数据才能算出来。

import { Unsupported } from './sql/tokenize.mjs';

export function buildJoinGraph(schema, query) {
  const aliasMap = new Map();
  for (const r of query.relations) {
    if (aliasMap.has(r.alias)) throw new Unsupported('GR001', `duplicate alias ${r.alias}`);
    aliasMap.set(r.alias, { ...r, table: schema.resolveName(r.table) });
  }
  // 允许用表名当限定符（前提是不歧义）
  const byTable = new Map();
  for (const r of aliasMap.values()) {
    if (byTable.has(r.table)) byTable.set(r.table, null);
    else byTable.set(r.table, r.alias);
  }

  const resolveQualifier = (q) => {
    if (aliasMap.has(q)) return q;
    const a = byTable.get(schema.resolveName(q));
    if (a) return a;
    throw new Unsupported('GR002', `unknown table or alias "${q}"`);
  };

  const edges = [];
  const added = [query.relations[0].alias];

  for (let i = 1; i < query.relations.length; i += 1) {
    const rel = query.relations[i];
    const childAlias = rel.alias;
    const childTable = aliasMap.get(childAlias).table;

    const toChild = [];
    const toParent = [];
    for (const eq of rel.on || []) {
      const lq = resolveQualifier(eq.left.qualifier);
      const rq = resolveQualifier(eq.right.qualifier);
      if (lq === childAlias && rq !== childAlias) {
        toChild.push(eq.left.column);
        toParent.push({ alias: rq, column: eq.right.column });
      } else if (rq === childAlias && lq !== childAlias) {
        toChild.push(eq.right.column);
        toParent.push({ alias: lq, column: eq.left.column });
      } else {
        throw new Unsupported('GR003', `self-referencing ON condition on ${childAlias}`);
      }
    }
    if (toChild.length === 0) {
      throw new Unsupported('GR004', `JOIN ${childAlias} is not connected to the relations before it`);
    }
    const parents = new Set(toParent.map((p) => p.alias));
    if (parents.size > 1) {
      throw new Unsupported('GR005', `JOIN ${childAlias} attaches to ${parents.size} relations: the join graph would contain a cycle, and a fan-out bound over a cycle needs independence assumptions`);
    }
    const parentAlias = toParent[0].alias;
    if (!added.includes(parentAlias)) {
      throw new Unsupported('GR006', `JOIN ${childAlias} references ${parentAlias} before it is introduced`);
    }

    // 唯一性判在「子表侧」：每个父行去子表里找，最多几行
    const uniqueOnChild = schema.isUniqueCombo(childTable, toChild);
    edges.push({
      child: childAlias,
      childTable,
      childCols: toChild,
      parent: parentAlias,
      parentCols: toParent.map((p) => p.column),
      joinType: rel.join,
      uniqueOnChild,
      fanning: !uniqueOnChild,
    });
    added.push(childAlias);
  }

  const root = query.relations[0].alias;

  const pathTo = (alias) => {
    const chain = [alias];
    let cur = alias;
    for (;;) {
      const e = edges.find((x) => x.child === cur);
      if (!e) break;
      chain.push(e.parent);
      cur = e.parent;
    }
    if (cur !== root) throw new Unsupported('GR007', `relation ${alias} is not connected to the root ${root}`);
    return chain;
  };

  return {
    root,
    edges,
    aliases: [...aliasMap.keys()],
    relation: (alias) => aliasMap.get(alias),
    tableOf: (alias) => aliasMap.get(alias).table,
    edgesOnPath(alias) {
      const chain = pathTo(alias);
      return edges.filter((e) => chain.includes(e.child));
    },
    // 与 alias 所在分支无关的扇出边：它们会复制 alias 的行
    foreignFanoutEdges(alias) {
      const onPath = new Set(pathTo(alias));
      return edges.filter((e) => e.fanning && !onPath.has(e.child));
    },
    fanoutEdges() {
      return edges.filter((e) => e.fanning);
    },
    resolveColumn(ref, defaultAlias) {
      if (ref.qualifier) {
        const a = resolveQualifier(ref.qualifier);
        schema.column(aliasMap.get(a).table, ref.name);
        return { alias: a, table: aliasMap.get(a).table, column: ref.name };
      }
      const hits = [];
      for (const r of aliasMap.values()) {
        const cols = schema.table(r.table).columns;
        if (cols.some((c) => c.name.toLowerCase() === ref.name.toLowerCase())) hits.push(r.alias);
      }
      if (hits.length === 0) throw new Unsupported('GR008', `column ${ref.name} exists in no joined table`);
      if (hits.length > 1) {
        throw new Unsupported('GR009', `column ${ref.name} is ambiguous across ${hits.join(', ')}; qualify it`);
      }
      if (defaultAlias && hits[0] !== defaultAlias) return { alias: hits[0], table: aliasMap.get(hits[0]).table, column: ref.name };
      return { alias: hits[0], table: aliasMap.get(hits[0]).table, column: ref.name };
    },
  };
}
