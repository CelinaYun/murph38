/* 数据库完整性与「黄金样本」校验
 * 运行：node tests/watch-db.test.js
 * 目的：确保扩容后的参数库没有录入错误——范围、唯一性、机芯引用、基准值。
 */
"use strict";

const DB = require("../data/watch-db.json");
const PR = require("../src/power-reserve.js");

let pass = 0, fail = 0;
const lines = [];
function ok(name, cond, detail) {
  if (cond) { pass++; lines.push("  ✓ " + name); }
  else { fail++; lines.push("  ✗ " + name + " — " + detail); }
}
function eq(name, actual, expected) {
  ok(name, actual === expected, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

const models = [];
DB.brands.forEach(b => (b.models || []).forEach(m => models.push({ brand: b.brand, ...m })));
const calibers = DB.calibers || [];
const calMap = {};
calibers.forEach(c => { calMap[c.caliber] = c; });

/* ---------- 1. 结构与范围 ---------- */
ok("1. 品牌数 ≥ 20", DB.brands.length >= 20, String(DB.brands.length));
ok("2. 型号数 ≥ 60", models.length >= 60, String(models.length));
ok("3. 机芯数 ≥ 40", calibers.length >= 40, String(calibers.length));

const badReserve = models.filter(m => m.hasMainspring !== false &&
  !(typeof m.tFullHours === "number" && m.tFullHours >= 20 && m.tFullHours <= 130));
ok("4. 机械表动力储备都在 20–130h", badReserve.length === 0,
   badReserve.map(m => `${m.brand} ${m.model}=${m.tFullHours}`).join(", "));

const badQuartz = models.filter(m => m.hasMainspring === false && m.tFullHours !== 0);
ok("5. 无主发条型号的 tFullHours 为 0", badQuartz.length === 0,
   badQuartz.map(m => m.brand + " " + m.model).join(", "));

/* ---------- 2. 唯一性 ---------- */
const keys = models.map(m => (m.brand + "|" + m.model).toLowerCase());
ok("6. 品牌+型号 无重复", new Set(keys).size === keys.length,
   keys.filter((k, i) => keys.indexOf(k) !== i).join(", "));

const calKeys = calibers.map(c => c.caliber.toLowerCase());
ok("7. 机芯名无重复", new Set(calKeys).size === calKeys.length,
   calKeys.filter((k, i) => calKeys.indexOf(k) !== i).join(", "));

/* ---------- 3. 引用完整性 ---------- */
const dangling = models.filter(m => m.caliber && !calMap[m.caliber]);
ok("8. 型号引用的机芯都存在", dangling.length === 0,
   dangling.map(m => m.brand + " " + m.model + "→" + m.caliber).join(", "));

const mismatch = [];
models.forEach(m => {
  const c = m.caliber && calMap[m.caliber];
  if (!c) return;
  if (c.tFullHours !== m.tFullHours) mismatch.push(`${m.brand} ${m.model}: 型号 ${m.tFullHours}h vs 机芯 ${c.tFullHours}h`);
});
ok("9. 型号与同机芯的动力储备一致", mismatch.length === 0, mismatch.join("; "));

/* ---------- 4. 黄金样本（厂家规格） ---------- */
const GOLD = [
  ["Hamilton", "H-10", 80], ["Seiko", "6R55", 72], ["Seiko", "4R36", 41],
  ["Seiko", "NH35", 41], ["Miyota", "9015", 42], ["ETA", "2824-2", 38],
  ["Sellita", "SW200-1", 38], ["Certina", "Powermatic 80", 80],
  ["Longines", "L888", 72], ["Tudor", "MT5602", 70], ["Rolex", "3235", 70],
  ["Rolex", "3135", 48], ["Omega", "8800", 55], ["Oris", "400", 120],
  ["Seagull", "ST2130", 38], ["Orient", "F6922", 40], ["Seiko", "9SA5", 80]
];
GOLD.forEach(([brand, model, hours], i) => {
  const hit = PR.resolveProfile({ brand, model }, null, PR.createRepository(DB));
  eq(`10.${i + 1} ${brand} ${model} → ${hours}h`, hit.tFullHours.value, hours);
});

/* 手动表类型抽查 */
["Omega 3861", "Sellita SW510M", "Shanghai 7120", "Nomura"].forEach(x => {});
const manualChecks = [["Omega", "3861"], ["Sellita", "SW510M"], ["Shanghai", "7120"], ["Hamilton", "H-50"]];
manualChecks.forEach(([b, m], i) => {
  const p = PR.resolveProfile({ brand: b, model: m }, null, PR.createRepository(DB));
  eq(`11.${i + 1} ${b} ${m} 手动上链`, p.windingType, "MANUAL");
});

/* ---------- 5. 中文别名与常用写法 ---------- */
const aliasCases = [
  [{ brand: "精工", model: "SPB453J1" }, 72],
  [{ brand: "海鸥", model: "1963" }, 45],
  [{ brand: "雪铁纳", model: "小海龟" }, 80],
  [{ brand: "帝舵", model: "碧湾" }, 70],
  [{ brand: "浪琴", model: "名匠" }, 72],
  [{ brand: "沛纳海", model: "P.900" }, 72],
  [{ brand: "东方双狮", model: "Bambino" }, 40],
  [{ brand: "上海", model: "统机" }, 38]
];
aliasCases.forEach(([input, hours], i) => {
  const p = PR.resolveProfile(input, null, PR.createRepository(DB));
  eq(`12.${i + 1} 别名 ${input.brand} ${input.model} → ${hours}h`, p.tFullHours.value, hours);
});

/* ---------- 6. 石英 / 智能表 ---------- */
[["Seiko", "7N42"], ["Casio", "Quartz"], ["Apple", "Watch Series"]].forEach(([b, m], i) => {
  const p = PR.resolveProfile({ brand: b, model: m }, null, PR.createRepository(DB));
  ok(`13.${i + 1} ${b} ${m} 判定为无主发条`, p.disabled === true, JSON.stringify(p.tFullHours));
});

/* ---------- 汇总 ---------- */
console.log("\n机型数据库校验\n" + "=".repeat(46));
lines.forEach(l => console.log(l));
console.log("=".repeat(46));
console.log(`通过 ${pass} / ${pass + fail}` + (fail ? `，失败 ${fail}` : "，全部通过"));
console.log(`数据规模：${DB.brands.length} 品牌 / ${models.length} 型号 / ${calibers.length} 机芯`);
process.exit(fail ? 1 : 0);
