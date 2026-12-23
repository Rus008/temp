'use strict';
/* Ядро: данные, график, профиль объёма, панель и настройки.
   Рисунки и мышь — draw.js, уровни стопов и выносы — liquidity.js, тепловая карта — heat.js. */
const $ = s => document.querySelector(s);
const canvas = $('#chart'), g = canvas.getContext('2d');
const TFS = [[1, '1м'], [5, '5м'], [15, '15м'], [60, '1ч'], [240, '4ч'], [1440, '1д']];
const AXIS_W = 78, AXIS_H = 24;
// ключ: [цвет, название, непрозрачность в %]; без цвета — только ползунок
const COLORS = {
  buy: ['#27c2a0', 'Покупки по рынку', 62],
  bigBuy: ['#3d8bff', 'Крупные покупки (удары)', 95],
  sell: ['#f2667a', 'Продажи по рынку', 62],
  bigSell: ['#ff9d2e', 'Крупные продажи (удары)', 95],
  total: ['#8b7cf6', 'Весь объём', 62],
  poc: ['#ffe45c', 'Линия POC', 100],
  va: ['#b9c6ee', 'Линии VAH и VAL', 100],
  range: ['#8b7cf6', 'Фон диапазона', 10],
  level: ['#d98cff', 'Уровни и выносы', 100],
  heatUp: ['#2dd4bf', 'Карта выше цены', 85],
  heatDown: ['#f472b6', 'Карта ниже цены', 85],
  up: ['#d5dae8', 'Свеча вверх', 100],
  down: ['#6d7590', 'Свеча вниз', 100],
  volume: [null, 'Объём свечей внизу', 65],
};
const COLOR_GROUPS = [['Профиль объёма', ['buy', 'bigBuy', 'sell', 'bigSell', 'total', 'poc', 'va', 'range']],
  ['Стопы', ['level', 'heatUp', 'heatDown']], ['График', ['up', 'down', 'volume']]];
const DEFAULTS = {
  symbol: 'BTCUSDT', chartSrc: 'binance_spot', tf: 15, sources: null,
  mode: 'split', rowMode: 'count', rowCount: 40, rowUsd: 50, va: 70, width: 45, side: 'left',
  values: true, poc: true, vah: true, val: true, extend: false,
  big: 1e6, highlight: true, onlyBig: false, raw: false,
  liq: true, liqTf: 0, liqLen: 10, liqCount: 5, liqSums: true, liqHistory: false, liqStrong: false, heat: true, bookHeat: true, bookBand: 2, bookMin: 100000, heatMode: 'both', oiSource: 'auto', legendOn: true,
};

function load(key) { try { return JSON.parse(localStorage.getItem('levels.' + key)) || null; } catch { return null; } }
function save(key, value) { try { localStorage.setItem('levels.' + key, JSON.stringify(value)); } catch { /* приватный режим */ } }

const stored = load('settings') || {};
// прежние режимы «крупные от …» стали фильтром
if (stored.mode === 'big1' || stored.mode === 'big2') Object.assign(stored, { big: stored.mode === 'big1' ? 1e5 : 1e6, onlyBig: true, mode: 'split' });
// Возвращаем опции, которые предыдущая версия ошибочно выключила при обновлении.
// Это однократное исправление; последующие пользовательские переключения сохраняются.
if (!load('restoreModelAndSums2026')) { stored.heat = true; stored.liqSums = true; save('restoreModelAndSums2026', true); save('settings', stored); }
// Архивный OI не обновляется сейчас. Старый архивный выбор заменяем на явно показанный авторежим.
if (!load('oiArchiveMigrationR8')) {
  if (stored.oiSource === 'chart') { stored.oiSource = 'auto'; save('settings', stored); }
  save('oiArchiveMigrationR8', true);
}
// По запросу используем фактические стаканы, а старую модель не показываем как реальные стопы.
if (!load('unifiedBookMigrationR9')) { Object.assign(stored, {heat:false, liqSums:false, bookHeat:true}); save('unifiedBookMigrationR9',true); save('settings',stored); }
if (!load('restoreHistoricHeatR10')) { stored.heat=true; stored.bookHeat=true; stored.bookBand=2; stored.bookMin=100000; save('settings',stored); save('restoreHistoricHeatR10',true); }
if (!load('oiLiveMigrationR11')) { if(stored.oiSource==='chart') stored.oiSource='auto'; save('settings',stored); save('oiLiveMigrationR11',true); }
if (!load('restoreLevelEstimatesR12')) { stored.liqSums=true; save('settings',stored); save('restoreLevelEstimatesR12',true); }
const settings = { ...DEFAULTS, ...stored };
settings.colors = Object.fromEntries(Object.entries(COLORS).filter(([, [color]]) => color).map(([key, [color]]) => [key, stored.colors?.[key] || color]));
settings.alpha = Object.fromEntries(Object.entries(COLORS).map(([key, [, , alpha]]) => [key, stored.alpha?.[key] ?? alpha]));
settings.styles = { ...stored.styles };

let config, candles = null, mouse = null, drag = null;
let ranges = [], selected = null, focus = null;   // selected — выделен на графике, focus — чьи цифры в панели
const view = { end: 0, n: 180 };
let yZoom = 1, yShift = 0, scale = { min: 0, max: 1 }, scaleMemory = null;

// ─────────── форматирование ───────────
const num = (v, d) => v.toLocaleString('ru-RU', { minimumFractionDigits: d, maximumFractionDigits: d });
function money(v, sign = false) {
  const a = Math.abs(v), s = v < 0 ? '−' : (sign && v > 0 ? '+' : '');
  const t = a >= 1e9 ? num(a / 1e9, 2) + ' млрд' : a >= 1e6 ? num(a / 1e6, a >= 1e8 ? 0 : 1) + ' млн'
    : a >= 1e3 ? num(a / 1e3, 0) + ' тыс' : num(a, 0);
  return s + '$' + t;
}
const short = v => v >= 1e6 ? `$${num(v / 1e6, 0)} млн` : `$${num(v / 1e3, 0)} тыс`;      // название порога
const digits = p => p >= 1000 ? 1 : p >= 10 ? 2 : p >= 1 ? 4 : 6;
const price = p => num(p, digits(p));
const when = t => new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const sourceName = id => config.sources.find(s => s.id === id).name;
function rgba(hex, a) { const v = parseInt(hex.slice(1), 16); return `rgba(${v >> 16},${(v >> 8) & 255},${v & 255},${a})`; }
// цвет из настроек с его прозрачностью; strength приглушает (например, строки вне зоны стоимости)
const paint = (key, strength = 1) => rgba(settings.colors[key], settings.alpha[key] / 100 * strength);
const shown = key => settings.alpha[key] > 0;
function ink(hex) { const v = parseInt(hex.slice(1), 16); return ((v >> 16) * 299 + ((v >> 8) & 255) * 587 + (v & 255) * 114) / 1000 > 140 ? '#10131a' : '#fff'; }

