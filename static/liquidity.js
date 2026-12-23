'use strict';
/* Вероятные скопления стопов (за заметными максимумами и минимумами) и их выносы.
   Уровни ищутся на своём таймфрейме (как у графика или любом другом) и переносятся на график по времени.
   Вынос проверяется настоящими сделками за уровнем и открытым интересом. */
let stops = { tf: 15, data: null, levels: [], events: [] };   // data — свечи таймфрейма уровней
let opened = null;                                            // вынос, разбор которого открыт в панели
let stopsRun = 0, drawnLevels = [], stopsContext = '';

const stopsCache = new Map();
// Частые сообщения свечей используют один общий запрос OI, а не создают поток HTTP-запросов.
const oiRequestCache = new Map();
function cachedOi(symbol, source, tf) {
  const key = `${symbol}|${source}|${tf}`, old = oiRequestCache.get(key);
  if (old && Date.now() - old.at < 30000) return old.promise;
  const entry = {at: Date.now(), promise: null};
  entry.promise = fetch(`api/oi-history?symbol=${encodeURIComponent(symbol)}&source=${encodeURIComponent(source)}&tf=${tf}`)
    .then(async res => {const d=await res.json();if(!res.ok)throw Error(d.error || 'нет данных');return d;})
    .catch(err => {if(oiRequestCache.get(key)===entry)oiRequestCache.delete(key);throw err;});
  oiRequestCache.set(key, entry);
  return entry.promise;
}
const stopsTf = () => settings.liqTf || settings.tf;
const tfName = tf => TFS.find(([m]) => m === tf)[1];
const otherTf = () => stops.tf !== settings.tf;

// Проход по свечам: уровень появляется, когда по len свечей с обеих сторон не было выше (ниже),
// и снимается, когда цена выходит за него.
function walkLevels({ h, l }, len, onStart, onSweep, onEnd) {
  const active = [];
  for (let k = 0; k < h.length; k++) {
    onStart?.(k);
    const hit = [];
    for (let j = active.length - 1; j >= 0; j--) {
      const level = active[j];
      if (level.side === 'high' ? h[k] > level.price : l[k] < level.price) { active.splice(j, 1); hit.push(level); }
    }
    if (hit.length) onSweep?.(k, hit);
    const i = k - len;
    if (i >= len) for (const side of ['high', 'low']) {
      const series = side === 'high' ? h : l, sign = side === 'high' ? 1 : -1;
      let pivot = true;
      for (let m = i - len; m <= i + len && pivot; m++) {
        if (m < i) pivot = sign * series[m] <= sign * series[i];
        else if (m > i) pivot = sign * series[m] < sign * series[i];
      }
      if (!pivot) continue;
      const value = series[i], twin = active.find(x => x.side === side && Math.abs(x.price - value) <= value * 0.001);
      if (twin) { twin.count++; twin.price = side === 'high' ? Math.max(twin.price, value) : Math.min(twin.price, value); }   // равные вершины
      else active.push({ side, price: value, first: i, count: 1 });
    }
    onEnd?.(k, active);
  }
  return active;
}

// свеча графика внутри свечи уровней, где был крайний максимум (минимум); -1 — на графике этого времени нет
function chartCandle(time, side, ms) {
  const T = candles.t;
  let lo = 0, hi = T.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (T[m] <= time) lo = m + 1; else hi = m; }
  let best = -1;
  for (let i = Math.max(0, lo - 1); i < T.length && T[i] < time + ms; i++) {
    if (T[i] + tfMs() <= time) continue;
    if (best < 0 || (side === 'high' ? candles.h[i] > candles.h[best] : candles.l[i] < candles.l[best])) best = i;
  }
  return best;
}

