/* 单元测试：power-reserve.js
 * 覆盖 power-reserve-estimator-prompt.md 第 9 节 14 条 + A1 状态机边界
 * 运行：node tests/power-reserve.test.js
 */
"use strict";

const PR = require("../src/power-reserve.js");
const DB = require("../data/watch-db.json");

const repo = PR.createRepository(DB);
let pass = 0, fail = 0;
const results = [];

function approx(name, actual, expected, tol, extra) {
  const ok = Math.abs(actual - expected) <= tol;
  record(name, ok, `期望 ${expected} ±${tol}，实际 ${typeof actual === "number" ? actual.toFixed(4) : actual}` + (extra ? `（${extra}）` : ""));
}
function eq(name, actual, expected) {
  const ok = actual === expected;
  record(name, ok, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}
function ok(name, cond, detail) { record(name, !!cond, detail || ""); }
function record(name, passed, detail) {
  if (passed) { pass++; results.push(`  ✓ ${name}`); }
  else { fail++; results.push(`  ✗ ${name} — ${detail}`); }
}
function throws(name, fn, code) {
  try { fn(); record(name, false, "未抛出异常"); }
  catch (e) { record(name, e.code === code, `抛出 ${e.code || e.message}，期望 ${code}`); }
}

const H = 3600000;

function profile(brand, model, extra) {
  return Object.assign({ brand, model }, extra || {});
}
function paramsOf(p, override) {
  return PR.resolveProfile(p, override || null, repo);
}

/* ---------- 1. 满链摘下 + 72h 续航 ---------- */
{
  const params = paramsOf(profile("Seiko", "6R55"));
  const st = PR.createRuntimeState({ soc: 1, variance: 0, wearState: "OFF_WRIST", lastUpdateAtMs: 0, lastAnchorAtMs: 0 });
  const s2 = PR.step(st, params, null, 0);
  const r = PR.estimate(s2, params, { nowMs: 0 });
  approx("1. 满链 72h 续航 → p50≈72", r.remaining.p50Hours, 72, 1);
  eq("1b. verdict = AMPLE", r.verdict, "AMPLE");
  eq("1c. 参数来源 DB_MODEL_EXACT", r.params.tFullHours.source, "DB_MODEL_EXACT");
}

/* ---------- 2. 摘下 36h → NOTICE ---------- */
{
  const params = paramsOf(profile("Seiko", "6R55"));
  const st = PR.createRuntimeState({ soc: 1, wearState: "OFF_WRIST", lastUpdateAtMs: 0, lastAnchorAtMs: 0 });
  const s2 = PR.step(st, params, null, 36 * H);
  const r = PR.estimate(s2, params, { nowMs: 36 * H });
  approx("2. 摘下 36h → p50≈36", r.remaining.p50Hours, 36, 0.5);
  eq("2b. verdict = NOTICE", r.verdict, "NOTICE");
}

/* ---------- 3. 摘下 70h → IMMINENT ---------- */
{
  const params = paramsOf(profile("Seiko", "6R55"));
  const st = PR.createRuntimeState({ soc: 1, wearState: "OFF_WRIST", lastUpdateAtMs: 0, lastAnchorAtMs: 0 });
  const s2 = PR.step(st, params, null, 70 * H);
  const r = PR.estimate(s2, params, { nowMs: 70 * H });
  ok("3. 摘下 70h → p50 < 6h", r.remaining.p50Hours < 6, `p50=${r.remaining.p50Hours.toFixed(2)}`);
  eq("3b. verdict = IMMINENT", r.verdict, "IMMINENT");
}

/* ---------- 4. 手动表佩戴 10h 不增长 ---------- */
{
  const params = paramsOf(profile("Shanghai", "7120"));
  eq("4a. 手动表 windingType", params.windingType, "MANUAL");
  const st = PR.createRuntimeState({ soc: 0.4, wearState: "ON_WRIST", lastUpdateAtMs: 0, accelRms: 1.2 });
  const s2 = PR.step(st, params, null, 10 * H);
  approx("4b. 手动表佩戴 10h → soc 不变", s2.soc, 0.4, 1e-9);
}

/* ---------- 5. 自动表充能：按「续航小时/佩戴小时」 ---------- */
{
  /* 80h 机芯（H-10） */
  const p80 = paramsOf(profile("Hamilton", "H-10"));

  /* 5a 久坐：1.5 续航小时/佩戴小时 → 8h 佩戴 = 12h 续航 = +0.15 SOC */
  const st = PR.createRuntimeState({ soc: 0.5, wearState: "ON_WRIST", lastUpdateAtMs: 0, accelRms: 0.2 });
  const s2 = PR.step(st, p80, null, 8 * H);
  approx("5a. 久坐 8h → +0.15 SOC", s2.soc - 0.5, 0.15, 1e-6);

  /* 5b 日常：2.5 续航小时/佩戴小时 → 10h 佩戴 = 25h 续航 */
  const st2 = PR.createRuntimeState({ soc: 0, wearState: "ON_WRIST", lastUpdateAtMs: 0, accelRms: 1.0 });
  const s3 = PR.step(st2, p80, null, 10 * H);
  approx("5b. 日常 10h → 25h 续航（soc 0.3125）", s3.soc, 0.3125, 1e-6);
  approx("5b-2. 折算续航小时落在 18–36h", s3.soc * 80, 25, 7);

  /* 5c 连续佩戴 32h → 满链（25h/10h ≈ 0.3125 SOC/h） */
  const s4 = PR.step(st2, p80, null, 32 * H);
  approx("5c. 日常佩戴 32h → 满链", s4.soc, 1, 1e-9);
  eq("5d. 满链后标记 overflow", s4.overflow, true);

  /* 5e 容量无关性：40h 机芯（4R36）戴 10h 也应得到 25h 续航，而不是同样的 SOC 比例 */
  const p40 = paramsOf(profile("Seiko", "4R36"));
  const s5 = PR.step(PR.createRuntimeState({ soc: 0, wearState: "ON_WRIST", lastUpdateAtMs: 0, accelRms: 1.0 }), p40, null, 10 * H);
  approx("5e. 41h 机芯戴 10h → 25h 续航", s5.soc * p40.tFullHours.value, 25, 1);
  ok("5f. 小容量表充得更快（SOC 更高）", s5.soc > s3.soc, `${s5.soc.toFixed(3)} > ${s3.soc.toFixed(3)}`);
}

/* ---------- 6. 满链锚定 ---------- */
{
  const params = paramsOf(profile("Seiko", "6R55"));
  const st = PR.createRuntimeState({ soc: 0.6, variance: 0.01, wearState: "OFF_WRIST", lastUpdateAtMs: 0 });
  const s2 = PR.step(st, params, { type: "FULL_WIND" }, 1 * H);
  ok("6a. 满链锚定 → soc ≥ 0.99", s2.soc >= 0.99, `soc=${s2.soc.toFixed(4)}`);
  ok("6b. 锚定后 var 显著下降", s2.variance < 0.01, `var=${s2.variance.toExponential(2)}`);
}

/* ---------- 7. 停走 ---------- */
{
  const params = paramsOf(profile("Seiko", "6R55"));
  const st = PR.createRuntimeState({ soc: 0.02, wearState: "OFF_WRIST", lastUpdateAtMs: 0 });
  const s2 = PR.step(st, params, null, 5 * H);
  eq("7a. 能量耗尽 → STOPPED", s2.wearState, "STOPPED");
  const r = PR.estimate(s2, params, { nowMs: 5 * H });
  eq("7b. verdict = STOPPED", r.verdict, "STOPPED");
}

/* ---------- 8. 时钟回拨 ---------- */
{
  const params = paramsOf(profile("Seiko", "6R55"));
  const st = PR.createRuntimeState({ soc: 0.6, wearState: "OFF_WRIST", lastUpdateAtMs: 10 * H });
  const s2 = PR.step(st, params, null, 9 * H);      // now < lastUpdate
  approx("8. dt<0 不改变 soc", s2.soc, 0.6, 1e-9);
}

/* ---------- 9. 型号归一化 ---------- */
{
  const a = paramsOf(profile("Seiko", "SPB453J1"));
  const b = paramsOf(profile("精工 SPB453", ""));
  const c = paramsOf(profile("seiko", "spb-453"));
  eq("9a. SPB453J1 → 72h", a.tFullHours.value, 72);
  eq("9b. 精工 SPB453 → 72h", b.tFullHours.value, 72);
  eq("9c. spb-453 → 72h", c.tFullHours.value, 72);
}

/* ---------- 10. 完全不匹配 ---------- */
{
  const p = paramsOf(profile("NoSuchBrand", "ZZZ999"));
  eq("10a. source = CATEGORY_DEFAULT", p.tFullHours.source, "CATEGORY_DEFAULT");
  eq("10b. 默认 40h（AUTO）", p.tFullHours.value, 40);
  eq("10c. weight = 0.5", p.tFullHours.weight, 0.5);
  ok("10d. 有 warnings 说明降级", p.warnings.length > 0, p.warnings.join(" / "));
}

/* ---------- 11. 手动覆盖 100h vs 数据库 72h ---------- */
{
  const p = paramsOf(profile("Seiko", "6R55"), { tFullHours: 100, locked: false });
  eq("11a. 采用手动值 100", p.tFullHours.value, 100);
  eq("11b. source = MANUAL", p.tFullHours.source, "MANUAL");
  ok("11c. 有冲突 warning", p.warnings.some(w => w.indexOf("偏差超过 30%") > -1), p.warnings.join(" / "));

  const locked = paramsOf(profile("Seiko", "6R55"), { tFullHours: 100, locked: true });
  eq("11d. 锁定时 source = MANUAL_LOCKED", locked.tFullHours.source, "MANUAL_LOCKED");
}

/* ---------- 12. 长时间无校准 / 高方差 → UNKNOWN ---------- */
{
  /* 12a 高方差（σ=0.14）+ 低权重 → confidence < 0.4 → UNKNOWN */
  const params = paramsOf(profile("NoSuchBrand", "ZZZ999"));   // weight 0.5
  const st = PR.createRuntimeState({ soc: 0.9, variance: 0.02, wearState: "OFF_WRIST", lastUpdateAtMs: 0, lastAnchorAtMs: 0 });
  const r = PR.estimate(st, params, { nowMs: 1 * H });
  ok("12a. 高方差 → 置信度 < 0.4", r.confidence < 0.4, `conf=${r.confidence.toFixed(3)}`);
  eq("12b. verdict = UNKNOWN", r.verdict, "UNKNOWN");

  /* 12c 长期无观测：var 增长 + 超 72 小时提示（用 120h 储备避免提前停走） */
  const p2 = paramsOf(profile("Oris", "400"));
  const st2 = PR.createRuntimeState({ soc: 1, variance: 0, wearState: "OFF_WRIST", lastUpdateAtMs: 0, lastAnchorAtMs: 0 });
  const s2 = PR.step(st2, p2, null, 80 * H);
  ok("12c. 80h 无观测 → variance 增长", s2.variance > 0.001, `var=${s2.variance.toExponential(2)}`);
  const r2 = PR.estimate(s2, p2, { nowMs: 80 * H });
  ok("12d. 出现「未校准」提示", r2.warnings.some(w => w.indexOf("没有校准") > -1), r2.warnings.join(" / "));

  /* 12e 停走优先于 UNKNOWN */
  const st3 = PR.createRuntimeState({ soc: 0, variance: 0.05, wearState: "STOPPED", lastUpdateAtMs: 0 });
  const r3 = PR.estimate(st3, params, { nowMs: 0 });
  eq("12e. STOPPED 优先于 UNKNOWN", r3.verdict, "STOPPED");
}

/* ---------- 13. 石英表 ---------- */
{
  throws("13. 石英表抛 FEATURE_DISABLED", () => {
    PR.estimateOnOffWrist({
      profile: profile("Seiko", "7N42"), repo,
      state: PR.createRuntimeState({}), nowMs: 0
    });
  }, "FEATURE_DISABLED");
}

/* ---------- 14. 输出契约字段 ---------- */
{
  const params = paramsOf(profile("Hamilton", "H-10"));
  const st = PR.createRuntimeState({ soc: 0.8, wearState: "OFF_WRIST", lastUpdateAtMs: 0, lastAnchorAtMs: 0, offWristAtMs: 0 });
  const r = PR.estimateOnOffWrist({
    profile: profile("Hamilton", "H-10"), repo, state: st, nowMs: 6 * H
  });
  const keys = ["state", "remaining", "confidence", "verdict", "text", "params", "overrides", "assumptions", "warnings"];
  ok("14a. 顶层字段齐全", keys.every(k => k in r), Object.keys(r).join(","));
  ok("14b. remaining 子字段", ["p50Hours", "p10Hours", "p90Hours", "p50StopAtMs"].every(k => k in r.remaining), Object.keys(r.remaining).join(","));
  ok("14c. params.tFullHours 子字段", ["value", "source", "matched", "weight"].every(k => k in r.params.tFullHours));
  ok("14d. p10 ≤ p50 ≤ p90", r.remaining.p10Hours <= r.remaining.p50Hours && r.remaining.p50Hours <= r.remaining.p90Hours,
     `${r.remaining.p10Hours.toFixed(1)}/${r.remaining.p50Hours.toFixed(1)}/${r.remaining.p90Hours.toFixed(1)}`);
  ok("14e. offWristAt 为 ISO 字符串", typeof r.offWristAt === "string" && r.offWristAt.indexOf("T") > 0, r.offWristAt);
  ok("14f. text 非空", typeof r.text === "string" && r.text.length > 4, r.text);
}

/* ---------- A1 状态机 ---------- */
{
  let t = PR.createWearTracker();
  // 戴上（显式）
  t = PR.updateWearState(t, { contact: true, ticking: true }, 0, { explicit: true });
  eq("A1-1. 显式戴上 → ON_WRIST", t.state, "ON_WRIST");

  // 无接触 4 分钟：仍算在腕上（迟滞未到）
  t = PR.updateWearState(t, { contact: false, accelRms: 0.1, ticking: true }, 1 * 60000);
  t = PR.updateWearState(t, { contact: false, accelRms: 0.1, ticking: true }, 4 * 60000);
  eq("A1-2. 4 分钟未摘下", t.state, "ON_WRIST");

  // 第 6 分钟 → 摘下
  t = PR.updateWearState(t, { contact: false, accelRms: 0.1, ticking: true }, 6 * 60000);
  eq("A1-3. 5 分钟后 → OFF_WRIST", t.state, "OFF_WRIST");
  ok("A1-4. 记录 offWristAtMs", t.offWristAtMs != null, String(t.offWristAtMs));

  // 停走：连续 40 秒无走时信号
  t = PR.updateWearState(t, { contact: false, ticking: false }, 10 * 60000);
  t = PR.updateWearState(t, { contact: false, ticking: false }, 10 * 60000 + 40000);
  eq("A1-5. 走时消失 → STOPPED", t.state, "STOPPED");

  // 恢复走时 → ON_WRIST
  t = PR.updateWearState(t, { contact: true, ticking: true }, 20 * 60000);
  eq("A1-6. 走时恢复 → ON_WRIST", t.state, "ON_WRIST");
}

/* ---------- kappa 尾段修正 ---------- */
{
  approx("K-1. soc=0.15 → kappa 0.92", PR.kappaOf(0.15, null), 0.92, 1e-9);
  approx("K-2. soc=0.05 → kappa 0.80", PR.kappaOf(0.05, null), 0.80, 1e-9);
  approx("K-3. soc=0.9 → kappa 1.00", PR.kappaOf(0.9, null), 1.00, 1e-9);
}

/* ---------- 尾段精度提示 ---------- */
{
  const params = paramsOf(profile("Hamilton", "H-10"));
  const st = PR.createRuntimeState({ soc: 0.07, wearState: "OFF_WRIST", lastUpdateAtMs: 0 });
  const r = PR.estimate(st, params, { nowMs: 0 });
  ok("T-1. 剩余 ≤8h → precision=degraded", r.precision === "degraded", `p50=${r.remaining.p50Hours.toFixed(1)}h`);
  ok("T-2. 出现摆幅/精度警告", r.warnings.some(w => w.indexOf("摆幅") > -1), r.warnings.join(" / "));

  const st2 = PR.createRuntimeState({ soc: 0.5, wearState: "OFF_WRIST", lastUpdateAtMs: 0 });
  const r2 = PR.estimate(st2, params, { nowMs: 0 });
  eq("T-3. 中段 precision=normal", r2.precision, "normal");
}

/* ---------- 充能档位（久坐 / 日常 / 运动） ---------- */
{
  const params = paramsOf(profile("Hamilton", "H-10"));
  eq("TIER-0. activityHours 久坐 = 1.5", PR.activityHours(0.3), 1.5);
  eq("TIER-1. activityHours 日常 = 2.5", PR.activityHours(1.0), 2.5);
  eq("TIER-2. activityHours 运动 = 3.5", PR.activityHours(2.6), 3.5);

  const tFull = params.tFullHours.value;   // 80h
  [["久坐", 0.3, 1.5], ["日常", 1.0, 2.5], ["运动", 2.6, 3.5]].forEach(([label, accel, k]) => {
    const st = PR.createRuntimeState({ soc: 0.5, wearState: "ON_WRIST", lastUpdateAtMs: 0 });
    st.accelRms = accel;
    const out = PR.step(st, params, null, H);       // 佩戴 1 小时
    const gainH = (out.soc - 0.5) * tFull;
    approx(`TIER-${label} 佩戴 1h 补回续航`, gainH, k, 1e-6);
  });

  const manual = paramsOf(profile("Hamilton", "H-10"), { tFullHours: 80 });
  const stM = PR.createRuntimeState({ soc: 0.5, wearState: "ON_WRIST", lastUpdateAtMs: 0 });
  stM.accelRms = 2.6;
  const outM = PR.step(stM, Object.assign({}, manual, { windingType: "MANUAL" }), null, H);
  approx("TIER-3. 手动表佩戴不充能", outM.soc, 0.5, 1e-9);

  const stCap = PR.createRuntimeState({ soc: 0.98, wearState: "ON_WRIST", lastUpdateAtMs: 0 });
  stCap.accelRms = 2.6;
  const outCap = PR.step(stCap, params, null, H);
  ok("TIER-4. 满链不累积虚高", outCap.soc === 1 && outCap.overflow === true, `soc=${outCap.soc}, overflow=${outCap.overflow}`);
}

/* ---------- 汇总 ---------- */
console.log("\n动力储备估算 · 单元测试\n" + "=".repeat(46));
results.forEach(l => console.log(l));
console.log("=".repeat(46));
console.log(`通过 ${pass} / ${pass + fail}` + (fail ? `，失败 ${fail}` : "，全部通过"));
process.exit(fail ? 1 : 0);
