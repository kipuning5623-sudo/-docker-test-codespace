
(function () {
  "use strict";

  var API = 'https://api.bitget.com/api/v2/mix/market';
  var Q = 'symbol=BTCUSDT&productType=USDT-FUTURES';
  var BINANCE_DAILY = 'https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=10';
  var LIMIT = { '1m': 600, '5m': 800, '15m': 800, '1H': 800, '4H': 600, '1D': 400 };
  var KEY_CFG = 'btcChart.sop.v2.cfg';
  var KEY_MANUAL = 'btcChart.sop.v2.manual';

  // 표시 시간대(초). 타임스탬프를 이만큼 옮겨 축에 현지 시각이 찍히게 함
  var TZ = -new Date().getTimezoneOffset() * 60;
  var DAY = 86400000;

  var Y8_RATIO = 0.854;   // 리테스트(리테) = 어제 일봉 저가 + 85.4% × 범위
  var Y8_FALLBACK = 48091;

  var $ = function (id) { return document.getElementById(id); };
  window.__chartErrors = [];
  window.addEventListener('error', function (e) { window.__chartErrors.push(String(e.message || e.type)); });
  window.addEventListener('unhandledrejection', function (e) { window.__chartErrors.push('promise: ' + String(e.reason && e.reason.message || e.reason)); });

  var state = {
    g: '1H', price: null, chg: null, rate: 1350,
    data: [], hourly: [],
    sop: [], sopReady: false,
    hidden: {}, touched: {},
    cfg: { windowHours: 96, includeOpen: false },
    retest: null, retestManual: null, retestOn: true,
    manual: [],
    includeAll: false,
    waveOn: true, waveMode: 'view', wave: null
  };

  var chart = null, series = null;
  var sopObjs = {}, retestObj = null, manualObjs = {}, lineObjs = {}, waveObjs = {};
  var msgTimer = null, lastRange = null, rangeGuard = 0;
  var paintQueued = false, booted = false, loadedG = null, sopSig = '', waveSig = '';

  function num(v) { return Number(v); }
  function fmt(v, d) {
    if (v == null || !isFinite(v)) return '—';
    d = (d == null) ? 1 : d;
    return num(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function clock(d) { return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()); }
  function hhmm(ts) {
    var d = new Date(ts);
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + '시';
  }
  function utcDayStart(ms) { return Math.floor(ms / DAY) * DAY; }

  /* ---------- 저장 ---------- */
  function loadCfg() {
    var raw = null;
    try { raw = JSON.parse(localStorage.getItem(KEY_CFG) || 'null'); } catch (e) { raw = null; }
    if (raw && typeof raw === 'object') {
      if (['1m', '5m', '15m', '1H', '4H', '1D'].indexOf(raw.g) >= 0) state.g = raw.g;
      if ([48, 96, 168, 240].indexOf(Number(raw.windowHours)) >= 0) state.cfg.windowHours = Number(raw.windowHours);
      state.cfg.includeOpen = !!raw.includeOpen;
      state.retestOn = raw.retestOn !== false;
      state.retestManual = (isFinite(Number(raw.retestManual)) && Number(raw.retestManual) > 0) ? Number(raw.retestManual) : null;
      state.waveOn = raw.waveOn !== false;
      if (raw.waveMode === 'recent' || raw.waveMode === 'view') state.waveMode = raw.waveMode;
      if (raw.hidden && typeof raw.hidden === 'object') state.hidden = raw.hidden;
    }
  }
  function saveCfg() {
    try {
      localStorage.setItem(KEY_CFG, JSON.stringify({
        g: state.g,
        windowHours: state.cfg.windowHours,
        includeOpen: state.cfg.includeOpen,
        retestOn: state.retestOn,
        retestManual: state.retestManual,
        waveOn: state.waveOn,
        waveMode: state.waveMode,
        hidden: state.hidden
      }));
    } catch (e) {}
  }
  function loadManual() {
    var raw = null;
    try { raw = JSON.parse(localStorage.getItem(KEY_MANUAL) || 'null'); } catch (e) { raw = null; }
    if (!raw || !raw.length) { state.manual = []; return; }
    state.manual = raw.filter(function (x) {
      return x && typeof x.name === 'string' && isFinite(Number(x.price));
    }).map(function (x, i) {
      return {
        id: String(x.id || ('m' + Date.now() + i)),
        name: String(x.name).slice(0, 20),
        price: Number(x.price),
        color: /^#[0-9a-fA-F]{6}$/.test(String(x.color)) ? x.color : '#38bdf8',
        dash: !!x.dash,
        on: x.on !== false
      };
    });
  }
  function saveManual() {
    try { localStorage.setItem(KEY_MANUAL, JSON.stringify(state.manual)); } catch (e) {}
  }

  /* ---------- 차트 ---------- */
  function buildChart() {
    var LWC = window.LightweightCharts;
    if (!LWC) {
      showMsg('차트 라이브러리를 불러오지 못했어요. 새로고침해 주세요.');
      return false;
    }
    var el = $('chart');
    chart = LWC.createChart(el, {
      layout: {
        background: { type: 'solid', color: '#0b0f14' },
        textColor: '#9fb3c6',
        fontFamily: 'Pretendard,-apple-system,"Apple SD Gothic Neo","Noto Sans KR",sans-serif',
        fontSize: 11
      },
      grid: { vertLines: { color: '#131d27' }, horzLines: { color: '#131d27' } },
      crosshair: {
        mode: LWC.CrosshairMode.Normal,
        vertLine: { color: '#5b7793', width: 1, style: 3, labelBackgroundColor: '#243546' },
        horzLine: { color: '#5b7793', width: 1, style: 3, labelBackgroundColor: '#243546' }
      },
      rightPriceScale: {
        borderColor: '#1e2b3a',
        scaleMargins: { top: 0.1, bottom: 0.1 },
        entireTextOnly: true
      },
      timeScale: {
        borderColor: '#1e2b3a',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 5,
        minBarSpacing: 0.4,
        tickMarkFormatter: tickMark
      },
      localization: {
        locale: 'ko-KR',
        priceFormatter: function (p) { return fmt(p, p >= 1000 ? 1 : 2); },
        timeFormatter: function (t) {
          var d = new Date(t * 1000);
          return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate())
            + ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
        }
      },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
      handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true }
    });

    series = chart.addCandlestickSeries({
      upColor: '#22c55e', downColor: '#ef4444',
      borderUpColor: '#22c55e', borderDownColor: '#ef4444',
      wickUpColor: '#22c55e', wickDownColor: '#ef4444',
      priceFormat: { type: 'price', precision: 1, minMove: 0.1 },
      priceLineVisible: true, priceLineColor: '#64798c', priceLineStyle: 2, priceLineWidth: 1,
      lastValueVisible: true,
      autoscaleInfoProvider: autoProvider
    });

    var ro = new ResizeObserver(function () { resize(); });
    ro.observe(el);
    resize();

    chart.timeScale().subscribeVisibleLogicalRangeChange(function () { queuePaint(); queueWave(260); });
    return true;
  }

  /* ---------- 확대 · 축소 ---------- */
  function zoomBy(factor) {
    if (!chart || !state.data.length) return;
    var vr = chart.timeScale().getVisibleLogicalRange();
    if (!vr) return;
    var mid = (vr.from + vr.to) / 2;
    var half = (vr.to - vr.from) / 2 * factor;
    var minBars = 12, maxBars = state.data.length + 8;
    if (half * 2 < minBars) half = minBars / 2;
    if (half * 2 > maxBars) half = maxBars / 2;
    var next = { from: mid - half, to: mid + half };
    chart.timeScale().setVisibleLogicalRange(next);
    lastRange = next;
    rangeGuard = Date.now() + 6000;
    queuePaint();
  }
  function zoomFit() {
    if (!chart || !state.data.length) return;
    applyRange();
    queuePaint();
  }

  function resize() {
    var el = $('chart');
    if (!chart || !el) return;
    var w = el.clientWidth, h = el.clientHeight;
    if (w <= 0 || h <= 0) return;
    chart.applyOptions({ width: Math.floor(w), height: Math.floor(h) });
    if (lastRange && Date.now() < rangeGuard) chart.timeScale().setVisibleLogicalRange(lastRange);
    queuePaint();
  }

  function applyRange() {
    if (!chart || !state.data.length) return;
    var n = state.data.length;
    var narrow = $('chart').clientWidth < 700;
    var bars = Math.min(n, narrow ? 86 : 170);
    lastRange = { from: Math.max(0, n - bars), to: n - 1 + 4 };
    chart.timeScale().setVisibleLogicalRange(lastRange);
    rangeGuard = Date.now() + 4000;
  }

  function tickMark(time) {
    var d = new Date(time * 1000);
    var y = d.getUTCFullYear(), mo = d.getUTCMonth() + 1, da = d.getUTCDate();
    var hh = d.getUTCHours(), mi = d.getUTCMinutes();
    if (state.g === '1D') {
      if (da === 1) return mo === 1 ? y + '년' : mo + '월';
      return da + '일';
    }
    if (hh === 0 && mi === 0) return da === 1 ? mo + '월' : da + '일';
    return pad2(hh) + ':' + pad2(mi);
  }

  function side2color(side) { return side === 'up' ? '#fb923c' : '#2dd4bf'; }
  function side2label(side) { return side === 'up' ? '윗감자' : '아랫감자'; }

  function visibleSop() {
    return state.sop.filter(function (l) { return !state.hidden[l.id] && !state.touched[l.id]; });
  }
  function activePrices() {
    var out = [];
    visibleSop().forEach(function (l) { out.push(l.price); });
    if (state.retestOn && retestPrice() != null) out.push(retestPrice());
    state.manual.forEach(function (l) { if (l.on) out.push(l.price); });
    if (state.waveOn && state.wave) { out.push(state.wave.lo); out.push(state.wave.hi); }
    return out;
  }

  function autoProvider(original) {
    var res = original();
    if (!res) return res;
    var act = activePrices();
    if (!act.length) return res;
    var lo = res.priceRange.minValue, hi = res.priceRange.maxValue;
    var span = Math.max(hi - lo, 1e-9);
    var pad = state.includeAll ? Infinity : span * 0.55;
    act.forEach(function (p) {
      if (!isFinite(p)) return;
      if (p < lo - pad || p > hi + pad) return;
      if (p < lo) lo = p;
      if (p > hi) hi = p;
    });
    if (lo === res.priceRange.minValue && hi === res.priceRange.maxValue) return res;
    return { priceRange: { minValue: lo, maxValue: hi }, margins: res.margins };
  }

  function refreshScale() {
    if (!chart || !series || !state.data.length) return;
    var vr = chart.timeScale().getVisibleLogicalRange();
    series.applyOptions({ autoscaleInfoProvider: autoProvider });
    series.setData(state.data);
    if (vr) chart.timeScale().setVisibleLogicalRange(vr);
    queuePaint();
  }

  /* ---------- 선 그리기 ---------- */
  function clearGroup(store) {
    Object.keys(store).forEach(function (k) {
      try { series.removePriceLine(store[k]); } catch (e) {}
      delete store[k];
    });
  }

  function rebuildSopLines() {
    if (!series) return;
    var LWC = window.LightweightCharts;
    clearGroup(sopObjs);
    visibleSop().forEach(function (l) {
      sopObjs[l.id] = series.createPriceLine({
        price: l.price,
        color: side2color(l.side),
        lineWidth: 1,
        lineStyle: LWC.LineStyle.Dashed,
        axisLabelVisible: false,
        title: ''
      });
    });
    paintCount();
    queuePaint();
  }

  function retestPrice() {
    if (state.retestManual != null) return state.retestManual;
    return state.retest ? state.retest.price : null;
  }

  function rebuildRetestLine() {
    if (!series) return;
    var LWC = window.LightweightCharts;
    if (retestObj) { try { series.removePriceLine(retestObj); } catch (e) {} retestObj = null; }
    var p = retestPrice();
    if (state.retestOn && p != null) {
      retestObj = series.createPriceLine({
        price: p,
        color: '#fbbf24',
        lineWidth: 2,
        lineStyle: LWC.LineStyle.Solid,
        axisLabelVisible: true,
        axisLabelColor: '#fbbf24',
        axisLabelTextColor: '#1b1403',
        title: ''
      });
    }
    paintCount();
    queuePaint();
  }

  function rebuildManualLines() {
    if (!series) return;
    var LWC = window.LightweightCharts;
    clearGroup(manualObjs);
    state.manual.forEach(function (l) {
      if (!l.on) return;
      manualObjs[l.id] = series.createPriceLine({
        price: l.price,
        color: l.color,
        lineWidth: 1,
        lineStyle: l.dash ? LWC.LineStyle.Dashed : LWC.LineStyle.Solid,
        axisLabelVisible: true,
        title: l.name || ''
      });
    });
    paintCount();
    queuePaint();
  }

  /* ---------- 다무스 파동 ---------- */
  var WAVE_LEVELS = [
    { r: 0,     tag: '낙동강', zone: '',       color: '#a78bfa', w: 2 },
    { r: 0.146, tag: '1번',   zone: '레드존', color: '#f9a8d4', w: 1 },
    { r: 0.236, tag: '2번',   zone: '레드존', color: '#f472b6', w: 1 },
    { r: 0.382, tag: '3번',   zone: '',       color: '#7dd3fc', w: 1 },
    { r: 0.5,   tag: '5번',   zone: '중심',   color: '#cbd5e1', w: 1 },
    { r: 0.618, tag: '6번',   zone: '',       color: '#c4b5fd', w: 1 },
    { r: 0.764, tag: '7번',   zone: '블루존', color: '#93c5fd', w: 1 },
    { r: 0.854, tag: '8번',   zone: '블루존', color: '#60a5fa', w: 1 },
    { r: 1,     tag: '고점',  zone: '',       color: '#94a3b8', w: 2 }
  ];

  /* 보이는 봉 범위의 고점·저점으로 파동 다리 */
  function legFromWindow(from, to) {
    var d = state.data;
    if (!d.length || to <= from) return null;
    from = Math.max(0, from);
    to = Math.min(d.length - 1, to);
    var hi = -Infinity, lo = Infinity, iHi = -1, iLo = -1;
    for (var i = from; i <= to; i++) {
      if (d[i].high > hi) { hi = d[i].high; iHi = i; }
      if (d[i].low < lo) { lo = d[i].low; iLo = i; }
    }
    if (!isFinite(hi) || !isFinite(lo) || hi <= lo || iHi < 0 || iLo < 0) return null;
    return { hi: hi, lo: lo, iHi: iHi, iLo: iLo, from: from, to: to,
      dir: iLo < iHi ? 'up' : 'down', src: 'view' };
  }

  /* 지그재그로 스윙 피벗 추출 */
  function zigzag(d, from, to, pct) {
    var piv = [];
    var dir = 0, hi = d[from].high, lo = d[from].low, iHi = from, iLo = from;
    for (var i = from; i <= to; i++) {
      var c = d[i];
      if (dir >= 0 && c.high >= hi) { hi = c.high; iHi = i; }
      if (dir <= 0 && c.low <= lo) { lo = c.low; iLo = i; }
      if (dir >= 0 && dir !== 0 && c.low <= hi * (1 - pct)) {
        piv.push({ i: iHi, price: hi, kind: 'H' });
        dir = -1; lo = c.low; iLo = i;
        continue;
      }
      if (dir <= 0 && dir !== 0 && c.high >= lo * (1 + pct)) {
        piv.push({ i: iLo, price: lo, kind: 'L' });
        dir = 1; hi = c.high; iHi = i;
        continue;
      }
      if (dir === 0) {
        if (c.high >= lo * (1 + pct)) { dir = 1; hi = c.high; iHi = i; }
        else if (c.low <= hi * (1 - pct)) { dir = -1; lo = c.low; iLo = i; }
      }
    }
    return { piv: piv, dir: dir, hi: hi, lo: lo, iHi: iHi, iLo: iLo };
  }

  /* 지금 진행 중인 파동 다리(마지막 피벗 → 현재 극단) */
  function legFromRecent() {
    var d = state.data, n = d.length;
    var span = state.g === '1D' ? 200 : 150;
    var from = Math.max(0, n - span), to = n - 1;
    if (to - from < 12) return null;
    var pct = state.g === '1m' ? 0.004 : state.g === '5m' ? 0.005
      : state.g === '15m' ? 0.006 : state.g === '1H' ? 0.008 : 0.012;
    var z = zigzag(d, from, to, pct);
    var p = z.piv.length ? z.piv[z.piv.length - 1] : null;
    var leg = null;
    if (p && p.kind === 'H') leg = { hi: p.price, iHi: p.i, lo: z.lo, iLo: z.iLo, dir: 'down' };
    else if (p && p.kind === 'L') leg = { hi: z.hi, iHi: z.iHi, lo: p.price, iLo: p.i, dir: 'up' };
    if (!leg || leg.iHi === leg.iLo) return null;
    if (!(leg.hi > leg.lo) || (leg.hi - leg.lo) < leg.lo * 0.003) return null;
    leg.from = from; leg.to = to; leg.src = 'recent';
    return leg;
  }

  function recomputeWave() {
    if (!state.data.length || !chart) { state.wave = null; return ''; }
    var leg = state.waveMode === 'recent' ? legFromRecent() : null;
    if (!leg) {
      var n = state.data.length, from = 0, to = n - 1;
      var vr = chart.timeScale().getVisibleLogicalRange();
      if (!vr && lastRange) vr = lastRange;
      if (vr && isFinite(vr.from) && isFinite(vr.to)) {
        from = Math.max(0, Math.floor(vr.from));
        to = Math.min(n - 1, Math.ceil(vr.to));
      }
      if (to - from + 1 < 24) {
        var mid = (from + to) / 2;
        var need = Math.min(n, 24);
        from = Math.max(0, Math.round(mid - need / 2));
        to = Math.min(n - 1, from + need - 1);
        from = Math.max(0, to - need + 1);
      }
      leg = legFromWindow(from, to);
    }
    if (!leg) { state.wave = null; return ''; }
    var swing = leg.hi - leg.lo;
    /* 다무스 파동: 방향과 상관없이 0%(낙동강)는 저점, 100%는 고점.
       레드존(1~2번)은 저점 바로 위, 블루존(7~8번)은 고점 바로 아래에 놓인다. */
    var levels = WAVE_LEVELS.map(function (L) {
      var price = leg.lo + swing * L.r;
      var tag = L.tag;
      if (L.r === 0) tag = '낙동강';
      else if (L.r === 1) tag = '고점';
      return {
        r: L.r, pct: Math.round(L.r * 1000) / 10, tag: tag, zone: L.zone,
        color: L.color, w: L.w, price: price
      };
    });
    state.wave = {
      dir: leg.dir, hi: leg.hi, lo: leg.lo, iHi: leg.iHi, iLo: leg.iLo,
      from: leg.from, to: leg.to, src: leg.src, levels: levels
    };
    return [state.g, leg.dir, Math.round(leg.hi * 10), Math.round(leg.lo * 10), leg.iHi, leg.iLo, leg.from, leg.to].join('|');
  }

  function paintWaveBtn() {
    var btn = $('waveBtn'), b = $('waveCount');
    if (btn) btn.classList.toggle('on', state.waveOn);
    if (!b) return;
    if (!state.waveOn) { b.textContent = '·'; b.style.background = '#3a4c5e'; b.style.color = '#9fb3c6'; return; }
    b.textContent = state.wave ? (state.wave.dir === 'up' ? '↑' : '↓') : '–';
    b.style.background = state.wave && state.wave.dir === 'down' ? '#f9a8d4' : '#7dd3fc';
    b.style.color = '#0b0f14';
  }

  function rebuildWaveLines() {
    if (!series) return;
    var LWC = window.LightweightCharts;
    clearGroup(waveObjs);
    if (state.waveOn && state.wave) {
      state.wave.levels.forEach(function (L) {
        waveObjs[String(L.r)] = series.createPriceLine({
          price: L.price,
          color: L.color,
          lineWidth: L.w,
          lineStyle: LWC.LineStyle.Dotted,
          axisLabelVisible: false,
          title: ''
        });
      });
    }
    paintWaveBtn();
    queuePaint();
  }

  function updateWave(force) {
    var sig = recomputeWave();
    if (!force && sig === waveSig) { paintWaveBtn(); return; }
    waveSig = sig;
    rebuildWaveLines();
    if (force) refreshScale();
    paintLabels();
    renderPanel();
  }

  var waveTimer = null;
  function queueWave(ms) {
    if (waveTimer) clearTimeout(waveTimer);
    waveTimer = setTimeout(function () { waveTimer = null; updateWave(false); }, ms == null ? 220 : ms);
  }

  function rebuildAllLines() {
    rebuildSopLines();
    rebuildRetestLine();
    rebuildManualLines();
    rebuildWaveLines();
    refreshScale();
  }

  function paintCount() {
    var n = visibleSop().length + (state.retestOn && retestPrice() != null ? 1 : 0)
      + state.manual.filter(function (l) { return l.on; }).length;
    $('lineCount').textContent = String(n);
  }

  /* ---------- 오버레이 라벨 ---------- */
  function queuePaint() {
    if (paintQueued) return;
    paintQueued = true;
    requestAnimationFrame(function () { paintQueued = false; paintLabels(); });
  }

  function paintLabels() {
    if (!series || !chart) return;
    var box = $('ovl');
    var h = $('chart').clientHeight || 0;
    var items = [];

    visibleSop().forEach(function (l) {
      var y = series.priceToCoordinate(l.price);
      if (y == null) return;
      items.push({ y: y, kind: 'sop', side: l.side, price: l.price, text: side2label(l.side) });
    });
    if (state.retestOn && retestPrice() != null) {
      var ry = series.priceToCoordinate(retestPrice());
      if (ry != null) items.push({ y: ry, kind: 'retest', price: retestPrice(), text: '리테스트선' });
    }
    state.manual.forEach(function (l) {
      if (!l.on) return;
      var y = series.priceToCoordinate(l.price);
      if (y == null) return;
      items.push({ y: y, kind: 'manual', price: l.price, text: l.name || '선', color: l.color });
    });

    items.sort(function (a, b) { return a.y - b.y; });
    var gap = 19, prev = -99;
    var html = '';
    items.forEach(function (it) {
      var y = it.y;
      if (y < -10 || y > h + 10) return;
      if (y < prev + gap) y = prev + gap;
      prev = y;
      var col = it.kind === 'retest' ? '#fbbf24'
        : it.kind === 'manual' ? (it.color || '#38bdf8')
        : side2color(it.side);
      var cls = it.kind === 'retest' ? 'pl gold' : 'pl';
      html += '<div class="' + cls + '" style="top:' + Math.round(y) + 'px;--c:' + col + '">'
        + '<b>' + esc(it.text) + '</b>$' + fmt(it.price, it.price >= 1000 ? 0 : 2) + '</div>';
    });

    /* 파동 라벨은 가격축 바로 왼쪽 열에 따로 쌓음 */
    var whtml = '';
    if (state.waveOn && state.wave) {
      var psW = 58;
      try { psW = Math.round(chart.priceScale('right').width() || 58); } catch (e) {}
      var narrow = ($('chart').clientWidth || 0) < 640;
      var wgap = narrow ? 12 : 14, wprev = -999;
      var witems = [];
      state.wave.levels.forEach(function (L) {
        var y = series.priceToCoordinate(L.price);
        if (y == null) return;
        witems.push({ y: y, L: L });
      });
      witems.sort(function (a, b) { return a.y - b.y; });
      witems.forEach(function (it) {
        var y = it.y;
        if (y < -6 || y > h + 6) return;
        if (y < wprev + wgap) y = wprev + wgap;
        if (y > h - 3) return;
        wprev = y;
        var txt = it.L.tag + ' ' + it.L.pct + '%';
        if (!narrow) txt += ' $' + fmt(it.L.price, it.L.price >= 1000 ? 0 : 2);
        whtml += '<div class="plw' + (it.L.w > 1 ? ' anchor' : '') + '" style="top:' + Math.round(y)
          + 'px;right:' + (psW + 4) + 'px;--c:' + it.L.color + '">' + esc(txt) + '</div>';
      });
    }
    box.innerHTML = html + whtml;
  }

  /* ---------- 상단 표시 ---------- */
  function paintTop() {
    $('price').textContent = state.price == null ? '—' : fmt(state.price, 1);
    var chg = $('chg');
    if (state.chg != null && isFinite(state.chg)) {
      var up = state.chg >= 0;
      chg.textContent = (up ? '▲ +' : '▼ ') + state.chg.toFixed(2) + '% · 24시간';
      chg.style.color = up ? '#34d399' : '#f87171';
    }
    var krw = $('krw');
    if (state.price != null) {
      var w = Math.round(state.price * state.rate);
      krw.innerHTML = '약 ' + w.toLocaleString('ko-KR') + '원 <b>(1 USDT = '
        + Math.round(state.rate).toLocaleString('ko-KR') + '원)</b>';
    }
  }

  function paintBadges() {
    var vis = visibleSop();
    var up = 0, dn = 0;
    vis.forEach(function (l) { if (l.side === 'up') up++; else dn++; });
    $('sopCount').textContent = String(vis.length);
    $('sopSplit').textContent = '위 ' + up + ' · 아래 ' + dn
      + (state.price != null ? ' · ' + state.cfg.windowHours + '시간' : '');

    var p = retestPrice();
    $('retestPrice').textContent = p == null ? '—' : '$' + fmt(p, p >= 1000 ? 0 : 2);
    var note = '일봉 Y8 · 85.4%';
    if (state.retestManual != null) note = '직접 입력';
    else if (state.retest && state.retest.source === 'bitget') note = '일봉 Y8 · 비트겟 환산';
    else if (state.retest && state.retest.source === 'fallback') note = '일봉 Y8 · 기본값';
    $('retestNote').textContent = note;
    paintCount();
  }

  function setLive(ok) {
    var dot = $('dot');
    dot.className = ok ? 'dot' : 'dot off';
    $('stamp').textContent = ok ? clock(new Date()) + ' 갱신' : '연결 끊김';
  }

  function showMsg(t) {
    var m = $('msg');
    m.textContent = t;
    m.classList.remove('hide');
    if (msgTimer) clearTimeout(msgTimer);
    msgTimer = setTimeout(function () { m.classList.add('hide'); }, 4500);
  }
  function hideMsg() { $('msg').classList.add('hide'); }

  var toastTimer = null, toastQueue = 0;
  function toast(text, kind) {
    var box = $('toasts');
    if (toastQueue > 4) return;
    toastQueue++;
    var el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = text;
    box.appendChild(el);
    setTimeout(function () {
      el.style.transition = 'opacity .4s';
      el.style.opacity = '0';
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); toastQueue--; }, 420);
    }, 5000);
  }

  /* ---------- 데이터 ---------- */
  function parseCandles(arr) {
    return (arr || []).map(function (c) {
      return {
        time: Math.floor(num(c[0]) / 1000) + TZ,
        open: num(c[1]), high: num(c[2]), low: num(c[3]), close: num(c[4])
      };
    }).filter(function (c) {
      return isFinite(c.time) && isFinite(c.open) && isFinite(c.close) && isFinite(c.high) && isFinite(c.low);
    }).sort(function (a, b) { return a.time - b.time; });
  }

  function parseRaw(arr) { // 현지 보정 없는 원본 시각(ms)
    return (arr || []).map(function (c) {
      return { ts: num(c[0]), open: num(c[1]), high: num(c[2]), low: num(c[3]), close: num(c[4]) };
    }).filter(function (c) { return isFinite(c.ts) && isFinite(c.high) && isFinite(c.low); })
      .sort(function (a, b) { return a.ts - b.ts; });
  }

  function dedupe(list) {
    var out = [];
    list.forEach(function (c) {
      var last = out[out.length - 1];
      if (!last) { out.push(c); return; }
      if (c.time > last.time) out.push(c);
      else if (c.time === last.time) out[out.length - 1] = c;
    });
    return out;
  }

  async function fetchCandles(g, limit) {
    var r = await fetch(API + '/candles?' + Q + '&granularity=' + g + '&limit=' + limit, { cache: 'no-store' });
    var j = await r.json();
    if (!j || !j.data) throw new Error('candles');
    return j.data;
  }

  async function tickerTick() {
    try {
      var r = await fetch(API + '/ticker?' + Q, { cache: 'no-store' });
      var j = await r.json();
      var d = (j.data || [])[0];
      if (!d) throw new Error('ticker');
      state.price = num(d.lastPr);
      state.chg = num(d.change24h) * 100;
      paintTop();
      setLive(true);
      checkTouchByPrice();
      paintBadges();
      updatePanelDistances();
      queuePaint();
    } catch (e) {
      setLive(false);
    }
  }

  async function loadData() {
    var g = state.g;
    try {
      var arr = await fetchCandles(g, LIMIT[g]);
      var list = dedupe(parseCandles(arr));
      if (!list.length) throw new Error('empty');
      if (g !== state.g) return;
      state.data = list;
      chart.timeScale().applyOptions({ timeVisible: g !== '1D' });
      series.applyOptions({ autoscaleInfoProvider: autoProvider });
      series.setData(list);
      if (loadedG !== g) { applyRange(); loadedG = g; }
      else if (lastRange) chart.timeScale().setVisibleLogicalRange(lastRange);
      waveSig = recomputeWave();
      rebuildAllLines();
      hideMsg();
    } catch (e) {
      showMsg('차트를 불러오지 못했어요 · 잠시 뒤 다시 시도해요');
    }
  }

  async function mergeLive() {
    var g = state.g;
    try {
      var arr = await fetchCandles(g, 3);
      if (g !== state.g) return;
      var fresh = parseCandles(arr);
      if (!fresh.length || !state.data.length) return;
      fresh.forEach(function (c) {
        var last = state.data[state.data.length - 1];
        if (!last) return;
        if (c.time > last.time) { state.data.push(c); series.update(c); }
        else if (c.time === last.time) { state.data[state.data.length - 1] = c; series.update(c); }
      });
      if (state.data.length > 3000) state.data = state.data.slice(-1500);
      queuePaint();
      queueWave(600);
    } catch (e) {}
  }

  async function rateTick() {
    try {
      var r = await fetch('https://api.upbit.com/v1/ticker?markets=KRW-USDT', { cache: 'no-store' });
      var j = await r.json();
      var d = (j.data || j || [])[0];
      if (d && d.trade_price) { state.rate = num(d.trade_price); paintTop(); }
    } catch (e) {}
  }

  /* ---------- 감자(SOP) 계산 ---------- */
  function computeSop(rows) {
    var hours = state.cfg.windowHours;
    var sub = rows.length > hours ? rows.slice(rows.length - hours) : rows.slice();
    var raw = [];
    for (var i = 0; i < sub.length - 1; i++) {
      var c = sub[i];
      var cands = [{ p: (c.high + c.low) / 2, k: 'm' }];
      if (state.cfg.includeOpen) cands.push({ p: c.open, k: 'o' });
      for (var ci = 0; ci < cands.length; ci++) {
        var lv = cands[ci].p;
        if (!isFinite(lv) || lv <= 0) continue;
        var touched = false;
        for (var j = i + 1; j < sub.length; j++) {
          if (sub[j].high >= lv && sub[j].low <= lv) { touched = true; break; }
        }
        if (!touched) raw.push({ price: lv, time: c.ts, kind: cands[ci].k });
      }
    }
    // 가까운 값(0.06% 이내)은 한 자리로 묶음
    raw.sort(function (a, b) { return b.price - a.price; });
    var groups = [];
    raw.forEach(function (l) {
      for (var i = 0; i < groups.length; i++) {
        if (Math.abs(groups[i].price - l.price) / l.price < 0.0006) {
          if (l.time < groups[i].time) groups[i].time = l.time;
          return;
        }
      }
      groups.push({ price: l.price, time: l.time });
    });
    return groups.map(function (g) {
      return {
        id: 'sop:' + g.time + ':' + Math.round(g.price),
        price: g.price,
        time: g.time
      };
    }).sort(function (a, b) { return b.price - a.price; });
  }

  function applySop(list) {
    var prev = {};
    state.sop.forEach(function (l) { prev[l.id] = l; });
    var before = state.sop.map(function (l) { return l.id; }).join('|');
    var seen = {};
    list.forEach(function (l) {
      seen[l.id] = 1;
      var p = prev[l.id];
      if (p) {
        l.side = p.side;
        l.noticed = p.noticed;
      } else {
        l.side = (state.price != null && l.price > state.price) ? 'up' : 'down';
        l.noticed = false;
      }
    });

    if (state.sopReady && !state.quiet) {
      var added = [], removed = [];
      list.forEach(function (l) { if (!prev[l.id] && !state.touched[l.id]) added.push(l); });
      state.sop.forEach(function (l) { if (!seen[l.id] && !state.touched[l.id]) removed.push(l); });
      var n = added.length + removed.length;
      if (n === 1) {
        if (added.length) {
          added[0].noticed = true;
          toast('새 ' + side2label(added[0].side) + ' $' + fmt(added[0].price, 0) + ' 감지', added[0].side === 'up' ? 'up' : 'dn');
        } else {
          toast(side2label(removed[0].side) + ' $' + fmt(removed[0].price, 0) + ' 체크 · 선 지움', 'gold');
        }
      } else if (n > 1) {
        var parts = [];
        if (removed.length) parts.push(removed.length + '개 체크');
        if (added.length) parts.push(added.length + '개 새 감자');
        toast('감자 ' + parts.join(' · '), 'gold');
      }
    }

    state.sop = list;
    state.sopReady = true;
    var after = list.map(function (l) { return l.id; }).join('|');
    if (before === after && sopSig === after) { paintBadges(); return; }
    sopSig = after;
    rebuildSopLines();
    refreshScale();
    paintBadges();
    renderPanel();
    paintLabels();
  }

  async function refreshSop() {
    try {
      var arr = await fetchCandles('1H', 240);
      state.hourly = parseRaw(arr);
      if (!state.hourly.length) throw new Error('empty');
      applySop(computeSop(state.hourly));
    } catch (e) {
      if (!state.sopReady) showMsg('감자 계산을 못 했어요 · 잠시 뒤 다시 시도해요');
    }
  }

  /* 실시간 가격이 감자를 터치하면 즉시 지움 */
  function checkTouchByPrice() {
    if (state.price == null) return;
    var hit = null;
    state.sop.forEach(function (l) {
      if (state.touched[l.id]) return;
      if (l.side === 'up' && state.price >= l.price) hit = l;
      else if (l.side === 'down' && state.price <= l.price) hit = l;
    });
    if (!hit) return;
    state.touched[hit.id] = true;
    toast(side2label(hit.side) + ' $' + fmt(hit.price, 0) + ' 터치 · 체크 완료', 'gold');
    sopSig = visibleSop().map(function (l) { return l.id; }).join('|');
    rebuildSopLines();
    refreshScale();
    paintBadges();
    renderPanel();
    queuePaint();
  }

  /* ---------- 리테스트(Y8) ---------- */
  function aggregatePrevUtcDay(rows) {
    var today = utcDayStart(Date.now());
    var start = today - DAY;
    var hi = -Infinity, lo = Infinity, ts = null;
    rows.forEach(function (c) {
      if (c.ts >= start && c.ts < today) {
        if (c.high > hi) hi = c.high;
        if (c.low < lo) lo = c.low;
        if (ts == null || c.ts > ts) ts = c.ts;
      }
    });
    if (!isFinite(hi) || !isFinite(lo)) return null;
    return { hi: hi, lo: lo, ts: ts };
  }

  function todayTouched(level) {
    var today = utcDayStart(Date.now());
    for (var i = 0; i < state.hourly.length; i++) {
      var c = state.hourly[i];
      if (c.ts >= today && c.high >= level && c.low <= level) return true;
    }
    return false;
  }

  async function refreshRetest() {
    var info = null;
    try {
      var r = await fetch(BINANCE_DAILY, { cache: 'no-store' });
      var arr = await r.json();
      if (!Array.isArray(arr) || !arr.length) throw new Error('binance');
      var today = utcDayStart(Date.now());
      var prev = null;
      for (var i = 0; i < arr.length; i++) {
        var t = num(arr[i][0]);
        if (t < today) prev = arr[i];
      }
      if (!prev) prev = arr[arr.length - 1];
      var hi = num(prev[2]), lo = num(prev[3]);
      info = { hi: hi, lo: lo, ts: num(prev[0]), source: 'binance' };
    } catch (e) {
      var agg = state.hourly && state.hourly.length ? aggregatePrevUtcDay(state.hourly) : null;
      info = agg ? { hi: agg.hi, lo: agg.lo, ts: agg.ts, source: 'bitget' } : { hi: null, lo: null, ts: null, source: 'fallback' };
    }
    if (info.hi != null && info.lo != null) {
      info.price = info.lo + Y8_RATIO * (info.hi - info.lo);
    } else {
      info.price = Y8_FALLBACK;
    }
    state.retest = info;
    rebuildRetestLine();
    refreshScale();
    paintBadges();
    renderPanel();
    queuePaint();
  }

  /* ---------- 패널 ---------- */
  function distInfo(price) {
    if (state.price == null || !isFinite(price)) return { txt: '', cls: '' };
    var p = (price - state.price) / state.price * 100;
    if (Math.abs(p) < 0.05) return { txt: '지금', cls: '' };
    return {
      txt: (p > 0 ? '▲' : '▼') + Math.abs(p).toFixed(2) + '%',
      cls: p > 0 ? 'up' : 'dn'
    };
  }

  function retestHtml() {
    var p = retestPrice();
    var d = p != null ? distInfo(p) : { txt: '', cls: '' };
    var src = '바이낸스 일봉';
    if (state.retestManual != null) src = '직접 입력한 값';
    else if (state.retest && state.retest.source === 'bitget') src = '비트겟 1시간봉 환산';
    else if (state.retest && state.retest.source === 'fallback') src = '기본값';
    var range = '';
    if (state.retest && state.retest.hi != null) {
      range = '어제 일봉 저가 <b>$' + fmt(state.retest.lo, 0) + '</b> ~ 고가 <b>$' + fmt(state.retest.hi, 0)
        + '</b> × 85.4%';
    }
    var today = '';
    if (p != null && state.hourly.length) {
      today = todayTouched(p) ? ' · 오늘 체크됨' : ' · 오늘 미체크';
    }
    return '<div class="sech"><b>리테스트선</b><span>일봉 Y8 (85.4%)</span></div>'
      + '<div class="row' + (state.retestOn ? '' : ' off') + '" data-kind="retest" style="--c:#fbbf24">'
      + '<input class="tg" type="checkbox" ' + (state.retestOn ? 'checked' : '') + ' title="표시">'
      + '<span class="sw"></span>'
      + '<span class="nm" style="padding-left:6px">리테스트선</span>'
      + '<input class="pr" type="number" step="0.1" inputmode="decimal" value="' + (p == null ? '' : p.toFixed(1)) + '">'
      + '<span class="dt ' + d.cls + '">' + d.txt + '</span>'
      + '</div>'
      + '<div class="mini">' + range + today + ' · <b>' + src + '</b>'
      + (state.retestManual != null ? ' · <button class="lnk" id="retestAuto" type="button">자동값으로</button>' : '')
      + '</div>';
  }

  function sopHtml() {
    var vis = visibleSop();
    var live = state.sop.filter(function (l) { return !state.touched[l.id]; });
    var all = live.length;
    var rows = live.map(function (l) {
      var on = !state.hidden[l.id];
      var d = distInfo(l.price);
      return '<div class="row' + (on ? '' : ' off') + '" data-kind="sop" data-id="' + esc(l.id) + '" style="--c:' + side2color(l.side) + '">'
        + '<input class="tg" type="checkbox" ' + (on ? 'checked' : '') + ' title="표시">'
        + '<span class="sw"></span>'
        + '<span class="lb">' + side2label(l.side) + '</span>'
        + '<span class="nm" style="text-align:right;font-variant-numeric:tabular-nums">$' + fmt(l.price, l.price >= 1000 ? 1 : 2) + '</span>'
        + '<span class="dt ' + d.cls + '">' + d.txt + '</span>'
        + '<span class="tm">' + hhmm(l.time) + '</span>'
        + '</div>';
    }).join('');

    var body = all ? rows : '<div style="padding:16px 10px;text-align:center;color:#8496a9;font-size:12px">'
      + '지금은 미체크 감자가 없어요. 다 체크됐어요.</div>';

    return '<div class="sech"><b>미체크 감자 <i>' + vis.length + '</i>개</b><span>1시간봉 SOP · 터치되면 자동 삭제</span></div>'
      + '<div class="cfg">'
      + '<div class="seg" data-seg="window">'
      + [48, 96, 168, 240].map(function (h) {
        return '<button type="button" data-h="' + h + '" class="' + (state.cfg.windowHours === h ? 'on' : '') + '">' + (h / 24) + '일</button>';
      }).join('')
      + '</div>'
      + '<label><input type="checkbox" id="openChk" ' + (state.cfg.includeOpen ? 'checked' : '') + '>시가 선도</label>'
      + '<button class="lnk" id="sopRefresh" type="button">다시 계산</button>'
      + '</div>'
      + body
      + (state.sop.length > live.length
        ? '<div class="mini">방금 체크된 감자 ' + (state.sop.length - live.length) + '개는 목록에서 빠졌어요.</div>' : '');
  }

  function manualHtml() {
    if (!state.manual.length) {
      return '<div class="sech"><b>내가 그은 선</b><span>아래에서 추가</span></div>'
        + '<div style="padding:10px;color:#6f849a;font-size:11.5px;line-height:1.5">'
        + '감자·리테스트 말고 직접 보고 싶은 자리는 아래 칸에 이름과 가격을 넣어 추가할 수 있어요.'
        + '</div>';
    }
    return '<div class="sech"><b>내가 그은 선 <i>' + state.manual.length + '</i></b><span>이름·가격 눌러서 수정</span></div>'
      + state.manual.map(function (l) {
        var d = distInfo(l.price);
        return '<div class="row' + (l.on ? '' : ' off') + '" data-kind="manual" data-id="' + esc(l.id) + '" style="--c:' + esc(l.color) + '">'
          + '<input class="tg" type="checkbox" ' + (l.on ? 'checked' : '') + ' title="표시">'
          + '<input class="cl" type="color" value="' + esc(l.color) + '" title="색상">'
          + '<input class="nm" type="text" value="' + esc(l.name) + '" maxlength="20" title="이름">'
          + '<input class="pr" type="number" step="0.1" inputmode="decimal" value="' + l.price + '" title="가격">'
          + '<span class="dt ' + d.cls + '">' + d.txt + '</span>'
          + '<button class="del" type="button" title="삭제">✕</button>'
          + '</div>';
      }).join('');
  }

  function waveHtml() {
    var modeHtml = '<div class="cfg">'
      + '<div class="seg" data-seg="wave">'
      + '<button type="button" data-wm="view" class="' + (state.waveMode === 'view' ? 'on' : '') + '">화면 범위</button>'
      + '<button type="button" data-wm="recent" class="' + (state.waveMode === 'recent' ? 'on' : '') + '">최근 파동</button>'
      + '</div>'
      + '<label><input type="checkbox" id="waveChk" ' + (state.waveOn ? 'checked' : '') + '>차트에 표시</label>'
      + '</div>';
    var w = state.wave;
    if (!w) {
      return '<div class="sech"><b>다무스 파동</b><span>봉을 불러오면 자동으로 잡아요</span></div>' + modeHtml;
    }
    var up = w.dir === 'up';
    var startP = w.lo, endP = w.hi;
    var rows = w.levels.map(function (L) {
      var d = distInfo(L.price);
      return '<div class="row' + (state.waveOn ? '' : ' off') + '" data-kind="wave" data-r="' + L.r + '" style="--c:' + L.color + '">'
        + '<span class="sw"></span>'
        + '<span class="lb" style="flex:0 0 46px;width:46px">' + esc(L.tag) + '</span>'
        + '<span class="nm" style="text-align:right">' + esc(String(L.pct)) + '%'
        + (L.zone ? ' <span style="color:#7d8fa3;font-weight:600">' + esc(L.zone) + '</span>' : '') + '</span>'
        + '<span class="nm" style="flex:0 0 76px;width:76px;text-align:right;font-variant-numeric:tabular-nums">$'
        + fmt(L.price, L.price >= 1000 ? 1 : 2) + '</span>'
        + '<span class="dt ' + d.cls + '">' + d.txt + '</span>'
        + '</div>';
    }).join('');
    return '<div class="sech"><b>다무스 파동 <i>' + (up ? '↑' : '↓') + '</i></b>'
      + '<span>' + (up ? '저점 먼저 · 상승 파동' : '고점 먼저 · 하락 파동') + '</span></div>'
      + modeHtml
      + '<div class="mini">0% <b>$' + fmt(startP, startP >= 1000 ? 0 : 2) + '</b> → 100% <b>$'
      + fmt(endP, endP >= 1000 ? 0 : 2) + '</b> · 폭 <b>$' + fmt(w.hi - w.lo, 1) + '</b> ('
      + fmt((w.hi - w.lo) / w.lo * 100, 2) + '%) · <b>'
      + (w.src === 'recent' ? '최근 파동' : '화면 범위 ' + (w.to - w.from + 1) + '봉') + '</b></div>'
      + rows;
  }

  function renderPanel() {
    var scroll = $('plist').scrollTop;
    $('secWave').innerHTML = waveHtml();
    $('secRetest').innerHTML = retestHtml();
    $('secSop').innerHTML = sopHtml();
    $('secManual').innerHTML = manualHtml();
    $('plist').scrollTop = scroll;
    paintCount();
  }

  function updatePanelDistances() {
    var rows = $('plist').querySelectorAll('.row');
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var cell = row.querySelector('.dt');
      if (!cell) continue;
      var kind = row.getAttribute('data-kind');
      var price = null;
      if (kind === 'retest') price = retestPrice();
      else if (kind === 'wave') {
        var wr = row.getAttribute('data-r');
        if (state.wave) {
          for (var wi = 0; wi < state.wave.levels.length; wi++) {
            if (String(state.wave.levels[wi].r) === wr) { price = state.wave.levels[wi].price; break; }
          }
        }
      }
      else if (kind === 'sop') {
        var id = row.getAttribute('data-id');
        for (var j = 0; j < state.sop.length; j++) if (state.sop[j].id === id) { price = state.sop[j].price; break; }
      } else {
        var mid = row.getAttribute('data-id');
        for (var k = 0; k < state.manual.length; k++) if (state.manual[k].id === mid) { price = state.manual[k].price; break; }
      }      if (price == null) continue;
      var d = distInfo(price);
      cell.textContent = d.txt;
      cell.className = 'dt ' + d.cls;
    }
    var p = retestPrice();
    if (p != null) $('retestPrice').textContent = '$' + fmt(p, p >= 1000 ? 0 : 2);
  }

  function recompute() {
    if (!state.hourly.length) { refreshSop(); return; }
    sopSig = '';
    state.quiet = true;
    applySop(computeSop(state.hourly));
    state.quiet = false;
  }

  function findManual(id) {
    for (var i = 0; i < state.manual.length; i++) if (state.manual[i].id === id) return state.manual[i];
    return null;
  }

  /* ---------- 이벤트 ---------- */
  function switchTf(g) {
    if (state.g === g) return;
    state.g = g;
    saveCfg();
    Array.prototype.forEach.call($('tfs').querySelectorAll('button'), function (b) {
      b.classList.toggle('on', b.getAttribute('data-g') === g);
    });
    $('msg').classList.remove('hide');
    $('msg').textContent = '불러오는 중이에요';
    loadData();
  }

  function openPanel(open) {
    $('panel').classList.toggle('open', open);
    $('panelBtn').classList.toggle('on', open);
    $('app').classList.toggle('panel-open', open);
  }

  function bind() {
    $('tfs').addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (b) switchTf(b.getAttribute('data-g'));
    });
    $('panelBtn').addEventListener('click', function () {
      openPanel(!$('panel').classList.contains('open'));
    });
    $('panelClose').addEventListener('click', function () { openPanel(false); });
    $('sopBadge').addEventListener('click', function () { openPanel(true); });
    $('retestBadge').addEventListener('click', function () { openPanel(true); });
    $('waveBtn').addEventListener('click', function () {
      state.waveOn = !state.waveOn;
      saveCfg();
      waveSig = '';
      updateWave(true);
      toast(state.waveOn ? '파동선 켬' : '파동선 끔', '');
    });

    $('zoomIn').addEventListener('click', function (e) { e.preventDefault(); zoomBy(0.7); });
    $('zoomOut').addEventListener('click', function (e) { e.preventDefault(); zoomBy(1.42); });
    $('zoomFit').addEventListener('click', function (e) { e.preventDefault(); zoomFit(); });

    $('fsBtn').addEventListener('click', function () {
      try {
        if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
          document.documentElement.requestFullscreen();
        } else if (document.exitFullscreen) {
          document.exitFullscreen();
        }
      } catch (e) {}
    });

    var plist = $('plist');

    plist.addEventListener('change', function (e) {
      var t = e.target;
      var row = t.closest('.row');
      if (!row) return;
      var kind = row.getAttribute('data-kind');
      var id = row.getAttribute('data-id');

      if (kind === 'retest') {
        if (t.classList.contains('tg')) {
          state.retestOn = t.checked;
          saveCfg();
          rebuildRetestLine();
          refreshScale();
          paintBadges();
          paintLabels();
          renderPanel();
        }
        return;
      }

      if (kind === 'sop') {
        if (t.classList.contains('tg')) {
          if (t.checked) delete state.hidden[id];
          else state.hidden[id] = true;
          saveCfg();
          rebuildSopLines();
          refreshScale();
          paintBadges();
          paintLabels();
          renderPanel();
        }
        return;
      }

      var l = findManual(id);
      if (!l) return;
      if (t.classList.contains('tg')) {
        l.on = t.checked;
        row.classList.toggle('off', !l.on);
        saveManual(); rebuildManualLines(); refreshScale(); renderPanel(); paintLabels();
      } else if (t.classList.contains('cl')) {
        l.color = t.value;
        t.style.setProperty('--c', l.color);
        var tg = row.querySelector('.tg');
        if (tg) tg.style.setProperty('--c', l.color);
        saveManual(); rebuildManualLines(); refreshScale();
      } else if (t.classList.contains('nm')) {
        l.name = t.value.slice(0, 20);
        saveManual(); rebuildManualLines(); paintLabels();
      } else if (t.classList.contains('pr')) {
        var v = Number(t.value);
        if (!isFinite(v) || v <= 0) { t.value = l.price; return; }
        l.price = v;
        saveManual(); rebuildManualLines(); refreshScale(); updatePanelDistances(); paintLabels();
      }
    });

    plist.addEventListener('input', function (e) {
      var t = e.target;
      if (t.classList.contains('pr')) {
        var row = t.closest('.row');
        if (row && row.getAttribute('data-kind') === 'retest') {
          var v = Number(t.value);
          if (isFinite(v) && v > 0) {
            state.retestManual = v;
            saveCfg();
            rebuildRetestLine();
            refreshScale();
            paintBadges();
            paintLabels();
          }
        }
      }
    });

    plist.addEventListener('click', function (e) {
      var del = e.target.closest('.del');
      if (del) {
        var row = del.closest('.row');
        if (!row || row.getAttribute('data-kind') !== 'manual') return;
        var id = row.getAttribute('data-id');
        state.manual = state.manual.filter(function (l) { return l.id !== id; });
        saveManual(); rebuildAllLines(); renderPanel();
        return;
      }

      var seg = e.target.closest('[data-seg="window"] button');
      if (seg) {
        state.cfg.windowHours = Number(seg.getAttribute('data-h'));
        saveCfg();
        renderPanel();
        recompute();
        return;
      }

      var wseg = e.target.closest('[data-seg="wave"] button');
      if (wseg) {
        state.waveMode = wseg.getAttribute('data-wm') === 'recent' ? 'recent' : 'view';
        saveCfg();
        waveSig = '';
        updateWave(true);
        toast(state.waveMode === 'recent' ? '최근 파동 기준' : '화면 고점·저점 기준', '');
        return;
      }

      if (e.target.id === 'sopRefresh') {
        toast('감자를 다시 계산하는 중', '');
        refreshSop();
        return;
      }

      if (e.target.id === 'retestAuto') {
        state.retestManual = null;
        saveCfg();
        rebuildRetestLine();
        refreshScale();
        paintBadges();
        renderPanel();
      }
    });

    plist.addEventListener('change', function (e) {
      if (e.target.id === 'openChk') {
        state.cfg.includeOpen = e.target.checked;
        saveCfg();
        recompute();
      }
      if (e.target.id === 'waveChk') {
        state.waveOn = e.target.checked;
        saveCfg();
        waveSig = '';
        updateWave(true);
      }
    });

    $('addform').addEventListener('submit', function (e) {
      e.preventDefault();
      var name = $('fname').value.trim();
      var price = Number($('fprice').value);
      if (!name) name = '새 선';
      if (!isFinite(price) || price <= 0) { $('fprice').focus(); return; }
      state.manual.push({
        id: 'm' + Date.now().toString(36),
        name: name.slice(0, 20),
        price: price,
        color: $('fcolor').value,
        dash: $('fdash').checked,
        on: true
      });
      saveManual(); renderPanel(); rebuildManualLines(); refreshScale(); paintLabels();
      $('fname').value = ''; $('fprice').value = ''; $('fdash').checked = false;
    });

    $('resetBtn').addEventListener('click', function () {
      if (!window.confirm('화면 설정을 처음으로 돌릴까요?\n숨긴 선과 직접 그은 선이 모두 지워져요.')) return;
      try { localStorage.removeItem(KEY_CFG); localStorage.removeItem(KEY_MANUAL); } catch (e) {}
      state.hidden = {}; state.touched = {}; state.manual = [];
      state.retestManual = null; state.retestOn = true;
      state.waveOn = true; state.waveMode = 'view';
      state.cfg = { windowHours: 96, includeOpen: false };
      saveCfg(); saveManual();
      sopSig = '';
      state.quiet = true;
      if (state.hourly.length) applySop(computeSop(state.hourly));
      state.quiet = false;
      waveSig = recomputeWave();
      rebuildAllLines();
      renderPanel();
      paintBadges();
    });

    $('fitBtn').addEventListener('click', function () {
      state.includeAll = !state.includeAll;
      $('fitBtn').classList.toggle('on', state.includeAll);
      $('fitBtn').textContent = state.includeAll ? '모든 선 표시 중 · 해제' : '먼 선까지 모두 맞추기';
      refreshScale();
      paintLabels();
    });

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) {
        tickerTick();
        loadData();
        refreshSop();
        refreshRetest();
      }
    });
  }

  function scheduleHourly() {
    var now = new Date();
    var next = new Date(now.getTime());
    next.setMinutes(0, 0, 0);
    next.setHours(now.getHours() + 1);
    var delay = next.getTime() - now.getTime() + 4000;
    setTimeout(function () {
      refreshSop();
      scheduleHourly();
    }, Math.max(3000, delay));
  }

  /* ---------- 시작 ---------- */
  function boot() {
    loadCfg();
    loadManual();

    Array.prototype.forEach.call($('tfs').querySelectorAll('button'), function (b) {
      b.classList.toggle('on', b.getAttribute('data-g') === state.g);
    });

    if (!buildChart()) return;
    renderPanel();
    paintBadges();
    paintWaveBtn();
    bind();

    paintTop();
    tickerTick();
    loadData();
    rateTick();

    refreshSop().then(function () { refreshRetest(); });
    setTimeout(function () { refreshRetest(); }, 2500);

    setInterval(function () { if (!document.hidden) tickAll(); }, 2500);
    setInterval(function () { if (!document.hidden) refreshSop(); }, 20000);
    setInterval(function () { if (!document.hidden) refreshRetest(); }, 600000);
    setInterval(function () { if (!document.hidden) loadData(); }, 180000);
    setInterval(function () { if (!document.hidden) rateTick(); }, 300000);

    scheduleHourly();
    booted = true;

    window.chartInfo = function () {
      return {
        timeframe: state.g,
        price: state.price,
        candles: state.data.length,
        hourly: state.hourly.length,
        sop: state.sop.map(function (l) {
          return { id: l.id, price: Math.round(l.price * 10) / 10, side: l.side, on: !state.hidden[l.id] && !state.touched[l.id] };
        }),
        retest: state.retest ? { price: Math.round(state.retest.price * 100) / 100, source: state.retest.source } : null,
        wave: state.wave ? {
          on: state.waveOn, mode: state.waveMode, dir: state.wave.dir, src: state.wave.src,
          hi: Math.round(state.wave.hi * 10) / 10, lo: Math.round(state.wave.lo * 10) / 10,
          iHi: state.wave.iHi, iLo: state.wave.iLo, from: state.wave.from, to: state.wave.to,
          bars: state.wave.to - state.wave.from + 1,
          levels: state.wave.levels.map(function (L) {
            return { pct: L.pct, tag: L.tag, price: Math.round(L.price * 10) / 10 };
          })
        } : null,
        waveLabels: document.querySelectorAll('#ovl .plw').length,
        visible: chart ? chart.timeScale().getVisibleLogicalRange() : null,
        retestManual: state.retestManual,
        labels: document.querySelectorAll('#ovl .pl').length,
        width: $('chart').clientWidth,
        height: $('chart').clientHeight,
        errors: window.__chartErrors
      };
    };
  }

  function tickAll() {
    if (document.hidden) return;
    Promise.allSettled([tickerTick(), mergeLive()]);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
