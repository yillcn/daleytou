/* DLT core: official-data parsing, statistics, recommendation engine, RNG, formatters.
 * Pure JavaScript, no DOM. Works in WKWebView, Safari and Node (for regression tests).
 * The five-profile model is a direct port of the verified desktop Core.cs.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DLT = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  var API_URL = "https://webapi.sporttery.cn/gateway/lottery/getHistoryPageListV1.qry?gameNo=85&provinceId=0&pageSize=50&isVerify=1&pageNo=1";
  // The official endpoint is always tried first. This open, daily-updated mirror on
  // raw.githubusercontent.com sends CORS headers even for file:// WKWebView pages,
  // so it is a fallback when the official API rejects a local-file origin.
  var MIRROR_URL = "https://raw.githubusercontent.com/ai-caipiao/ai-caipiao/main/data/dlt.csv";

  var PROFILES = [
    {name: "均衡型", all: 0.70, recent: 0.00, omit: 0.30, hint: "长期热度打底，三成看遗漏"},
    {name: "热号型", all: 1.00, recent: 0.00, omit: 0.00, hint: "完全按50期出现次数"},
    {name: "近期型", all: 0.20, recent: 0.50, omit: 0.30, hint: "更重视最近10期活跃度"},
    {name: "综合型", all: 0.40, recent: 0.30, omit: 0.30, hint: "频次、近期、遗漏三项折中"},
    {name: "回补型", all: 0.20, recent: 0.00, omit: 0.80, hint: "重点考虑长期遗漏号码"}
  ];

  function pad2(n) { return n < 10 ? "0" + n : "" + n; }
  function frontText(arr) { return arr.map(pad2).join(" "); }
  function backText(arr) { return arr.map(pad2).join(" "); }
  function toInts(tokens) { return tokens.map(function (x) { return parseInt(x, 10); }); }
  function cloneDraw(d) { return {issue: d.issue, date: d.date, front: d.front.slice(), back: d.back.slice()}; }
  function clonePicks(list) {
    return list.map(function (p) {
      return {front: p.front.slice(), back: p.back.slice(), profile: p.profile, isSmart: p.isSmart};
    });
  }
  function pickKey(p) { return frontText(p.front) + "+" + backText(p.back); }

  function isValidDraw(d) {
    if (!d || typeof d.issue !== "string" || !/^\d{5}$/.test(d.issue)) return false;
    if (typeof d.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d.date)) return false;
    if (!Array.isArray(d.front) || !Array.isArray(d.back) || d.front.length !== 5 || d.back.length !== 2) return false;
    for (var i = 0; i < 5; i++) {
      if (!Number.isInteger(d.front[i]) || d.front[i] < 1 || d.front[i] > 35) return false;
      if (i > 0 && d.front[i] <= d.front[i - 1]) return false;
    }
    for (var j = 0; j < 2; j++) {
      if (!Number.isInteger(d.back[j]) || d.back[j] < 1 || d.back[j] > 12) return false;
      if (j > 0 && d.back[j] <= d.back[j - 1]) return false;
    }
    return true;
  }

  function validateDraws(draws, requiredCount) {
    if (!Array.isArray(draws)) return false;
    if (requiredCount != null && draws.length !== requiredCount) return false;
    var issues = {}, dates = {};
    for (var i = 0; i < draws.length; i++) {
      var d = draws[i];
      if (!isValidDraw(d)) return false;
      if (issues[d.issue] || dates[d.date]) return false;
      issues[d.issue] = true;
      dates[d.date] = true;
      if (i > 0 && draws[i - 1].issue <= d.issue) return false;
    }
    return true;
  }

  /** Payload returned by the official endpoint -> 50 validated, newest-first draws. */
  function normalizeOfficial(payload) {
    if (!payload || payload.success === false) throw new Error("官方接口未返回成功状态");
    if (!payload.value || !Array.isArray(payload.value.list)) throw new Error("官方接口缺少开奖列表");
    var rows = payload.value.list;
    if (rows.length < 50) throw new Error("官方接口返回的开奖记录不足50期");
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (!row || row.lotteryDrawNum == null || row.lotteryDrawTime == null || row.lotteryDrawResult == null) continue;
      var date = String(row.lotteryDrawTime).trim().slice(0, 10);
      var nums = toInts(String(row.lotteryDrawResult).trim().split(/\s+/));
      if (nums.length !== 7 || nums.some(function (n) { return !isFinite(n); })) continue;
      var front = nums.slice(0, 5).sort(function (a, b) { return a - b; });
      var back = nums.slice(5, 7).sort(function (a, b) { return a - b; });
      out.push({issue: String(row.lotteryDrawNum).trim(), date: date, front: front, back: back});
    }
    out.sort(function (a, b) { return a.issue < b.issue ? 1 : a.issue > b.issue ? -1 : 0; });
    if (out.length > 50) out = out.slice(0, 50);
    if (!validateDraws(out, 50)) throw new Error("官方开奖数据未通过完整性校验");
    return out;
  }

  /** Parse the fallback mirror CSV: issue,draw_date,f1..f5,b1,b2,... (newest first). */
  function normalizeMirrorCsv(text) {
    if (typeof text !== "string") throw new Error("备用数据格式异常");
    var lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter(function (l) { return l.trim().length > 0; });
    if (lines.length < 51) throw new Error("备用数据不足50期");
    var header = lines[0].split(",").map(function (s) { return s.trim(); });
    if (header[0] !== "issue" || header[1] !== "draw_date" || header[2] !== "f1" || header[8] !== "b2") {
      throw new Error("备用数据列格式异常");
    }
    var out = [];
    for (var i = 1; i < lines.length; i++) {
      var c = lines[i].split(",");
      if (c.length < 9) continue;
      var issue = c[0].trim(), date = c[1].trim();
      if (!/^\d{5}$/.test(issue) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      var nums = [];
      for (var k = 2; k <= 8; k++) {
        var v = parseInt(c[k], 10);
        if (!Number.isInteger(v)) { nums = []; break; }
        nums.push(v);
      }
      if (nums.length !== 7) continue;
      out.push({issue: issue, date: date, front: nums.slice(0, 5).sort(function (a, b) { return a - b; }), back: nums.slice(5, 7).sort(function (a, b) { return a - b; })});
    }
    out.sort(function (a, b) { return a.issue < b.issue ? 1 : a.issue > b.issue ? -1 : 0; });
    if (out.length > 50) out = out.slice(0, 50);
    if (!validateDraws(out, 50)) throw new Error("备用开奖数据未通过完整性校验");
    return out;
  }

  /** Parse the compact line cache format saved by the PWA. */
  function parseCache(text) {
    if (typeof text !== "string") return null;
    try {
      var obj = JSON.parse(text);
      if (!obj || !obj.draws || !validateDraws(obj.draws, 50)) return null;
      var fetched = new Date(obj.fetchedAt);
      if (isNaN(fetched.getTime())) return null;
      return {draws: obj.draws.map(cloneDraw), fetchedAt: fetched.toISOString(), source: obj.source || "cache"};
    } catch (e) { return null; }
  }

  function makeCache(fetchedAt, draws, source) {
    return JSON.stringify({fetchedAt: fetchedAt, source: source || "", draws: draws.map(cloneDraw)});
  }

  function acValue(front) {
    var seen = {}, distinct = 0;
    for (var i = 0; i < 5; i++) for (var j = i + 1; j < 5; j++) {
      var diff = front[j] - front[i];
      if (!seen[diff]) { seen[diff] = true; distinct++; }
    }
    return distinct - 4;
  }

  function shapeOf(p) {
    var f = p.front, odd = 0, big = 0, z1 = 0, z2 = 0, z3 = 0, sum = 0;
    for (var i = 0; i < 5; i++) {
      var n = f[i]; sum += n;
      if (n & 1) odd++;
      if (n >= 18) big++;
      if (n <= 12) z1++; else if (n <= 24) z2++; else z3++;
    }
    return {
      frontSum: sum, backSum: p.back[0] + p.back[1], odd: odd, even: 5 - odd,
      big: big, small: 5 - big, z1: z1, z2: z2, z3: z3,
      span: f[4] - f[0], ac: acValue(f)
    };
  }

  function shapeText(p) {
    var s = shapeOf(p);
    return "和值 " + s.frontSum + " · 奇偶 " + s.odd + ":" + s.even + " · 三区 " + s.z1 + ":" + s.z2 + ":" + s.z3 + " · 跨度 " + s.span;
  }

  function sortedKeys(obj) {
    return Object.keys(obj).map(Number).sort(function (a, b) { return a - b; });
  }

  /** Descriptive statistics only; none of these change the true probability of a draw. */
  function computeStats(draws) {
    var count = draws.length;
    if (!count) throw new Error("没有开奖数据");
    var recentN = Math.min(10, count);
    var frontFreq = new Array(36).fill(0), backFreq = new Array(13).fill(0);
    var frontRecent = new Array(36).fill(0), backRecent = new Array(13).fill(0);
    var frontOmit = new Array(36).fill(count), backOmit = new Array(13).fill(count);
    var sums = [], backSums = [], odd = {}, big = {}, bOdd = {}, bBig = {}, consec = {}, acs = {};
    var zones = {"1:3:1": 0}, zonesAll = 0, repF = {0: 0, 1: 0, 2: 0}, repB = {0: 0, 1: 0};
    var i, n, d;
    for (i = 0; i < count; i++) {
      d = draws[i];
      var fs = 0, oc = 0, bc = 0, z1 = 0, z2 = 0, z3 = 0, cc = 0;
      for (var k = 0; k < 5; k++) {
        n = d.front[k]; fs += n;
        frontFreq[n]++; if (i < recentN) frontRecent[n]++;
        if (frontOmit[n] === count) frontOmit[n] = i;
        if (n & 1) oc++; if (n >= 18) bc++;
        if (n <= 12) z1++; else if (n <= 24) z2++; else z3++;
        if (k > 0 && n - d.front[k - 1] === 1) cc++;
      }
      for (var t = 0; t < 2; t++) {
        n = d.back[t]; backFreq[n]++; if (i < recentN) backRecent[n]++;
        if (backOmit[n] === count) backOmit[n] = i;
      }
      sums.push(fs); backSums.push(d.back[0] + d.back[1]);
      odd[oc] = (odd[oc] || 0) + 1; big[bc] = (big[bc] || 0) + 1;
      var bo = (d.back[0] & 1) + (d.back[1] & 1); bOdd[bo] = (bOdd[bo] || 0) + 1;
      var bb = (d.back[0] >= 7 ? 1 : 0) + (d.back[1] >= 7 ? 1 : 0); bBig[bb] = (bBig[bb] || 0) + 1;
      var zk = z1 + ":" + z2 + ":" + z3; zones[zk] = (zones[zk] || 0) + 1;
      if (z1 > 0 && z2 > 0 && z3 > 0) zonesAll++;
      consec[cc] = (consec[cc] || 0) + 1;
      var ac = acValue(d.front); acs[ac] = (acs[ac] || 0) + 1;
      if (i > 0) {
        var rf = 0, rb = 0;
        for (var kf = 0; kf < 5; kf++) if (draws[i - 1].front.indexOf(d.front[kf]) >= 0) rf++;
        for (var kb = 0; kb < 2; kb++) if (draws[i - 1].back.indexOf(d.back[kb]) >= 0) rb++;
        repF[rf] = (repF[rf] || 0) + 1; repB[rb] = (repB[rb] || 0) + 1;
      }
    }
    function mean(xs) { return xs.reduce(function (a, b) { return a + b; }, 0) / xs.length; }
    function std(xs) {
      var m = mean(xs), total = 0;
      for (var q = 0; q < xs.length; q++) total += (xs[q] - m) * (xs[q] - m);
      return Math.sqrt(total / (xs.length - 1));
    }
    function median(xs) {
      var s = xs.slice().sort(function (a, b) { return a - b; }); var h = Math.floor(s.length / 2);
      return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
    }
    var maxFrontFreq = 0, maxBackFreq = 0;
    for (n = 1; n <= 35; n++) maxFrontFreq = Math.max(maxFrontFreq, frontFreq[n]);
    for (n = 1; n <= 12; n++) maxBackFreq = Math.max(maxBackFreq, backFreq[n]);
    var hottestFront = [], hottestBack = [], frontOmitMaxNo = 1, backOmitMaxNo = 1, frontOmitMax = 0, backOmitMax = 0;
    for (n = 1; n <= 35; n++) {
      if (frontFreq[n] === maxFrontFreq) hottestFront.push(n);
      if (frontOmit[n] > frontOmitMax) { frontOmitMax = frontOmit[n]; frontOmitMaxNo = n; }
    }
    for (n = 1; n <= 12; n++) {
      if (backOmit[n] > backOmitMax) { backOmitMax = backOmit[n]; backOmitMaxNo = n; }
      hottestBack.push(n);
    }
    hottestBack.sort(function (a, b) { return backFreq[b] - backFreq[a] || a - b; });
    hottestBack = hottestBack.slice(0, 2);
    var frontCold = sortedKeys(frontFreq).filter(function (x) { return x >= 1; }).sort(function (a, b) { return frontFreq[a] - frontFreq[b] || a - b; }).slice(0, 3);
    var backCold = sortedKeys(backFreq).filter(function (x) { return x >= 1; }).sort(function (a, b) { return backFreq[a] - backFreq[b] || a - b; }).slice(0, 2);
    return {
      count: count, recentN: recentN, sums: sums, backSums: backSums,
      frontMeanSum: mean(sums), frontMedianSum: median(sums), frontMinSum: Math.min.apply(null, sums), frontMaxSum: Math.max.apply(null, sums), frontStd: std(sums),
      backMeanSum: mean(backSums), backMinSum: Math.min.apply(null, backSums), backMaxSum: Math.max.apply(null, backSums),
      frontFreq: frontFreq, backFreq: backFreq, frontRecent: frontRecent, backRecent: backRecent, frontOmit: frontOmit, backOmit: backOmit,
      maxFrontFreq: maxFrontFreq, maxBackFreq: maxBackFreq, hottestFront: hottestFront, hottestBack: hottestBack,
      frontCold: frontCold, backCold: backCold,
      longestFrontOmitNo: frontOmitMaxNo, longestFrontOmit: frontOmitMax, longestBackOmitNo: backOmitMaxNo, longestBackOmit: backOmitMax,
      oddCounts: odd, bigCounts: big, zones: zones, zonesAll: zonesAll,
      backOddCounts: bOdd, backBigCounts: bBig, consecutiveCounts: consec, acCounts: acs,
      frontRepeatCounts: repF, backRepeatCounts: repB
    };
  }

  var _frontCandidates = null;
  var _backCandidates = null;

  function frontCandidates() {
    if (_frontCandidates) return _frontCandidates;
    var list = [];
    for (var a = 1; a <= 31; a++) for (var b = a + 1; b <= 32; b++) for (var c = b + 1; c <= 33; c++)
      for (var d = c + 1; d <= 34; d++) for (var e = d + 1; e <= 35; e++) {
        var sum = a + b + c + d + e;
        if (sum < 65 || sum > 105) continue;
        var odd = (a & 1) + (b & 1) + (c & 1) + (d & 1) + (e & 1);
        if (odd < 2 || odd > 3) continue;
        var big = (a >= 18 ? 1 : 0) + (b >= 18 ? 1 : 0) + (c >= 18 ? 1 : 0) + (d >= 18 ? 1 : 0) + (e >= 18 ? 1 : 0);
        if (big < 2 || big > 3) continue;
        var z1 = (a <= 12 ? 1 : 0) + (b <= 12 ? 1 : 0) + (c <= 12 ? 1 : 0) + (d <= 12 ? 1 : 0) + (e <= 12 ? 1 : 0);
        var z2 = (a >= 13 && a <= 24 ? 1 : 0) + (b >= 13 && b <= 24 ? 1 : 0) + (c >= 13 && c <= 24 ? 1 : 0) + (d >= 13 && d <= 24 ? 1 : 0) + (e >= 13 && e <= 24 ? 1 : 0);
        var z3 = (a >= 25 ? 1 : 0) + (b >= 25 ? 1 : 0) + (c >= 25 ? 1 : 0) + (d >= 25 ? 1 : 0) + (e >= 25 ? 1 : 0);
        if (!z1 || !z2 || !z3) continue;
        var span = e - a;
        if (span < 18 || span > 32) continue;
        var consec = (b - a === 1 ? 1 : 0) + (c - b === 1 ? 1 : 0) + (d - c === 1 ? 1 : 0) + (e - d === 1 ? 1 : 0);
        if (consec > 1) continue;
        var nums = [a, b, c, d, e];
        if (acValue(nums) < 5) continue;
        list.push({nums: nums, recentSum: 0});
      }
    _frontCandidates = list;
    return list;
  }

  function backCandidates() {
    if (_backCandidates) return _backCandidates;
    var list = [];
    for (var a = 1; a <= 11; a++) for (var b = a + 1; b <= 12; b++) {
      var sum = a + b;
      if (sum < 9 || sum > 17) continue;
      if (((a & 1) + (b & 1)) !== 1) continue;
      if (((a >= 7 ? 1 : 0) + (b >= 7 ? 1 : 0)) !== 1) continue;
      list.push({nums: [a, b], recentSum: 0});
    }
    _backCandidates = list;
    return list;
  }

  function lexCompare(a, b) {
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
  }

  /**
   * Deterministic five-profile recommendation over the supplied draws.
   * Tie-break: score desc -> recent-10 sum desc -> numbers ascending.
   */
  function recommend(draws) {
    if (!draws || draws.length < 10) throw new Error("至少需要10期开奖数据");
    var count = draws.length, recentN = Math.min(10, count);
    var allF = new Array(36).fill(0), recF = new Array(36).fill(0), omitF = new Array(36).fill(count);
    var allB = new Array(13).fill(0), recB = new Array(13).fill(0), omitB = new Array(13).fill(count);
    for (var i = 0; i < count; i++) {
      var d = draws[i];
      for (var k = 0; k < 5; k++) {
        var f = d.front[k]; allF[f]++; if (i < recentN) recF[f]++; if (omitF[f] === count) omitF[f] = i;
      }
      for (var j = 0; j < 2; j++) {
        var b = d.back[j]; allB[b]++; if (i < recentN) recB[b]++; if (omitB[b] === count) omitB[b] = i;
      }
    }
    function maxOf(arr, hi) { var m = 0; for (var x = 1; x <= hi; x++) if (arr[x] > m) m = arr[x]; return m; }
    var maxAllF = maxOf(allF, 35), maxRecF = maxOf(recF, 35), maxOmitF = maxOf(omitF, 35);
    var maxAllB = maxOf(allB, 12), maxRecB = maxOf(recB, 12), maxOmitB = maxOf(omitB, 12);
    var fronts = frontCandidates(), backs = backCandidates();
    var result = [], used = {};
    for (var pi = 0; pi < PROFILES.length; pi++) {
      var prof = PROFILES[pi];
      var sf = fronts.map(function (c) {
        c.recentSum = recF[c.nums[0]] + recF[c.nums[1]] + recF[c.nums[2]] + recF[c.nums[3]] + recF[c.nums[4]];
        var score = 0, n;
        for (var q = 0; q < 5; q++) {
          n = c.nums[q];
          score += prof.all * allF[n] / maxAllF;
          if (maxRecF > 0) score += prof.recent * recF[n] / maxRecF;
          if (maxOmitF > 0) score += prof.omit * omitF[n] / maxOmitF;
        }
        return {score: score, c: c};
      });
      sf.sort(function (x, y) {
        if (y.score !== x.score) return y.score - x.score;
        if (y.c.recentSum !== x.c.recentSum) return y.c.recentSum - x.c.recentSum;
        return lexCompare(x.c.nums, y.c.nums);
      });
      var sb = backs.map(function (c) {
        c.recentSum = recB[c.nums[0]] + recB[c.nums[1]];
        var score = 0, n;
        for (var q = 0; q < 2; q++) {
          n = c.nums[q];
          score += prof.all * allB[n] / maxAllB;
          if (maxRecB > 0) score += prof.recent * recB[n] / maxRecB;
          if (maxOmitB > 0) score += prof.omit * omitB[n] / maxOmitB;
        }
        return {score: score, c: c};
      });
      sb.sort(function (x, y) {
        if (y.score !== x.score) return y.score - x.score;
        if (y.c.recentSum !== x.c.recentSum) return y.c.recentSum - x.c.recentSum;
        return lexCompare(x.c.nums, y.c.nums);
      });
      var selected = false;
      for (var fi = 0; fi < sf.length && !selected; fi++) {
        for (var bi = 0; bi < sb.length; bi++) {
          var p = {front: sf[fi].c.nums.slice(), back: sb[bi].c.nums.slice(), profile: prof.name, isSmart: true};
          var key = pickKey(p);
          if (used[key]) continue;
          used[key] = true; result.push(p); selected = true; break;
        }
      }
      if (!selected) throw new Error("推荐组合生成失败：" + prof.name);
    }
    return result;
  }

  var _crypto = (typeof globalThis !== "undefined" && globalThis.crypto) ? globalThis.crypto : (typeof window !== "undefined" ? window.crypto : null);
  var _rng = new Uint32Array(1);
  function randomInt(max) {
    if (_crypto && _crypto.getRandomValues) {
      var limit = Math.floor(4294967296 / max) * max, v;
      do { _crypto.getRandomValues(_rng); v = _rng[0]; } while (v >= limit);
      return v % max;
    }
    return Math.floor(Math.random() * max);
  }
  function drawNumbers(pool, take) {
    var values = [];
    for (var i = 1; i <= pool; i++) values.push(i);
    for (var k = values.length - 1; k > 0; k--) {
      var j = randomInt(k + 1), tmp = values[k]; values[k] = values[j]; values[j] = tmp;
    }
    return values.slice(0, take).sort(function (a, b) { return a - b; });
  }
  /** Cryptographically shuffled, sorted, distinct random simulation tickets. */
  function generateRandom(count, excludedKeys) {
    var used = {};
    (excludedKeys || []).forEach(function (k) { used[k] = true; });
    var out = [], guard = 0;
    while (out.length < count && guard < 10000) {
      guard++;
      var p = {front: drawNumbers(35, 5), back: drawNumbers(12, 2), profile: "随机", isSmart: false};
      var key = pickKey(p);
      if (used[key]) continue;
      used[key] = true; out.push(p);
    }
    if (out.length !== count) throw new Error("无法生成足够的不重复随机组合");
    return out;
  }

  /** Clipboard payloads intentionally contain numbers only — no labels, header or disclaimer. */
  function clipboardText(picks) {
    return picks.map(function (p) { return frontText(p.front) + " + " + backText(p.back); }).join("\n");
  }
  function referenceText(p) { return frontText(p.front) + " + " + backText(p.back); }

  return {
    API_URL: API_URL, MIRROR_URL: MIRROR_URL, PROFILES: PROFILES,
    pad2: pad2, frontText: frontText, backText: backText, pickKey: pickKey, cloneDraw: cloneDraw, clonePicks: clonePicks,
    isValidDraw: isValidDraw, validateDraws: validateDraws, normalizeOfficial: normalizeOfficial, normalizeMirrorCsv: normalizeMirrorCsv,
    parseCache: parseCache, makeCache: makeCache, acValue: acValue, shapeOf: shapeOf, shapeText: shapeText,
    computeStats: computeStats, recommend: recommend, generateRandom: generateRandom,
    clipboardText: clipboardText, referenceText: referenceText
  };
});
