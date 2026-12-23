'use strict';
/* Тепловая карта стопов и ликвидаций.
   Это модель: стоп-заявки биржа не показывает. Берём новые позиции (рост открытого интереса фьючерсов)
   и прикидываем, где у них стоп или цена ликвидации. Когда цена проходит зону, та гаснет. */
const LEVERAGE = [[10, 0.35], [25, 0.35], [50, 0.2], [100, 0.1]];   // плечо и доля таких позиций
const MMR = 0.004;          // поддерживающая маржа
const ZONE = 0.0035;        // стопы — не дальше 0,35% за уровнем
const STOP_SHARE = 0.5;     // половина позиций выходит по стопу, половина держит до ликвидации
let heat = null;

const niceStep = x => { const m = 10 ** Math.floor(Math.log10(x)); return [1, 2, 2.5, 5, 10].map(k => k * m).find(s => s >= x); };
// строки за уровнем, где стоят стопы. Строка с самим уровнем не входит: подход к уровню не должен стирать стопы за ним
function zoneBins(value, low, binW, lo, nb) {
  const bin = p => Math.floor(p / binW) - lo, edge = bin(value) + (low ? -1 : 1), far = bin(value * (low ? 1 - ZONE : 1 + ZONE));
  return [Math.max(0, low ? Math.min(far, edge) : edge), Math.min(nb - 1, low ? edge : Math.max(far, edge))];
}
// сколько модель насчитала стопов за непробитым уровнем
function levelStops(level) {
  if (!heat || heat.data.oi.at(-1) == null || Date.now() > heat.data.t.at(-1) + heat.ms + 60000) return null;
  const { n, nb, lo, binW, stops: s } = heat, [from, to] = zoneBins(level.price, level.side === 'low', binW, lo, nb);
  let sum = 0;
  for (let j = from; j <= to; j++) sum += s[n * nb + j];
  return sum;
}

const useStops = () => settings.heatMode !== 'liq';
const useLiq = () => settings.heatMode !== 'stops';

function computeHeat() {
  heat = null;
  const data = stops.data;
  if (!data || !data.oi.some(v => v !== null)) return;
  const { t, h, l, c, v, b, oi } = data, n = t.length;
  const baseBinW = niceStep(c[n - 1] * 0.001);
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < n; i++) { min = Math.min(min, l[i]); max = Math.max(max, h[i]); }
  // Ограничиваем память при длинной истории или необычно большом диапазоне цен.
  const maxBins = Math.max(2, Math.floor(3000000 / (n + 1)) - 2);
  const binW = niceStep(Math.max(baseBinW, (max * 1.12 - min * 0.88) / maxBins));
  const lo = Math.floor(min * 0.88 / binW), nb = Math.ceil(max * 1.12 / binW) - lo;
  const bin = p => Math.floor(p / binW) - lo;
  const nowStops = new Float64Array(nb), nowLiq = new Float64Array(nb);
  const allStops = new Float32Array((n + 1) * nb), allLiq = new Float32Array((n + 1) * nb);   // столбец k — что накоплено перед свечой k

  walkLevels(data, settings.liqLen, k => {
    // В пробеле OI состав открытых позиций неизвестен: не переносим
    // прежнюю модель через непокрытую свечу и не изображаем её известной.
    if (oi[k] === null || !Number.isFinite(oi[k])) { nowStops.fill(0); nowLiq.fill(0); }
    allStops.set(nowStops, k * nb); allLiq.set(nowLiq, k * nb);
    for (let j = Math.max(0, bin(l[k])); j <= Math.min(nb - 1, bin(h[k])); j++) nowStops[j] = nowLiq[j] = 0;   // цена прошла — сработали
  }, null, (k, active) => {
    if (!k || oi[k] === null || oi[k - 1] === null) return;
    const change = oi[k] - oi[k - 1];
    if (change <= 0) {                                       // позиции закрыли — их заявок больше нет
      const keep = oi[k - 1] > 0 ? oi[k] / oi[k - 1] : 0;
      for (let j = 0; j < nb; j++) { nowStops[j] *= keep; nowLiq[j] *= keep; }
      return;
    }
    const entry = (h[k] + l[k] + c[k]) / 3, usd = change * entry, buy = b[k] != null && v[k] ? b[k] / v[k] : 0.5;
    const longs = usd * buy, shorts = usd * (1 - buy);
    for (const [leverage, part] of LEVERAGE) {
      for (const [p, amount] of [[entry * (1 - 1 / leverage + MMR), longs], [entry * (1 + 1 / leverage - MMR), shorts]]) {
        const j = bin(p);
        if (j >= 0 && j < nb && (j < bin(l[k]) || j > bin(h[k]))) nowLiq[j] += amount * part * (1 - STOP_SHARE);
      }
    }
    // стопы лонгов — за ближайшим непробитым минимумом, шортов — за ближайшим максимумом
    for (const [side, amount] of [['low', longs], ['high', shorts]]) {
      const low = side === 'low';
      let near = null;
      for (const x of active) {
        if (x.side === side && (low ? x.price < c[k] : x.price > c[k]) && (near === null || (low ? x.price > near : x.price < near))) near = x.price;
      }
      if (near === null) continue;
      const [from, to] = zoneBins(near, low, binW, lo, nb);
      const weight = j => { const d = to === from ? 0 : (j - from) / (to - from); return 0.3 + 0.7 * (low ? d : 1 - d); };   // ближе к уровню — больше
      let sum = 0;
      for (let j = from; j <= to; j++) sum += weight(j);
      for (let j = from; j <= to; j++) nowStops[j] += amount * STOP_SHARE * weight(j) / sum;
    }
  });
  allStops.set(nowStops, n * nb); allLiq.set(nowLiq, n * nb);
  heat = { data, ms: stops.tf * 60000, n, nb, lo, binW, coarsened: binW > baseBinW, stops: allStops, liq: allLiq };
  if (settings.heat) paintHeat();
}