// ─────────── геометрия ───────────
function box() {
  const w = canvas.clientWidth, h = canvas.clientHeight, plotW = w - AXIS_W, volH = Math.round((h - AXIS_H) * 0.17);
  return { w, h, plotW, volH, priceH: h - AXIS_H - volH };
}
const tfMs = () => settings.tf * 60000;
const barW = () => box().plotW / view.n;
const xOfIndex = i => (i - (view.end - view.n)) * barW();
const indexAt = x => Math.floor(view.end - view.n + x / barW());
function indexOfTime(t) {           // дробный номер свечи для любого момента времени
  const T = candles.t, n = T.length;
  if (t < T[0]) return (t - T[0]) / tfMs();
  let lo = 0, hi = n - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (T[m] <= t) lo = m; else hi = m - 1; }
  return lo + (t - T[lo]) / tfMs();
}
function timeOfIndex(i) {
  const T = candles.t, n = T.length;
  return i < 0 ? T[0] + i * tfMs() : i >= n ? T[n - 1] + (i - n + 1) * tfMs() : T[i];
}
const xOfTime = t => xOfIndex(indexOfTime(t));
const yOf = p => (scale.max - p) / (scale.max - scale.min) * box().priceH;
const priceAt = y => scale.max - y / box().priceH * (scale.max - scale.min);
const timeAt = x => candles.t[Math.max(0, Math.min(candles.t.length - 1, indexAt(x)))];

// ─────────── рисование ───────────
let queued = false;
function redraw() { if (!queued) { queued = true; requestAnimationFrame(draw); } }

function draw() {
  queued = false;
  const dpr = window.devicePixelRatio || 1, { w, h, plotW, volH, priceH } = box(), C = settings.colors;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  if (!candles) return;

  const from = Math.max(0, indexAt(0)), to = Math.min(candles.t.length - 1, indexAt(plotW));
  let min = Infinity, max = -Infinity, maxV = 1;
  for (let i = from; i <= to; i++) { min = Math.min(min, candles.l[i]); max = Math.max(max, candles.h[i]); maxV = Math.max(maxV, candles.v[i]); }
  if (!isFinite(min)) return;
  // сверху оставляем место под строку свечи и расшифровку цветов
  const overlay = $('#overlay'), top = Math.min(priceH * 0.3, overlay.offsetTop + overlay.offsetHeight + 28), bottom = 28;
  const mid = (min + max) / 2 + yShift, span = (max - min || 1) * yZoom, perPx = span / (priceH - top - bottom);
  const nextScale = { min: mid - span / 2 - bottom * perPx, max: mid + span / 2 + top * perPx };
  const scaleKey = [settings.symbol,settings.chartSrc,settings.tf,from,to,view.n,yZoom,yShift,priceH,top].join('|');
  const epsilon = (nextScale.max-nextScale.min)*0.01;
  if (scaleMemory?.key === scaleKey && Math.abs(scaleMemory.min-nextScale.min)<epsilon && Math.abs(scaleMemory.max-nextScale.max)<epsilon) scale = {min:scaleMemory.min,max:scaleMemory.max};
  else { scale = nextScale; scaleMemory = {key:scaleKey,...nextScale}; }

  // сетка и ось цены
  g.font = '11px system-ui, sans-serif'; g.textBaseline = 'middle'; g.lineWidth = 1;
  const rawStep = (scale.max - scale.min) / 8, mag = 10 ** Math.floor(Math.log10(rawStep));
  const step = [1, 2, 5, 10].map(m => m * mag).find(s => s >= rawStep);
  for (let p = Math.ceil(scale.min / step) * step; p < scale.max; p += step) {
    const y = Math.round(yOf(p)) + 0.5;
    g.strokeStyle = '#1d2230'; g.beginPath(); g.moveTo(0, y); g.lineTo(plotW, y); g.stroke();
    g.fillStyle = '#8890a6'; g.textAlign = 'left'; g.fillText(price(p), plotW + 6, y);
  }
  // ось времени
  const bw = barW(), every = Math.max(1, Math.ceil(100 / bw));
  g.textAlign = 'center'; g.fillStyle = '#8890a6';
  for (let i = from - (from % every) + every; i <= to; i += every) {
    const d = new Date(candles.t[i]);
    const label = settings.tf >= 240 || (d.getHours() === 0 && d.getMinutes() === 0)
      ? d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })
      : d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    g.fillText(label, xOfIndex(i + 0.5), h - AXIS_H / 2);
  }

  g.save(); g.beginPath(); g.rect(0, 0, plotW, priceH); g.clip();
  drawHeat();
  if(typeof drawLiquidationHeat==='function') drawLiquidationHeat();
  drawShapes('under');
  ranges.forEach(drawProfile);
  drawLiquidity(from, to);
  for (let i = from; i <= to; i++) {                                        // свечи
    const x = xOfIndex(i + 0.5), up = candles.c[i] >= candles.o[i], cw = Math.max(1, bw * 0.62);
    g.fillStyle = g.strokeStyle = paint(up ? 'up' : 'down'); g.lineWidth = 1;
    g.beginPath(); g.moveTo(Math.round(x) + 0.5, yOf(candles.h[i])); g.lineTo(Math.round(x) + 0.5, yOf(candles.l[i])); g.stroke();
    const top = yOf(Math.max(candles.o[i], candles.c[i])), bot = yOf(Math.min(candles.o[i], candles.c[i]));
    g.fillRect(x - cw / 2, top, cw, Math.max(1, bot - top));
  }
  ranges.forEach(drawProfileLines);
  drawShapes('over');
  drawSweeps(from, to);
  if (typeof drawPublishedLiquidations === 'function') drawPublishedLiquidations();
  drawOffscreen();
  if(typeof drawBookHeat==='function') drawBookHeat();
  if (settings.values && focus && ranges.includes(focus)) drawLabels(focus);  // суммы у одного диапазона, чтобы не накладывались
  g.restore();

  for (let i = from; i <= to; i++) {                                        // объём свечей в $, цвет по дельте
    const height = candles.v[i] / maxV * (volH - 6), delta = candles.b[i] == null ? null : 2 * candles.b[i] - candles.v[i];
    g.fillStyle = rgba(delta == null ? (candles.c[i] >= candles.o[i] ? C.up : C.down) : delta >= 0 ? C.buy : C.sell, settings.alpha.volume / 100);
    g.fillRect(xOfIndex(i + 0.15), priceH + volH - height, Math.max(1, bw * 0.7), height);
  }
  g.strokeStyle = '#272d3d'; g.lineWidth = 1; g.beginPath();
  g.moveTo(0, priceH + 0.5); g.lineTo(w, priceH + 0.5); g.moveTo(plotW + 0.5, 0); g.lineTo(plotW + 0.5, h - AXIS_H); g.moveTo(0, h - AXIS_H + 0.5); g.lineTo(w, h - AXIS_H + 0.5); g.stroke();

  // цены на оси: уровни профиля и горизонтальные линии
  const data = focus && ranges.includes(focus) && focus.data;
  if (data && data.rows.length && data.poc) {
    for (const [on, value, key] of [[settings.vah, data.vah, 'va'], [settings.val, data.val, 'va'], [settings.poc, data.poc, 'poc']]) {
      if (on && shown(key) && value > scale.min && value < scale.max) tag(plotW + 1, yOf(value), price(value), C[key], 'left');
    }
  }
  drawShapeTags();

  let hovered = to;                                                          // перекрестие
  if (mouse && mouse.x >= 0 && mouse.x < plotW && mouse.y >= 0 && mouse.y < h - AXIS_H) {
    hovered = Math.max(0, Math.min(candles.t.length - 1, indexAt(mouse.x)));
    g.setLineDash([3, 4]); g.strokeStyle = '#59617a'; g.beginPath();
    g.moveTo(mouse.x, 0); g.lineTo(mouse.x, h - AXIS_H); g.moveTo(0, mouse.y); g.lineTo(plotW, mouse.y); g.stroke(); g.setLineDash([]);
    if (mouse.y < priceH) tag(plotW + 1, mouse.y, price(priceAt(mouse.y)), '#39415a', 'left');
    tag(mouse.x, h - AXIS_H / 2, when(candles.t[hovered]), '#39415a', 'center');
  }
  if (hovered >= 0) {
    const i = hovered, delta = candles.b[i] == null ? null : 2 * candles.b[i] - candles.v[i];
    $('#readout').innerHTML = `${settings.symbol} · O ${price(candles.o[i])} H ${price(candles.h[i])} L ${price(candles.l[i])} C ${price(candles.c[i])}` +
      `<br>Свеча ${sourceName(settings.chartSrc)}: ${money(candles.v[i])} · дельта ${delta == null ? 'нет данных' : `<span class="${delta >= 0 ? 'buy' : 'sell'}">${money(delta, true)}</span>`}`;
  }
}

