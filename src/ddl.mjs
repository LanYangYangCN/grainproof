// L1 — DDL 解析。只认 CREATE TABLE 的一个子集，认不出就 Unsupported。
// 关键产出：每张表的列、列类型、以及「哪些列组合是唯一的」（PK / UNIQUE）。
// 唯一性是扇出判定的全部地基：没有它就只能弃权。

import { tokenize, splitTopLevel, Unsupported, kw } from './sql/tokenize.mjs';

const NUMERIC = new Set(['integer', 'int', 'bigint', 'smallint', 'numeric', 'decimal']);
const EXACT_INT = new Set(['integer', 'int', 'bigint', 'smallint']);
const TEXTUAL = new Set(['text', 'varchar', 'char', 'clob', 'string']);

function baseType(t) {
  return String(t || '').toLowerCase().split('(')[0].trim();
}

function isIntegerType(t) {
  return EXACT_INT.has(baseType(t));
}

function isNumericType(t) {
  return NUMERIC.has(baseType(t));
}

function isTextualType(t) {
  return TEXTUAL.has(baseType(t));
}

// 一个 CREATE TABLE 语句 → { name, columns:[{name,type,notNull}], uniques:[[col,...]], refs:[{from,to,table,column}] }
function parseCreateTable(tokens) {
  // CREATE TABLE [IF NOT EXISTS] name ( ... )
  let i = 0;
  if (kw(tokens[i]) !== 'create') throw new Unsupported('DD001', 'expected CREATE');
  i += 1;
  if (kw(tokens[i]) !== 'table') throw new Unsupported('DD002', 'expected TABLE');
  i += 1;
  if (kw(tokens[i]) === 'if') {
    if (kw(tokens[i + 1]) !== 'not' || kw(tokens[i + 2]) !== 'exists') {
      throw new Unsupported('DD003', 'malformed IF NOT EXISTS');
    }
    i += 3;
  }
  const nameTok = tokens[i];
  if (!nameTok || nameTok.type !== 'ident') throw new Unsupported('DD004', 'missing table name');
  const name = nameTok.value;
  i += 1;
  if (!tokens[i] || tokens[i].value !== '(') throw new Unsupported('DD005', `table ${name}: missing column list`);
  i += 1;
  // 收集到匹配的右括号
  let depth = 1;
  const inner = [];
  while (i < tokens.length && depth > 0) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === '(') depth += 1;
    if (t.type === 'punct' && t.value === ')') {
      depth -= 1;
      if (depth === 0) break;
    }
    inner.push(t);
    i += 1;
  }
  if (depth !== 0) throw new Unsupported('DD006', `table ${name}: unbalanced parentheses`);

  const columns = [];
  const uniques = [];
  const refs = [];
  const parts = splitTopLevel(inner, (t) => t.type === 'punct' && t.value === ',');

  for (const part of parts) {
    if (part.length === 0) throw new Unsupported('DD007', `table ${name}: empty column definition`);
    const head = kw(part[0]);

    if (head === 'primary' || head === 'unique') {
      const cols = readKeyColumns(part, name);
      uniques.push(cols);
      continue;
    }
    if (head === 'foreign') {
      // FOREIGN KEY (a) REFERENCES t (b)
      const lp = part.findIndex((t) => t.value === '(');
      const rp = part.findIndex((t, k) => k > lp && t.value === ')');
      if (lp === -1 || rp === -1) throw new Unsupported('DD008', `table ${name}: malformed FOREIGN KEY`);
      const fromCols = part.slice(lp + 1, rp).filter((t) => t.type === 'ident').map((t) => t.value);
      const refIdx = part.findIndex((t) => kw(t) === 'references');
      if (refIdx === -1) throw new Unsupported('DD009', `table ${name}: FOREIGN KEY without REFERENCES`);
      const toTable = part[refIdx + 1];
      if (!toTable || toTable.type !== 'ident') throw new Unsupported('DD010', `table ${name}: malformed REFERENCES`);
      const toCols = readParenIdents(part, refIdx + 2);
      if (fromCols.length !== toCols.length) throw new Unsupported('DD011', `table ${name}: FOREIGN KEY arity mismatch`);
      for (let k = 0; k < fromCols.length; k += 1) {
        refs.push({ from: fromCols[k], table: toTable.value, column: toCols[k] });
      }
      continue;
    }
    if (head === 'check' || head === 'constraint') {
      throw new Unsupported('DD012', `table ${name}: ${head.toUpperCase()} constraints are not modelled`);
    }

    const colTok = part[0];
    if (colTok.type !== 'ident') throw new Unsupported('DD013', `table ${name}: column name must be an identifier`);
    let type = null;
    let notNull = false;
    let j = 1;
    if (part[j] && part[j].type === 'ident' && !isConstraintWord(kw(part[j]))) {
      type = part[j].value;
      j += 1;
      if (part[j] && part[j].value === '(') {
        while (j < part.length && part[j].value !== ')') j += 1;
        j += 1;
      }
    }
    for (; j < part.length; j += 1) {
      const w = kw(part[j]);
      if (w === 'check' || w === 'constraint') {
        throw new Unsupported('DD019', `table ${name}: column-level ${w.toUpperCase()} on ${colTok.value} is not modelled; dropping it silently would change what the schema proves`);
      }
      if (w === 'not') notNull = true;
      if (w === 'primary') {
        uniques.push([colTok.value]);
        notNull = true;
      }
      if (w === 'unique') uniques.push([colTok.value]);
      if (w === 'references') {
        const toTable = part[j + 1];
        if (!toTable || toTable.type !== 'ident') throw new Unsupported('DD014', `table ${name}: malformed inline REFERENCES`);
        const toCols = readParenIdents(part, j + 2);
        refs.push({ from: colTok.value, table: toTable.value, column: toCols[0] || 'id' });
      }
    }
    columns.push({ name: colTok.value, type, notNull });
  }

  return { name, columns, uniques, refs };
}

function isConstraintWord(w) {
  return ['primary', 'unique', 'not', 'references', 'default', 'check', 'constraint', 'null'].includes(w);
}

function readKeyColumns(part, tableName) {
  const cols = readParenIdents(part, 1);
  if (cols.length === 0) throw new Unsupported('DD015', `table ${tableName}: key constraint without columns`);
  return cols;
}

function readParenIdents(part, from) {
  let i = from;
  while (i < part.length && part[i].value !== '(') i += 1;
  if (i >= part.length) return [];
  const out = [];
  i += 1;
  while (i < part.length && part[i].value !== ')') {
    if (part[i].type === 'ident') out.push(part[i].value);
    i += 1;
  }
  return out;
}

export function parseDdl(sql) {
  const tokens = tokenize(sql);
  const stmts = splitTopLevel(
    tokens.filter((t) => t.type !== 'eof'),
    (t) => t.type === 'punct' && t.value === ';',
  );
  const tables = [];
  const seen = new Set();
  for (const stmt of stmts) {
    if (stmt.length === 0) continue;
    const w = kw(stmt[0]);
    if (w !== 'create') {
      throw new Unsupported('DD016', `only CREATE TABLE is supported in DDL, found "${stmt[0].value}"`);
    }
    const t = parseCreateTable(stmt);
    if (seen.has(t.name)) throw new Unsupported('DD017', `duplicate table ${t.name}`);
    seen.add(t.name);
    tables.push(t);
  }
  if (tables.length === 0) throw new Unsupported('DD018', 'DDL declares no tables');
  return tables;
}

export { isNumericType, isTextualType, isIntegerType };
