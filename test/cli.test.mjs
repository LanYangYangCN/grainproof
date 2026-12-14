import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tempDir } from './helpers.mjs';
import { RULES } from '../src/rules.mjs';
import { openDb, runJson } from '../src/execute.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, '..', 'bin', 'grainproof.mjs');

// 关键：清掉 NODE_TEST_CONTEXT，否则子进程的测试运行器会静默返回 0
function runCli(args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env });
  return { code: r.status, out: r.stdout, err: r.stderr, all: `${r.stdout}${r.stderr}` };
}

function lastLine(s) {
  const lines = s.trimEnd().split('\n');
  return lines[lines.length - 1];
}

const ddl = 'CREATE TABLE orders (id INTEGER PRIMARY KEY, region TEXT NOT NULL, total INTEGER NOT NULL);\nCREATE TABLE items (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, qty INTEGER NOT NULL);';
const data = "INSERT INTO orders VALUES (1,'east',100),(2,'east',200); INSERT INTO items VALUES (1,1,5),(2,1,7),(3,2,1);";
const badQuery = 'SELECT o.region, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region';
const safeQuery = 'SELECT o.region, MIN(o.total) AS lo FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region';

function fixture(query) {
  const t = tempDir();
  const s = t.file('schema.sql', ddl);
  const d = t.file('data.sql', data);
  const q = t.file('query.sql', query);
  return { t, s, d, q };
}

test('version prints the version and exit code 0', () => {
  const r = runCli(['version']);
  assert.equal(r.code, 0);
  assert.match(r.out, /grainproof 0\.1\.0/);
  assert.match(lastLine(r.out), /^退出码 0$/);
});

test('rules lists every rule id and exits 0', () => {
  const r = runCli(['rules']);
  assert.equal(r.code, 0);
  for (const id of ['RG001', 'RG002', 'RG003', 'RG004', 'RG005', 'RG010', 'RG016', 'RG900']) {
    assert.match(r.out, new RegExp(id));
  }
  assert.match(lastLine(r.out), /^退出码 0$/);
});

// 跨行一致性：头部的「N 条判定 + M 条自证」必须等于下面那张表的行数。
// 曾经写死「15 条判定」，而表里印了 17 行 —— 同一份输出里两句话互相否定。
test('the rules header arithmetic matches the table it prints', () => {
  const r = runCli(['rules']);
  const lines = r.out.trimEnd().split('\n');
  const m = lines[0].match(/^规则表（(\d+) 条判定 \+ (\d+) 条自证）$/);
  assert.notEqual(m, null, `头部不是预期格式：${lines[0]}`);
  const rows = lines.filter((l) => /^ {2}RG\d{3} {2}/.test(l));
  assert.equal(rows.length, Object.keys(RULES).length);
  assert.equal(Number(m[1]) + Number(m[2]), rows.length);
  assert.equal(Number(m[2]), 1, 'RG900 是唯一一条自证规则');
  assert.equal(Number(m[1]), Object.keys(RULES).length - 1);
});

test('check on an inflated query exits 1 and prints the verdict line', () => {
  const { t, s, d, q } = fixture(badQuery);
  try {
    const r = runCli(['check', '--ddl', s, '--data', d, '--query', q]);
    assert.equal(r.code, 1);
    assert.match(r.out, /inflated/);
    assert.match(lastLine(r.out), /^退出码 1$/);
  } finally {
    t.cleanup();
  }
});

test('check on an invariant query exits 0', () => {
  const { t, s, d, q } = fixture(safeQuery);
  try {
    const r = runCli(['check', '--ddl', s, '--data', d, '--query', q]);
    assert.equal(r.code, 0);
    assert.match(r.out, /结论 safe/);
    assert.match(lastLine(r.out), /^退出码 0$/);
  } finally {
    t.cleanup();
  }
});

test('check --json emits parseable JSON whose exitCode matches the process code', () => {
  const { t, s, d, q } = fixture(badQuery);
  try {
    const r = runCli(['check', '--ddl', s, '--data', d, '--query', q, '--json']);
    assert.equal(r.code, 1);
    const json = JSON.parse(r.out.trimEnd().split('\n退出码')[0]);
    assert.equal(json.conclusion, 'inflated');
    assert.equal(json.exitCode, 1);
    assert.equal(json.decompositionVerified, true);
  } finally {
    t.cleanup();
  }
});

test('explain without data exits 3 and says so', () => {
  const { t, s, q } = fixture(badQuery);
  try {
    const r = runCli(['explain', '--ddl', s, '--query', q]);
    assert.equal(r.code, 3);
    assert.match(r.out, /RG014/);
    assert.match(lastLine(r.out), /^退出码 3$/);
  } finally {
    t.cleanup();
  }
});