function computeLevels() {
  const { t, h, l, c, v, b, oi } = stops.data, n = t.length, ms = stops.tf * 60000, events = new Map();
  const place = level => { level.time = t[level.first]; level.ci = chartCandle(level.time, level.side, ms); };
  const active = walkLevels(stops.data, settings.liqLen, null, (k, hit) => {
    for (const level of hit) {
      const key = level.side + k;
      if (!events.has(key)) events.set(key, { side: level.side, at: k, levels: [] });
      events.get(key).levels.push(level);
    }
  });
  const span = stops.tf < 15 ? Math.ceil(10 / stops.tf) : 0;      // открытый интерес обновляется раз в 5 минут
  stops.events = [...events.values()].map(event => {
    const k = event.at, up = event.side === 'high';
    event.levels.sort((x, y) => up ? y.price - x.price : x.price - y.price);
    event.levels.forEach(place);
    event.time = t[k];
    event.ci = chartCandle(event.time, event.side, ms);
    event.price = event.levels[0].price;
    event.age = (k - Math.min(...event.levels.map(x => x.first))) * ms;
    event.returned = [k, k + 1, k + 2].some(m => m < n && (up ? c[m] < event.price : c[m] > event.price));
    let sum = 0, count = 0;
    for (let m = Math.max(0, k - 20); m < k; m++) { sum += v[m]; count++; }
    event.ratio = sum ? v[k] / (sum / count) : 1;
    event.delta = b[k] == null ? null : 2 * b[k] - v[k];
    event.volume = v[k];
    const before = oi[k - 1], after = oi[Math.min(n - 1, k + span)];
    event.oi = before && after ? { usd: (after - before) * c[k], pct: (after - before) / before * 100 } : null;
    event.strong = event.levels.some(x => x.count > 1) || event.ratio >= 5 || (event.oi !== null && event.oi.pct <= -0.5);
    return event;
  });
  active.forEach(place);
  stops.levels = active;
}