// картинка «свеча × цена», которую потом растягиваем под масштаб графика
function paintHeat() {
  if (!heat) return;
  const { n, nb, lo, binW, data } = heat, value = new Float32Array((n + 1) * nb), s = useStops(), q = useLiq();
  for (let i = 0; i < value.length; i++) value[i] = (s ? heat.stops[i] : 0) + (q ? heat.liq[i] : 0);
  const sample = [];
  for (let i = 0; i < value.length; i += 7) if (value[i] > 0) sample.push(value[i]);
  sample.sort((x, y) => x - y);
  heat.value = value;
  heat.max = sample[Math.floor(sample.length * 0.98)] || 1;          // редкие пики не должны гасить всё остальное

  const image = new ImageData(n + 1, nb);
  const paintOf = key => { const x = parseInt(settings.colors[key].slice(1), 16); return { rgb: [x >> 16, (x >> 8) & 255, x & 255], a: settings.alpha[key] / 100 }; };
  const above = paintOf('heatUp'), below = paintOf('heatDown');
  for (let col = 0; col <= n; col++) {
    const split = Math.floor(data.c[Math.max(0, col - 1)] / binW) - lo;          // цена на тот момент
    for (let j = 0; j < nb; j++) {
      const f = Math.min(1, value[col * nb + j] / heat.max);
      if (f < 0.04) continue;
      const side = j > split ? above : below, hot = Math.max(0, f - 0.65) * 1.5, at = ((nb - 1 - j) * (n + 1) + col) * 4;
      for (let k = 0; k < 3; k++) image.data[at + k] = side.rgb[k] + (255 - side.rgb[k]) * hot;
      image.data[at + 3] = 255 * side.a * f ** 0.85 * 0.8;
    }
  }
  heat.image = document.createElement('canvas');
  heat.image.width = n + 1; heat.image.height = nb;
  heat.image.getContext('2d').putImageData(image, 0, 0);
}

// История привязана к времени каждой свечи модели; текущий столбец — после последней свечи графика.
function drawHeat() {
  if (!settings.heat || !heat?.image || !candles?.t?.length) return;
  const { plotW } = box(), { data, ms, n, nb, lo, binW, image } = heat, t = data.t;
  const first = Math.max(0, Math.floor(nb + lo - scale.max / binW)), end = Math.min(nb, Math.ceil(nb + lo - scale.min / binW));
  if (end <= first) return;
  const top = yOf((lo + nb - first) * binW), height = yOf((lo + nb - end) * binW) - top;
  const currentX = xOfTime(Math.min(Date.now(), candles.t.at(-1) + tfMs()));
  g.imageSmoothingEnabled = false;
  for(let k=0;k<n;k++) {
    // Пропуски OI остаются пропусками: не растягиваем через них старые значения.
    if (data.oi[k] == null) continue;
    const x0=xOfTime(t[k]), x1=Math.min(currentX,xOfTime(t[k]+ms));
    if(x1<=0 || x0>=plotW || x1<=x0) continue;
    g.drawImage(image,k,first,1,end-first,x0,top,x1-x0,height);
  }
  g.imageSmoothingEnabled = true;
}

// соседние строки вокруг j: скопление целиком, а не одна узкая строка
function cluster(col, j, from, to, used) {
  const { nb, lo, binW, value } = heat, v = x => value[col * nb + x], limit = Math.max(2, Math.round(heat.data.c[heat.n - 1] * 0.005 / binW));
  let a = j, z = j;
  while (z - a + 1 < limit) {
    const down = a - 1 >= from && !used?.[a - 1] ? v(a - 1) : 0, up = z + 1 < to && !used?.[z + 1] ? v(z + 1) : 0;
    if (Math.max(down, up) <= v(j) * 0.35) break;
    if (up >= down) z++; else a--;
  }
  let sumStops = 0, sumLiq = 0;
  for (let x = a; x <= z; x++) { if (useStops()) sumStops += heat.stops[col * nb + x]; if (useLiq()) sumLiq += heat.liq[col * nb + x]; }
  return { a, z, from: (a + lo) * binW, to: (z + 1 + lo) * binW, stops: sumStops, liq: sumLiq };
}

