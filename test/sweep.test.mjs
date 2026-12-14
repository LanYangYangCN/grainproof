import test from 'node:test';
import assert from 'node:assert/strict';
import { sweepExperiment, generateDataset, PROFILES, SWEEP_DDL, SWEEP_SQL } from '../src/sweep.mjs';

test('generateDataset is deterministic for the same seed', () => {
  const a = generateDataset('uniform', 42n);
  const b = generateDataset('uniform', 42n);
  assert.equal(a.data, b.data);
});

test('generateDataset differs across seeds', () => {
  const a = generateDataset('uniform', 1n);
  const b = generateDataset('uniform', 2n);
  assert.notEqual(a.data, b.data);
});

test('the constant profile really produces a constant number of items per order', () => {
  const d = generateDataset('constant', 7n);
  assert.equal(d.items, d.orders * 3);
});

test('every profile is a function the generator can call', () => {
  for (const [name, fn] of Object.entries(PROFILES)) {
    assert.equal(typeof fn, 'function', name);
  }
});

test('the sweep is reproducible: same seed, same tally', () => {
  const a = sweepExperiment({ profile: 'uniform', datasets: 3, seed: 'fixed' });
  const b = sweepExperiment({ profile: 'uniform', datasets: 3, seed: 'fixed' });
  assert.deepEqual(a.tally, b.tally);
  assert.deepEqual(a.byAgg, b.byAgg);
});

test('AVG flips verdict between constant and variable fan-out with the SQL unchanged', () => {
  const constant = sweepExperiment({ profile: 'constant', datasets: 4, seed: 'flip' });
  const uniform = sweepExperiment({ profile: 'uniform', datasets: 4, seed: 'flip' });
  const cAvg = constant.byAgg.AVG || {};
  const uAvg = uniform.byAgg.AVG || {};
  // 恒定扇出：AVG 等于真值（判为 fragile），从不 inflated
  assert.equal(cAvg.inflated || 0, 0);
  assert.equal((cAvg.fragile || 0) + (cAvg.invariant || 0), 4);
  // 可变扇出：AVG 至少有一次被判定偏离真值
  assert.ok((uAvg.inflated || 0) >= 1);
});

test('SUM stays inflated under both profiles', () => {
  for (const profile of ['constant', 'uniform']) {
    const r = sweepExperiment({ profile, datasets: 2, seed: 'sum' });
    assert.ok((r.byAgg.SUM.inflated || 0) >= 1, profile);
  }
});

test('the sweep SQL and DDL are the ones the tool documents', () => {
  assert.match(SWEEP_SQL, /LEFT JOIN items i ON i\.order_id = o\.id/);
  assert.match(SWEEP_DDL, /CREATE TABLE items/);
});