function tag(x, y, text, color, align) {
  g.font = '11px system-ui, sans-serif';
  const tw = g.measureText(text).width + 10, left = align === 'center' ? x - tw / 2 : x;
  g.fillStyle = color; g.fillRect(left, y - 9, tw, 18);
  g.fillStyle = ink(color); g.textAlign = 'left'; g.fillText(text, left + 5, y + 0.5);
}

// ─────────── профиль объёма ───────────
// строка: [покупки, продажи, крупные покупки, крупные продажи]
const shownPair = v => settings.onlyBig ? [v[2], v[3]] : [v[0], v[1]];
function segments(v) {              // куски строки: [сумма, ключ цвета, это удары?]
  const [buy, sell, bb, bs] = v, marked = settings.highlight || settings.onlyBig;
  if (settings.mode === 'delta') {
    const [a, b] = shownPair(v), up = a >= b;
    return [[Math.abs(a - b), settings.onlyBig ? (up ? 'bigBuy' : 'bigSell') : (up ? 'buy' : 'sell'), settings.onlyBig]];
  }
  if (settings.mode === 'total') {
    if (!marked) return [[buy + sell, 'total']];
    const big = [[bb, 'bigBuy', true], [bs, 'bigSell', true]];
    return settings.onlyBig ? big : [...big, [buy + sell - bb - bs, 'total']];
  }
  if (settings.onlyBig) return [[bb, 'bigBuy', true], [bs, 'bigSell', true]];
  return marked ? [[bb, 'bigBuy', true], [buy - bb, 'buy'], [sell - bs, 'sell'], [bs, 'bigSell', true]] : [[buy, 'buy'], [sell, 'sell']];
}
const rowSum = v => segments(v).reduce((s, p) => s + p[0], 0);
function rowLabel(v) {
  if (settings.mode === 'delta') { const [a, b] = shownPair(v); return money(a - b, true); }
  return money(rowSum(v));
}

const edges = r => [xOfTime(r.from), xOfTime(r.to)];
function extent(r) {                // верх и низ рамки диапазона на экране
  const data = r.data;
  return data && data.rows.length ? [yOf(data.rows[data.rows.length - 1][0] + data.rowHeight), yOf(data.rows[0][0])] : [0, box().priceH];
}
function rangeAt(p) {
  return [...ranges].reverse().find(r => { const [x1, x2] = edges(r), [top, bottom] = extent(r); return p.x >= x1 && p.x <= x2 && p.y >= top && p.y <= bottom; });
}
function edgeAt(p) {
  for (const r of [selected, ...ranges]) {
    if (!r) continue;
    const [x1, x2] = edges(r), [top, bottom] = extent(r);
    if (p.y < top - 6 || p.y > bottom + 6) continue;
    if (Math.abs(p.x - x1) < 6) return { r, side: 'from' };
    if (Math.abs(p.x - x2) < 6) return { r, side: 'to' };
  }
  return null;
}

function drawProfile(r) {
  const [x1, x2] = edges(r), { plotW, priceH } = box(), data = r.data;
  if (x2 < 0 || x1 > plotW) return;
  const [top, bottom] = extent(r), active = r === selected;
  g.fillStyle = paint('range', active ? 1 : 0.35);
  g.fillRect(x1, top, x2 - x1, bottom - top);
  g.strokeStyle = active ? '#8b7cf6' : '#3b4061'; g.lineWidth = 1;
  g.beginPath(); g.moveTo(x1 + 0.5, top); g.lineTo(x1 + 0.5, bottom); g.moveTo(x2 - 0.5, top); g.lineTo(x2 - 0.5, bottom); g.stroke();
  if (active) {                                   // ручки есть только у выделенного диапазона
    g.fillStyle = '#8b7cf6';
    for (const x of [x1, x2]) g.fillRect(x - 3, (Math.max(top, 0) + Math.min(bottom, priceH)) / 2 - 14, 6, 28);
  }
  if (!data || !data.rows.length) {
    if (anchor?.range === r) return;              // диапазон ещё выбирают
    g.fillStyle = '#8890a6'; g.textAlign = 'center';
    g.fillText(r.error || (data && !data.pending ? 'нет сделок' : 'загружаю сделки…'), (x1 + x2) / 2, priceH / 2);
    return;
  }
  for (const bar of bars(r)) {
    let used = 0;
    for (const [value, key, big] of segments(bar.v)) {
      const width = value / bar.max * bar.maxW;
      g.fillStyle = paint(key, bar.inVA ? 1 : big ? 0.68 : 0.5);
      g.fillRect(bar.fromRight ? bar.right - used - width : bar.left + used, bar.y, width, bar.h);
      used += width;
    }
  }
}