test('fix prints a semi-join rewrite and exits 1', () => {
  const { t, s, d, q } = fixture(badQuery);
  try {
    const r = runCli(['fix', '--ddl', s, '--data', d, '--query', q]);
    assert.equal(r.code, 1);
    assert.match(r.out, /SELECT DISTINCT "order_id" FROM "items"/);
    assert.match(lastLine(r.out), /^退出码 1$/);
  } finally {
    t.cleanup();
  }
});

test('an unknown flag is a usage error, not silently ignored', () => {
  const r = runCli(['check', '--ddl', 'x', '--jsno']);
  assert.equal(r.code, 2);
  assert.match(r.err, /不接受 --jsno/);
  assert.match(lastLine(r.err), /^退出码 2$/);
});

test('an unknown subcommand is a usage error', () => {
  const r = runCli(['frobnicate']);
  assert.equal(r.code, 2);
  assert.match(r.err, /未知子命令/);
});

test('a missing file is a usage error naming the file', () => {
  const r = runCli(['check', '--ddl', '/nope/schema.sql', '--data', '/nope/data.sql', '--query', '/nope/q.sql']);
  assert.equal(r.code, 2);
  assert.match(r.err, /读不到/);
});

test('unsupported SQL exits 3 with a rule id, never 0', () => {
  const { t, s, d, q } = fixture('SELECT o.region, SUM(o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region HAVING SUM(o.total) > 1');
  try {
    const r = runCli(['check', '--ddl', s, '--data', d, '--query', q]);
    assert.equal(r.code, 3);
    assert.match(r.out, /RG014/);
    assert.match(lastLine(r.out), /^退出码 3$/);
  } finally {
    t.cleanup();
  }
});

test('demo runs and prints the constant-vs-variable contrast', () => {
  const r = runCli(['demo', '--datasets', '2', '--seed', 'cli-test']);
  assert.equal(r.code, 0);
  assert.match(r.out, /每个订单商品数恒定/);
  assert.match(r.out, /商品数 1–5 随机/);
  assert.match(lastLine(r.out), /^退出码 0$/);
});

// 回归：DISTINCT 掩盖曾经同时印出「[error] RG005」和「结论 safe · 退出码 0」。
// 一份输出里两句话互相否定，CI 会放行一个自己报 error 的查询。
const distinctDdl = 'CREATE TABLE orders (id INTEGER PRIMARY KEY, region TEXT NOT NULL, total INTEGER NOT NULL);\nCREATE TABLE items (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), qty INTEGER NOT NULL);';
const distinctData = "INSERT INTO orders VALUES (1,'east',100),(2,'east',100),(3,'east',300); INSERT INTO items VALUES (11,1,5),(12,1,7);";
const distinctQuery = 'SELECT o.region, SUM(DISTINCT o.total) AS s FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region';

test('DISTINCT masking is its own conclusion, never "safe"', () => {
  const t = tempDir();
  try {
    const s = t.file('schema.sql', distinctDdl);
    const d = t.file('data.sql', distinctData);
    const q = t.file('query.sql', distinctQuery);
    const r = runCli(['check', '--ddl', s, '--data', d, '--query', q]);
    assert.equal(r.code, 1);
    assert.match(r.out, /\[error\] RG005/);
    assert.match(r.out, /结论 masked/);
    assert.doesNotMatch(r.out, /结论 safe/);
    assert.match(lastLine(r.out), /^退出码 1$/);
  } finally {
    t.cleanup();
  }
});

test('fix on a masked aggregate drops DISTINCT and lands on the plain truth', () => {
  const t = tempDir();
  try {
    const s = t.file('schema.sql', distinctDdl);
    const d = t.file('data.sql', distinctData);
    const q = t.file('query.sql', distinctQuery);
    const r = runCli(['fix', '--ddl', s, '--data', d, '--query', q]);
    assert.equal(r.code, 1);
    const sql = r.out
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('--') && !/^退出码 \d+$/.test(l.trim()))
      .join('\n')
      .trim()
      .replace(/;$/, '');
    assert.doesNotMatch(sql, /DISTINCT "o"\."total"/, '改写后的聚合不该还带着 DISTINCT');
    assert.match(sql, /SUM\("o"\."total"\)/);
    const db = openDb(distinctDdl, distinctData);
    try {
      const rows = runJson(db, sql);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].a0, 500, '改写后应当得到 500（订单总额），而不是 400');
    } finally {
      db.close();
    }
  } finally {
    t.cleanup();
  }
});
