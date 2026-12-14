// OUT — 唯一对外入口。所有导出的符号都必须被 test 或 scripts 真正用过，
// 否则就是死代码（见 scripts/sync.mjs 的导出一致性检查）。

export { rat, add, sub, mul, div, cmp, eq, abs, toNumber, toFixed, fromNumber, toString as ratToString } from './bigrat.mjs';
export { makeRng, seedFromString } from './rng.mjs';
export { tokenize, splitTopLevel, Unsupported, describeTokens } from './sql/tokenize.mjs';
export { splitClauses } from './sql/clauses.mjs';
export { parseDdl, isIntegerType } from './ddl.mjs';
export { buildSchema } from './schema.mjs';
export { parseQuery } from './query.mjs';
export { buildJoinGraph } from './graph.mjs';
export { rowMultipliers, describeMultiplier } from './fanout.mjs';
export { measureColumns, measureBoth } from './measure.mjs';
export { analyzeAggregate, analyzeAll, classify } from './aggregate.mjs';
export { openDb, runJson, runScalar, sqliteAvailable, sqliteVersion, ExecError } from './execute.mjs';
export { buildTruthSql, buildOriginalRowCountSql, buildTruthRowCountSql, renderAgg } from './truth.mjs';
export { decompose, topContributors } from './witness.mjs';
export { RULES } from './rules.mjs';
export { renderReport, renderJson, renderRules } from './report.mjs';
export { analyze, staticOnly } from './engine.mjs';
export { sweepExperiment, generateDataset, renderSweep, SWEEP_DDL, SWEEP_SQL, PROFILES } from './sweep.mjs';
export { run, parseArgs, VERSION, USAGE, UsageError } from './cli.mjs';
