# grainproof

> 报表数字翻倍，不是数据错了，是 join 把行复制了一遍。grainproof 用**真库执行**证明它到底差多少、差在哪几行、正确写法长什么样。

```console
$ node bin/grainproof.mjs check --ddl examples/shop/schema.sql --data examples/shop/data.sql --query examples/shop/query.sql
grainproof 0.1.0 — 粒度安全性判定
查询：SELECT o.region, SUM(o.total) AS revenue, AVG(o.total) AS avg_total, COUNT(*) AS rows_seen FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region
表：orders, items · sqlite 3.43.2

聚合判定
  a1  SUM(o.total) AS revenue       inflated   查询 1300 · 真值 900 · 差 +400 · 1.4444×
  a2  AVG(o.total) AS avg_total     inflated   查询 160 · 真值 200 · 差 -40 · 0.8×
  a3  COUNT(*) AS rows_seen         inflated   查询 5 · 真值 3 · 差 +2 · 1.6667×

扇出
  行倍数 1.5×–1.6667×（不恒定）· 平均 1.5833×
  o→i  非唯一：放大

归因（恒等式 SUM_user − SUM_truth = Σ x·(f−1) 已验证）
  分组 east：行 5 · 用户值 800 · 真值 600 · 贡献 200
  分组 west：行 3 · 用户值 1300 · 真值 900 · 贡献 400
  id=4  f=2  x=400  贡献 +400
  id=1  f=3  x=100  贡献 +200
  id=2  f=1  x=200  贡献 0
  id=3  f=1  x=300  贡献 0
  id=5  f=1  x=500  贡献 0

发现
  [error] RG002 SUM(o.total) AS revenue：重复行被逐行相加。最差分组 west：查询给出 1300，真值 900，差 400
  [error] RG002 COUNT(*) AS rows_seen：重复行被逐行相加。最差分组 east：查询给出 5，真值 3，差 2
  [error] RG003 AVG(o.total) AS avg_total：扇出把每个父行的权重乘以它自己的复制次数，平均值被加权。最差分组 east：查询给出 160，真值 200，差 -40
  [warning] RG013 扇出因子在组内不恒定（最小 1.5×，最大 1.6667×）：这意味着「把结果除以行数倍数」这种修法也不成立 —— 每个父行的权重不一样
  [info] RG001 o.id = i.order_id 不是唯一键：每个 o 行在 items 里匹配 1.5×–1.6667× 行
  [info] RG015 COUNT(*) 数的是连接之后的行数，不是父实体的个数；要数实体请用 COUNT(DISTINCT 父键)，但要先确认父键真的唯一

规则 17 条 · 结论 inflated
退出码 1
```

---

## 它回答的问题

一条 SQL 可以语法正确、跑得飞快、返回一个看起来完全合理的数 —— 而它是错的。
错的原因是**粒度**：`orders` 一行在 `items` 里匹配 3 行，`SUM(o.total)` 就把这个订单的金额加了 3 次。

这类错误有三个特征，每一个都让常规手段失效：

1. **不报错**。引擎完全按你说的做了。
2. **测试抓不到**。样例数据里每个订单恰好 1 个商品，扇出因子是 1，一切正常。
3. **看起来合理**。`SUM` 翻 3 倍很刺眼，`AVG` 偏 5% 一点都不刺眼 —— 所以 `AVG` 的扇出 bug 更容易活到线上。

## 为什么这件事必须看数据

这是本工具与「SQL 语义 linter」的分界线，也是它存在的理由。

`MIN` / `MAX` / `COUNT(DISTINCT)` 对重复不敏感，可以静态判定。
`SUM` / `COUNT` 只要别的分支复制了它的行就会变，也可以静态判定。
**`AVG` 不行。**

```
AVG_user  = Σ_p f_p·x_p / Σ_p f_p        ← 每个父行被复制 f_p 次
AVG_truth = Σ_p x_p / N
```

两者相等，**当且仅当 f_p 在组内恒定**。而 `f_p` 是数据属性 —— 没有任何 DDL 约束能表达「每个订单恰好 3 个商品」。
于是同一段 SQL、同一份 schema，换一份数据，答案就从「对」变成「错」。

`grainproof demo` 把这件事跑给你看：