function bars(r) {
  const data = r.data, [x1, x2] = edges(r), { priceH, plotW } = box();
  if (!data || !data.rows.length) return [];
  const left = Math.max(x1, 0), right = Math.min(x2, plotW);      // если диапазон шире экрана — строим от видимого края
  const maxW = Math.max((right - left) * settings.width / 100, 110);
  const max = Math.max(1, ...data.rows.map(row => rowSum(row[1])));
  const fromRight = settings.side === 'right';
  return data.rows.map(([p, v]) => {
    const y = yOf(p + data.rowHeight), hh = yOf(p) - y;
    const inVA = data.val !== null && p >= data.val - 1e-9 && p < data.vah - 1e-9;
    return { v, y, left, right, max, maxW, fromRight, inVA, h: Math.max(1, hh - (hh > 4 ? 1 : 0)) };
  }).filter(b => b.y < priceH && b.y + b.h > 0);
}

function drawProfileLines(r) {
  const data = r.data;
  if (!data || !data.rows.length || !data.poc) return;
  const [x1, x2] = edges(r), end = settings.extend ? box().plotW : x2;
  const line = (on, value, color, dash, width) => {
    if (!on) return;
    g.strokeStyle = color; g.lineWidth = width; g.setLineDash(dash);
    g.beginPath(); g.moveTo(x1, yOf(value)); g.lineTo(end, yOf(value)); g.stroke();
    g.setLineDash([]); g.lineWidth = 1;
  };
  line(settings.vah, data.vah, paint('va'), [6, 4], 1);
  line(settings.val, data.val, paint('va'), [6, 4], 1);
  line(settings.poc, data.poc, paint('poc'), [], 2);
}

function drawLabels(r) {
  const [x1, x2] = edges(r), { plotW } = box();
  if (x2 < 0 || x1 > plotW) return;
  g.font = '11px system-ui, sans-serif';
  const taken = [];
  for (const bar of bars(r).sort((a, b) => rowSum(b.v) - rowSum(a.v))) {     // сначала самые крупные уровни
    const y = bar.y + bar.h / 2;
    if (rowSum(bar.v) <= 0 || taken.some(t => Math.abs(t - y) < 12)) continue;
    taken.push(y);
    const text = rowLabel(bar.v), tw = g.measureText(text).width + 6, len = rowSum(bar.v) / bar.max * bar.maxW;
    const left = bar.fromRight ? bar.right - len - tw - 2 : bar.left + len + 2;
    g.fillStyle = 'rgba(17,20,28,.82)'; g.fillRect(left, y - 6, tw, 12);
    g.fillStyle = '#e8ebf5'; g.textAlign = 'left'; g.fillText(text, left + 3, y + 0.5);
  }
}

// ─────────── панель результатов ───────────
function sourceTable(d) {
  const byId = Object.fromEntries((d?.sources || []).map(s => [s.id, s]));
  return '<table class="sources" style="margin-top:10px"><tr><th>Биржи в расчёте</th><th>Объём</th><th>Дельта</th><th>Данные</th></tr>' +
    config.sources.map(c => {
      const s = byId[c.id], on = settings.sources.includes(c.id);
      return `<tr><td><label style="display:inline;color:inherit"><input type="checkbox" value="${c.id}" ${on ? 'checked' : ''}>${c.name}</label></td>` +
        (s && on ? `<td>${s.buy == null || s.sell == null ? '—' : money(s.buy + s.sell)}</td><td class="${s.buy >= s.sell ? 'buy' : 'sell'}">${s.buy == null || s.sell == null ? '—' : money(s.buy - s.sell, true)}</td>
          <td class="${s.coverage < 0.999 ? 'poc' : 'muted'}">${Math.floor(s.coverage * 100 + 0.01)}%</td></tr>` : '<td class="muted">—</td><td></td><td></td></tr>');
    }).join('') + '</table>';
}

function sizeTable(d) {             // сколько прошло ударами разного размера
  const rows = d.levels.filter(([size]) => [1e5, 5e5, 1e6, 5e6].includes(size) || size === settings.big);
  return '<table class="sizes" style="margin-top:8px"><tr><th>Удары размером</th><th>Покупки</th><th>Продажи</th><th>Дельта</th></tr>' +
    rows.map(([size, buy, sell]) => `<tr class="${size === settings.big ? 'current' : ''}"><td>от ${short(size)}</td><td class="bbuy">${money(buy)}</td>
      <td class="bsell">${money(sell)}</td><td class="${buy >= sell ? 'buy' : 'sell'}">${money(buy - sell, true)}</td></tr>`).join('') + '</table>';
}