// свечи нужного таймфрейма: свои у графика или отдельная загрузка
async function refreshStops() {
  const run = ++stopsRun, tf = stopsTf();
  const key = candles && `${settings.symbol}|${settings.chartSrc}|${tf}|${Math.floor(candles.t[candles.t.length - 1] / 86400000)}`;   // новый день — новые данные
  const context = key && `${key}|${settings.tf}|${settings.oiSource}`;
  if (!context || context !== stopsContext) { stops = { tf, data: null, levels: [], events: [] }; heat = null; stopsContext = context; }
  else { stops.tf = tf; }

  if (!candles || !(settings.liq || settings.heat)) { renderLegend(); redraw(); return; }
  let data = tf === settings.tf ? candles : stopsCache.get(key);
  try {
    if (!data) {
      stops.loading = true; renderLegend(); redraw();
      const res = await fetch(`api/candles?symbol=${encodeURIComponent(settings.symbol)}&src=${encodeURIComponent(settings.chartSrc)}&tf=${tf}`);
      data = await res.json();
      if (!res.ok) throw new Error(data.error);
      stopsCache.set(key, data);
    }
    if (run !== stopsRun) return;
    if (tf !== settings.tf) {
      const width=tf*60000, last=data.t.at(-1), now=Date.now();
      if (!Number.isFinite(last) || last < now-3*86400000+width) throw Error('архив слишком стар для непрерывной догрузки');
      const from=Math.max(last, now-3*86400000+width);
      const res=await fetch(`api/live-candles?symbol=${encodeURIComponent(settings.symbol)}&src=${encodeURIComponent(settings.chartSrc)}&tf=${tf}&from=${Math.floor(from)}`);
      const live=await res.json(); if(!res.ok) throw Error(live.error || 'нет свежих свечей');
      if(run!==stopsRun)return;
      const keys=['t','o','h','l','c','v','b','oi'];
      data=Object.fromEntries(keys.map(k=>[k,[...data[k]]]));
      for(let i=0;i<live.t.length;i++) {
        const t=live.t[i], n=data.t.length-1;
        if(t<data.t[n])continue;
        if(t>data.t[n]+width)throw Error('разрыв свечей уровней');
        if(t===data.t[n]) { for(const k of keys) if(k!=='oi'||live[k][i]!=null)data[k][n]=live[k][i]; }
        else for(const k of keys)data[k].push(live[k][i]);
      }
      stopsCache.set(key,data);
    }
    const width=tf*60000, t=data.t;
    if(!t.length || Date.now()>t.at(-1)+width+60000) throw Error('свечи уровней устарели');
    let lastGap=0;
    for(let i=1;i<t.length;i++) if(t[i]!==t[i-1]+width) lastGap=i;
    if(lastGap) data=Object.fromEntries(Object.entries(data).map(([k,v])=>[k,Array.isArray(v)?v.slice(lastGap):v]));
    if(data.t.length < settings.liqLen*2+1) throw Error('недостаточно непрерывных свечей уровней');
  } catch (err) {
    if (run === stopsRun) { stops = {tf, data:null, levels:[], events:[]}; heat=null; stops.loading=false; stops.failed=true; stops.failureMessage=err.message; renderLegend(); panel(); redraw(); }
    return;
  }
  if (run !== stopsRun) return;
  // OI относится к необязательной модели; для реальных заявок стакана он не нужен.
  if (!settings.heat && !settings.liqSums && !settings.liqHistory) {
    stops.data={...data,oi:data.t.map(()=>null)};stops.loading=false;stops.oiMessage='';heat=null;
    computeLevels();renderLegend();panel();redraw();return;
  }
  if (settings.oiSource !== 'chart') {
    // Уровни по свечам не должны ждать сетевую историю OI или её ошибки.
    // Пока OI не получен, не подставляем данные другой биржи в модель.
    const previous = stops.data;
    const oldOi = new Map((previous?.t || []).map((t,i)=>[t,previous.oi?.[i] ?? null]));
    stops.data = {...data, oi: data.t.map(t=>oldOi.get(t) ?? null)};
    stops.loading = false;
    if (!previous) stops.oiMessage = `OI ${settings.oiSource}: загружается`;
    computeLevels(); renderLegend(); panel(); redraw();
    try {
      let oi, selected; const errors=[];
      const candidates=settings.oiSource==='auto'?['okx','gate','bitget']:[settings.oiSource];
      for (const candidate of candidates) {
        try {
          const result=await cachedOi(settings.symbol,candidate,tf);
          if(run!==stopsRun)return;
          const newest=[...result.points].reverse().find(p=>p[0]<=Date.now());
          if(!newest || Date.now()-newest[0]>result.interval*1.5) throw Error('нет свежего OI');
          oi=result;selected=candidate;break;
        } catch(e) { if(run!==stopsRun)return; errors.push(candidate+': '+e.message); }
      }
      if(!oi)throw Error(errors.join('; '));
      if (run !== stopsRun) return;
      // Выравниваем только последнее опубликованное наблюдение на конец свечи,
      // не переносим значение после 1,5 интервалов и не смотрим в будущее.
      let j = -1; const now = Date.now();
      const values = data.t.map(t => {
        const end = Math.min(now, t + tf * 60000);
        while (j + 1 < oi.points.length && oi.points[j+1][0] <= end) j++;
        return j >= 0 && end - oi.points[j][0] <= oi.interval * 1.5 ? oi.points[j][1] : null;
      });
      data = {...data, oi: values};
      const n = values.filter(x => x !== null).length;
      stops.oiMessage = `OI ${selected.toUpperCase()}${settings.oiSource==='auto'?' (авто, одна биржа)':''}: ${n} из ${values.length} свечей; остальное не покрыто${oi.truncated ? "; история загружена частично" : ""}`;
    } catch (err) {
      if (run !== stopsRun) return;
      data = {...data, oi: data.t.map(() => null)};
      stops.oiMessage = `OI ${settings.oiSource} недоступен: ${err.message}`;
    }
  } else { stops.oiMessage = 'OI: архив графика, текущие данные могут отсутствовать'; }
  stops.data = data; stops.loading = false;
  computeLevels(); computeHeat();
  renderLegend(); panel(); redraw();
}

