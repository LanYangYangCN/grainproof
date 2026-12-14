// L1 — 词法。只做「够用且可弃权」的一层：认不出的一律抛 Unsupported，
// 上层把 Unsupported 折叠成 unknown(3)，绝不猜。

export class Unsupported extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'Unsupported';
    this.code = code;
  }
}

const PUNCT = ['(', ')', ',', '.', ';', '*', '=', '<', '>', '+', '-', '/', '%'];

function isIdentStart(ch) {
  return /[A-Za-z_\u0080-\uFFFF]/.test(ch);
}

function isIdentPart(ch) {
  return /[A-Za-z0-9_$\u0080-\uFFFF]/.test(ch);
}

export function tokenize(sql) {
  const src = String(sql);
  const out = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const push = (type, value, startLine, startCol) => {
    out.push({ type, value, line: startLine, col: startCol });
  };

  while (i < src.length) {
    const ch = src[i];

    if (ch === '\n') {
      i += 1;
      line += 1;
      col = 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      col += 1;
      continue;
    }
    // 行注释
    if (ch === '-' && src[i + 1] === '-') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    // 块注释
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) throw new Unsupported('TX001', `unterminated block comment at line ${line}`);
      for (let k = i; k < end; k += 1) {
        if (src[k] === '\n') {
          line += 1;
          col = 1;
        } else {
          col += 1;
        }
      }
      i = end + 2;
      continue;
    }
    // 字符串字面量
    if (ch === "'") {
      const startLine = line;
      const startCol = col;
      let v = '';
      i += 1;
      col += 1;
      let closed = false;
      while (i < src.length) {
        if (src[i] === "'" && src[i + 1] === "'") {
          v += "'";
          i += 2;
          col += 2;
          continue;
        }
        if (src[i] === "'") {
          i += 1;
          col += 1;
          closed = true;
          break;
        }
        if (src[i] === '\n') {
          line += 1;
          col = 1;
          v += '\n';
          i += 1;
          continue;
        }
        v += src[i];
        i += 1;
        col += 1;
      }
      if (!closed) throw new Unsupported('TX002', `unterminated string literal at line ${startLine}`);
      push('string', v, startLine, startCol);
      continue;
    }
    // 带引号的标识符
    if (ch === '"' || ch === '`') {
      const quote = ch;
      const startLine = line;
      const startCol = col;
      let v = '';
      i += 1;
      col += 1;
      let closed = false;
      while (i < src.length) {
        if (src[i] === quote) {
          i += 1;
          col += 1;
          closed = true;
          break;
        }
        v += src[i];
        i += 1;
        col += 1;
      }
      if (!closed) throw new Unsupported('TX003', `unterminated quoted identifier at line ${startLine}`);
      push('ident', v, startLine, startCol);
      continue;
    }
    // 数字
    if (/[0-9]/.test(ch)) {
      const startLine = line;
      const startCol = col;
      let v = '';
      while (i < src.length && /[0-9]/.test(src[i])) {
        v += src[i];
        i += 1;
        col += 1;
      }
      if (src[i] === '.') throw new Unsupported('TX004', `decimal literal at line ${startLine} is not supported; store money as integers`);
      if (src[i] === 'e' || src[i] === 'E') throw new Unsupported('TX005', `exponent literal at line ${startLine} is not supported`);
      push('number', v, startLine, startCol);
      continue;
    }
    // 标识符 / 关键字
    if (isIdentStart(ch)) {
      const startLine = line;
      const startCol = col;
      let v = '';
      while (i < src.length && isIdentPart(src[i])) {
        v += src[i];
        i += 1;
        col += 1;
      }
      push('ident', v, startLine, startCol);
      continue;
    }
    if (PUNCT.includes(ch)) {
      push('punct', ch, line, col);
      i += 1;
      col += 1;
      continue;
    }
    throw new Unsupported('TX006', `unexpected character ${JSON.stringify(ch)} at line ${line} col ${col}`);
  }

  push('eof', '', line, col);
  return out;
}

const KEYWORDS = new Set([
  'select', 'from', 'where', 'group', 'by', 'having', 'order', 'limit', 'offset',
  'join', 'inner', 'left', 'right', 'full', 'outer', 'cross', 'natural', 'on', 'using',
  'as', 'distinct', 'all', 'and', 'or', 'not', 'null', 'is', 'in', 'exists', 'between',
  'like', 'case', 'when', 'then', 'else', 'end', 'union', 'with', 'over', 'partition',
  'cast', 'true', 'false', 'asc', 'desc', 'primary', 'unique', 'references', 'foreign',
  'create', 'table', 'integer', 'text', 'real', 'key', 'default', 'check', 'if',
]);

export function isKeyword(tok) {
  return !!tok && tok.type === 'ident' && KEYWORDS.has(tok.value.toLowerCase());
}

// 对 undefined 安全：越界读取不应变成 TypeError，而应变成「没有这个关键字」
export function kw(tok) {
  return tok && tok.type === 'ident' ? tok.value.toLowerCase() : '';
}

// 在 token 流里做括号深度感知的切分
export function splitTopLevel(tokens, isSep) {
  const parts = [];
  let cur = [];
  let depth = 0;
  for (const t of tokens) {
    if (t.type === 'punct' && t.value === '(') depth += 1;
    if (t.type === 'punct' && t.value === ')') depth -= 1;
    if (depth === 0 && isSep(t)) {
      parts.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if (cur.length) parts.push(cur);
  return parts;
}

// 把 token 还原成紧凑的 SQL 文本：`.` `,` `)` 前不留空格，`(` `.` 后不留空格
export function describeTokens(tokens) {
  let out = '';
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const v = t.type === 'string' ? `'${t.value}'` : t.value;
    const prev = tokens[i - 1];
    const glueLeft = prev && (prev.value === '(' || prev.value === '.');
    const glueRight = v === '.' || v === ',' || v === ')' || v === '(';
    if (out === '' || glueLeft || glueRight) out += v;
    else out += ` ${v}`;
  }
  return out.trim();
}