function panel() {
  const el = $('#result'), r = focus && ranges.includes(focus) ? focus : null;
  let html = sweepBlock() + heatBlock();
  if (!r) {
    el.innerHTML = html + '<h3>Диапазон не выбран</h3><p class="muted">Нажмите слева значок профиля объёма и отметьте на графике начало и конец. Или кликните по уже построенному диапазону.</p>' + sourceTable();
    return;
  }
  html += `<h3>Профиль: ${when(r.from)} — ${when(r.to)}</h3><button data-act="show-profile">Показать диапазон на графике</button>`;
  if (!settings.sources.length) html += '<div class="warn">Не выбрана ни одна биржа для профиля. Отметьте источники в таблице ниже.</div>';
  if (r.follow) html += `<div class="muted">Диапазон продлевается до текущего времени</div>`;
  const d = r.data;
  if (r.to > config.completeTo) html += `<div class="warn">Сегодняшние сделки загружаются для Binance спот/фьючерсы, OKX, Gate, Bitget и частично HTX спот/фьючерсы, Kraken, Coinbase и MEXC спот, а также MEXC фьючерсы частично. По остальным рынкам сегодня данные могут отсутствовать; проверяйте покрытие ниже. Суммы могут быть неполными.</div>`;
  if (settings.onlyBig) html += `<div class="tag">Фильтр: только удары от ${short(settings.big)}</div>`;
  if (d && (d.from !== d.requestedFrom || d.to !== d.requestedTo)) html += `<div class="warn">Расчёт только по полным минутам внутри диапазона: ${when(d.from)} — ${when(d.to)}. Незавершённые граничные минуты исключены.</div>`;
  if ((d?.sources || []).some(s => s.id === 'binance_fut' && s.liveTo)) html += '<div class="warn">Binance Futures: REST aggTrades сверяется со свечами, но сделки агрегированы за 100 мс; крупные удары приблизительны. Непрошедшие проверку интервалы не учитываются.</div>';
  if ((d?.sources || []).some(s => s.id === 'htx_spot' && s.coverage > 0)) html += '<div class="warn">HTX Spot: архив UTC+8 и ограниченные недавние REST/WS-данные. Недавние минуты сверяются со свечами; наличие файла или сверка не доказывает абсолютную полноту.</div>';
  if ((d?.sources || []).some(s => s.id === 'htx_fut' && s.coverage > 0)) html += '<div class="warn">HTX Futures: архив UTC+8 и ограниченные недавние REST/WS-данные сверяются со свечами; это не доказывает полноту и правильность сторон. Промежутки могут отсутствовать.</div>';
  if ((d?.sources || []).some(s => s.id === 'mexc_fut' && s.coverage > 0)) html += '<div class="warn">MEXC Futures: только отдельные минуты REST/WS, сверенные с объёмом и оборотом свечей. Могут быть пропуски; собственные сделки биржи включены, как в её свечах.</div>';
  if ((d?.sources || []).some(s => s.id === 'mexc_spot' && s.coverage > 0)) html += '<div class="warn">MEXC округляет время сделок до секунды: покупки и продажи включены, но крупные удары MEXC не рассчитываются.</div>';
  if (r.error) html += `<div class="warn">${r.error}</div>`;
  else if (!d) html += '<div class="muted">Рассчитываю профиль по выбранным биржам…</div>'; 
  for (const liveSpot of d?.sources?.filter(s => ['binance_spot','binance_fut','okx_spot','okx_fut','gate_spot','gate_fut','bitget_spot','bitget_fut','kraken_spot','coinbase_spot','mexc_spot','mexc_fut','htx_spot','htx_fut'].includes(s.id)) || [])
    if (r.to > Math.floor(Date.now() / 86400000) * 86400000) html += `<div class="muted">${liveSpot.name}: ${liveSpot.liveTo ? 'последняя подтверждённая граница ' + when(liveSpot.liveTo) : 'ожидаю данные или недоступны проверенные минуты'} (время последней загруженной минуты; объёмы могут быть неполными).</div>`;
  if ((d?.sources || []).some(s => s.coverage > 0)) html += '<div class="muted">Процент — доля интервала, для которой получены данные, а не гарантия полноты или правильности всех сделок.</div>';
  if ((d?.sources || []).some(s => s.coverage > 0 && s.contractMultiplierUnverified)) html += '<div class="warn">OKX, Gate или MEXC фьючерсы: применён текущий либо кэшированный размер контракта; его историческая неизменность не подтверждена. Исторические суммы могут быть неверными.</div>';
  if (d && d.pending) html += `<div class="warn">Данные бирж ещё загружаются: ${d.pending} источников или файлов. Цифры пока неполные.</div>`;
  const failedSources = (d?.sources || []).filter(s => s.error);
  if (failedSources.length) html += `<div class="warn">Ошибка загрузки: ${failedSources.map(s => s.name).join(', ')}. Возможно, пара отсутствует или биржа временно недоступна; повторяем запрос.</div>`;
  if (d && d.rows.length) {
    const [allBuy, allSell, bb, bs] = d.totals, [buy, sell] = shownPair(d.totals), total = buy + sell, delta = buy - sell;
    const kind = settings.onlyBig ? 'b' : '';
    html += `<div class="big">${money(total)}</div>
      <div class="bar"><i style="width:${total ? buy / total * 100 : 0}%;background:var(--c-${settings.onlyBig ? 'bigBuy' : 'buy'})"></i><i style="width:${total ? sell / total * 100 : 0}%;background:var(--c-${settings.onlyBig ? 'bigSell' : 'sell'})"></i></div>
      <table>
        <tr><td>Покупки по рынку</td><td class="${kind}buy">${money(buy)}</td></tr>
        <tr><td>Продажи по рынку</td><td class="${kind}sell">${money(sell)}</td></tr>
        <tr><td>Дельта</td><td class="${delta >= 0 ? 'buy' : 'sell'}">${money(delta, true)}</td></tr>
        ${settings.onlyBig ? `<tr><td>Всего без фильтра</td><td>${money(allBuy + allSell)}</td></tr>`
          : `<tr><td>из них удары от ${short(settings.big)}</td><td><span class="bbuy">${money(bb)}</span> / <span class="bsell">${money(bs)}</span></td></tr>`}
        <tr><td>VAH</td><td class="va">${d.vah === null ? '—' : price(d.vah)}</td></tr>
        <tr><td>POC (макс. сумма)</td><td class="poc">${d.poc === null ? '—' : price(d.poc)}</td></tr>
        <tr><td>VAL</td><td class="va">${d.val === null ? '—' : price(d.val)}</td></tr>
        <tr><td>Высота строки</td><td>$${d.rowHeight.toLocaleString('ru-RU', { maximumFractionDigits: 8 })}</td></tr>
      </table>` + sizeTable(d);
  } else if (d && !d.pending) {
    html += (d.sources || []).every(s => s.coverage >= 0.999) ? '<p class="muted">В покрытом диапазоне сделки не найдены.</p>' : '<p class="warn">Нет рассчитанных сделок; покрытие неполное, поэтому нельзя заключить, что сделок не было.</p>';
  }
  html += sourceTable(d);
  const gaps = (d?.sources || []).filter(s => s.coverage < 0.999 && !s.pending);
  if (gaps.length) html += `<div class="warn">Неполные данные: ${gaps.map(s => s.name).join(', ')}. Архив за эти часы ещё не опубликован или пары на бирже нет, поэтому сумма занижена.</div>`;
  html += fallbackNote(d);
  el.innerHTML = html;
}
function fallbackNote(d) {
  const days = [...new Set((d?.sources || []).flatMap(s => s.fallback || []))];
  return days.length ? `<div class="warn">Несклеенных сделок Binance фьючерсы за ${days.map(x => x.split('-').reverse().slice(0, 2).join('.')).join(', ')} биржа ещё не выложила — эти сутки взяты из сжатого архива.</div>` : '';
}

