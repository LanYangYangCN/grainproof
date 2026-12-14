// L2 — SELECT 解析。目标不是「支持 SQL」，而是「认出我能判的那一小块，其余弃权」。
//
// 判据：一条 SELECT 的 FROM 必须是一棵「一个事实表 + 若干子表/维表」的树。
// 出现子查询、CTE、UNION、窗口函数、非等值 ON、OR 连接条件 —— 一律 Unsupported。

import { tokenize, splitTopLevel, Unsupported, kw, describeTokens } from './sql/tokenize.mjs';
import { splitClauses } from './sql/clauses.mjs';

const AGG_FUNCS = new Set(['sum', 'count', 'avg', 'min', 'max']);

function readIdentPath(tokens) {
  // a.b 或 b
  if (tokens.length === 1 && tokens[0].type === 'ident') return { qualifier: null, name: tokens[0].value };
  if (tokens.length === 3 && tokens[0].type === 'ident' && tokens[1].value === '.' && tokens[2].type === 'ident') {
    return { qualifier: tokens[0].value, name: tokens[2].value };
  }
  return null;
}

// 解析 select 列表里的一项
function parseSelectItem(tokens) {
  const toks = tokens.slice();
  // 去掉尾部 AS alias / alias
  let alias = null;
  if (toks.length >= 3 && kw(toks[toks.length - 2]) === 'as' && toks[toks.length - 1].type === 'ident') {
    alias = toks[toks.length - 1].value;
    toks.splice(toks.length - 2, 2);
  } else if (toks.length >= 2 && toks[toks.length - 1].type === 'ident' && toks[toks.length - 2].type !== 'punct') {
    // 只接受「前一项不是标点」或「前一项是右括号」的形态，避免把 a.b 里的 b 当别名
    const prev = toks[toks.length - 2];
    const prevIsKeyword = prev.type === 'ident' && ['distinct', 'all'].includes(kw(prev));
    if (!prevIsKeyword) {
      alias = toks[toks.length - 1].value;
      toks.pop();
    }
  } else if (toks.length >= 2 && toks[toks.length - 1].type === 'ident' && toks[toks.length - 2].value === ')') {
    alias = toks[toks.length - 1].value;
    toks.pop();
  }

  if (toks.length === 1 && toks[0].value === '*') {
    return { kind: 'star', alias: null, text: '*' };
  }
  if (toks.length === 3 && toks[1].value === '.' && toks[2].value === '*') {
    return { kind: 'star', qualifier: toks[0].value, alias: null, text: `${toks[0].value}.*` };
  }

  // 聚合？
  if (toks.length >= 3 && toks[0].type === 'ident' && toks[1].value === '(' && toks[toks.length - 1].value === ')') {
    const fn = kw(toks[0]);
    if (AGG_FUNCS.has(fn)) {
      let inner = toks.slice(2, toks.length - 1);
      let distinct = false;
      if (inner.length && kw(inner[0]) === 'distinct') {
        distinct = true;
        inner = inner.slice(1);
      } else if (inner.length && kw(inner[0]) === 'all') {
        inner = inner.slice(1);
      }
      if (fn === 'count' && inner.length === 1 && inner[0].value === '*') {
        return { kind: 'agg', fn: 'count', distinct: false, star: true, arg: null, alias, text: describeTokens(tokens) };
      }
      const path = readIdentPath(inner);
      if (!path) {
        throw new Unsupported('QY001', `aggregate argument must be a plain column reference: ${describeTokens(tokens)}`);
      }
      return { kind: 'agg', fn, distinct, star: false, arg: path, alias, text: describeTokens(tokens) };
    }
    if (['min', 'max', 'coalesce', 'nullif', 'round', 'cast', 'substr', 'length', 'lower', 'upper'].includes(fn)) {
      throw new Unsupported('QY002', `function ${fn.toUpperCase()}() is not modelled: ${describeTokens(tokens)}`);
    }
    throw new Unsupported('QY003', `unknown function ${toks[0].value}(): ${describeTokens(tokens)}`);
  }

  // 普通列引用
  const path = readIdentPath(toks);
  if (path) return { kind: 'column', ...path, alias, text: describeTokens(tokens) };

  // 表达式（a+b、a*2 等）：不参与扇出判定，但必须保留文本以免误判
  if (toks.some((t) => kw(t) === 'case' || kw(t) === 'over')) {
    throw new Unsupported('QY004', `CASE / window expression is not modelled: ${describeTokens(tokens)}`);
  }
  return { kind: 'expr', alias, text: describeTokens(tokens) };
}