const visibleEvents = () => settings.liq && settings.liqHistory && shown('level')
  ? stops.events.filter(e => e.ci >= 0 && (!settings.liqStrong || e.strong)) : [];
const levelX = level => level.ci >= 0 ? xOfIndex(level.ci + 0.5) : xOfTime(level.time);
const stopsName = () => otherTf() ? `уровень ${tfName(stops.tf)}` : 'уровень';
// непробитые уровни одной стороны, от ближайшего к цене; не больше, чем задано в настройках
function nearLevels(side) {
  const last = candles.c[candles.c.length - 1];
  return stops.levels.filter(x => x.side === side).sort((x, y) => Math.abs(x.price - last) - Math.abs(y.price - last)).slice(0, settings.liqCount || Infinity);
}
const fromPrice = value => { const d = value / candles.c[candles.c.length - 1] - 1; return `${d >= 0 ? '+' : '−'}${num(Math.abs(d) * 100, 1)}%`; };
const sumText = level => {
  if (!settings.liqSums) return '';
  const usd = levelStops(level);
  return usd == null ? ' · ≈ —' : ` · ≈ ${money(usd)}`;
};

function levelLabel(text, x, y, color) {          // подпись на тёмной подложке, чтобы читалась поверх карты
  const width = g.measureText(text).width, alpha = g.globalAlpha;
  g.fillStyle = 'rgba(17,20,28,0.72)'; g.fillRect(x - width - 3, y - 7, width + 6, 14);
  g.globalAlpha = alpha; g.fillStyle = color; g.textAlign = 'right'; g.fillText(text, x, y);
}

function drawLiquidity(from, to) {
  drawnLevels = [];
  if (!settings.liq || !stops.data || !shown('level')) return;
  const color = settings.colors.level, { plotW } = box();
  g.save(); g.globalAlpha = settings.alpha.level / 100;
  g.setLineDash([2, 4]); g.strokeStyle = rgba(color, 0.45); g.lineWidth = 1;
  for (const event of visibleEvents()) {
    if (event.ci < from) continue;
    for (const level of event.levels) {
      if (level.ci > to) continue;
      g.beginPath(); g.moveTo(levelX(level), yOf(level.price)); g.lineTo(xOfIndex(event.ci + 0.5), yOf(level.price)); g.stroke();
    }
  }
  // нетронутые уровни тянутся вправо; берём только ближайшие к цене, сколько задано в настройках
  const high = nearLevels('high'), low = nearLevels('low'), taken = [];
  drawnLevels = [...high, ...low];
  const labelled = settings.liqCount ? new Set(drawnLevels) : new Set([...high.slice(0, 3), ...low.slice(0, 3)]);
  g.font = '11px system-ui, sans-serif';
  for (const level of [...drawnLevels].sort((x, y) => y.count - x.count)) {
    const x = levelX(level), y = yOf(level.price);
    if (level.price < scale.min || level.price > scale.max || x > plotW) continue;
    g.setLineDash([7, 4]); g.strokeStyle = rgba(color, level.count > 1 ? 1 : 0.7); g.lineWidth = Math.min(level.count, 3);
    g.beginPath(); g.moveTo(x, y); g.lineTo(plotW, y); g.stroke();
    const text = `${price(level.price)}${level.count > 1 ? ` ×${level.count}` : ''}${sumText(level)}`;
    let textY = y + (level.side === 'high' ? -8 : 9);
    const overlay = $('#overlay').getBoundingClientRect(), canvasBox=canvas.getBoundingClientRect();
    const overlapX=canvasBox.left + plotW - 4 - g.measureText(text).width < overlay.right;
    if(overlapX && textY + 7 > overlay.top-canvasBox.top && textY - 7 < overlay.bottom-canvasBox.top) textY=overlay.bottom-canvasBox.top+9;
    while(taken.some(v=>Math.abs(v-textY)<14)) textY+=14;
    if ((level.count > 1 || labelled.has(level)) && textY < box().priceH-5) {
      taken.push(textY);
      if(Math.abs(textY-y)>12) {g.save();g.setLineDash([]);g.lineWidth=1;g.strokeStyle=rgba(color,.8);g.beginPath();g.moveTo(plotW-3,y);g.lineTo(plotW-3,textY);g.stroke();g.restore()}
      levelLabel(text, plotW - 4, textY, color);
    }
  }
  g.restore();
}