// ─────────── расчёт ───────────
async function calculate(r) {
  if (r.follow) r.to = Math.max(r.from + 1, Date.now());
  const run = r.run = (r.run || 0) + 1;
  clearTimeout(r.timer);
  r.error = null;
  try {
    const res = await fetch('api/profile', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      symbol: settings.symbol, sources: settings.sources, from: r.from, to: r.to, rowMode: settings.rowMode,
      rowValue: settings.rowMode === 'count' ? settings.rowCount : settings.rowUsd, va: settings.va,
      big: settings.big, onlyBig: settings.onlyBig, raw: settings.raw }) });
    const data = await res.json();
    if (run !== r.run || !ranges.includes(r)) return;
    if (!res.ok) { r.data = null; r.error = data.error; }
    else {
      r.data = data;
      if (data.pending) r.timer = setTimeout(() => calculate(r), 2000);
      else if (r.to > Math.floor(Date.now() / 86400000) * 86400000 && settings.sources.some(s => ['binance_spot','binance_fut','okx_spot','okx_fut','gate_spot','gate_fut','bitget_spot','bitget_fut','kraken_spot','coinbase_spot','mexc_spot','mexc_fut','htx_spot','htx_fut'].includes(s))) r.timer = setTimeout(() => calculate(r), 10000);
      else if (data.sources.some(s => s.error)) r.timer = setTimeout(() => calculate(r), 65000);   // сбой сети — повторим
    }
  } catch {
    if (run !== r.run) return;
    r.error = 'нет связи с сервером';
    r.timer = setTimeout(() => calculate(r), 5000);
  }
  panel(); redraw();
}
function recalculate() { ranges.forEach(calculate); reloadSweep(); }
const remember = () => save('ranges.' + settings.symbol, ranges.filter(r => !r.demo).map(r => ({ from: r.from, to: r.to, follow: !!r.follow })));

// ─────────── подсказка ───────────
function placeTip(tip) {
  const { w, h } = box(), left = mouse.x + 16 + tip.offsetWidth > w ? mouse.x - tip.offsetWidth - 16 : mouse.x + 16;
  tip.style.left = canvas.offsetLeft + Math.max(4, left) + 'px';
  tip.style.top = Math.max(4, Math.min(mouse.y + 12, h - tip.offsetHeight - 4)) + 'px';
}
function tooltip() {
  const tip = $('#tip'), { priceH, plotW } = box();
  const bookHit=typeof bookHitAt==='function'&&bookHitAt(mouse);
  if(bookHit){tip.innerHTML=bookHitTip(bookHit);tip.hidden=false;placeTip(tip);return;}
  const free = mouse && !drag && tool === 'cursor' && mouse.y < priceH && mouse.x < plotW;
  const event = free && sweepAt(mouse);
  if (event) { tip.innerHTML = sweepTip(event); tip.hidden = false; placeTip(tip); return; }
  const level = free && !shapeAt(mouse) && levelAt(mouse);
  if (level) { tip.innerHTML = levelTip(level); tip.hidden = false; placeTip(tip); return; }
  const r = free && !shapeAt(mouse) && rangeAt(mouse), d = r && r.data;
  const row = d && d.rows.find(([p]) => priceAt(mouse.y) >= p && priceAt(mouse.y) < p + d.rowHeight);
  const zone = free && !shapeAt(mouse) && heatAt(mouse);
  if (!row) {
    if (zone) { tip.innerHTML = heatTip(zone); tip.hidden = false; placeTip(tip); } else tip.hidden = true;
    return;
  }
  const [p, v, bySource, deltaBySource] = row, [buy, sell] = shownPair(v), total = buy + sell, delta = buy - sell;
  const share = x => total ? Math.round(x / total * 100) + '%' : '—';
  tip.innerHTML = `<b>${price(p)} – ${price(p + d.rowHeight)}</b>${settings.onlyBig ? ` <span class="muted">только удары от ${short(settings.big)}</span>` : ''}
    <table><tr><td>Всего</td><td>${money(total)}</td></tr>
    <tr><td>Покупки</td><td class="buy">${money(buy)} · ${share(buy)}</td></tr>
    <tr><td>Продажи</td><td class="sell">${money(sell)} · ${share(sell)}</td></tr>
    <tr><td>Дельта</td><td class="${delta >= 0 ? 'buy' : 'sell'}">${money(delta, true)}</td></tr>
    ${settings.onlyBig ? `<tr><td>Всего без фильтра</td><td>${money(v[0] + v[1])}</td></tr>`
      : `<tr><td>Удары от ${short(settings.big)}</td><td><span class="bbuy">${money(v[2])}</span> / <span class="bsell">${money(v[3])}</span></td></tr>`}
    <tr><th>Биржа</th><th>объём · дельта</th></tr>` +
    d.sources.map((s, i) => bySource[i] ? `<tr><td>${s.name}</td><td>${money(bySource[i])} · <span class="${deltaBySource[i] >= 0 ? 'buy' : 'sell'}">${money(deltaBySource[i], true)}</span></td></tr>` : '').join('') + '</table>' +
    (zone ? `<div class="muted">Карта стопов здесь: ≈ ${money(zone.stops + zone.liq)} в зоне ${price(zone.from)} – ${price(zone.to)}</div>` : '');
  tip.hidden = false;
  placeTip(tip);
}

// ─────────── настройки и расшифровка цветов ───────────
function applyColors() {
  for (const [key, color] of Object.entries(settings.colors)) document.documentElement.style.setProperty('--c-' + key, color);
}
function renderLegend() {
  const el = $('#legend'), C = settings.colors, marked = settings.highlight || settings.onlyBig, from = short(settings.big);
  el.hidden = !settings.legendOn;
  const block = (key, text) => shown(key) ? `<span><i style="background:${C[key]}"></i>${text}</span>` : '';
  const line = (key, text, dashed) => shown(key) ? `<span><i class="line${dashed ? ' dashed' : ''}" style="color:${C[key]}"></i>${text}</span>` : '';
  const arrows = (filled, text) => shown('level') ? `<span><svg width="20" height="9" viewBox="0 0 20 9" fill="${filled ? C.level : 'none'}" stroke="${C.level}"><path d="M1 1h8L5 8zM11 8h8l-4-7z"/></svg>${text}</span>` : '';
  const glow = (key, text) => shown(key) ? `<span><i class="glow" style="background:linear-gradient(90deg, transparent, ${C[key]} 70%, #fff)"></i>${text}</span>` : '';
  let html = '';
  if (settings.mode === 'delta' && !settings.onlyBig) html += block('buy', 'покупатели сильнее') + block('sell', 'продавцы сильнее');
  else {
    if (!settings.onlyBig) html += settings.mode === 'total' ? block('total', 'весь объём') : block('buy', 'покупки') + block('sell', 'продажи');
    if (marked) html += block('bigBuy', `крупные покупки от ${from}`) + block('bigSell', `крупные продажи от ${from}`);
  }
  html += line('poc', 'POC') + line('va', 'VAH / VAL', true);
  const other = otherTf() ? ` ${tfName(stops.tf)}` : '';
  if (settings.liq) html += line('level', `ценовые уровни${other} (возможные стопы)`, true) + arrows(true, 'вынос') + arrows(false, 'пробой');
  if (settings.bookHeat) html += glow('heatUp', 'крупные скопления bid за уровнями') + glow('heatDown', 'крупные скопления ask за уровнями') + '<span><i style="background:#ffbc42"></i>ликвидации: средняя цена</span><span><i style="background:#a376ff"></i>ликвидации: цена банкротства</span><span><i style="background:#a4bbd3"></i>ликвидации: цена биржи</span>';
  if (settings.liqSums) html += '<span>≈ $ у цены — оценка стопов по модели OI</span>';
  if (settings.heat) html += glow('heatUp', 'модель выше цены') + glow('heatDown', 'модель ниже цены');
  if (stops.loading) html += `<span>загружаю свечи ${tfName(stops.tf)} для уровней…</span>`;
  if (stops.failed) html += '<span class="warn">свечи уровней недоступны, устарели или содержат разрыв — уровни и карта скрыты</span>'; 
  if ((settings.heat || settings.liqSums || settings.liqHistory) && stops.oiMessage) html += `<span class="warn">${stops.oiMessage}</span>`;
  if (settings.heat && stops.data?.oi?.length && stops.data.oi.at(-1)==null) html += '<span class="warn">Нет актуального OI: текущие скопления по модели неизвестны. Выберите другой источник OI.</span>';
  el.innerHTML = html;
}
function settingsChanged() {
  save('settings', settings);
  document.querySelector('[data-action=liq]').classList.toggle('on', settings.liq);
  document.querySelector('[data-action=bookHeat]').classList.toggle('on', settings.bookHeat);
  renderLegend(); panel(); redraw();
}

