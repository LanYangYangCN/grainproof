import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDdl, isIntegerType, isTextualType } from '../src/ddl.mjs';
import { buildSchema } from '../src/schema.mjs';
import { Unsupported } from '../src/sql/tokenize.mjs';

test('inline PRIMARY KEY is recorded as a single-column unique set', () => {
  const [t] = parseDdl('CREATE TABLE a (id INTEGER PRIMARY KEY, x TEXT)');
  assert.deepEqual(t.uniques, [['id']]);
  assert.equal(t.columns[0].notNull, true);
});

test('table-level PRIMARY KEY with two columns is one composite key', () => {
  const [t] = parseDdl('CREATE TABLE a (x INTEGER, y INTEGER, PRIMARY KEY (x, y))');
  assert.deepEqual(t.uniques, [['x', 'y']]);
});

test('UNIQUE on a column is a unique set too', () => {
  const [t] = parseDdl('CREATE TABLE a (code TEXT UNIQUE, n INTEGER)');
  assert.deepEqual(t.uniques, [['code']]);
});

test('FOREIGN KEY table constraint records the reference', () => {
  const [t] = parseDdl('CREATE TABLE b (x INTEGER, FOREIGN KEY (x) REFERENCES a (id))');
  assert.deepEqual(t.refs, [{ from: 'x', table: 'a', column: 'id' }]);
});

test('inline REFERENCES records the reference', () => {
  const [t] = parseDdl('CREATE TABLE b (x INTEGER REFERENCES a(id))');
  assert.deepEqual(t.refs, [{ from: 'x', table: 'a', column: 'id' }]);
});

test('IF NOT EXISTS is tolerated', () => {
  const [t] = parseDdl('CREATE TABLE IF NOT EXISTS a (id INTEGER PRIMARY KEY)');
  assert.equal(t.name, 'a');
});

test('column-level CHECK is refused instead of being dropped', () => {
  assert.throws(() => parseDdl('CREATE TABLE a (x INTEGER CHECK (x > 0))'), (e) => e.code === 'DD019');
});

test('table-level CHECK is refused too', () => {
  assert.throws(() => parseDdl('CREATE TABLE a (x INTEGER, y INTEGER, CHECK (x > y))'), (e) => e.code === 'DD012');
});

test('non-CREATE statements in DDL are refused', () => {
  assert.throws(() => parseDdl('DROP TABLE a'), (e) => e.code === 'DD016');
});

test('duplicate table names are refused', () => {
  assert.throws(() => parseDdl('CREATE TABLE a (x INTEGER); CREATE TABLE a (y INTEGER)'), (e) => e.code === 'DD017');
});

test('empty DDL is refused', () => {
  assert.throws(() => parseDdl('  '), (e) => e instanceof Unsupported);
});

test('type classification separates exact integers from everything else', () => {
  assert.equal(isIntegerType('INTEGER'), true);
  assert.equal(isIntegerType('bigint'), true);
  assert.equal(isIntegerType('REAL'), false);
  assert.equal(isIntegerType('numeric(12,2)'), false);
  assert.equal(isTextualType('TEXT'), true);
});

test('schema.isUniqueColumn only accepts single-column keys', () => {
  const s = buildSchema('CREATE TABLE a (x INTEGER, y INTEGER, PRIMARY KEY (x, y))');
  assert.equal(s.isUniqueColumn('a', 'x'), false);
  assert.equal(s.isUniqueCombo('a', ['x', 'y']), true);
  assert.equal(s.isUniqueCombo('a', ['y', 'x']), true);
});

test('schema.column refuses unknown columns with a code', () => {
  const s = buildSchema('CREATE TABLE a (x INTEGER)');
  assert.throws(() => s.column('a', 'nope'), (e) => e.code === 'SC002');
});

test('schema.table refuses undeclared tables', () => {
  const s = buildSchema('CREATE TABLE a (x INTEGER)');
  assert.throws(() => s.table('zzz'), (e) => e.code === 'SC001');
});