// 解析 FROM：table [alias] (JOIN table [alias] ON cond)*
function parseFrom(tokens) {
  const relations = [];
  let i = 0;

  const readRelation = () => {
    if (tokens[i] && tokens[i].value === '(') {
      throw new Unsupported('QY010', 'subquery in FROM is not modelled; materialise it first');
    }
    const nameTok = tokens[i];
    if (!nameTok || nameTok.type !== 'ident') throw new Unsupported('QY011', 'FROM expects a table name');
    const name = nameTok.value;
    i += 1;
    let alias = name;
    if (tokens[i] && kw(tokens[i]) === 'as') {
      i += 1;
      if (!tokens[i] || tokens[i].type !== 'ident') throw new Unsupported('QY012', 'malformed AS alias');
      alias = tokens[i].value;
      i += 1;
    } else if (tokens[i] && tokens[i].type === 'ident' && !isJoinWord(kw(tokens[i])) && kw(tokens[i]) !== 'on') {
      alias = tokens[i].value;
      i += 1;
    }
    return { table: name, alias };
  };

  relations.push({ ...readRelation(), join: null, on: null });

  while (i < tokens.length) {
    const w = kw(tokens[i]);
    let joinType = null;
    if (w === 'join' || w === 'inner') {
      joinType = 'inner';
      if (w === 'inner') {
        i += 1;
        if (kw(tokens[i]) !== 'join') throw new Unsupported('QY013', 'INNER must be followed by JOIN');
      }
      i += 1;
    } else if (w === 'left') {
      joinType = 'left';
      i += 1;
      if (kw(tokens[i]) === 'outer') i += 1;
      if (kw(tokens[i]) !== 'join') throw new Unsupported('QY014', 'LEFT must be followed by JOIN');
      i += 1;
    } else if (w === 'right' || w === 'full' || w === 'cross' || w === 'natural') {
      throw new Unsupported('QY015', `${w.toUpperCase()} JOIN is not modelled (only INNER and LEFT)`);
    } else {
      throw new Unsupported('QY016', `unexpected token in FROM: "${tokens[i].value}"`);
    }

    const rel = readRelation();
    let on = null;
    if (kw(tokens[i]) === 'on') {
      i += 1;
      const condToks = [];
      while (i < tokens.length && !isJoinWord(kw(tokens[i])) && kw(tokens[i]) !== 'on') {
        condToks.push(tokens[i]);
        i += 1;
      }
      on = parseOnCondition(condToks);
    } else if (kw(tokens[i]) === 'using') {
      throw new Unsupported('QY017', 'USING(...) is not modelled; write an explicit ON');
    } else {
      throw new Unsupported('QY018', `JOIN ${rel.table} has no ON condition`);
    }
    relations.push({ ...rel, join: joinType, on });
  }

  return relations;
}

function isJoinWord(w) {
  return ['join', 'inner', 'left', 'right', 'full', 'cross', 'natural', 'outer'].includes(w);
}

// ON 条件只接受 a.x = b.y 的 AND 组合
function parseOnCondition(tokens) {
  if (tokens.length === 0) throw new Unsupported('QY020', 'empty ON condition');
  const parts = splitTopLevel(tokens, (t) => kw(t) === 'and');
  const eqs = [];
  for (const part of parts) {
    if (part.some((t) => kw(t) === 'or')) {
      throw new Unsupported('QY021', 'OR inside ON is not modelled: the fan-out bound would need independence assumptions');
    }
    // 合法形态恰为 7 个 token: q1 . c1 = q2 . c2
    const ok =
      part.length === 7 &&
      part[0].type === 'ident' &&
      part[1].value === '.' &&
      part[2].type === 'ident' &&
      part[3].value === '=' &&
      part[4].type === 'ident' &&
      part[5].value === '.' &&
      part[6].type === 'ident';
    if (!ok) {
      throw new Unsupported('QY022', `ON condition must be of the form a.x = b.y: ${describeTokens(part)}`);
    }
    eqs.push({
      left: { qualifier: part[0].value, column: part[2].value },
      right: { qualifier: part[4].value, column: part[6].value },
    });
  }
  return eqs;
}

function parseGroupBy(tokens) {
  if (!tokens || tokens.length === 0) return [];
  const parts = splitTopLevel(tokens, (t) => t.type === 'punct' && t.value === ',');
  const out = [];
  for (const p of parts) {
    const path = readIdentPath(p);
    if (!path) throw new Unsupported('QY030', `GROUP BY only supports plain column references: ${describeTokens(p)}`);
    out.push(path);
  }
  return out;
}

export function parseQuery(sql) {
  const tokens = tokenize(sql);

  // 集合运算与 CTE 必须在切子句之前拦下：它们会产生重复的 SELECT 子句，
  // 若不先判，用户看到的是「duplicate clause select」而不是真正的原因。
  let depth = 0;
  for (const t of tokens) {
    if (t.value === '(') depth += 1;
    else if (t.value === ')') depth -= 1;
    else if (depth === 0 && kw(t) === 'union') throw new Unsupported('QY041', 'UNION is not modelled');
    else if (depth === 0 && kw(t) === 'with' && tokens[0] === t) throw new Unsupported('QY040', 'WITH / CTE is not modelled; inline the query');
  }

  const clauses = splitClauses(tokens);

  if (clauses.with) throw new Unsupported('QY040', 'WITH / CTE is not modelled; inline the query');
  if (clauses.union) throw new Unsupported('QY041', 'UNION is not modelled');
  if (clauses.having) throw new Unsupported('QY042', 'HAVING is not modelled');
  if (clauses.orderBy) throw new Unsupported('QY043', 'ORDER BY is not modelled (it cannot change an aggregate value)');
  if (clauses.limit) throw new Unsupported('QY044', 'LIMIT is not modelled (it changes the row set, not the grain)');
  if (clauses.offset) throw new Unsupported('QY045', 'OFFSET is not modelled');

  if (!clauses.select) throw new Unsupported('QY046', 'missing SELECT');
  if (!clauses.from) throw new Unsupported('QY047', 'missing FROM');

  let selectToks = clauses.select;
  let selectDistinct = false;
  if (selectToks.length && kw(selectToks[0]) === 'distinct') {
    selectDistinct = true;
    selectToks = selectToks.slice(1);
  } else if (selectToks.length && kw(selectToks[0]) === 'all') {
    selectToks = selectToks.slice(1);
  }

  const items = splitTopLevel(selectToks, (t) => t.type === 'punct' && t.value === ',')
    .filter((p) => p.length > 0)
    .map(parseSelectItem);

  const relations = parseFrom(clauses.from);
  const groupBy = parseGroupBy(clauses.groupBy);

  return {
    selectDistinct,
    items,
    relations,
    groupBy,
    where: clauses.where || null,
    whereText: clauses.where ? describeTokens(clauses.where) : null,
    raw: String(sql).trim(),
  };
}
