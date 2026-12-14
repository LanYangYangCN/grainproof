# 架构

grainproof 只有一个问题：**这条 SQL 的聚合值，会不会被 join 扇出改变？**

它不靠规则表猜，靠三件事把答案坐实：

1. **机械改写** —— 把「与目标聚合无关的扇出分支」压成 `DISTINCT` 半连接，得到唯一可能想要的另一个值；
2. **真库执行** —— 原查询与改写查询都在本机 `sqlite3` 里跑，值不是本工具算的；
3. **精确归因** —— 差值分解成 `Σ x·(f−1)`，逐行给出「差在哪几行」，并核对恒等式。

---

## 分层

依赖方向只能向下。`scripts/sync.mjs` 解析下面这张表，再解析每个文件的 `import`，
逐条断言方向；任何一条越层都会让 `npm run sync` 退出 1。

| 模块 | 层 | 依赖 | 职责 |
|---|---|---|---|
| `src/bigrat.mjs` | L0 | — | 精确有理数；唯一舍入点在 `toNumber` / `toFixed` |
| `src/rng.mjs` | L0 | — | splitmix64，保证实验可复现 |
| `src/sql/tokenize.mjs` | L1 | — | 词法；认不出的字符一律 `Unsupported` |
| `src/sql/clauses.mjs` | L1 | L1 | 顶层子句切分（括号/引号感知） |
| `src/ddl.mjs` | L1 | L1 | `CREATE TABLE` 子集；产出列、唯一键、外键 |
| `src/schema.mjs` | L2 | L1 | 唯一性判定器（扇出判定的全部地基） |
| `src/query.mjs` | L2 | L1 | `SELECT` 子集；认不出的一律弃权 |
| `src/graph.mjs` | L2 | L1 | join 树；判定每条边「会不会放大」 |
| `src/execute.mjs` | L3 | — | `sqlite3` 外部执行器 |
| `src/truth.mjs` | L3 | L1 | 真值改写（半连接压平） |
| `src/fanout.mjs` | L3 | L0, L3 | 行倍数（按组） |
| `src/measure.mjs` | L3 | L0, L3 | 每个聚合两侧各测一次，测成精确有理数 |
| `src/aggregate.mjs` | L3 | L0, L1, L3 | 敏感度三分：invariant / fragile / inflated |
| `src/witness.mjs` | L4 | L0, L3 | 恒等式归因，逐行给出贡献 |
| `src/rules.mjs` | L4 | L0, L3 | 规则发射点，每条有 ruleId |
| `src/report.mjs` | L4 | L0, L3, L4 | 渲染；最后一行由 CLI 追加 |
| `src/engine.mjs` | L4 | L1, L2, L3, L4 | 编排；把 `Unsupported` 折叠成 unknown(3) |
| `src/sweep.mjs` | L4 | L0, L4 | 「同一段 SQL × 只换数据」实验 |
| `src/cli.mjs` | L4 | L1, L3, L4 | 子命令、标志校验、退出码 |
| `src/index.mjs` | OUT | L0, L1, L2, L3, L4 | 唯一对外入口 |

`L4` 内部允许互引（`engine` 调 `rules`、`report` 调 `rules`），但 `L3` 不得反向依赖 `L4`。

---

## 判定链

```
DDL ──► schema ──┐
                 ├─► graph ──► 哪些边会放大（靠唯一性，不靠数据）
SELECT ─► query ─┘
                 │
                 ├─► 对每个聚合：目标关系 = 聚合表达式引用哪张表
                 │      无关扇出分支 = foreignFanoutEdges(目标)
                 │
                 ├─► truth：把无关分支压成 DISTINCT 半连接
                 ├─► measure：原查询 / 真值查询 各跑一次，两侧都是精确有理数
                 │      AVG 一律拆成 SUM / COUNT，避免两次舍入
                 │
                 └─► 三分：invariant / fragile / inflated
                        │
                        └─► witness：inflated 时把差值分解到行，并核对恒等式
```

### 为什么三分而不是二分

「有没有扇出」是 schema 属性，静态可判。
「值会不会变」是**数据**属性：

- `MIN` / `MAX` / `COUNT(DISTINCT)` —— 对重复不敏感，恒安全；
- `SUM` / `COUNT` —— 只要有别的分支复制它的行就会变；
- `AVG` —— **只在组内扇出因子恒定时**才等于真值。这一点由数据决定，schema 无法表达。

于是 `AVG` 的判定必然分三档：`invariant`（可证明）、`fragile`（这份数据上恰好对）、`inflated`（已经错）。
把 `fragile` 折进任何一边都是说谎：折进 safe 会放过明天的错，折进 unsafe 会把今天正确的查询判死。

`npm run demo` 用同一段 SQL、同一份 DDL、只换数据，把这条分界线跑给你看。

### 第四种结论：masked（查询级，不是聚合级）

三分说的是**单个聚合**。还有一件事不在这根轴上：`SUM(DISTINCT x)`。

它对重复不敏感，所以三分给它 `invariant` —— 而这句话很容易被读成「这个数是对的」。
DISTINCT 挡住扇出的代价，是它同时吞掉了合法的重复值：订单 100 / 100 / 300 的总额是 500，
`SUM(DISTINCT total)` 给出 400，**而没有任何状态码会变**。

所以 `masked` 是查询级结论：聚合状态仍是 `invariant`，但结论行不许写 `safe`，退出码是 1，
`fix` 给出的改法是「去掉 DISTINCT + 压平无关分支」—— 那才是 500。

---

## 弃权原则

以下情况一律 `unknown(3)`，**不降级成 safe，也不降级成「大概不安全」**：

- 没有数据（`explain`）；
- 不支持的 SQL：CTE / UNION / 子查询 / 窗口函数 / `OR` 连接条件 / 非等值连接 / `USING` / `RIGHT`、`FULL`、`CROSS` JOIN；
- join 图成环（环上的放大倍数需要独立性假设）；
- 被 join 的表没有任何 `PRIMARY KEY` / `UNIQUE`；
- 聚合列是 `REAL`（浮点求和依赖顺序，没有精确真值）；
- `WHERE` / `GROUP BY` 引用了必须被压平的关系（过滤与复制纠缠在一起）。

## 一个恒等式

对 `SUM` 与 `COUNT(*)`，膨胀可以逐行归因：

```
SUM_user − SUM_truth = Σ_p  x_p · (f_p − 1)
```

`witness.mjs` 算完这串贡献后，会把它与实测差值逐位比对。
不相等就置 `verified=false` —— 归因错了要自己承认，不能印一个好看的分解表。