// ближайший уровень за краем экрана: иначе непонятно, что он есть (особенно со старшим таймфреймом)
function drawOffscreen() {
  if (!settings.liq || !stops.data || !shown('level')) return;
  const { plotW, priceH } = box(), overlay = $('#overlay');
  g.save(); g.globalAlpha = settings.alpha.level / 100; g.font = '11px system-ui, sans-serif';
  for (const [side, arrow, y] of [['high', '▲', Math.min(priceH * 0.4, overlay.offsetTop + overlay.offsetHeight + 10)], ['low', '▼', priceH - 10]]) {
    const list = nearLevels(side);
    if (!list.length || list.some(x => x.price >= scale.min && x.price <= scale.max)) continue;
    levelLabel(`${arrow} ${price(list[0].price)}${list[0].count > 1 ? ` ×${list[0].count}` : ''} (${fromPrice(list[0].price)})${sumText(list[0])}`, plotW - 4, y, settings.colors.level);
  }
  g.restore();
}

function marker(event) {
  const x = xOfIndex(event.ci + 0.5);
  return { x, y: event.side === 'high' ? yOf(candles.h[event.ci]) - 10 : yOf(candles.l[event.ci]) + 10 };
}
function sweepAt(p) {
  if (!candles) return null;
  return visibleEvents().find(event => { const m = marker(event); return Math.abs(p.x - m.x) <= 7 && Math.abs(p.y - m.y) <= 8; }) || null;
}
function drawSweeps(from, to) {                      // ▼ над максимумом, ▲ под минимумом; залит — цена вернулась
  const color = settings.colors.level, wide = barW() >= 5 || otherTf(), taken = [];
  const word = otherTf() ? `вынос ${tfName(stops.tf)}` : 'вынос';
  g.save(); g.globalAlpha = settings.alpha.level / 100;
  g.font = '10px system-ui, sans-serif'; g.textAlign = 'center';
  for (const event of visibleEvents()) {
    if (event.ci < from - 1 || event.ci > to + 1) continue;
    const { x, y } = marker(event), size = event.strong ? 6 : 4, dir = event.side === 'high' ? 1 : -1;
    g.beginPath(); g.moveTo(x - size, y - dir * size * 0.8); g.lineTo(x + size, y - dir * size * 0.8); g.lineTo(x, y + dir * size * 0.8); g.closePath();
    if (event.returned) { g.fillStyle = color; g.fill(); }
    else { g.fillStyle = '#11141c'; g.fill(); g.strokeStyle = color; g.lineWidth = 1.5; g.stroke(); g.lineWidth = 1; }
    if (opened && opened.at === event.time && opened.event.side === event.side) { g.beginPath(); g.arc(x, y, 11, 0, Math.PI * 2); g.strokeStyle = '#fff'; g.stroke(); }
    const textY = y - dir * 13;
    if (event.strong && event.returned && wide && !taken.some(([a, b]) => Math.abs(a - x) < 46 && Math.abs(b - textY) < 11)) {
      taken.push([x, textY]); g.fillStyle = color; g.fillText(word, x, textY);
    }
  }
  g.restore();
}