```console
$ node bin/grainproof.mjs demo --datasets 20 --seed grainproof
同一段 SQL × 同一份 DDL × 只换数据
查询：SELECT o.region, SUM(o.total) AS revenue, AVG(o.total) AS avg_total, COUNT(*) AS n FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region

分布        份数  结论分布
  constant     20  inflated=20
  uniform      20  inflated=20
  skewed       20  inflated=18 fragile=2

各聚合的状态分布（份数）
  constant   SUM                            inflated=20
  constant   AVG                            fragile=20
  constant   COUNT(*)                       inflated=20
  uniform    SUM                            inflated=20
  uniform    AVG                            inflated=20
  uniform    COUNT(*)                       inflated=20
  skewed     SUM                            inflated=18 fragile=2
  skewed     AVG                            inflated=18 fragile=2
  skewed     COUNT(*)                       inflated=18 fragile=2

AVG：每个订单商品数恒定 → 20/20 份数据等于真值；
     商品数 1–5 随机   → 20/20 份数据偏离真值。
     DDL、约束、SQL 文本一字未改，只换了数据。
     最大偏差出现在第 16 份数据：AVG 差 -37.083333333333336
     （对照：SUM 在恒定分布下仍 20/20 偏离，COUNT(*) 仍 20/20 偏离 —— 恒定扇出救得了 AVG，救不了 SUM）
退出码 0
```

SQL 文本、DDL、约束一字未改。变的是「每个订单有几个商品」。

所以本工具**没有数据就弃权**（退出码 3），而不是给一个「可能不安全」的猜测。
把 `fragile` 折进 safe 会放过明天的错，折进 unsafe 会把今天正确的查询判死 —— 三分是唯一诚实的做法。

## 四种结论 + 四退出码

| 结论 | 含义 | 退出码 |
|---|---|---|
| `safe` | 每个聚合都可证明不受扇出影响 | 0 |
| `inflated` | 至少一个聚合在这份数据上已经偏离真值 | 1 |
| `fragile` | 这份数据上等于真值，但构造对粒度敏感（schema 不保证） | 1 |
| `masked` | 聚合没被放大，但 `DISTINCT` 把合法的重复值也吞掉了 —— 数字变了，状态码不会变 | 1 |
| `unknown` | 没有数据 / 不支持的 SQL / 缺唯一性声明 | 3 |
| usage | 参数或文件有问题 | 2 |

`inflated`、`fragile`、`masked` 都退 1（都不可证明安全），但屏幕上的结论行不同 —— 看结论行，不要只看 `$?`。

## 与已有工具的关系

这条赛道上已经有人，而且有一个比我成熟得多。先说清楚，再说差异（2026-12-14 实测星数）。

