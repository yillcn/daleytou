/* Mobile UI controller for the lottery PWA / WKWebView app. */
(function () {
  "use strict";

  var D = window.DLT;
  var EMB = window.DLT_EMBEDDED;
  if (!D || !EMB) {
    document.body.innerHTML = '<p style="padding:30px;font-family:sans-serif">应用资源加载失败，请重新打开。</p>';
    return;
  }

  var CACHE_KEY = "dlt.cache.v2";
  var SMART_KEY = "dlt.smart.v1";
  var $ = function (id) { return document.getElementById(id); };
  var state = {
    draws: [], stats: null, recommendations: [], picks: [],
    smartOn: true, sync: "loading", loading: false, lastSync: null, source: "embedded",
    lastAttempt: 0, lastError: "", activeView: "draws", toastTimer: null, copyTimer: null
  };

  function storageGet(key) { try { return window.localStorage.getItem(key); } catch (e) { return null; } }
  function storageSet(key, val) { try { window.localStorage.setItem(key, val); } catch (e) { /* file:// private mode */ } }
  function pad2(n) { return D.pad2(n); }
  function timeHM(d) { return pad2(d.getHours()) + ":" + pad2(d.getMinutes()); }
  function dateTime(d) {
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + timeHM(d);
  }
  function sum(arr) { var t = 0; for (var i = 0; i < arr.length; i++) t += arr[i]; return t; }
  function mean(arr) { return arr.length ? sum(arr) / arr.length : 0; }
  function pct(n, total) { return Math.round(n / total * 100); }
  function ball(n, back, size) { return '<span class="ball' + (back ? " blue" : "") + (size ? " " + size : "") + '">' + pad2(n) + "</span>"; }
  function ballsHtml(front, back) {
    return '<span class="nums-group">' + front.map(function (n) { return ball(n, false, "featured-size"); }).join("") + "</span>" +
      '<span class="plus">+</span><span class="nums-group">' + back.map(function (n) { return ball(n, true, "featured-size"); }).join("") + "</span>";
  }
  function pickBalls(front, back) {
    return '<span class="nums-group">' + front.map(function (n) { return ball(n, false, ""); }).join("") + "</span>" +
      '<span class="plus">+</span><span class="nums-group">' + back.map(function (n) { return ball(n, true, ""); }).join("") + "</span>";
  }
  function profileClass(name) {
    return {"均衡型": "balanced", "热号型": "hot", "近期型": "recent", "综合型": "mixed", "回补型": "backfill", "随机": ""}[name] || "";
  }

  function showToast(message) {
    var el = $("toast");
    el.textContent = message;
    el.classList.add("show");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { el.classList.remove("show"); }, 2900);
  }

  function markCopied(btn, original) {
    btn.textContent = "已复制";
    btn.classList.add("copied");
    clearTimeout(state.copyTimer);
    state.copyTimer = setTimeout(function () {
      btn.textContent = original;
      btn.classList.remove("copied");
    }, 1600);
  }

  /* ---------- Startup / cache ---------- */
  function refreshDerived() {
    state.stats = D.computeStats(state.draws);
    state.recommendations = D.recommend(state.draws);
  }

  function loadInitial() {
    state.smartOn = storageGet(SMART_KEY) !== "0";
    var cached = D.parseCache(storageGet(CACHE_KEY));
    if (cached) {
      state.draws = cached.draws;
      state.lastSync = new Date(cached.fetchedAt);
      // This session starts from local storage; a successful refresh will mark the
      // live origin again as official or mirror.
      state.source = "cache";
    } else {
      state.draws = EMB.draws.map(D.cloneDraw);
      state.lastSync = new Date(EMB.fetchedAt);
      state.source = "embedded";
    }
    refreshDerived();
    state.picks = state.smartOn ? D.clonePicks(state.recommendations) : D.generateRandom(5);
  }

  /* ---------- Background refresh from official API (CORS enabled upstream) ---------- */
  function setLoading(flag) {
    state.loading = flag;
    var btn = $("refreshBtn");
    btn.disabled = flag;
    btn.classList.toggle("is-loading", flag);
    renderSync();
  }

  function fetchWithTimeout(url, asJson, timeoutMs) {
    var controller = (typeof AbortController !== "undefined") ? new AbortController() : null;
    var timer = setTimeout(function () { if (controller) controller.abort(); }, timeoutMs);
    var options = {method: "GET", cache: "no-store", headers: {"Accept": asJson ? "application/json" : "text/plain"}};
    if (controller) options.signal = controller.signal;
    return fetch(url, options).then(function (resp) {
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      return asJson ? resp.json() : resp.text();
    }).then(function (data) {
      clearTimeout(timer);
      return data;
    }).catch(function (err) {
      clearTimeout(timer);
      throw err;
    });
  }

  function finishRefresh(fresh, source) {
    var wasSmart = state.smartOn;
    state.draws = fresh;
    state.lastSync = new Date();
    state.stats = D.computeStats(fresh);
    state.recommendations = D.recommend(fresh);
    if (wasSmart) state.picks = D.clonePicks(state.recommendations);
    state.source = source;
    storageSet(CACHE_KEY, D.makeCache(state.lastSync.toISOString(), fresh, source));
    state.sync = "online";
    state.lastError = "";
    renderAll();
    showToast(wasSmart ? "新开奖数据已载入 · 五组推荐已实时更新" : "新开奖数据已载入");
  }

  function beginRefresh(userInitiated) {
    if (state.loading) return;
    state.lastAttempt = Date.now();
    setLoading(true);
    // 1) Official sporttery endpoint first.
    // 2) For file:// WKWebView pages, where the official CDN may reject a null Origin,
    //    fall back to a CORS-enabled daily mirror of the official DLT draw list.
    // 3) If both fail, keep using the last valid local cache/embedded snapshot.
    fetchWithTimeout(D.API_URL, true, 13000).then(function (payload) {
      finishRefresh(D.normalizeOfficial(payload), "official");
      setLoading(false);
    }).catch(function (officialError) {
      fetchWithTimeout(D.MIRROR_URL, false, 13000).then(function (text) {
        finishRefresh(D.normalizeMirrorCsv(text), "mirror");
        setLoading(false);
      }).catch(function () {
        state.sync = "offline";
        state.lastError = (officialError && officialError.message) ? officialError.message : String(officialError);
        renderSync();
        if (userInitiated) showToast("同步失败，继续使用本地开奖数据");
        setLoading(false);
      });
    });
  }

  /* ---------- Render: header ---------- */
  function renderSync() {
    var dot = $("syncDot"), txt = $("syncText"), last = $("lastSyncText");
    if (state.loading) {
      dot.className = "sync-dot loading";
      txt.textContent = "正在同步官方数据…";
    } else if (state.sync === "online") {
      dot.className = "sync-dot";
      txt.textContent = state.source === "mirror" ? "镜像数据 · 已同步" : "官方数据 · 已同步";
    } else {
      dot.className = "sync-dot offline";
      txt.textContent = "离线数据 · 点刷新重试";
    }
    last.textContent = state.lastSync ? "· " + timeHM(state.lastSync) + " 更新" : "";
  }

  function renderFeatured() {
    var p = state.recommendations[0], s = D.shapeOf(p);
    $("featured").innerHTML =
      '<div class="featured-top"><div><div class="eyebrow featured-eyebrow">本期首选 · 5+2</div>' +
      '<h1 class="featured-title">' + p.profile + '<small>统计模型</small></h1></div><span class="live-badge">实时演算</span></div>' +
      '<div class="featured-balls" aria-label="首选号码 前区 ' + p.front.join(" ") + " 后区 " + p.back.join(" ") + '">' + ballsHtml(p.front, p.back) + "</div>" +
      '<div class="featured-metrics">和值 <b>' + s.frontSum + "</b> · 奇偶 <b>" + s.odd + ":" + s.even + "</b> · 三区 <b>" + s.z1 + ":" + s.z2 + ":" + s.z3 +
      "</b> · 跨度 <b>" + s.span + "</b> · AC <b>" + s.ac + "</b></div>" +
      '<div class="featured-foot"><span class="featured-note">基于当前' + state.draws.length + "期历史数据评分</span>" +
      '<button class="copy-chip" type="button" data-copy="reference">复制首选</button></div>';
  }

  function renderQuickStats() {
    var st = state.stats;
    var hotFront = st.hottestFront.map(pad2).join(" ");
    var hb = st.hottestBack;
    var cards = [
      {label: "前区平均和值", value: st.frontMeanSum.toFixed(1), sub: "中位 " + st.frontMedianSum + " · " + st.frontMinSum + "–" + st.frontMaxSum, small: false},
      {label: "前区最热号码", value: hotFront, sub: "各出现 " + st.maxFrontFreq + " 次", small: true},
      {label: "后区最热号码", value: pad2(hb[0]) + " · " + pad2(hb[1]), sub: st.backFreq[hb[0]] + " 次 / " + st.backFreq[hb[1]] + " 次", small: false},
      {label: "当前遗漏最久", value: pad2(st.longestFrontOmitNo) + " / " + pad2(st.longestBackOmitNo), sub: "前区" + st.longestFrontOmit + "期 · 后区" + st.longestBackOmit + "期", small: false}
    ];
    $("quickStats").innerHTML = cards.map(function (c) {
      return '<div class="stat-card"><div class="stat-label">' + c.label + '</div><div class="stat-value' + (c.small ? " small" : "") + '">' + c.value +
        '</div><div class="stat-sub">' + c.sub + "</div></div>";
    }).join("");
  }

  function renderHistory() {
    var ds = state.draws;
    $("historySub").textContent = "第" + ds[ds.length - 1].issue + "期 — 第" + ds[0].issue + "期 · 最新在前";
    $("historyCount").textContent = "共 " + ds.length + " 期";
    $("historyList").innerHTML = ds.map(function (d, i) {
      var latest = i === 0;
      return '<article class="draw-row' + (latest ? " latest" : "") + '" aria-label="第' + d.issue + "期 " + d.date + '">' +
        '<div class="draw-top"><span class="draw-issue">' + d.issue + (latest ? '<span class="latest-tag">最新</span>' : "") + "</span>" +
        '<time class="draw-date">' + d.date + '</time><span class="draw-sum">和值 <b>' + sum(d.front) + "</b></span></div>" +
        '<div class="draw-balls">' + pickBalls(d.front, d.back) + "</div></article>";
    }).join("");
  }

  function renderPicks() {
    var toggle = $("smartToggle");
    toggle.checked = state.smartOn;
    $("modeDesc").textContent = state.smartOn
      ? "已开启 · 按近" + state.draws.length + "期开奖数据实时演算，五种统计偏好各出一组（最新第" + state.draws[0].issue + "期）。"
      : "已关闭 · 五组号码独立随机生成，点击“换一组”可单独重选。";
    $("modeTitle").textContent = state.smartOn ? "历史数据驱动" : "随机模拟选号";
    $("actionBtn").textContent = state.smartOn ? "重新演算" : "全部机选";
    $("copyFiveBtn").classList.remove("copied");
    $("copyFiveBtn").textContent = "复制五组";
    $("picksList").innerHTML = state.picks.map(function (p, i) {
      var s = D.shapeOf(p);
      var first = state.smartOn && i === 0;
      var head = '<span class="group-no">第' + (i + 1) + '组</span><span class="profile-tag ' + profileClass(state.smartOn ? p.profile : "随机") + '">' +
        (state.smartOn ? p.profile : "随机") + "</span>" + (first ? '<span class="first-mark">本期首选</span>' : "") +
        '<span class="pick-head-spacer"></span>';
      if (!state.smartOn) head += '<button class="mini-btn" type="button" data-reroll="' + i + '" aria-label="第' + (i + 1) + '组换一组">换一组</button>';
      return '<article class="pick-card' + (first ? " first" : "") + '" data-pick="' + i + '" aria-label="第' + (i + 1) + "组 " +
        (state.smartOn ? p.profile : "随机") + " 前区 " + p.front.join(" ") + " 后区 " + p.back.join(" ") + '">' +
        '<div class="pick-head">' + head + '</div><div class="pick-balls">' + pickBalls(p.front, p.back) + "</div>" +
        '<div class="pick-metrics">' + D.shapeText(p) + " · AC " + s.ac + "</div></article>";
    }).join("");
  }

  /* ---------- Render: analysis view ---------- */
  function barsHtml(st, back) {
    var out = [], hi = back ? st.maxBackFreq : st.maxFrontFreq, n, f;
    var maxN = back ? 12 : 35;
    for (n = 1; n <= maxN; n++) {
      f = back ? st.backFreq[n] : st.frontFreq[n];
      var cls = f === hi ? " hot" : (f >= hi - (back ? 3 : 2) ? " warm" : "");
      var h = Math.max(5, Math.round(f / hi * 88));
      out.push('<div class="bar-col" title="' + pad2(n) + "：50期" + f + "次，近10期" + (back ? st.backRecent[n] : st.frontRecent[n]) + "次，遗漏" +
        (back ? st.backOmit[n] : st.frontOmit[n]) + '期"><div class="bar-count">' + f + '</div><div class="bar-track"><div class="bar-fill' + cls +
        '" style="height:' + h + 'px"></div></div><div class="bar-label">' + pad2(n) + "</div></div>");
    }
    return out.join("");
  }

  function freqCells(st, back) {
    var out = [], maxN = back ? 12 : 35;
    for (var n = 1; n <= maxN; n++) {
      var f = back ? st.backFreq[n] : st.frontFreq[n];
      var r = back ? st.backRecent[n] : st.frontRecent[n];
      var om = back ? st.backOmit[n] : st.frontOmit[n];
      var cls = "";
      if (back && f === st.maxBackFreq) cls = " hot-blue";
      if (!back && f === st.maxFrontFreq) cls = " hot";
      out.push('<div class="freq-cell' + cls + '"><b>' + pad2(n) + "</b><span>" + f + "次 · 近" + r + '期</span><span>遗漏' + om + "期</span></div>");
    }
    return out.join("");
  }

  function renderAnalysis() {
    var st = state.stats, p = state.recommendations[0], s = D.shapeOf(p), count = st.count;
    var odd23 = (st.oddCounts[2] || 0) + (st.oddCounts[3] || 0);
    var big23 = (st.bigCounts[2] || 0) + (st.bigCounts[3] || 0);
    var zoneKeys = Object.keys(st.zones).sort(function (a, b) { return st.zones[b] - st.zones[a]; });
    var spans = state.draws.map(function (d) { return d.front[4] - d.front[0]; });
    var acTotal = 0, acAtLeast5 = 0, acMode = 6, acModeCount = st.acCounts[6] || 0, k;
    for (k in st.acCounts) if (Object.prototype.hasOwnProperty.call(st.acCounts, k)) {
      var kv = Number(k); acTotal += kv * st.acCounts[k]; if (kv >= 5) acAtLeast5 += st.acCounts[k];
    }
    var consecNone = st.consecutiveCounts[0] || 0;
    var consecAtLeast2 = count - consecNone - (st.consecutiveCounts[1] || 0);
    var repFront0 = st.frontRepeatCounts[0] || 0, repFront1 = st.frontRepeatCounts[1] || 0, repFront2 = st.frontRepeatCounts[2] || 0;
    var repBack0 = st.backRepeatCounts[0] || 0, repBack1 = st.backRepeatCounts[1] || 0;
    var hb0 = st.hottestBack[0], hb1 = st.hottestBack[1];
    var freqRank = [];
    for (var n = 1; n <= 35; n++) freqRank.push(n);
    freqRank.sort(function (a, b) { return st.frontFreq[b] - st.frontFreq[a] || a - b; });
    var top10 = {}; for (k = 0; k < 10; k++) top10[freqRank[k]] = true;
    var allTop10 = p.front.every(function (x) { return top10[x]; });
    var topHot = st.hottestFront;
    var pickFreq = sum(p.front.map(function (x) { return st.frontFreq[x]; }));
    var maxOmitNo = p.front[0];
    p.front.forEach(function (x) { if (st.frontOmit[x] > st.frontOmit[maxOmitNo]) maxOmitNo = x; });
    var maxOmit = st.frontOmit[maxOmitNo], omitRank = 1;
    for (n = 1; n <= 35; n++) if (st.frontOmit[n] > maxOmit) omitRank++;
    var consecPairs = 0;
    for (k = 1; k < 5; k++) if (p.front[k] - p.front[k - 1] === 1) consecPairs++;
    var backHotNames = pad2(p.back[0]) + "（" + st.backFreq[p.back[0]] + "次）与 " + pad2(p.back[1]) + "（" + st.backFreq[p.back[1]] + "次）";
    var backPairSeen = 0;
    state.draws.forEach(function (d) { if (d.back[0] === p.back[0] && d.back[1] === p.back[1]) backPairSeen++; });

    var kpi = [
      ["前区和值均值", st.frontMeanSum.toFixed(1), "中位 " + st.frontMedianSum + " · 区间 " + st.frontMinSum + "–" + st.frontMaxSum, false],
      ["前区最热号码", topHot.map(pad2).join(" "), "各出现 " + st.maxFrontFreq + " 次", true],
      ["后区最热号码", pad2(hb0) + " · " + pad2(hb1), st.backFreq[hb0] + " 次 / " + st.backFreq[hb1] + " 次", false],
      ["当前遗漏最久", pad2(st.longestFrontOmitNo) + " / " + pad2(st.longestBackOmitNo), "前区" + st.longestFrontOmit + "期 · 后区" + st.longestBackOmit + "期", false]
    ];

    var html = '';
    html += '<section class="analysis-card"><h2>50期数据速览</h2><p class="lead">样本：第' + state.draws[state.draws.length - 1].issue + "期至第" + state.draws[0].issue +
      "期，10个前区号码位/期用于统计。以下为描述性统计，不是未来趋势。</p>" +
      '<div class="kpi-grid">' + kpi.map(function (x) {
        return '<div class="kpi"><div class="kpi-label">' + x[0] + '</div><div class="kpi-value' + (x[3] ? " small" : "") + '">' + x[1] +
          '</div><div class="kpi-sub">' + x[2] + "</div></div>";
      }).join("") + "</div>" +
      '<div class="chart-title"><span>前区 01–35 出现次数</span><small>左右滑动看全图</small></div>' +
      '<div class="chart-scroll"><div class="bars">' + barsHtml(st, false) + "</div></div>" +
      '<div class="chart-title"><span>后区 01–12 出现次数</span><small>50期 · 共100个号位</small></div>' +
      '<div class="bars blue">' + barsHtml(st, true) + "</div>" +
      '<div class="hot-list">' +
      '<div class="hot-line"><span class="tag red">热号</span><span>前区 ' + topHot.map(pad2).join(" / ") + " 各 " + st.maxFrontFreq + " 次；后区 " + pad2(hb0) + " " + st.backFreq[hb0] + " 次、" + pad2(hb1) + " " + st.backFreq[hb1] + " 次。</span></div>" +
      '<div class="hot-line"><span class="tag gold">冷号</span><span>前区 ' + st.frontCold.map(pad2).join(" / ") + " 仅 " + st.frontCold.map(function (x) { return st.frontFreq[x]; }).join(" / ") + " 次；后区 " + st.backCold.map(pad2).join(" / ") + " 较少（" + st.backCold.map(function (x) { return st.backFreq[x] + "次"; }).join("、") + "）。</span></div>" +
      '<div class="hot-line"><span class="tag green">遗漏</span><span>前区 ' + pad2(st.longestFrontOmitNo) + "（" + st.longestFrontOmit + "期）、" + pad2(14) + "（" + st.frontOmit[14] + "期）；后区 " + pad2(st.longestBackOmitNo) + "（" + st.longestBackOmit + "期）。</span></div>" +
      "</div></section>";

    html += '<section class="analysis-card"><h2>本期首选：为什么是这组</h2><p class="lead">' + p.profile + "偏好：长期频次为主，留三成权重给当前遗漏。前区五码在50期共出现 <b>" + pickFreq + "次</b>" +
      (allTop10 ? "，全部位于频次前10。" : "。") + "</p>" +
      '<div class="reasons">' +
      '<div class="reason"><strong>热号打底</strong><span>' + topHot.map(pad2).join("、") + " 各出现 " + st.maxFrontFreq + " 次，并列前区第一热；首选中的 " +
      p.front.filter(function (x) { return topHot.indexOf(x) >= 0; }).map(pad2).join("、") + " 就在其中。</span></div>" +
      '<div class="reason"><strong>遗漏补位</strong><span>' + pad2(maxOmitNo) + " 已连续 " + maxOmit + " 期未出，是前区第" + omitRank + "长遗漏；它同时在50期出现过 " + st.frontFreq[maxOmitNo] + " 次，并非只盯着最冷号。</span></div>" +
      '<div class="reason"><strong>形态均衡</strong><span>和值 ' + s.frontSum + "（50期均值 " + st.frontMeanSum.toFixed(1) + "）；奇偶 " + s.odd + ":" + s.even + "；三区 " + s.z1 + ":" + s.z2 + ":" + s.z3 +
      "；跨度 " + s.span + "；AC " + s.ac + "；" + (consecPairs ? "一组连号" : "无连号") + "。</span></div></div>" +
      "<h3>首选号码逐号依据</h3><div class=\"table-scroll\"><table class=\"data-table read-table\"><thead><tr><th>号码</th><th>位置</th><th>50期</th><th>近10期</th><th>遗漏</th><th>最近出现</th></tr></thead><tbody>" +
      p.front.map(function (x) {
        return '<tr><td>' + ball(x, false, "sm") + '</td><td>前区</td><td>' + st.frontFreq[x] + " 次</td><td>" + st.frontRecent[x] + " 次</td><td>" + st.frontOmit[x] +
          " 期</td><td>第" + state.draws[st.frontOmit[x]].issue + "期</td></tr>";
      }).join("") + p.back.map(function (x) {
        return '<tr><td>' + ball(x, true, "sm") + '</td><td>后区</td><td>' + st.backFreq[x] + " 次</td><td>" + st.backRecent[x] + " 次</td><td>" + st.backOmit[x] +
          " 期</td><td>第" + state.draws[st.backOmit[x]].issue + "期</td></tr>";
      }).join("") + '</tbody></table></div><p class="source-note">后区 ' + backHotNames + " 是样本内出现次数最多的两码；首选后区和值 " + s.backSum + "，50期后区均值 " +
      st.backMeanSum.toFixed(2) + "，且一奇一偶、一小一大。" + (backPairSeen === 0 ? "这组后区搭配在样本50期内未同时出现过。" : "这组后区搭配在样本内出现过 " + backPairSeen + " 次。") + "</p></section>";

    html += '<section class="analysis-card"><h2>五组智能推荐怎么算</h2><p class="lead">只用三件事：50期总出现次数、近10期出现次数、当前连续遗漏期数。每个因子先除以该因子在全部号码中的最大值，再加权求和。</p>' +
      '<div class="formula-box"><span class="gold">前区得分</span> = 权重<sub>频次</sub> × 50期频次/11 + 权重<sub>近期</sub> × 近10期频次/5 + 权重<sub>遗漏</sub> × 当前遗漏/20<br>' +
      '<span class="bluec">后区得分</span> = 权重<sub>频次</sub> × 50期频次/15 + 权重<sub>近期</sub> × 近10期频次/3 + 权重<sub>遗漏</sub> × 当前遗漏/13<br>' +
      "在满足形态约束的组合中枚举取总分最高；同分先看近10期活跃度，再按号码升序。若整注重复则顺延下一候选。</div>" +
      '<div class="table-scroll"><table class="data-table weights-table"><thead><tr><th>策略</th><th>前区 频次/近期/遗漏</th><th>后区 频次/近期/遗漏</th></tr></thead><tbody>' +
      D.PROFILES.map(function (pr) {
        return "<tr><td class=\"strong\">" + pr.name + "</td><td>" + pr.all.toFixed(2) + " / " + pr.recent.toFixed(2) + " / " + pr.omit.toFixed(2) +
          "</td><td>" + pr.all.toFixed(2) + " / " + pr.recent.toFixed(2) + " / " + pr.omit.toFixed(2) + "</td></tr>";
      }).join("") + "</tbody></table></div>" +
      "<h3>五组共用的形态约束</h3><ul class=\"constraints\">" +
      "<li>前区和值位于 65–105</li><li>奇数个数为 2 或 3</li><li>大号（18–35）个数为 2 或 3</li>" +
      "<li>三个区间（1–12、13–24、25–35）都有号</li><li>跨度位于 18–32；连号最多 1 组</li>" +
      "<li>AC 值（任意两码不同差值数减 4）≥ 5</li><li>后区和值 9–17，一奇一偶、一小一大</li></ul>" +
      '<p class="source-note">权重与评分完全客户端实时计算，不依赖云端模型；改变开奖数据后结果会重新演算。最近一次计算：' + (state.lastSync ? dateTime(state.lastSync) : "—") + "。</p></section>";

    html += '<section class="analysis-card"><h2>50期形态分布</h2><ul class="insight-list">' +
      "<li><b>奇偶：</b>前区奇数 3 个出现 " + (st.oddCounts[3] || 0) + " 期、2 个出现 " + (st.oddCounts[2] || 0) + " 期，合计 " + odd23 + "/" + count + "（" + pct(odd23, count) + "%）；全奇全偶共 " + ((st.oddCounts[0] || 0) + (st.oddCounts[5] || 0)) + " 期。</li>" +
      "<li><b>大小：</b>以 18–35 为大号，2 个大号 " + (st.bigCounts[2] || 0) + " 期、3 个大号 " + (st.bigCounts[3] || 0) + " 期，合计 " + big23 + "/" + count + "（" + pct(big23, count) + "%）。</li>" +
      "<li><b>三区：</b>三个区间都有号的期数 " + st.zonesAll + "/" + count + "（" + pct(st.zonesAll, count) + "%）；最常见形态是 " + zoneKeys.slice(0, 2).map(function (z) { return z + "（" + st.zones[z] + "期）"; }).join("、") + "。</li>" +
      "<li><b>跨度：</b>均值 " + mean(spans).toFixed(1) + "，最小 " + Math.min.apply(null, spans) + "、最大 " + Math.max.apply(null, spans) + "。</li>" +
      "<li><b>连号：</b>" + consecNone + "/" + count + " 期没有连号，" + (st.consecutiveCounts[1] || 0) + " 期有一组连号，" + consecAtLeast2 + " 期有两组或以上。</li>" +
      "<li><b>重号：</b>与上期前区重 0 / 1 / 2 个的期数分别为 " + repFront0 + " / " + repFront1 + " / " + repFront2 + "；后区不重号 " + repBack0 + " 期、重 1 码 " + repBack1 + " 期。</li>" +
      "<li><b>AC：</b>均值 " + (acTotal / count).toFixed(2) + "，AC=6 出现 " + acModeCount + "/" + count + "（" + pct(acModeCount, count) + "%），AC≥5 共 " + acAtLeast5 + "/" + count + "（" + pct(acAtLeast5, count) + "%）。首选 AC=" + s.ac + "。</li>" +
      "<li><b>后区：</b>和值均值 " + st.backMeanSum.toFixed(2) + "、区间 " + st.backMinSum + "–" + st.backMaxSum + "；一奇一偶 " + (st.backOddCounts[1] || 0) + "/" + count + "（" + pct(st.backOddCounts[1] || 0, count) + "%）；一小一大 " + (st.backBigCounts[1] || 0) + "/" + count + "（" + pct(st.backBigCounts[1] || 0, count) + "%）。首选后区同时符合。</li>" +
      '</ul><details class="freq-details"><summary>展开逐号统计：频次、近10期与当前遗漏</summary>' +
      '<div class="freq-block"><div class="freq-title">前区 01–35</div><div class="freq-grid">' + freqCells(st, false) + "</div></div>" +
      '<div class="freq-block"><div class="freq-title">后区 01–12</div><div class="freq-grid back">' + freqCells(st, true) + "</div></div></details></section>";

    var sourceLabel = state.source === "mirror" ? "官方开奖数据开源镜像（raw.githubusercontent.com/ai-caipiao）"
      : state.source === "official" ? "中国体育彩票官方开奖接口（sporttery.cn）"
      : state.source === "cache" ? "本地同步缓存（官方接口 / 开源镜像）" : "内置50期快照（来源：中国体育彩票官方接口）";
    html += '<div class="warn-banner"><b>重要说明：</b>大乐透每期开奖都是独立随机事件，任何历史频率、遗漏或“冷热”都不会提高单注中奖概率。以上五组是统计规则生成的娱乐号码，不是中奖预测。单注命中一等奖的理论概率为 1 / 21,425,712。</div>' +
      '<div class="source-block">当前数据来源：' + sourceLabel + "<br>开奖快照：第" + state.draws[state.draws.length - 1].issue + "期 — 第" + state.draws[0].issue + "期 · " + (state.lastSync ? dateTime(state.lastSync) : "") +
      "<br>本应用仅作数据展示和娱乐模拟，不提供购彩、代购或投注服务。请理性参与。</div>";
    $("analysisContent").innerHTML = html;
  }

  function renderAll() {
    renderSync();
    renderFeatured();
    renderQuickStats();
    renderHistory();
    renderPicks();
    renderAnalysis();
  }

  /* ---------- Clipboard: only numeric tickets, never labels ---------- */
  function legacyCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "-9999px";
    ta.style.opacity = "0";
    ta.style.fontSize = "16px";
    document.body.appendChild(ta);
    var ok = false;
    try {
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      ok = document.execCommand("copy");
    } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return true; }).catch(function () { return legacyCopy(text); });
    }
    return Promise.resolve(legacyCopy(text));
  }

  function doCopy(kind, btn, originalText) {
    var text = kind === "reference" ? D.referenceText(state.recommendations[0]) : D.clipboardText(state.picks);
    copyText(text).then(function (ok) {
      if (ok) {
        markCopied(btn, originalText);
        showToast(kind === "reference" ? "首选号码已复制" : "五组号码已复制");
      } else {
        showToast("复制失败，请稍后重试");
      }
    });
  }

  /* ---------- Events ---------- */
  function switchView(name, fromHash) {
    if (["draws", "picks", "analysis"].indexOf(name) < 0) name = "draws";
    state.activeView = name;
    var views = document.querySelectorAll(".view"), tabs = document.querySelectorAll(".tab-btn");
    for (var i = 0; i < views.length; i++) views[i].classList.toggle("active", views[i].getAttribute("data-view") === name);
    for (var j = 0; j < tabs.length; j++) {
      var on = tabs[j].getAttribute("data-view") === name;
      tabs[j].classList.toggle("active", on);
      tabs[j].setAttribute("aria-selected", on ? "true" : "false");
    }
    if (!fromHash) {
      try { history.replaceState(null, "", "#" + name); } catch (e) { }
    }
    window.scrollTo(0, 0);
  }

  function bindEvents() {
    var tabs = document.querySelectorAll(".tab-btn");
    for (var i = 0; i < tabs.length; i++) {
      (function (b) {
        b.addEventListener("click", function () { switchView(b.getAttribute("data-view"), false); });
      })(tabs[i]);
    }
    window.addEventListener("hashchange", function () { switchView((location.hash || "#draws").slice(1), true); });

    $("refreshBtn").addEventListener("click", function () { beginRefresh(true); });
    $("featured").addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("[data-copy]") : null;
      if (btn) doCopy("reference", btn, "复制首选");
    });
    $("smartToggle").addEventListener("change", function () {
      state.smartOn = $("smartToggle").checked;
      storageSet(SMART_KEY, state.smartOn ? "1" : "0");
      if (state.smartOn) {
        state.recommendations = D.recommend(state.draws);
        state.picks = D.clonePicks(state.recommendations);
        renderFeatured();
        showToast("已开启智能推荐 · 五组已实时演算");
      } else {
        state.picks = D.generateRandom(5);
        showToast("已切换为随机模拟 · 五组均为随机号码");
      }
      renderPicks();
    });
    $("actionBtn").addEventListener("click", function () {
      if (state.smartOn) {
        state.recommendations = D.recommend(state.draws);
        state.picks = D.clonePicks(state.recommendations);
        renderFeatured();
        renderPicks();
        showToast("已按当前最新开奖数据重新演算");
      } else {
        state.picks = D.generateRandom(5);
        renderPicks();
        showToast("已全部机选 · 五组均为新的随机号码");
      }
    });
    $("copyFiveBtn").addEventListener("click", function () { doCopy("five", $("copyFiveBtn"), "复制五组"); });
    $("picksList").addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("[data-reroll]") : null;
      if (!btn || state.smartOn) return;
      var idx = Number(btn.getAttribute("data-reroll"));
      var exclude = state.picks.filter(function (_, i) { return i !== idx; }).map(D.pickKey);
      state.picks[idx] = D.generateRandom(1, exclude)[0];
      renderPicks();
      showToast("第" + (idx + 1) + "组已重新随机生成");
    });
  }

  function init() {
    loadInitial();
    bindEvents();
    renderAll();
    var initial = (location.hash || "").replace("#", "");
    switchView(initial || "draws", true);
    setTimeout(function () { beginRefresh(false); }, 320);
    setInterval(function () { beginRefresh(false); }, 30 * 60 * 1000);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && Date.now() - state.lastAttempt > 30 * 60 * 1000) beginRefresh(false);
    });
    if ("serviceWorker" in navigator && /^https?:/.test(location.protocol) && location.search.indexOf("nosw=1") < 0) {
      window.addEventListener("load", function () {
        navigator.serviceWorker.register("sw.js").catch(function () { });
      });
    }
    window.__DLT_APP__ = {
      getState: function () { return state; },
      refresh: beginRefresh,
      switchView: switchView,
      copyText: copyText
    };
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