// ─────────── подсказка и разбор ───────────
function levelAt(p) {
  if (!candles) return null;
  return drawnLevels.find(x => Math.abs(yOf(x.price) - p.y) <= 4 && p.x >= levelX(x) - 4) || null;
}
function levelTip(level) {
  const high = level.side === 'high', t = stops.data.t, usd = levelStops(level);
  return `<b>Стопы ${high ? 'над максимумом' : 'под минимумом'} ${price(level.price)}</b>
    <div class="muted">уровни ${tfName(stops.tf)} · не снят ${lasted(t[t.length - 1] + stops.tf * 60000 - level.time)}${level.count > 1 ? ` · равных ${high ? 'вершин' : 'впадин'}: ${level.count}` : ''}</div>
    <table><tr><td>От последней цены</td><td>${fromPrice(level.price)}</td></tr>
    ${usd === null ? '' : `<tr><td>Стопы за уровнем</td><td>≈ ${money(usd)} <span class="muted">оценка</span></td></tr>`}</table>
    <div class="muted">${high ? 'Это стоп-лоссы шортистов: сработают покупками по рынку.' : 'Это стоп-лоссы лонгистов: сработают продажами по рынку.'}</div>`;
}
const lasted = ms => ms >= 172800000 ? `${Math.round(ms / 86400000)} дн` : ms >= 3600000 ? `${Math.round(ms / 3600000)} ч` : `${Math.round(ms / 60000)} мин`;
function sweepTitle(event) {
  const high = event.side === 'high';
  return event.returned ? `Вынос ${high ? 'над максимумом' : 'под минимумом'} ${price(event.price)}` : `Пробой ${high ? 'максимума' : 'минимума'} ${price(event.price)}`;
}
function levelText(event) {
  const equal = Math.max(...event.levels.map(x => x.count));
  return `${event.levels.length > 1 ? `снято уровней: ${event.levels.length}, ` : ''}${equal > 1 ? `равных ${event.side === 'high' ? 'максимумов' : 'минимумов'}: ${equal}, ` : ''}держался ${lasted(event.age)}`;
}
function oiText(event) {
  if (!event.oi) return 'нет данных';
  const { usd, pct } = event.oi;
  if (pct <= -0.15) return `${money(usd, true)}: OI снизился — причина закрытия неизвестна; возможны стопы или ликвидации ${event.side === 'high' ? 'шортистов' : 'лонгистов'}`;
  if (pct >= 0.15) return `${money(usd, true)}: открывались новые позиции`;
  return `${money(usd, true)}: почти не изменился`;
}
const returnText = event => event.returned ? 'цена вернулась обратно за уровень' : 'цена осталась за уровнем';
const candleName = () => otherTf() ? `свеча ${tfName(stops.tf)} ` : '';

function sweepTip(event) {
  return `<b>${sweepTitle(event)}</b><div class="muted">${candleName()}${when(event.time)} · ${levelText(event)}</div>
    <table><tr><td>Свеча</td><td>${money(event.volume)} · в ${num(event.ratio, 1)} раза к обычной</td></tr>
    <tr><td>Дельта свечи</td><td class="${event.delta == null ? '' : event.delta >= 0 ? 'buy' : 'sell'}">${event.delta == null ? 'нет данных' : money(event.delta, true)}</td></tr></table>
    <div>Открытый интерес: ${oiText(event)}.</div><div class="muted">Дальше: ${returnText(event)}. Нажмите, чтобы увидеть сделки за уровнем.</div>`;
}

function openSweep(event) {
  closeSweep(); deselect();
  opened = { event, at: event.time, to: event.time + stops.tf * 60000, candle: candleName(), data: null, error: null };
  loadSweep(opened); panel(); redraw();
  $('aside').scrollTop = 0;
  if (window.innerWidth <= 820) $('#result').scrollIntoView({ behavior: 'smooth' });
}
function closeSweep() { if (opened) clearTimeout(opened.timer); opened = null; }
function reloadSweep() { if (opened) { clearTimeout(opened.timer); loadSweep(opened); } }
async function loadSweep(item) {
  const run = item.run = (item.run || 0) + 1;
  try {
    const res = await fetch('api/sweep', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      symbol: settings.symbol, sources: settings.sources, chartSrc: settings.chartSrc, from: item.at, to: item.to,
      level: item.event.price, side: item.event.side, big: settings.big, raw: settings.raw }) });
    const data = await res.json();
    if (item !== opened || run !== item.run) return;
    if (!res.ok) item.error = data.error;
    else { item.data = data; item.error = null; if (data.pending) item.timer = setTimeout(() => loadSweep(item), 2000); }
  } catch { item.error = 'нет связи с сервером'; }
  panel();
}

