import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, splitTopLevel, describeTokens, Unsupported } from '../src/sql/tokenize.mjs';
import { splitClauses } from '../src/sql/clauses.mjs';

test('tokenize splits identifiers, numbers and punctuation', () => {
  const t = tokenize('SELECT a.b FROM t WHERE a.b = 1');
  assert.deepEqual(t.map((x) => x.value).slice(0, 4), ['SELECT', 'a', '.', 'b']);
  assert.equal(t[t.length - 1].type, 'eof');
});

test('tokenize keeps quoted identifiers intact', () => {
  const t = tokenize('SELECT "weird name" FROM t');
  assert.equal(t[1].type, 'ident');
  assert.equal(t[1].value, 'weird name');
});

test('tokenize unescapes doubled single quotes', () => {
  const t = tokenize("SELECT 'it''s'");
  assert.equal(t[1].type, 'string');
  assert.equal(t[1].value, "it's");
});

test('line comments are skipped without consuming the newline token', () => {
  const t = tokenize('SELECT 1 -- trailing\nFROM t');
  assert.deepEqual(t.map((x) => x.value).filter(Boolean), ['SELECT', '1', 'FROM', 't']);
});

test('block comments are skipped', () => {
  const t = tokenize('SELECT /* a\nb */ 1');
  assert.deepEqual(t.map((x) => x.value).filter(Boolean), ['SELECT', '1']);
});

test('unterminated block comment is Unsupported, not silently ignored', () => {
  assert.throws(() => tokenize('SELECT /* oops'), (e) => e instanceof Unsupported && e.code === 'TX001');
});

test('unterminated string is Unsupported', () => {
  assert.throws(() => tokenize("SELECT 'oops"), (e) => e.code === 'TX002');
});

test('decimal literal is refused so that money stays integer', () => {
  assert.throws(() => tokenize('SELECT 1.5'), (e) => e.code === 'TX004');
});

test('exponent literal is refused', () => {
  assert.throws(() => tokenize('SELECT 1e9'), (e) => e.code === 'TX005');
});

test('unknown character is refused with position', () => {
  assert.throws(() => tokenize('SELECT #'), (e) => e.code === 'TX006' && /line 1/.test(e.message));
});

test('splitTopLevel ignores separators inside parentheses', () => {
  const t = tokenize('a, f(b, c), d');
  const parts = splitTopLevel(t.filter((x) => x.type !== 'eof'), (x) => x.value === ',');
  assert.equal(parts.length, 3);
  assert.equal(describeTokens(parts[1]), 'f(b, c)');
});

test('describeTokens glues dots and parens like real SQL', () => {
  const t = tokenize('SUM(o.total)');
  assert.equal(describeTokens(t.filter((x) => x.type !== 'eof')), 'SUM(o.total)');
});

test('splitClauses finds GROUP BY as one unit', () => {
  const t = tokenize('SELECT a FROM t GROUP BY a');
  const c = splitClauses(t);
  assert.deepEqual(Object.keys(c).filter((k) => k !== '__order'), ['select', 'from', 'groupBy']);
});

test('splitClauses refuses a statement that does not start with SELECT', () => {
  const t = tokenize('DELETE FROM t');
  assert.throws(() => splitClauses(t), (e) => e.code === 'CL002');
});

test('splitClauses refuses duplicated clauses', () => {
  const t = tokenize('SELECT a FROM t FROM u');
  assert.throws(() => splitClauses(t), (e) => e.code === 'CL003');
});
