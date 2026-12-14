// L2 — schema 模型：把 DDL 变成「哪些列组合唯一」的判定器。
//
// 唯一性是本工具唯一的地基。一张表上如果没有任何键声明，
// 那么「join 会不会放大」就无法由 schema 推出 —— 只能弃权，不许猜。

import { parseDdl, isNumericType, isIntegerType } from './ddl.mjs';
import { Unsupported } from './sql/tokenize.mjs';

export function buildSchema(ddlSql) {
  const tables = parseDdl(ddlSql);
  const byName = new Map();
  for (const t of tables) byName.set(t.name, t);

  const uniqueSets = new Map();
  for (const t of tables) {
    const sets = t.uniques.map((cols) => cols.map((c) => c.toLowerCase()));
    uniqueSets.set(t.name, sets);
  }

  return {
    tables,
    table(name) {
      const t = byName.get(name);
      if (!t) throw new Unsupported('SC001', `table ${name} is not declared in DDL`);
      return t;
    },
    hasTable(name) {
      return byName.has(name);
    },
    column(table, col) {
      const t = this.table(table);
      const c = t.columns.find((x) => x.name.toLowerCase() === String(col).toLowerCase());
      if (!c) throw new Unsupported('SC002', `column ${table}.${col} is not declared in DDL`);
      return c;
    },
    // 单列是否唯一：出现在任一唯一键集合里且该集合只有这一列
    isUniqueColumn(table, col) {
      const sets = uniqueSets.get(table) || [];
      const c = String(col).toLowerCase();
      return sets.some((s) => s.length === 1 && s[0] === c);
    },
    uniqueKeys(table) {
      return uniqueSets.get(table) || [];
    },
    // 列组合是否唯一（顺序无关）
    isUniqueCombo(table, cols) {
      const want = cols.map((c) => String(c).toLowerCase()).sort().join('|');
      const sets = uniqueSets.get(table) || [];
      return sets.some((s) => s.slice().sort().join('|') === want);
    },
    // 该表是否「每行都由某个唯一键确定」——即不存在可证明的多行同键
    hasAnyKey(table) {
      return (uniqueSets.get(table) || []).length > 0;
    },
    isNumericColumn(table, col) {
      return isNumericType(this.column(table, col).type);
    },
    isIntegerColumn(table, col) {
      return isIntegerType(this.column(table, col).type);
    },
    refsOf(table) {
      return this.table(table).refs;
    },
    // 表名大小写归一
    resolveName(name) {
      const t = byName.get(name);
      return t ? t.name : name;
    },
  };
}
