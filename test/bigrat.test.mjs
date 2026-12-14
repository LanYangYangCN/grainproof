import test from 'node:test';
import assert from 'node:assert/strict';
import { rat, add, sub, mul, div, cmp, eq, abs, toNumber, toFixed, fromNumber, toString, isTerminating, ZERO, ONE } from '../src/bigrat.mjs';

test('rat normalises sign and reduces', () => {
  const r = rat(6n, -4n);
  assert.equal(r.n, -3n);
  assert.equal(r.d, 2n);
  assert.equal(toString(r), '-3/2');
});

test('rat rejects zero denominator', () => {
  assert.throws(() => rat(1n, 0n), RangeError);
});

test('zero is 0/1 not 0/n', () => {
  const z = rat(0n, 7n);
  assert.equal(z.n, 0n);
  assert.equal(z.d, 1n);
});

test('addition is exact where floats are not', () => {
  const a = rat(1n, 10n);
  const b = rat(2n, 10n);
  const s = add(a, b);
  assert.ok(eq(s, rat(3n, 10n)));
  // 浮点对照：0.1 + 0.2 !== 0.3
  assert.notEqual(0.1 + 0.2, 0.3);
});

test('subtraction, multiplication, division round-trip', () => {
  const a = rat(7n, 3n);
  const b = rat(5n, 11n);
  assert.ok(eq(div(mul(add(a, b), b), b), add(a, b)));
});

test('division by zero rational throws', () => {
  assert.throws(() => div(ONE, ZERO), RangeError);
});

test('cmp is a total order on rationals', () => {
  assert.equal(cmp(rat(1n, 3n), rat(1n, 2n)), -1);
  assert.equal(cmp(rat(1n, 2n), rat(1n, 2n)), 0);
  assert.equal(cmp(rat(2n, 3n), rat(1n, 2n)), 1);
});

test('abs flips sign but keeps magnitude', () => {
  assert.ok(eq(abs(rat(-5n, 7n)), rat(5n, 7n)));
});

test('toFixed rounds half away from zero at the last digit only', () => {
  assert.equal(toFixed(rat(1n, 3n), 4), '0.3333');
  assert.equal(toFixed(rat(2n, 3n), 4), '0.6667');
  assert.equal(toFixed(rat(-2n, 3n), 4), '-0.6667');
  assert.equal(toFixed(rat(5n, 10n), 0), '1');
  assert.equal(toFixed(rat(4n, 10n), 0), '0');
});

test('toNumber is the single rounding point', () => {
  assert.equal(toNumber(rat(1n, 4n)), 0.25);
  assert.equal(toNumber(rat(1n, 3n)), 1 / 3);
});

test('fromNumber keeps decimal literals exact', () => {
  assert.ok(eq(fromNumber(0.1), rat(1n, 10n)));
  assert.ok(eq(fromNumber(3), rat(3n)));
  assert.ok(eq(fromNumber(-1.25), rat(-5n, 4n)));
});

test('fromNumber refuses exponent form instead of guessing', () => {
  assert.throws(() => fromNumber(1e-7), RangeError);
  assert.throws(() => fromNumber(Infinity), RangeError);
});

test('isTerminating separates 1/8 from 1/3', () => {
  assert.equal(isTerminating(rat(1n, 8n)), true);
  assert.equal(isTerminating(rat(1n, 3n)), false);
});