function bindSettings() {
  const bind = (id, effect, event = 'change') => {
    const el = $('#' + id);
    if (el.type === 'checkbox') el.checked = settings[id]; else el.value = String(settings[id]);
    el.addEventListener(event, () => {
      settings[id] = el.type === 'checkbox' ? el.checked : el.dataset.type === 'bool' ? el.value === 'true'
        : el.type === 'number' || el.type === 'range' || el.dataset.type === 'num' ? Number(el.value) : el.value;
      effect?.();
      settingsChanged();
    });
  };
  ['mode', 'side', 'values', 'poc', 'vah', 'val', 'extend', 'highlight', 'legendOn'].forEach(id => bind(id));
  bind('width', null, 'input');
  ['va', 'big', 'onlyBig', 'raw'].forEach(id => bind(id, recalculate));
  ['liq', 'liqTf', 'liqLen', 'heat'].forEach(id => bind(id, () => { closeSweep(); refreshStops(); }));
  ['liqHistory', 'liqStrong', 'liqCount', 'liqSums'].forEach(id => bind(id));
  bind('heatMode', paintHeat);
  bind('oiSource', () => { $('#oiSourceQuick').value=settings.oiSource; refreshStops(); });
  $('#oiSourceQuick').value=settings.oiSource;
  $('#oiSourceQuick').addEventListener('change', e => {settings.oiSource=e.target.value; $('#oiSource').value=settings.oiSource; refreshStops(); settingsChanged();});

  const rows = $('#rowValue');
  const showRows = () => {
    const count = settings.rowMode === 'count';
    $('#rowLabel').textContent = count ? 'Количество строк' : 'Высота строки, $';
    rows.value = count ? settings.rowCount : settings.rowUsd;
  };
  $('#rowMode').value = settings.rowMode; showRows();
  $('#rowMode').addEventListener('change', e => { settings.rowMode = e.target.value; settingsChanged(); showRows(); recalculate(); });
  rows.addEventListener('change', () => {
    const value = Number(rows.value);
    if (value > 0) settings[settings.rowMode === 'count' ? 'rowCount' : 'rowUsd'] = value;
    settingsChanged(); showRows(); recalculate();
  });

  const colors = $('#colors');
  const showColors = () => {
    colors.innerHTML = COLOR_GROUPS.map(([group, keys]) => `<div class="group-title">${group}</div>` + keys.map(key => {
      const [color, title] = COLORS[key];
      return `<div class="color-row">${color ? `<input type="color" data-color="${key}" value="${settings.colors[key]}">` : '<i></i>'}<span>${title}</span>
        <input type="range" min="0" max="100" data-alpha="${key}" value="${settings.alpha[key]}" title="Непрозрачность: 0% — не показывать"><output>${settings.alpha[key]}%</output></div>`;
    }).join('')).join('');
  };
  showColors();
  colors.addEventListener('input', e => {
    const { color, alpha } = e.target.dataset;
    if (color) settings.colors[color] = e.target.value;
    if (alpha) { settings.alpha[alpha] = Number(e.target.value); e.target.nextElementSibling.textContent = e.target.value + '%'; }
    applyColors();
    if ((color || alpha).startsWith('heat')) paintHeat();
    settingsChanged();
  });
  $('#resetColors').addEventListener('click', () => {
    for (const [key, [color, , alpha]] of Object.entries(COLORS)) { if (color) settings.colors[key] = color; settings.alpha[key] = alpha; }
    showColors(); applyColors(); paintHeat(); settingsChanged();
  });

  const gear = $('#gear'), popup = $('#settings');
  gear.addEventListener('click', () => { popup.hidden = !popup.hidden; gear.classList.toggle('on', !popup.hidden); });
  const openColors = () => {
    popup.hidden = false; gear.classList.add('on');
    const section = $('#colorSection');
    section.open = true; popup.scrollTop = section.offsetTop;
  };
  $('#legend').addEventListener('click', openColors);
  $('#paintButton').addEventListener('click', openColors);
}

