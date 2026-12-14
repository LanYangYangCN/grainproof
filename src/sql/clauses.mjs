// L1 — 顶层子句切分。括号/引号已由 tokenize 处理，这里只认深度 0 的关键字。

import { Unsupported, kw } from './tokenize.mjs';

const CLAUSE_STARTS = [
  { words: ['group', 'by'], name: 'groupBy' },
  { words: ['order', 'by'], name: 'orderBy' },
  { words: ['select'], name: 'select' },
  { words: ['from'], name: 'from' },
  { words: ['where'], name: 'where' },
  { words: ['having'], name: 'having' },
  { words: ['limit'], name: 'limit' },
  { words: ['offset'], name: 'offset' },
  { words: ['union'], name: 'union' },
  { words: ['with'], name: 'with' },
];

// 返回 { clauseName: token[] }，并保留子句出现顺序。
export function splitClauses(tokens) {
  const body = tokens.filter((t) => t.type !== 'eof');
  const marks = [];
  let depth = 0;
  for (let i = 0; i < body.length; i += 1) {
    const t = body[i];
    if (t.type === 'punct' && t.value === '(') depth += 1;
    else if (t.type === 'punct' && t.value === ')') depth -= 1;
    if (depth !== 0) continue;
    for (const c of CLAUSE_STARTS) {
      const w0 = kw(t);
      if (w0 !== c.words[0]) continue;
      if (c.words.length === 2) {
        const w1 = kw(body[i + 1] || {});
        if (w1 !== c.words[1]) continue;
      }
      marks.push({ name: c.name, at: i, len: c.words.length });
      break;
    }
  }
  if (marks.length === 0) throw new Unsupported('CL001', 'no top-level clause found');
  if (marks[0].name !== 'select' && marks[0].name !== 'with') {
    throw new Unsupported('CL002', `statement must start with SELECT, found ${marks[0].name}`);
  }
  const out = {};
  const order = [];
  for (let m = 0; m < marks.length; m += 1) {
    const start = marks[m].at + marks[m].len;
    const end = m + 1 < marks.length ? marks[m + 1].at : body.length;
    if (Object.prototype.hasOwnProperty.call(out, marks[m].name)) {
      throw new Unsupported('CL003', `duplicate clause ${marks[m].name}`);
    }
    out[marks[m].name] = body.slice(start, end);
    order.push(marks[m].name);
  }
  out.__order = order;
  return out;
}

export function requireClause(clauses, name) {
  if (!clauses[name]) throw new Unsupported('CL004', `missing ${name} clause`);
  return clauses[name];
}

export function rejectClause(clauses, name, why) {
  if (clauses[name]) throw new Unsupported('CL005', `${why}`);
}
