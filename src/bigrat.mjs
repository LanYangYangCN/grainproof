// L0 — 精确有理数。所有「差多少倍」的结论都从这里出来，不允许出现浮点。
//
// 设计约束（来自家族铁律）：
//  - 一次正确舍入：只在 toNumber/toFixed 的最后一刻舍入，中间不许 Number(BigInt)。
//  - 归一化：分母恒正，分子分母互质，0 表示成 0/1。
//  - 相等是精确相等，不是「差小于 eps」。

function gcd(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

export function rat(n, d = 1n) {
  if (typeof n === 'number') n = BigInt(Math.trunc(n));
  if (typeof d === 'number') d = BigInt(Math.trunc(d));
  if (d === 0n) throw new RangeError('rational denominator is zero');
  let sign = 1n;
  if (d < 0n) {
    d = -d;
    sign = -1n;
  }
  const g = gcd(n, d) || 1n;
  return { n: (sign * n) / g, d: d / g };
}

export const ZERO = rat(0n, 1n);
export const ONE = rat(1n, 1n);

export function add(a, b) {
  return rat(a.n * b.d + b.n * a.d, a.d * b.d);
}

export function sub(a, b) {
  return rat(a.n * b.d - b.n * a.d, a.d * b.d);
}

export function mul(a, b) {
  return rat(a.n * b.n, a.d * b.d);
}

export function div(a, b) {
  if (b.n === 0n) throw new RangeError('division by zero rational');
  return rat(a.n * b.d, a.d * b.n);
}

export function cmp(a, b) {
  const l = a.n * b.d;
  const r = b.n * a.d;
  return l < r ? -1 : l > r ? 1 : 0;
}

export function eq(a, b) {
  return a.n === b.n && a.d === b.d;
}

export function isZero(a) {
  return a.n === 0n;
}

export function abs(a) {
  return a.n < 0n ? rat(-a.n, a.d) : a;
}

// 唯一一次舍入点：分子/分母各自转 double 后相除。用于把精确值印到屏幕上。
export function toNumber(a) {
  return Number(a.n) / Number(a.d);
}

// 定点字符串，round-half-away-from-zero，位数由调用方定。
export function toFixed(a, digits) {
  const scale = 10n ** BigInt(digits);
  const scaled = (a.n * scale * 2n + (a.n < 0n ? -a.d : a.d)) / (a.d * 2n);
  const neg = scaled < 0n;
  const s = (neg ? -scaled : scaled).toString().padStart(digits + 1, '0');
  const head = s.slice(0, s.length - digits);
  const tail = digits > 0 ? '.' + s.slice(s.length - digits) : '';
  return (neg ? '-' : '') + head + tail;
}

export function fromNumber(x) {
  if (!Number.isFinite(x)) throw new RangeError('non-finite number');
  if (Number.isInteger(x)) return rat(BigInt(x), 1n);
  // 只用于把 sqlite 的整数值还原；非整数一律走 toString 路径
  const s = String(x);
  if (s.includes('e') || s.includes('E')) throw new RangeError('exponent form unsupported');
  const [ip, fp = ''] = s.split('.');
  const sign = ip.startsWith('-') ? -1n : 1n;
  const digits = ip.replace('-', '') + fp;
  return rat(sign * BigInt(digits), 10n ** BigInt(fp.length));
}

export function toString(a) {
  return a.d === 1n ? String(a.n) : `${a.n}/${a.d}`;
}

// 有理数的十进制展开是否为有限小数（分母只含 2、5 因子）
export function isTerminating(a) {
  let d = a.d;
  while (d % 2n === 0n) d /= 2n;
  while (d % 5n === 0n) d /= 5n;
  return d === 1n;
}
