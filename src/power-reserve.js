/* ============================================================================
 * power-reserve.js — 手表摘下后动力储备预估（SOC 估算）
 * 实现依据：power-reserve-estimator-prompt.md 的 A1–A5 与输出契约第 6 节
 *
 * 约束：纯函数、无副作用、时间戳全部由外部注入（Clock），不读系统时间。
 * 运行环境：浏览器（window.PowerReserve）与 Node（module.exports）通用，ES5 语法。
 * ==========================================================================*/
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PowerReserve = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /* ---------------------------------------------------------------- 常量 */
  var CONST = {
    /* 充能按「每佩戴 1 小时换回多少小时续航」表达，与机芯容量无关：
       文献实测 10 小时佩戴 ≈ 18–36 小时续航（滚珠轴承高、销钉轴套低） */
    K_HOURS: { SEDENTARY: 1.5, DAILY: 2.5, SPORT: 3.5 },
    Q_PER_HOUR: 1.67e-5,        // 过程噪声（约 2%/天）
    ACTIVITY: { SEDENTARY: 0.30, DAILY: 1.00, SPORT: 2.00 },   // 仅用于分类，速率见 K_HOURS
    ACCEL_SEDENTARY_MAX: 0.5,
    ACCEL_SPORT_MIN: 2.0,
    OFF_WRIST_MS: 5 * 60 * 1000,   // 连续无接触 5 分钟 → 摘下
    ON_WRIST_MS: 2 * 60 * 1000,    // 连续有接触 2 分钟 → 戴上
    TICK_STOP_MS: 30 * 1000,       // 走时信号消失 30 秒 → 停走
    R_FULL: 1e-4,                  // 满链锚定观测噪声
    R_STOPPED: 1e-4,               // 停走观测噪声
    R_WEAK: 2.5e-3,                // 弱观测噪声
    Z80: 1.2816,                   // 80% 区间系数
    KAPPA: [                       // 尾段非线性修正
      { min: 0.20, k: 1.00 },
      { min: 0.10, k: 0.92 },
      { min: 0.00, k: 0.80 }
    ],
    VERDICT: { AMPLE: 48, NOTICE: 24, CRITICAL: 6 },
    CONFIDENCE_FLOOR: 0.4,
    ACCURACY_FLOOR_H: 8,        /* 低于这个剩余时长，走时精度已不可用 */
    RETICK_SOC: 0.35,              // 停走后恢复走时 → 保守锚定
    CATEGORY_DEFAULT: { AUTO: 40, MANUAL: 38 },
    WEIGHT: { MANUAL: 1.0, MODEL: 1.0, SERIES: 0.85, BRAND: 0.70, CATEGORY: 0.50 },
    SUSPECT_FACTOR: 0.8,
    SUSPECT_JACCARD: 0.86,
    SUSPECT_EDIT: 2,
    OVERRIDE_CONFLICT: 0.30,
    STALE_ANCHOR_H: 72
  };

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function validReserve(v) { return isNum(v) && v > 0 && v <= 1000; }

  /* ------------------------------------------------------------ 归一化 */
  var BRAND_ALIAS = {
    "精工": "seiko", "汉米尔顿": "hamilton", "雪铁纳": "certina", "浪琴": "longines",
    "帝舵": "tudor", "劳力士": "rolex", "欧米茄": "omega", "天梭": "tissot",
    "美度": "mido", "豪利时": "oris", "诺莫斯": "nomos", "上海": "shanghai", "苹果": "apple",
    "海鸥": "seagull", "东方双狮": "orient", "东方牌": "vostok", "沛纳海": "panerai",
    "万国": "iwc", "雷达": "rado", "荣汉斯": "junghans", "百年灵": "breitling",
    "泰格豪雅": "tag heuer", "依塔": "eta", "塞利塔": "sellita", "卡西欧": "casio",
    "美优达": "miyota", "西铁城美优达": "miyota", "索普罗德": "soprod"
  };

  function normalize(s) {
    if (s == null) return "";
    var t = String(s).toLowerCase().trim();
    t = t.replace(/[\s\-_.·/\\]/g, "");
    t = t.replace(/(j1|k1|s1|p1)$/g, "");     // 去地区后缀
    return BRAND_ALIAS[t] || t;
  }

  function tokens(s) {
    var n = normalize(s).replace(/([a-z]+)(\d+)/g, "$1 $2");
    return n.split(/[^a-z0-9\u4e00-\u9fa5]+/).filter(function (x) { return !!x; });
  }

  function jaccard(a, b) {
    var A = tokens(a), B = tokens(b);
    if (!A.length || !B.length) return 0;
    var inter = 0, seen = {};
    A.forEach(function (x) { seen[x] = 1; });
    B.forEach(function (x) { if (seen[x]) inter++; });
    var union = A.length + B.length - inter;
    return union ? inter / union : 0;
  }

  function editDistance(a, b) {
    a = a || ""; b = b || "";
    if (a === b) return 0;
    var m = a.length, n = b.length;
    if (!m) return n;
    if (!n) return m;
    var prev = [], cur = [], i, j;
    for (j = 0; j <= n; j++) prev[j] = j;
    for (i = 1; i <= m; i++) {
      cur[0] = i;
      for (j = 1; j <= n; j++) {
        var cost = a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1;
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      }
      prev = cur.slice();
    }
    return prev[n];
  }

  /* -------------------------------------------------------------- 仓储 */
  function createRepository(db) {
    var models = [], calibers = {};
    (db.brands || []).forEach(function (b) {
      (b.models || []).forEach(function (m) {
        models.push({
          brand: b.brand, brandN: normalize(b.brand),
          model: m.model, modelN: normalize(m.model),
          aliases: (m.aliases || []).map(normalize),
          series: m.series || null, seriesN: normalize(m.series || ""),
          caliber: m.caliber || null, caliberN: normalize(m.caliber || ""),
          tFullHours: m.tFullHours, windingType: m.windingType,
          hasMainspring: m.hasMainspring !== false
        });
      });
    });
    (db.calibers || []).forEach(function (c) {
      calibers[normalize(c.caliber)] = c;
    });

    function brandIs(target, rec) {
      if (!target) return true;
      return rec.brandN === target || rec.brandN.indexOf(target) > -1 || target.indexOf(rec.brandN) > -1;
    }

    return {
      all: function () { return models.slice(); },

      /* 型号全等（含别名） */
      findModelExact: function (brand, model) {
        var b = normalize(brand), m = normalize(model);
        if (!m) return null;
        for (var i = 0; i < models.length; i++) {
          var r = models[i];
          if (!brandIs(b, r)) continue;
          if (r.modelN === m || r.aliases.indexOf(m) > -1) return r;
        }
        return null;
      },

      /* 机芯号全等 */
      findCaliber: function (brand, caliber) {
        var b = normalize(brand), c = normalize(caliber);
        if (!c) return null;
        for (var i = 0; i < models.length; i++) {
          var r = models[i];
          if (!brandIs(b, r)) continue;
          if (r.caliberN && (r.caliberN === c || r.caliberN.indexOf(c) > -1)) return r;
        }
        var cHit = calibers[c];
        if (cHit) {
          for (var k = 0; k < models.length; k++) {
            if (models[k].caliberN === c && (!b || brandIs(b, models[k]))) return models[k];
          }
        }
        return null;
      },

      /* 模糊匹配（编辑距离 / Jaccard） */
      findModelFuzzy: function (brand, model) {
        var b = normalize(brand), m = normalize(model);
        if (!m) return null;
        var best = null;
        for (var i = 0; i < models.length; i++) {
          var r = models[i];
          if (!brandIs(b, r)) continue;
          var cands = [r.modelN].concat(r.aliases);
          for (var j = 0; j < cands.length; j++) {
            var c = cands[j];
            var d = editDistance(m, c);
            var jac = jaccard(m, c);
            if (d <= CONST.SUSPECT_EDIT || jac >= CONST.SUSPECT_JACCARD) {
              var score = jac - d * 0.05;
              if (!best || score > best.score) best = { rec: r, score: score };
            }
          }
        }
        return best ? best.rec : null;
      },

      /* 同品牌同系列的中位数 */
      findSeriesMedian: function (brand, series) {
        var b = normalize(brand), s = normalize(series);
        if (!s) return null;
        var vals = [], label = null;
        models.forEach(function (r) {
          if (!brandIs(b, r)) return;
          if (r.seriesN === s || r.seriesN.indexOf(s) > -1 || s.indexOf(r.seriesN) > -1) {
            if (validReserve(r.tFullHours)) vals.push(r.tFullHours);
            label = label || (r.brand + " " + r.series);
          }
        });
        if (!vals.length) return null;
        vals.sort(function (x, y) { return x - y; });
        var mid = Math.floor(vals.length / 2);
        var median = vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
        return { tFullHours: median, matched: label };
      },

      /* 品牌自动机械中位数 */
      brandMedian: function (brand, windingType) {
        var b = normalize(brand);
        if (!b) return null;
        var vals = [], names = [];
        models.forEach(function (r) {
          if (!brandIs(b, r)) return;
          if (windingType && r.windingType !== windingType) return;
          if (r.hasMainspring === false) return;
          if (validReserve(r.tFullHours)) vals.push(r.tFullHours);
          names.push(r.brand);
        });
        if (!vals.length) return null;
        vals.sort(function (x, y) { return x - y; });
        var mid = Math.floor(vals.length / 2);
        var median = vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
        return { tFullHours: median, matched: names[0] };
      }
    };
  }

  /* -------------------------------------------------------- A2 参数解析 */
  function resolveProfile(input, override, repo) {
    input = input || {};
    var warnings = [], overrides = [];
    var brand = input.brand || "", model = input.model || "",
        series = input.series || "", caliber = input.caliber || "";
    /* "精工 SPB453" 这类写法：拆成 品牌 + 型号 */
    if (!normalize(model) && /\s/.test(String(brand).trim())){
      var parts = String(brand).trim().split(/\s+/);
      brand = parts.shift();
      model = parts.join(" ");
    }
    var windHint = input.windingType || "AUTO";

    if (input.hasMainspring === false) {
      return { disabled: true, reason: "该表无主发条（石英 / 智能表），不适用动力储备估算",
               warnings: warnings, source: "DISABLED" };
    }

    var manual = override && validReserve(override.tFullHours) ? override : null;
    var dbHit = null, source = null, weight = 0, matched = null, suspect = false;

    var exact = repo.findModelExact(brand, model);
    if (exact) { dbHit = exact; source = "DB_MODEL_EXACT"; weight = CONST.WEIGHT.MODEL; matched = exact.brand + " " + exact.model; }

    if (!dbHit && caliber) {
      var byCal = repo.findCaliber(brand, caliber);
      if (byCal) { dbHit = byCal; source = "DB_MODEL_EXACT"; weight = CONST.WEIGHT.MODEL; matched = byCal.brand + " " + (byCal.caliber || byCal.model) + "（机芯）"; }
    }

    if (!dbHit) {
      var fuzzy = repo.findModelFuzzy(brand, model);
      if (fuzzy) {
        dbHit = fuzzy; source = "DB_MODEL_EXACT"; weight = CONST.WEIGHT.MODEL * CONST.SUSPECT_FACTOR;
        matched = fuzzy.brand + " " + fuzzy.model + "（相似匹配，待确认）";
        suspect = true;
        warnings.push("型号「" + model + "」未精确命中，按相似结果「" + fuzzy.model + "」估算，请确认");
      }
    }

    if (!dbHit && series) {
      var bySeries = repo.findSeriesMedian(brand, series);
      if (bySeries) { dbHit = bySeries; source = "DB_SERIES"; weight = CONST.WEIGHT.SERIES; matched = bySeries.matched; }
    }

    if (!dbHit) {
      var byBrand = repo.brandMedian(brand, windHint);
      if (byBrand) { dbHit = byBrand; source = "DB_BRAND"; weight = CONST.WEIGHT.BRAND; matched = byBrand.matched + " 品牌中位数"; }
    }

    if (!dbHit) {
      var def = CONST.CATEGORY_DEFAULT[windHint] || CONST.CATEGORY_DEFAULT.AUTO;
      dbHit = { tFullHours: def, windingType: windHint };
      source = "CATEGORY_DEFAULT"; weight = CONST.WEIGHT.CATEGORY; matched = "品类默认（" + windHint + "）";
      warnings.push("未匹配到品牌型号，按品类默认 " + def + " 小时估算，建议手动填写");
    }

    /* 模型本身声明无主发条 */
    if (dbHit && dbHit.hasMainspring === false) {
      return { disabled: true, reason: "数据库标注该型号无主发条，已禁用动力估算", warnings: warnings, source: "DISABLED" };
    }
    if (!validReserve(dbHit.tFullHours)) {
      var fb = CONST.CATEGORY_DEFAULT[windHint] || 40;
      warnings.push("命中记录的动力储备无效（" + dbHit.tFullHours + "），回退品类默认 " + fb + " 小时");
      dbHit = { tFullHours: fb, windingType: dbHit.windingType || windHint };
      source = "CATEGORY_DEFAULT"; weight = CONST.WEIGHT.CATEGORY;
    }

    var finalHours = dbHit.tFullHours;
    var finalSource = source;
    var finalWeight = weight;

    if (manual) {
      if (Math.abs(manual.tFullHours - dbHit.tFullHours) / dbHit.tFullHours > CONST.OVERRIDE_CONFLICT) {
        warnings.push("手动值 " + manual.tFullHours + " 小时与数据库 " + dbHit.tFullHours +
          " 小时偏差超过 30%，按手动值估算");
      }
      finalHours = manual.tFullHours;
      finalSource = manual.locked ? "MANUAL_LOCKED" : "MANUAL";
      finalWeight = CONST.WEIGHT.MANUAL;
      matched = "";                       /* 手动模式不再展示数据库命中项 */
      overrides.push({ field: "tFullHours", manual: manual.tFullHours, db: dbHit.tFullHours, locked: !!manual.locked });

      /* 手动值生效时，把「按默认 40 小时估算」这类降级提示改成更准确的说法 */
      if (source === "CATEGORY_DEFAULT") {
        warnings = warnings.filter(function (w) { return w.indexOf("按品类默认") === -1; });
        warnings.push("未匹配到型号，已采用手动设定 " + manual.tFullHours + " 小时");
      }
    } else if (suspect) {
      warnings.push("相似匹配结果的置信度已下调（×" + CONST.SUSPECT_FACTOR + "）");
    }

    return {
      disabled: false,
      tFullHours: { value: finalHours, source: finalSource, matched: matched, weight: finalWeight },
      windingType: (dbHit.windingType && dbHit.windingType !== "NONE") ? dbHit.windingType : windHint,
      hasMainspring: true,
      kappaTail: input.kappaTail != null ? input.kappaTail : null,
      calibrationFactor: input.calibrationFactor || 1,
      warnings: warnings,
      overrides: overrides,
      suspect: suspect
    };
  }

  /* -------------------------------------------------- A1 摘戴状态机 */
  function createWearTracker() {
    return {
      state: "UNKNOWN",
      offWristAtMs: null,
      lastUpdateAtMs: null,
      noContactSince: null,
      contactSince: null,
      tickFalseSince: null
    };
  }

  /* opts.explicit = true：手动点击摘戴，跳过 5/2 分钟迟滞 */
  function updateWearState(prev, sample, nowMs, opts) {
    var s = {
      state: prev.state, offWristAtMs: prev.offWristAtMs,
      lastUpdateAtMs: nowMs,
      noContactSince: prev.noContactSince, contactSince: prev.contactSince,
      tickFalseSince: prev.tickFalseSince
    };
    sample = sample || {};
    opts = opts || {};
    var contact = !!sample.contact;
    var accel = isNum(sample.accelRms) ? sample.accelRms : 0;
    var ticking = sample.ticking !== false;

    /* 停走判定优先 */
    if (!ticking) {
      if (s.tickFalseSince == null) s.tickFalseSince = nowMs;
      if (nowMs - s.tickFalseSince > CONST.TICK_STOP_MS) {
        if (s.state !== "STOPPED") s.offWristAtMs = s.offWristAtMs || nowMs;
        s.state = "STOPPED";
        return s;
      }
    } else {
      s.tickFalseSince = null;
      if (s.state === "STOPPED") {           /* 恢复走时 → 锚定 */
        s.state = "ON_WRIST";
        s.offWristAtMs = null;
        return s;
      }
    }

    if (opts.explicit) {
      if (contact) {
        if (s.state !== "ON_WRIST") s.offWristAtMs = null;
        s.state = "ON_WRIST";
      } else {
        if (s.state !== "OFF_WRIST" && s.state !== "STOPPED") {
          s.offWristAtMs = nowMs;
          s.state = "OFF_WRIST";
        }
      }
      return s;
    }

    s.noContactSince = (contact || accel >= 0.35) ? null : (s.noContactSince == null ? nowMs : s.noContactSince);
    s.contactSince = contact ? (s.contactSince == null ? nowMs : s.contactSince) : null;

    if (s.state !== "OFF_WRIST" && s.noContactSince != null && nowMs - s.noContactSince >= CONST.OFF_WRIST_MS) {
      s.state = "OFF_WRIST";
      s.offWristAtMs = s.noContactSince;
    } else if (s.state !== "ON_WRIST" && s.contactSince != null && nowMs - s.contactSince >= CONST.ON_WRIST_MS) {
      s.state = "ON_WRIST";
      s.offWristAtMs = null;
    }
    return s;
  }

  /* --------------------------------------- A3 递推 + A4 卡尔曼校准 */
  function createRuntimeState(opts) {
    opts = opts || {};
    return {
      soc: clamp(isNum(opts.soc) ? opts.soc : 1, 0, 1),
      variance: isNum(opts.variance) ? opts.variance : 0,
      wearState: opts.wearState || "OFF_WRIST",
      offWristAtMs: opts.offWristAtMs != null ? opts.offWristAtMs : null,
      lastUpdateAtMs: opts.lastUpdateAtMs != null ? opts.lastUpdateAtMs : 0,
      lastAnchorAtMs: opts.lastAnchorAtMs != null ? opts.lastAnchorAtMs : null,
      wornSecondsSinceAnchor: opts.wornSecondsSinceAnchor || 0,
      accelRms: isNum(opts.accelRms) ? opts.accelRms : 1.0,   /* 无传感器：按日常活动 */
      overflow: false
    };
  }

  function activityFactor(accelRms) {
    if (!isNum(accelRms)) return CONST.ACTIVITY.DAILY;
    if (accelRms < CONST.ACCEL_SEDENTARY_MAX) return CONST.ACTIVITY.SEDENTARY;
    if (accelRms > CONST.ACCEL_SPORT_MIN) return CONST.ACTIVITY.SPORT;
    return CONST.ACTIVITY.DAILY;
  }

  /* 加速度 → 档位名称（久坐 / 日常 / 运动） */
  function activityLabel(accelRms) {
    if (!isNum(accelRms)) return "日常活动强度";
    if (accelRms < CONST.ACCEL_SEDENTARY_MAX) return "久坐强度";
    if (accelRms > CONST.ACCEL_SPORT_MIN) return "运动强度";
    return "日常活动强度";
  }

  /* 加速度 → 每佩戴 1 小时补回的续航小时 */
  function activityHours(accelRms) {
    if (!isNum(accelRms)) return CONST.K_HOURS.DAILY;
    if (accelRms < CONST.ACCEL_SEDENTARY_MAX) return CONST.K_HOURS.SEDENTARY;
    if (accelRms > CONST.ACCEL_SPORT_MIN) return CONST.K_HOURS.SPORT;
    return CONST.K_HOURS.DAILY;
  }

  function observationR(type) {
    if (type === "FULL_WIND") return { z: 1, r: CONST.R_FULL };
    if (type === "STOPPED") return { z: 0, r: CONST.R_STOPPED };
    return { z: null, r: CONST.R_WEAK };
  }

  function step(state, params, observation, nowMs) {
    var out = {
      soc: state.soc, variance: state.variance, wearState: state.wearState,
      offWristAtMs: state.offWristAtMs, lastUpdateAtMs: nowMs,
      lastAnchorAtMs: state.lastAnchorAtMs, wornSecondsSinceAnchor: state.wornSecondsSinceAnchor,
      accelRms: state.accelRms, overflow: false
    };
    var lastTick = state.lastUpdateAtMs != null ? state.lastUpdateAtMs : nowMs;
    var dtMs = nowMs - lastTick;
    var dt = dtMs > 0 ? dtMs / 3600000 : 0;          /* 时钟回拨 → dt=0 */
    var tFull = params.tFullHours.value;

    /* A3 递推 */
    var dSoc = 0;
    if (state.wearState === "ON_WRIST") {
      /* 手动表不靠佩戴充能；自动表按活动档给「续航小时/佩戴小时」 */
      var kHours = params.windingType === "MANUAL" ? 0 : activityHours(state.accelRms);
      dSoc = (kHours > 0 && tFull > 0) ? (kHours / tFull) * dt : 0;
      out.wornSecondsSinceAnchor = state.wornSecondsSinceAnchor + dt * 3600;
    } else {
      dSoc = tFull > 0 ? -dt / tFull : 0;
    }
    var socPred = clamp(state.soc + dSoc, 0, 1);
    if (socPred >= 1 && dSoc > 0) out.overflow = true;     /* 满链不累积虚高 */

    /* A4 预测步 */
    var varPred = state.variance + CONST.Q_PER_HOUR * dt;

    /* A4 观测步 */
    var soc = socPred, variance = varPred;
    if (observation && observation.type) {
      var obs = observationR(observation.type);
      var z = obs.z != null ? obs.z : clamp(isNum(observation.z) ? observation.z : socPred, 0, 1);
      var R = obs.r;
      var K = varPred / (varPred + R);
      soc = clamp(socPred + K * (z - socPred), 0, 1);
      variance = (1 - K) * varPred;
      out.lastAnchorAtMs = nowMs;
      out.wornSecondsSinceAnchor = 0;
    }

    out.soc = soc;
    out.variance = variance;
    if (soc <= 0) out.wearState = "STOPPED";
    return out;
  }

  /* ------------------------------------------------------ A5 输出映射 */
  function kappaOf(soc, kappaTail) {
    var k = CONST.KAPPA[0].k;
    for (var i = 0; i < CONST.KAPPA.length; i++) {
      if (soc >= CONST.KAPPA[i].min) { k = CONST.KAPPA[i].k; break; }
    }
    if (isNum(kappaTail) && Math.abs(kappaTail - k) < 0.1) return CONST.KAPPA[0].k === k ? k : kappaTail;
    return k;
  }

  function remainingAt(s, tFull, kappa) {
    var c = clamp(s, 0, 1);
    return c * tFull * kappa;
  }

  function verdictOf(p50, state, confidence) {
    if (state === "STOPPED") return "STOPPED";
    if (confidence < CONST.CONFIDENCE_FLOOR) return "UNKNOWN";
    if (p50 > CONST.VERDICT.AMPLE) return "AMPLE";
    if (p50 > CONST.VERDICT.NOTICE) return "NOTICE";
    if (p50 > CONST.VERDICT.CRITICAL) return "CRITICAL";
    if (p50 > 0) return "IMMINENT";
    return "STOPPED";
  }

  function buildText(p50, stopAtMs, verdict, fmt) {
    if (verdict === "STOPPED") return "已停走，需要重新上链（约 30 圈）并对时";
    if (verdict === "UNKNOWN") return "数据不足，无法可靠估算；请确认上链状态或重新佩戴一段时间";
    var when = fmt ? fmt(stopAtMs) : new Date(stopAtMs).toISOString();
    if (p50 > 48) {
      var days = Math.round(p50 / 24 * 2) / 2;
      return "大约还能走 " + days + " 天（" + when + " 前后），建议 48 小时内上链";
    }
    if (p50 > 24) return "大约还能走 " + Math.round(p50) + " 小时（" + when + " 前后），建议今天或明天上链";
    if (p50 > 6) return "还剩约 " + Math.round(p50) + " 小时（" + when + " 前后），建议尽快上链";
    return "仅剩约 " + Math.max(1, Math.round(p50)) + " 小时（" + when + " 前后），随时可能停走";
  }

  function estimate(state, params, opts) {
    opts = opts || {};
    var tFull = params.tFullHours.value;
    var kappa = kappaOf(state.soc, params.kappaTail);
    var sigma = Math.sqrt(Math.max(0, state.variance));

    var p50 = remainingAt(state.soc, tFull, kappa);
    var p10 = remainingAt(state.soc - CONST.Z80 * sigma, tFull, kappa);
    var p90 = remainingAt(state.soc + CONST.Z80 * sigma, tFull, kappa);

    var weight = params.tFullHours.weight;
    var scale = isNum(params.confidenceScale) ? params.confidenceScale : 1;
    var confidence = clamp(1 - sigma / 0.25, 0, 1) * weight * scale;
    var verdict = verdictOf(p50, state.wearState, confidence);

    var stopAtMs = opts.nowMs != null ? opts.nowMs + p50 * 3600000 : null;
    var text = buildText(p50, stopAtMs, verdict, opts.formatStop);

    var warnings = (params.warnings || []).slice();

    /* 尾段：力矩不足时表还在走，但走时精度已经不能看了（实测末段日差可达 ±30s） */
    var precision = "normal";
    if (state.wearState !== "ON_WRIST" && p50 > 0 && p50 <= CONST.ACCURACY_FLOOR_H) {
      precision = "degraded";
      warnings.unshift("摆幅已不足，走时精度明显下降（可能日差 ±30 秒），这段时间只作计时参考");
    }
    if (state.lastAnchorAtMs != null && opts.nowMs != null &&
        (opts.nowMs - state.lastAnchorAtMs) / 3600000 > CONST.STALE_ANCHOR_H) {
      warnings.push("已超过 " + CONST.STALE_ANCHOR_H + " 小时没有校准，估算区间变宽");
    }
    if (state.overflow) warnings.push("曾达到满链，多余上链量未累计");

    return {
      state: state.wearState,
      remaining: { p50Hours: p50, p10Hours: p10, p90Hours: p90, p50StopAtMs: stopAtMs },
      confidence: confidence,
      verdict: verdict,
      precision: precision,
      text: text,
      params: {
        tFullHours: {
          value: tFull,
          source: params.tFullHours.source,
          matched: params.tFullHours.matched,
          weight: weight
        },
        windingType: params.windingType,
        kappa: kappa
      },
      overrides: (params.overrides || []).slice(),
      assumptions: [
        "摘下期间未佩戴、未上链",
        "充能按" + activityLabel(state.accelRms) + "（每戴 1 小时补 " +
          activityHours(state.accelRms) + " 小时续航）估算" + (isNum(state.accelRms) ? "" : "，未接加速度传感器"),
        "擒纵功率近似恒定，剩余能量随时间线性下降",
        "环境温度 20–25°C"
      ],
      warnings: warnings
    };
  }

  /* ---------------------------------------------------------- 主入口 */
  function estimateOnOffWrist(ctx) {
    ctx = ctx || {};
    var repo = ctx.repo;
    var params = resolveProfile(ctx.profile, ctx.override, repo);
    if (params.disabled) {
      var err = new Error(params.reason);
      err.code = "FEATURE_DISABLED";
      err.warnings = params.warnings;
      throw err;
    }
    var nowMs = ctx.nowMs != null ? ctx.nowMs : 0;
    var state = ctx.state || createRuntimeState({ soc: 1, wearState: "OFF_WRIST", lastUpdateAtMs: nowMs });
    if (ctx.state) state = step(state, params, ctx.observation || null, nowMs);

    var res = estimate(state, params, { nowMs: nowMs, formatStop: ctx.formatStop });
    res.offWristAtMs = state.offWristAtMs;
    res.offWristAt = state.offWristAtMs != null
      ? (ctx.formatStop ? ctx.formatStop(state.offWristAtMs) : new Date(state.offWristAtMs).toISOString())
      : null;
    if (state.wearState === "ON_WRIST") {
      res.text = "在腕上，动力由佩戴补充；摘下后开始倒计时";
    }
    return res;
  }

  return {
    CONST: CONST,
    normalize: normalize,
    jaccard: jaccard,
    editDistance: editDistance,
    createRepository: createRepository,
    resolveProfile: resolveProfile,
    createWearTracker: createWearTracker,
    updateWearState: updateWearState,
    createRuntimeState: createRuntimeState,
    step: step,
    estimate: estimate,
    estimateOnOffWrist: estimateOnOffWrist,
    kappaOf: kappaOf,
    activityFactor: activityFactor,
    activityHours: activityHours,
    activityLabel: activityLabel
  };
});
