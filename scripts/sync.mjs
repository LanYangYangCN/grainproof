// 门禁：依赖分层。
//
// 只把分层表写给人看 = 散文，迟早与代码脱节。这里把它变成断言：
//   1. ARCHITECTURE.md 的表与 src/ 下的文件必须一一对应；
//   2. 每个 import 的层号必须 <= 引用者的层号；
//   3. 表里声明的依赖层集合必须恰好等于实际 import 的层集合（多写少写都算错）。
//
// 另附受控实验：把某个模块的层号调高再跑一遍，必须红。不红就说明这道门禁是摆设。

import { readFileSync, readdirSync, statSync, mkdtempSync, cpSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

const LAYER_ORDER = { L0: 0, L1: 1, L2: 2, L3: 3, L4: 4, OUT: 5 };

function listModules(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.mjs')) out.push(p);
    }
  };
  walk(join(root, 'src'));
  return out.map((p) => relative(root, p).split(sep).join('/')).sort();
}

function parseTable(archPath) {
  const text = readFileSync(archPath, 'utf8');
  const rows = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^\|\s*`([^`]+)`\s*\|\s*(L\d|OUT)\s*\|\s*([^|]+?)\s*\|/);
    if (!m) continue;
    const deps = m[3].trim() === '—' ? [] : m[3].split(',').map((s) => s.trim()).filter(Boolean);
    rows.push({ module: m[1], layer: m[2], deps });
  }
  return rows;
}

function importsOf(root, modulePath) {
  const src = readFileSync(join(root, modulePath), 'utf8');
  const out = new Set();
  const re = /(?:^|\n)\s*(?:import|export)[^;\n]*?from\s+'([^']+)'/g;
  let m;
  while ((m = re.exec(src))) {
    const spec = m[1];
    if (!spec.startsWith('.')) continue; // node: 内置模块不计入分层
    const abs = resolve(dirname(join(root, modulePath)), spec);
    out.add(relative(root, abs).split(sep).join('/'));
  }
  return out;
}

export function check(root = ROOT) {
  const problems = [];
  const rows = parseTable(join(root, 'ARCHITECTURE.md'));
  if (rows.length === 0) problems.push('ARCHITECTURE.md 里没有解析到任何分层表行');

  const declared = new Map(rows.map((r) => [r.module, r]));
  const actual = listModules(root);

  for (const mod of actual) {
    if (!declared.has(mod)) problems.push(`模块 ${mod} 存在但没有写进分层表`);
  }
  for (const r of rows) {
    if (!actual.includes(r.module)) problems.push(`分层表里的 ${r.module} 不存在`);
    if (!(r.layer in LAYER_ORDER)) problems.push(`${r.module} 的层号 ${r.layer} 不合法`);
  }

  let edgeCount = 0;
  let witnessEdges = 0;
  for (const r of rows) {
    if (!actual.includes(r.module)) continue;
    const myLayer = LAYER_ORDER[r.layer];
    const actualLayers = new Set();
    for (const dep of importsOf(root, r.module)) {
      const d = declared.get(dep);
      if (!d) {
        problems.push(`${r.module} import 了未登记的 ${dep}`);
        continue;
      }
      edgeCount += 1;
      actualLayers.add(d.layer);
      if (LAYER_ORDER[d.layer] > myLayer) {
        problems.push(`越层：${r.module}(${r.layer}) 依赖 ${dep}(${d.layer})`);
      }
    }
    // 声明与实际必须一致：少写等于隐藏依赖，多写等于虚报分层
    const declaredSet = new Set(r.deps);
    for (const l of actualLayers) {
      if (!declaredSet.has(l)) problems.push(`${r.module} 实际依赖 ${l}，但分层表没写`);
    }
    for (const l of declaredSet) {
      if (!actualLayers.has(l)) problems.push(`${r.module} 分层表写了依赖 ${l}，但代码里没有`);
    }
    if (actualLayers.size > 0) witnessEdges += 1;
  }

  return { problems, modules: actual.length, rows: rows.length, edgeCount, witnessEdges };
}

function selfTest() {
  // 受控实验：在一份临时副本里把 bigrat 的层号从 L0 改成 L4，
  // 它被 measure(L3) 引用，必须立刻越层。红不了就说明门禁没在跑。
  const dir = mkdtempSync(join(tmpdir(), 'grainproof-sync-'));
  try {
    cpSync(join(ROOT, 'src'), join(dir, 'src'), { recursive: true });
    cpSync(join(ROOT, 'ARCHITECTURE.md'), join(dir, 'ARCHITECTURE.md'));
    const before = check(dir);
    if (before.problems.length !== 0) {
      return { ok: false, message: `副本基线就不干净，受控实验无意义：${before.problems[0]}` };
    }
    const archPath = join(dir, 'ARCHITECTURE.md');
    const text = readFileSync(archPath, 'utf8');
    writeFileSync(archPath, text.replace('| `src/bigrat.mjs` | L0 |', '| `src/bigrat.mjs` | L4 |'), 'utf8');
    const after = check(dir);
    if (after.problems.length === 0) {
      return { ok: false, message: '把 bigrat 挪到 L4 之后门禁仍然全绿 —— 这道门禁是摆设' };
    }
    const crossLayer = after.problems.find((p) => p.includes('越层'));
    if (!crossLayer) return { ok: false, message: `门禁红了，但不是因为越层：${after.problems[0]}` };

    // 第二个实验：删掉一行声明，必须报「存在但没有写进分层表」
    const text2 = text.replace(/^\|\s*`src\/rng\.mjs`.*$/m, '');
    writeFileSync(archPath, text2, 'utf8');
    const after2 = check(dir);
    if (!after2.problems.some((p) => p.includes('src/rng.mjs'))) {
      return { ok: false, message: '删掉 rng 的声明后门禁没有报错 —— 覆盖不全' };
    }
    return { ok: true, message: `受控实验通过：越层与漏登记都会红（${crossLayer.slice(0, 40)}…）` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && process.argv[1].endsWith('sync.mjs')) {
  const r = check();
  if (r.problems.length === 0) {
    console.log(`依赖分层 ${r.modules} 模块 / ${r.edgeCount} 条依赖 / ${r.witnessEdges} 个有依赖的模块，问题 0`);
    const t = selfTest();
    console.log(t.message);
    if (!t.ok) process.exit(1);
    console.log('退出码 0');
  } else {
    for (const p of r.problems) console.log(`问题 ${p}`);
    console.log(`问题 ${r.problems.length} 条`);
    console.log('退出码 1');
    process.exit(1);
  }
}