function heatAt(p) {
  if (!settings.heat || !heat?.value || !candles?.t?.length) return null;
  const { n, nb, lo, binW, data, ms } = heat, j = Math.floor(priceAt(p.y) / binW) - lo;
  if (j < 0 || j >= nb) return null;
  const time=timeOfIndex(indexAt(p.x));
  if(time<data.t[0] || time>Date.now())return null;
  let l=0,r=n;
  while(l<r){const m=(l+r)>>1;if(data.t[m]<=time)l=m+1;else r=m}
  const col=l-1;
  if(col<0 || time>=data.t[col]+ms || data.oi[col]==null)return null;
  if (heat.value[col * nb + j] < heat.max * 0.08) return null;
  return { ...cluster(col, j, 0, nb), above: (j + lo) * binW > data.c[Math.max(0, Math.min(n-1,col))], historical:col<n };
}

function heatTip(zone) {
  return `<b>${price(zone.from)} – ${price(zone.to)}</b> <span class="muted">${zone.historical ? "модель в прошлом" : "модель сейчас"}, оценка</span><table>
    ${useStops() ? `<tr><td>Стопы за уровнями</td><td>≈ ${money(zone.stops)}</td></tr>` : ''}
    ${useLiq() ? `<tr><td>Ликвидации по плечам</td><td>≈ ${money(zone.liq)}</td></tr>` : ''}</table>
    <div class="muted">${zone.above ? 'По модели здесь риск закрытия шортов покупками; фактические заявки неизвестны.' : 'По модели здесь риск закрытия лонгов продажами; фактические заявки неизвестны.'}</div>`;
}

// три самых крупных скопления выше и ниже последней цены, не дальше 10% от неё
function heatClusters() {
  const { n, nb, lo, binW, data, value } = heat, split = Math.floor(data.c[n - 1] / binW) - lo;
  const v = j => value[n * nb + j], used = new Uint8Array(nb), out = { above: [], below: [] };
  const near = k => Math.floor(data.c[n - 1] * k / binW) - lo;
  for (const [key, from, to] of [['above', split + 1, Math.min(nb, near(1.1))], ['below', Math.max(0, near(0.9)), split]]) {
    while (out[key].length < 3) {
      let best = -1;
      for (let j = from; j < to; j++) if (!used[j] && (best < 0 || v(j) > v(best))) best = j;
      if (best < 0 || v(best) < heat.max * 0.15) break;
      const found = cluster(n, best, from, to, used);
      for (let j = Math.max(from, found.a - 2); j <= Math.min(to - 1, found.z + 2); j++) used[j] = 1;
      out[key].push(found);
    }
    out[key].sort((x, y) => y.from - x.from);
  }
  return out;
}

function heatBlock() {
  if (!settings.heat || !heat?.value) return '';
  const { above, below } = heatClusters(), last = heat.data.c[heat.n - 1];
  const row = key => z => {
    const mid = (z.from + z.to) / 2;
    return `<tr><td><i style="background:${settings.colors[key]}"></i>${price(z.from)} – ${price(z.to)}</td><td class="muted">${mid > last ? '+' : '−'}${num(Math.abs(mid / last - 1) * 100, 1)}%</td><td>≈ ${money(z.stops + z.liq)}</td></tr>`;
  };
  const oiIndex = heat.data.oi.findLastIndex(x => x !== null);
  const staleOi = oiIndex < heat.n - 1 ? `<br><span class="warn">Открытый интерес не обновлён с ${oiIndex >= 0 ? when(heat.data.t[oiIndex] + heat.ms) : 'начала истории'}; актуальные новые позиции в оценке отсутствуют.</span>` : '';
  const what = settings.heatMode === 'stops' ? 'только стопы' : settings.heatMode === 'liq' ? 'только ликвидации' : 'стопы и ликвидации';
  return `<div class="clusters"><h3>Скопления в пределах 10% от цены</h3><table><tr><th>Зона цены</th><th>от цены</th><th>оценка</th></tr>
    ${above.map(row('heatUp')).join('')}<tr class="now"><td>${price(last)}</td><td class="muted">цена</td><td></td></tr>${below.map(row('heatDown')).join('')}</table>
    <div class="muted">${what} · уровни ${tfName(stops.tf)} · на ${when(heat.data.t[heat.n - 1] + heat.ms)}${heat.coarsened ? " · ценовые зоны укрупнены для ограничения памяти" : ""}<br>Суммы расчётные: годятся, чтобы сравнивать зоны между собой.${staleOi}</div></div>`;
}