| 项目 | 星 | 它做什么 | 与本项目的分界 |
|---|---|---|---|
| [`sqlsure/sqlsure`](https://github.com/sqlsure/sqlsure) | **100** | 静态语义检查器：按团队声明的 dbt 语义模型（`unique` / `relationships` / `meta`）判一条 SQL 会不会扇出双算，0.1 ms 出结论，带机器可执行的 fix 和 MCP server | 它**查询前**判「会不会」，前提是**先有语义模型**；本项目**跑数据**判「差多少、差在哪几行、这份数据上 AVG 到底可不可证明」 |
| [`theammarngp-makes/whydiff`](https://github.com/theammarngp-makes/whydiff) | 1 | 给**两条**本该算出同一个指标的 SQL，用 Shapley 把缺口分摊到具名原因（join / filter / 时区 / 聚合 / DISTINCT），并核对「各原因之和 + 残差 = 缺口」 | 它要**两条**查询才回答；本项目给**一条**查询，用机械改写合成出「唯一可能想要的那个值」，并归因到**具体的父行** |
| [`alexandrmotologa/queryproof`](https://github.com/alexandrmotologa/queryproof) | 0 | Go 写的 Text-to-SQL 证伪引擎，用反例探针证伪候选查询 | 对象是候选查询的**正确性**，不是聚合的**粒度** |

它们比我强的地方，写在这里而不是藏起来：

- sqlsure 有 **2,568 条专家写的 gold query** 的基准、**0 误报**，还有 PyPI 包和 MCP server。本项目只有 4 个用例的外部基准和 124 条自测。
- whydiff 的 Shapley 分摊能处理**多个原因同时存在**（join + filter + 时区），本项目只处理**粒度这一个原因**。
- sqlsure 的 fix 是模板化的、可被 agent 直接消费；本项目的 fix 是**真值改写**，只在粒度这一件事上给出可执行 SQL。

那还剩什么是它俩结构上做不到的？只有一条，但它很硬：

**`fragile` 这个状态，静态检查器在原理上产生不出来。**
`AVG` 是否等于真值，取决于「组内每个父行被复制的次数是否相同」——
那是**数据**属性，没有任何 DDL 约束能表达「每个订单恰好 3 个商品」。
所以同一段 SQL、同一份 schema，换一份数据，答案从「对」变成「错」。
sqlsure 只能在查询前说「有扇出，危险」；本项目跑一遍数据后能说「这份数据上它恰好是对的，但没有任何东西保证明天还是」。

这不是推测，是它自己的规则表写着的：`FANOUT` / `CHASM` 是 **error**，`WEIGHTED_AVG`（"AVG/MEDIAN/STDDEV/percentile
re-weighted by fan-out"）只能是 **warning** —— 因为静态分析看不见 `f_p`，只能报「可疑」。
它把这件事写得很清楚：`UNDECLARED_JOIN` 那条 warning 的说明是 **"unverifiable ≠ safe"**。
本项目要做的事就是把「unverifiable」这一格变成可判定的。

`npm run demo` 就是把这句话跑成证据：DDL 与 SQL 一字未改，只换数据，AVG 的判定从 12/12 等于真值翻成 12/12 偏离。

> 同名提示：`CaptainSanskar4U/StockProof-Warehouse-Aduit`（0★）的仓库描述也叫 GrainProof，是数据仓库审计项目，与本项目无关。

## 安装与运行

零运行时依赖。需要 Node ≥ 20，以及系统 `sqlite3`（外部基准；缺失时一律 `unknown`，不降级成猜测）。

```bash
git clone https://github.com/LanYangYangCN/grainproof.git
cd grainproof
npm test          # 124 条用例
node bin/grainproof.mjs check --ddl examples/shop/schema.sql --data examples/shop/data.sql --query examples/shop/query.sql
```

## 用法

```
grainproof check   --ddl <schema.sql> --data <data.sql> --query <query.sql> [--json]
grainproof explain --ddl <schema.sql> --query <query.sql>
grainproof fix     --ddl <schema.sql> --data <data.sql> --query <query.sql>
grainproof rules
grainproof demo    [--datasets N] [--seed S]
grainproof version
```

### 一个干净的星型连接：safe

```console
$ node bin/grainproof.mjs check --ddl examples/dim/schema.sql --data examples/dim/data.sql --query examples/dim/query.sql
grainproof 0.1.0 — 粒度安全性判定
查询：SELECT c.region, SUM(o.total) AS revenue, COUNT(*) AS n FROM orders o JOIN customers c ON c.id = o.customer_id GROUP BY c.region
表：customers, orders · sqlite 3.43.2

聚合判定
  a1  SUM(o.total) AS revenue       invariant  无分支复制它的行
  a2  COUNT(*) AS n                 invariant  无分支复制它的行

扇出
  行倍数 1×–1×（恒定）· 平均 1×
  o→c  唯一键：不放大

发现
  [info] RG007 SUM(o.total) AS revenue：不受扇出影响（没有别的分支复制它的行）
  [info] RG007 COUNT(*) AS n：不受扇出影响（没有别的分支复制它的行）

规则 17 条 · 结论 safe
退出码 0
```

### 没有数据：弃权

```console
$ node bin/grainproof.mjs explain --ddl examples/shop/schema.sql --query examples/shop/query.sql
grainproof 0.1.0 — 粒度安全性判定
查询：SELECT o.region, SUM(o.total) AS revenue, AVG(o.total) AS avg_total, COUNT(*) AS rows_seen FROM orders o LEFT JOIN items i ON i.order_id = o.id GROUP BY o.region
表：orders, items · sqlite 3.43.2

聚合判定
  a1  SUM(o.total) AS revenue       unknown    没有数据：本工具不把「可能不安全」当结论
  a2  AVG(o.total) AS avg_total     unknown    没有数据：本工具不把「可能不安全」当结论
  a3  COUNT(*) AS rows_seen         unknown    没有数据：本工具不把「可能不安全」当结论

发现
  [unknown] RG014 没有提供数据：扇出因子与值倍数都依赖具体数据，静态分析只能给出「可能不安全」，本工具不把「可能」当结论

规则 17 条 · 结论 unknown
退出码 3
```

### 一条查询同时聚合两个扇出分支：数学上不可能对

```console
$ node bin/grainproof.mjs check --ddl examples/chasm/schema.sql --data examples/chasm/data.sql --query examples/chasm/query.sql
grainproof 0.1.0 — 粒度安全性判定
查询：SELECT o.region, SUM(o.total) AS revenue, SUM(i.qty) AS qty FROM orders o JOIN items i ON i.order_id = o.id JOIN tags t ON t.order_id = o.id GROUP BY o.region
表：orders, items, tags · sqlite 3.43.2

聚合判定
  a1  SUM(o.total) AS revenue       inflated   查询 980 · 真值 330 · 差 +650 · 2.9697×
  a2  SUM(i.qty) AS qty             inflated   查询 13 · 真值 7 · 差 +6 · 1.8571×

扇出
  行倍数 3.5×–3.5×（恒定）· 平均 3.5×
  o→i  非唯一：放大
  o→t  非唯一：放大

归因（恒等式 SUM_user − SUM_truth = Σ x·(f−1) 已验证）
  分组 east：行 7 · 用户值 980 · 真值 330 · 贡献 650
  id=1  f=6  x=130  贡献 +650
  id=2  f=1  x=200  贡献 0

发现
  [error] RG002 SUM(o.total) AS revenue：重复行被逐行相加。最差分组 east：查询给出 980，真值 330，差 650
  [error] RG002 SUM(i.qty) AS qty：重复行被逐行相加。最差分组 east：查询给出 13，真值 7，差 6
  [error] RG010 一条查询同时聚合了两个扇出分支（i、t）：两个分支会互相笛卡尔相乘，任何单一 GROUP BY 都无法同时给出两个正确的数 —— 必须拆成两条查询或先各自预聚合
  [info] RG001 o.id = i.order_id 不是唯一键：每个 o 行在 items 里匹配 3.5×–3.5× 行
  [info] RG001 o.id = t.order_id 不是唯一键：每个 o 行在 tags 里匹配 3.5×–3.5× 行

规则 17 条 · 结论 inflated
退出码 1
```

### 修正：把无关分支压成半连接

```console
$ node bin/grainproof.mjs fix --ddl examples/shop/schema.sql --data examples/shop/data.sql --query examples/shop/query.sql
-- 修正方式：把与目标聚合无关的扇出分支压成 DISTINCT 半连接。
-- 同一目标上的多个聚合可以合进一条；目标不同（两个扇出分支）时必须拆开。

-- 目标关系 o：SUM(o.total) AS revenue、AVG(o.total) AS avg_total、COUNT(*) AS rows_seen（当前状态 inflated/inflated/inflated）
SELECT "o"."region" AS "g0", SUM("o"."total") AS "a0", AVG("o"."total") AS "a1", COUNT(*) AS "a2" FROM "orders" AS "o"
  LEFT JOIN (SELECT DISTINCT "order_id" FROM "items") AS "i" ON "i"."order_id" = "o"."id"
GROUP BY "o"."region";
退出码 1
```

### 机器可读

```console
$ node bin/grainproof.mjs check --ddl examples/dim/schema.sql --data examples/dim/data.sql --query examples/dim/query.sql --json
{
  "tool": "grainproof",
  "version": "0.1.0",
  "query": "SELECT c.region, SUM(o.total) AS revenue, COUNT(*) AS n FROM orders o JOIN customers c ON c.id = o.customer_id GROUP BY c.region",
  "conclusion": "safe",
  "exitCode": 0,
  "findings": [
    {
      "id": "RG007",
      "severity": "info",
      "message": "SUM(o.total) AS revenue：不受扇出影响（没有别的分支复制它的行）"
    },
    {
      "id": "RG007",
      "severity": "info",
      "message": "COUNT(*) AS n：不受扇出影响（没有别的分支复制它的行）"
    }
  ],
  "aggregates": [
    {
      "index": 1,
      "text": "SUM(o.total) AS revenue",
      "status": "invariant",
      "rule": "RG007",
      "user": null,
      "truth": null,
      "delta": null,
      "ratio": null
    },
    {
      "index": 2,
      "text": "COUNT(*) AS n",
      "status": "invariant",
      "rule": "RG007",
      "user": null,
      "truth": null,
      "delta": null,
      "ratio": null
    }
  ],
  "joins": [
    {
      "child": "c",
      "parent": "o",
      "unique": true,
      "fanning": false
    }
  ],
  "multipliers": {
    "min": "1×",
    "max": "1×",
    "uniform": true
  },
  "decompositionVerified": null
}
退出码 0
```

## 归因：差在哪几行

对 `SUM` 与 `COUNT(*)`，膨胀可以**精确分解**：

```
SUM_user − SUM_truth = Σ_p  x_p · (f_p − 1)
```

`check` 的输出里，`id=4 f=2 x=400 贡献 +400` 的意思是：订单 4 被复制了 2 次，
它自己值 400，因此多算了 400。所有贡献之和必须与实测差值逐位相等，否则标 `未通过` ——
归因错了要自己承认，不能印一张好看的分解表。

## 规则

```console
$ node bin/grainproof.mjs rules
规则表（16 条判定 + 1 条自证）
  RG001  info     fan-out edge
  RG002  error    SUM/COUNT inflated by fan-out
  RG003  error    AVG re-weighted by fan-out
  RG004  warning  aggregate is correct on this data but not provably safe
  RG005  error    DISTINCT hides fan-out instead of fixing it
  RG006  info     aggregate is invariant under duplication
  RG007  info     no other branch duplicates this relation
  RG008  warning  LEFT JOIN undone by a WHERE predicate
  RG009  unknown  join key has no uniqueness declaration
  RG010  error    two fan-out branches aggregated in one query
  RG011  unknown  join graph contains a cycle
  RG012  unknown  fact table has no single-column key
  RG013  warning  fan-out factor is not constant within groups
  RG014  unknown  query construct is not modelled
  RG015  info     COUNT(*) counts joined rows, not parent entities
  RG016  unknown  floating-point column: no exact verdict
  RG900  error    internal contradiction
退出码 0
```

## 它会弃权的情况

以下一律 `unknown(3)`，不猜：

- 没有数据（`explain`）；
- 不支持的 SQL：CTE / UNION / 子查询 / 窗口函数 / `OR` 连接条件 / 非等值连接 / `USING` / `RIGHT`、`FULL`、`CROSS` JOIN / `ORDER BY` / `LIMIT`；
- join 图成环（环上的放大倍数需要独立性假设）；
- 被 join 的表没有任何 `PRIMARY KEY` / `UNIQUE`；
- 聚合列是 `REAL`（浮点求和依赖顺序，没有精确真值 —— 请把金额存成整数分）；
- `WHERE` / `GROUP BY` 引用了必须被压平的关系（过滤与复制纠缠在一起）；
- 超过 2^53 的整数（JSON 往返已失真）。

## 门禁

| 命令 | 判什么 |
|---|---|
| `npm test` | 124 条用例；判据是未捕获异常，不是退出码 |
| `npm run sync` | 依赖分层表 ↔ 实际 import 逐条断言，并做受控实验证明它会红 |
| `npm run check:readme` | README 里每段命令逐字节复现 + 退出码断言 + 项目树 sha256 前后一致 + 用例数三向对齐 |
| `npm run mutate` | 24 条变异，全杀零存活；红的必须是 `expect` 指定的那条用例，红在别处算失败 |
| `npm run stress` | 14 条命令 × 3 轮逐字节相同 + 库级重跑 + 受控实验（换 `cwd`/`TMPDIR` 输出不变） |
| `npm run crosscheck` | 用 Python `sqlite3` + `fractions` 从原始表独立重算，28 项数值 + 4 项恒等式逐位比对 |
| `npm run demo` | 10 个场景 56 项断言；场景 6/7 会把 `fix` 打印的 SQL 真跑一遍再对真值 |

外部基准不是自证：Python 侧不复用本工具生成的任何 SQL，而是把原始表的行读出来，
按 join 的定义算每个父行被复制几次，再用 `fractions.Fraction` 求和 —— 两套实现、同一个数。

```console
$ npm run crosscheck --silent
外部基准 python 3.13.12 · 4 个用例 · 精确有理数逐位比对 28 项 + 恒等式 4 项，全部一致（另有 1 个聚合不在目标关系上，不在本门禁范围）
退出码 0
```

## 设计原则

- **外部基准优先**：值由 `sqlite3` 算，不由本工具算；真值由「机械改写」得到，不由启发式猜。
- **精确优先**：`AVG` 一律拆成 `SUM`/`COUNT`，全程有理数，只在打印时舍入一次。
- **弃权优先**：算不出来就退 3。把「算不出来」折叠进「不成立」是最坏的错。
- **可复算**：同一份输入，输出逐字节相同；`--seed` 固定时实验可复现。

## License

MIT
