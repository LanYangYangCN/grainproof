// L0 — 确定性伪随机源（splitmix64）。sweep 子命令用它生成 N 份数据；
// 同一个 seed 必须给出同一串数，否则「同一段 SQL × N 份数据」的实验不可复现。

const MASK = (1n << 64n) - 1n;

function mix(z) {
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
  return (z ^ (z >> 31n)) & MASK;
}

export function makeRng(seed) {
  let state = mix(BigInt(seed) & MASK);
  return {
    // [0, 2^64)
    next64() {
      state = (state + 0x9e3779b97f4a7c15n) & MASK;
      return mix(state);
    },
    // [0, n) 无偏（拒绝采样）
    nextInt(n) {
      if (!Number.isInteger(n) || n <= 0) throw new RangeError('nextInt(n) needs n > 0');
      const limit = BigInt(n);
      const bound = (MASK + 1n) / limit * limit;
      for (;;) {
        const v = this.next64();
        if (v < bound) return Number(v % limit);
      }
    },
    // [lo, hi] 闭区间
    between(lo, hi) {
      return lo + this.nextInt(hi - lo + 1);
    },
    pick(arr) {
      if (!Array.isArray(arr) || arr.length === 0) throw new RangeError('pick needs a non-empty array');
      return arr[this.nextInt(arr.length)];
    },
  };
}

export function seedFromString(s) {
  let h = 0xcbf29ce484222325n;
  for (const ch of String(s)) {
    h ^= BigInt(ch.codePointAt(0));
    h = (h * 0x100000001b3n) & MASK;
  }
  return h;
}