// ─────────── запуск ───────────
let chartRun = 0;
async function loadChart(keepTime = true) {
  if (typeof stopLiveCandles === 'function') stopLiveCandles();
  const run = ++chartRun, symbol=settings.symbol, src=settings.chartSrc, tf=settings.tf, width=tf*60000;
  const center = keepTime && candles ? candles.t[Math.max(0, Math.min(candles.t.length - 1, Math.round(view.end) - 1))] : null;
  $('#status').textContent = 'загружаю свечи…'; closeSweep(); deselect();
  let initialized=false, historyFinished=false;
  const initialize = (data, message) => {
    candles=data; yZoom=1; yShift=0;
    view.n=Math.min(data.t.length+10,Math.max(60,Math.round(box().plotW/6)));
    view.end=data.t.length+view.n*0.14;
    if(center && center<data.t.at(-1)-view.n*width)view.end=indexOfTime(center)+view.n*0.2;
    $('#status').textContent=message;
    refreshStops(); panel(); redraw(); initialized=true;
    if(typeof startLiveCandles==='function')startLiveCandles(run);
  };
  const keys=['t','o','h','l','c','v','b','oi'];
  const read = async url => {const res=await fetch(url);const d=await res.json();if(!res.ok)throw Error(d.error||'данные недоступны');return d;};
  // Показываем недавние свечи немедленно, а полную историю догружаем параллельно.
  const from=Math.floor((Date.now()-2*86400000)/width)*width;
  const fast=read(`api/live-candles?symbol=${encodeURIComponent(symbol)}&src=${encodeURIComponent(src)}&tf=${tf}&from=${from}`)
    .then(data=>{
      if(run!==chartRun || historyFinished || !data.t?.length)return;
      for(let i=1;i<data.t.length;i++)if(data.t[i]!==data.t[i-1]+width)return;
      if(Date.now()>data.t.at(-1)+width+60000)return;
      initialize(data,'Недавние свечи загружены; полная история догружается…');
    }).catch(()=>{});
  try {
    const data=await read(`api/candles?symbol=${encodeURIComponent(symbol)}&src=${encodeURIComponent(src)}&tf=${tf}`);
    if(run!==chartRun)return;
    historyFinished=true;
    if(!initialized){initialize(data,`История по ${config.latest.split('-').reverse().slice(0,2).join('.')} включительно (UTC); текущие свечи догружаются`);return;}
    // Не подменяем свежие WS-данные более старым архивом и не соединяем разрыв.
    const recent=candles;
    if(data.t.length && recent.t.length && data.t.at(-1)+width>=recent.t[0]) {
      const positions=new Map(data.t.map((t,i)=>[t,i]));
      const merged=Object.fromEntries(keys.map(k=>[k,[...data[k]]]));
      for(let i=0;i<recent.t.length;i++){
        const t=recent.t[i], j=positions.get(t);
        if(j!==undefined){for(const k of keys)if(k!=='oi'||recent[k][i]!=null)merged[k][j]=recent[k][i];}
        else if(t>merged.t.at(-1)){for(const k of keys)merged[k].push(recent[k][i]);}
      }
      const delta=merged.t.length-recent.t.length; candles=merged; view.end+=delta;
      $('#status').textContent='История и текущие свечи загружены';refreshStops();panel();redraw();
    } else $('#status').textContent='Недавние свечи показаны; история не примыкает и не объединена';
  } catch(err) {
    if(run!==chartRun)return;
    await fast;
    if(run!==chartRun)return;
    historyFinished=true;
    if(!initialized){candles=null;$('#status').textContent=err.message;refreshStops();panel();}
    else $('#status').textContent='Недавние свечи показаны; история недоступна: '+err.message;
  }
}

function openSymbol() {
  ranges.forEach(r => clearTimeout(r.timer));
  cancelDrawing();
  ranges = []; selected = null; focus = null; candles = null;
  loadShapes(); refreshStops();
  const saved = load('ranges.' + settings.symbol);
  // Пример должен попадать в текущую область графика, а не заканчиваться за два дня до неё.
  const demoEnd=Math.floor(Date.now()/60000)*60000;
  (saved || [{ from: demoEnd - 12*3600000, to: demoEnd, demo: true }]).forEach(r => ranges.push({ ...r, data: null }));
  focus = ranges[ranges.length - 1] || null;
  closeSweep(); showProps(); panel(); recalculate();
  if (typeof reloadVenues === 'function') reloadVenues();
  if (typeof reloadLiquidations === 'function') reloadLiquidations();
  if (typeof resetUnifiedBooks === 'function') resetUnifiedBooks();
  return loadChart(false);
}

async function start() {
  config = await (await fetch('api/config')).json();
  // Сохранённый пользователем выбор нельзя молча расширять при обновлении.
  // Для нового профиля используем только рынок графика; остальные доступны вручную.
  if (!Array.isArray(settings.sources)) settings.sources = config.sources.some(s => s.id === settings.chartSrc) ? [settings.chartSrc] : [];
  $('#symbols').innerHTML = config.symbols.map(s => `<option value="${s}">`).join('');
  $('#symbol').value = settings.symbol; $('#chartSrc').value = settings.chartSrc;
  const input = $('#symbol');
  input.addEventListener('focus', () => { input.value = ''; });                  // чтобы был виден весь список
  input.addEventListener('blur', () => { input.value = settings.symbol; });
  input.addEventListener('change', () => {
    let pair = input.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!pair) return;
    if (/USDC$/.test(pair)) { input.value = settings.symbol; $('#status').textContent = 'Выбраны только пары к USDT'; return; }
    if (!pair.endsWith('USDT')) pair += 'USDT';                                  // «eth» → ETHUSDT
    settings.symbol = pair; save('settings', settings); input.blur(); openSymbol();
  });
  $('#chartSrc').addEventListener('change', e => { settings.chartSrc = e.target.value; save('settings', settings); loadChart(); });
  $('#tfs').innerHTML = TFS.map(([m, n]) => `<button data-tf="${m}">${n}</button>`).join('');
  const mark = () => document.querySelectorAll('#tfs button').forEach(b => b.classList.toggle('on', +b.dataset.tf === settings.tf));
  $('#tfs').addEventListener('click', e => { if (!e.target.dataset.tf) return; settings.tf = +e.target.dataset.tf; save('settings', settings); mark(); loadChart(); });
  mark();
  $('#result').addEventListener('change', () => {
    settings.sources = [...document.querySelectorAll('.sources input:checked')].map(i => i.value);
    save('settings', settings); panel(); recalculate();
  });
  $('#result').addEventListener('click', e => {
    if (e.target.dataset.act === 'close-sweep') { closeSweep(); panel(); redraw(); }
    if (e.target.dataset.act === 'show-profile' && focus && candles?.t?.length) {
      const lo=Math.max(focus.from,candles.t[0]), hi=Math.min(focus.to,candles.t.at(-1)+tfMs());
      if(hi<=lo) { $('#status').textContent='Диапазон профиля вне загруженной истории свечей'; return; }
      const a=indexOfTime(lo), b=indexOfTime(hi);
      view.n=Math.max(30,Math.min(candles.t.length+10,(b-a)*1.3));
      view.end=(a+b)/2+view.n/2; yZoom=1;yShift=0;redraw();
    }
  });
  applyColors(); bindSettings(); bindTools(); settingsChanged();
  $('#clearModel').addEventListener('click', () => {
    settings.heat=false; settings.liqHistory=false; settings.liqSums=false;
    $('#heat').checked=false; $('#liqHistory').checked=false; $('#liqSums').checked=false;
    $('#liquidationMarks').checked=false; refreshStops(); settingsChanged();
  });
  new ResizeObserver(redraw).observe($('#stage'));
  await openSymbol();
}
window.addEventListener('DOMContentLoaded', start);