function sweepBlock() {
  if (!opened) return '';
  const { event, data } = opened, big = short(settings.big);
  let html = `<div class="sweep"><div class="head"><h3>${sweepTitle(event)}</h3><button data-act="close-sweep" title="Закрыть разбор">×</button></div>
    <div class="muted">${opened.candle}${when(opened.at)} · ${levelText(event)} · ${returnText(event)}</div>
    <table><tr><td>Открытый интерес</td><td>${oiText(event)}</td></tr></table>`;
  if (opened.error) html += `<div class="warn">${opened.error}</div>`;
  else if (!data) html += '<div class="warn">Загружаю сделки за эту свечу…</div>';
  else {
    if (data.pending) html += `<div class="warn">Догружаю архивы, осталось файлов: ${data.pending}. Цифры пока неполные.</div>`;
    const pair = (a, b, x, y) => `<span class="${x}">${money(a)}</span> / <span class="${y}">${money(b)}</span>`;
    const [buy, sell, bb, bs] = data.beyond || [0,0,0,0], [cBuy, cSell, cbb, cbs] = data.candle || [0,0,0,0];
    const chartNote = data.chartCoverage == null ? 'Покрытие неизвестно' : `Покрытие источника графика: ${(data.chartCoverage*100).toFixed(1)}%${data.chartCoverage<0.999 ? ' — данные неполные' : ''}`;
    html += `<table><tr><th>За уровнем, ${sourceName(settings.chartSrc)}</th><th></th></tr>
      <tr><td>Покрытие</td><td>${chartNote}</td></tr><tr><td>Прошло за уровнем</td><td><b>${data.beyond ? money(buy + sell) : "нет данных"}</b></td></tr>
      <tr><td>Покупки / продажи</td><td>${data.beyond ? pair(buy, sell, 'buy', 'sell') : '—'}</td></tr>
      <tr><td>Удары от ${big}</td><td>${data.beyond ? pair(bb, bs, 'bbuy', 'bsell') : '—'}</td></tr></table>
      <table><tr><th>Вся свеча, выбранные биржи</th><th></th></tr>
      <tr><td>Покрытие</td><td>${data.candleCoverageComplete ? "все выбранные интервалы доступны" : "неполное или отсутствует"}</td></tr><tr><td>Объём</td><td><b>${data.candle ? money(cBuy + cSell) : "нет данных"}</b></td></tr>
      <tr><td>Покупки / продажи</td><td>${data.candle ? pair(cBuy, cSell, 'buy', 'sell') : '—'}</td></tr>
      <tr><td>Удары от ${big}</td><td>${data.candle ? pair(cbb, cbs, 'bbuy', 'bsell') : '—'}</td></tr></table>
      <table class="sources"><tr><th>Биржа</th><th>Объём</th><th>Дельта</th></tr>` +
      data.sources.map(s => {
        const [b, sl] = s.values, gap = s.coverage < 0.999 ? ` <span class="poc">${s.coverage ? 'неполно' : 'нет архива'}</span>` : '';
        return `<tr><td>${s.name}${gap}</td><td>${s.coverage ? money(b + sl) : '—'}</td><td class="${b >= sl ? 'buy' : 'sell'}">${s.coverage ? money(b - sl, true) : ''}</td></tr>`;
      }).join('') +
      '</table>' + fallbackNote(data);
  }
  return html + '</div>';
}

// Прекращение входящих обновлений не должно оставлять старые уровни на экране.
setInterval(() => {
  if (stops.data?.t?.length && Date.now() > stops.data.t.at(-1) + stops.tf*60000 + 60000) {
    ++stopsRun; stops={tf:stops.tf,data:null,levels:[],events:[],failed:true}; heat=null;
    renderLegend(); panel(); redraw();
  }
}, 10000);
