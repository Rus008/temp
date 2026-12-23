'use strict';
/* Рисунки на графике и управление мышью: курсор, линия тренда, уровень, луч, прямоугольник, диапазон профиля.
   Точки хранятся в координатах «время и цена», поэтому рисунки не съезжают при прокрутке и смене таймфрейма. */
const STYLE = {
  trend: { color: '#4da3ff', width: 2, dash: 'solid', extend: false, alpha: 100 },
  hline: { color: '#ffd166', width: 1, dash: 'solid', alpha: 100 },
  ray: { color: '#ff7ab6', width: 1, dash: 'solid', alpha: 100 },
  rect: { color: '#8b7cf6', width: 1, dash: 'solid', fill: 15, alpha: 100 },
};
const NAMES = { trend: 'Линия тренда', hline: 'Уровень', ray: 'Луч', rect: 'Прямоугольник', range: 'Профиль объёма' };
const HINTS = { trend: 'Линия тренда: кликните первую точку', hline: 'Кликните, на какой цене провести уровень', ray: 'Кликните начало луча', rect: 'Прямоугольник: кликните первый угол', range: 'Профиль объёма: кликните начало диапазона' };
const DASH = { solid: [], dashed: [8, 5], dotted: [2, 4] };
let tool = 'cursor', shapes = [], shape = null, draft = null, anchor = null, hover = null;

const persist = () => save('shapes.' + settings.symbol, shapes);
function loadShapes() { shapes = load('shapes.' + settings.symbol) || []; shape = null; hover = null; }

// ─────────── выбор инструмента и выделение ───────────
function hint(text) { $('#hint').textContent = text || ''; $('#hint').hidden = !text; }
function cancelDrawing() {
  if (draft) { shapes = shapes.filter(s => s !== draft.s); if (shape === draft.s) shape = null; draft = null; }
  if (anchor) {
    ranges = ranges.filter(r => r !== anchor.range);
    if (selected === anchor.range) selected = null;
    if (focus === anchor.range) focus = ranges[ranges.length - 1] || null;
    anchor = null;
  }
}
function setTool(next) {
  cancelDrawing();
  tool = next;
  if (next !== 'cursor') { shape = null; selected = null; }
  document.querySelectorAll('#tools [data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === next));
  hint(HINTS[next]);
  $('#tip').hidden = true;
  showProps(); panel(); redraw();
}
function selectShape(s) { shape = s; selected = null; showProps(); redraw(); }
function selectRange(r) { selected = r; focus = r; shape = null; closeSweep(); showProps(); panel(); redraw(); }
function deselect() {
  if (!shape && !selected) return;
  shape = null; selected = null; showProps(); redraw();
}

function removeSelected() {
  if (anchor || draft) { setTool('cursor'); return; }        // незаконченное построение просто отменяется
  if (shape) { shapes = shapes.filter(s => s !== shape); shape = null; hover = null; persist(); }
  else if (selected) {
    clearTimeout(selected.timer);
    ranges = ranges.filter(r => r !== selected);
    if (focus === selected) focus = ranges[ranges.length - 1] || null;
    selected = null; remember();
  } else { hint('Сначала кликните по тому, что нужно удалить'); setTimeout(() => hint(HINTS[tool]), 1800); return; }
  showProps(); panel(); redraw();
}
function clearAll(button) {                       // удаление всего — только со второго нажатия
  if (!button.classList.contains('armed')) {
    button.classList.add('armed'); hint('Нажмите ещё раз, чтобы удалить все рисунки и диапазоны');
    button.timer = setTimeout(() => { button.classList.remove('armed'); hint(HINTS[tool]); }, 3000);
    return;
  }
  clearTimeout(button.timer); button.classList.remove('armed');
  cancelDrawing(); ranges.forEach(r => clearTimeout(r.timer));
  shapes = []; ranges = []; shape = null; selected = null; focus = null;
  persist(); remember(); setTool('cursor');
}

// ─────────── свойства выбранного ───────────
function showProps() {
  const el = $('#props');
  if (anchor) el.hidden = true;
  else if (shape) {
    const st = shape.style, option = (value, text, current) => `<option value="${value}" ${value === current ? 'selected' : ''}>${text}</option>`;
    el.innerHTML = `<b>${NAMES[shape.type]}</b><input type="color" data-prop="color" value="${st.color}" title="Цвет">
      <select data-prop="width" title="Толщина">${[1, 2, 3, 4].map(w => option(w, w + ' px', st.width)).join('')}</select>
      <select data-prop="dash" title="Вид линии">${option('solid', 'сплошная', st.dash)}${option('dashed', 'пунктир', st.dash)}${option('dotted', 'точки', st.dash)}</select>
      <label title="Непрозрачность линии">линия<input type="range" data-prop="alpha" min="10" max="100" value="${st.alpha ?? 100}"></label>
      ${shape.type === 'rect' ? `<label>заливка<input type="range" data-prop="fill" min="0" max="60" value="${st.fill}"></label>` : ''}
      ${shape.type === 'trend' ? `<label><input type="checkbox" data-prop="extend" ${st.extend ? 'checked' : ''}>продлить</label>` : ''}
      <button data-act="delete" title="Удалить (Delete)">Удалить</button>`;
    el.hidden = false;
  } else if (selected) {
    el.innerHTML = `<b>${NAMES.range}</b><span class="muted">края можно тянуть</span><button data-act="delete">Удалить</button>`;
    el.hidden = false;
  } else el.hidden = true;
}

function renderToolStyles() {                   // вид новых рисунков в настройках
  const option = (value, text, current) => `<option value="${value}" ${value === current ? 'selected' : ''}>${text}</option>`;
  $('#toolStyles').innerHTML = Object.keys(STYLE).map(type => {
    const st = { ...STYLE[type], ...settings.styles[type] };
    return `<div class="tool-style"><span>${NAMES[type]}</span><input type="color" data-type="${type}" data-prop="color" value="${st.color}" title="Цвет">
      <select data-type="${type}" data-prop="width" title="Толщина">${[1, 2, 3, 4].map(w => option(w, w + ' px', st.width)).join('')}</select>
      <select data-type="${type}" data-prop="dash" title="Вид линии">${option('solid', 'сплошная', st.dash)}${option('dashed', 'пунктир', st.dash)}${option('dotted', 'точки', st.dash)}</select></div>` +
      `<label>${NAMES[type]}: непрозрачность линии<input type="range" data-type="${type}" data-prop="alpha" min="10" max="100" value="${st.alpha}"></label>` +
      (type === 'rect' ? `<label>Заливка прямоугольника<input type="range" data-type="rect" data-prop="fill" min="0" max="60" value="${st.fill}"></label>` : '');
  }).join('');
}

// ─────────── геометрия рисунков ───────────
const roundPrice = v => +v.toFixed(digits(v));
const xOfPoint = pt => xOfIndex(Math.floor(indexOfTime(pt.t) + 1e-6) + 0.5);
const toScreen = pt => ({ x: xOfPoint(pt), y: yOf(pt.p) });
function pointAt(p, e) {                          // Ctrl — примагнититься к open/high/low/close свечи
  const i = indexAt(p.x);
  let value = priceAt(Math.max(0, Math.min(p.y, box().priceH)));
  if ((e?.ctrlKey || e?.metaKey) && i >= 0 && i < candles.t.length) {
    value = [candles.o[i], candles.h[i], candles.l[i], candles.c[i]].reduce((best, v) => Math.abs(yOf(v) - p.y) < Math.abs(yOf(best) - p.y) ? v : best);
  }
  return { t: timeOfIndex(i), p: roundPrice(value) };
}
function handles(s) {
  const a = toScreen(s.a), b = toScreen(s.b);
  if (s.type === 'hline') return [{ x: box().plotW * 0.7, y: a.y, key: 'p' }];
  if (s.type === 'ray') return [{ ...a, key: 'a' }];
  if (s.type === 'trend') return [{ ...a, key: 'a' }, { ...b, key: 'b' }];
  return [{ ...a, key: 'a' }, { ...b, key: 'b' }, { x: a.x, y: b.y, key: 'ab' }, { x: b.x, y: a.y, key: 'ba' }];
}
function segmentOf(s) {                           // видимый отрезок линии
  const a = toScreen(s.a), b = toScreen(s.b), { plotW } = box();
  if (s.type === 'hline') return [{ x: 0, y: a.y }, { x: plotW, y: a.y }];
  if (s.type === 'ray') return [a, { x: Math.max(a.x, plotW), y: a.y }];
  if (s.style.extend && a.x !== b.x) {
    const [p, q] = a.x < b.x ? [a, b] : [b, a], x = Math.max(plotW, q.x);
    return [p, { x, y: p.y + (q.y - p.y) * (x - p.x) / (q.x - p.x) }];
  }
  return [a, b];
}
function distance(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len)) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}
function hitShape(s, p) {
  for (const h of handles(s)) if (Math.hypot(p.x - h.x, p.y - h.y) <= 8) return { s, key: h.key };
  if (s.type === 'rect') {
    const a = toScreen(s.a), b = toScreen(s.b), x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
    if (p.x < x0 - 5 || p.x > x1 + 5 || p.y < y0 - 5 || p.y > y1 + 5) return null;
    const border = Math.min(Math.abs(p.x - x0), Math.abs(p.x - x1), Math.abs(p.y - y0), Math.abs(p.y - y1)) <= 6;
    return s.style.fill > 0 || border ? { s } : null;
  }
  return distance(p, ...segmentOf(s)) <= 6 ? { s } : null;
}
function shapeAt(p) {                             // сначала выделенный, потом сверху вниз
  if (!candles) return null;
  for (const s of shape ? [shape, ...[...shapes].reverse()] : [...shapes].reverse()) { const hit = hitShape(s, p); if (hit) return hit; }
  return null;
}

function drawShapes(layer) {                      // under — заливки под свечами, over — линии поверх
  for (const s of shapes) {
    const st = s.style, a = toScreen(s.a), b = toScreen(s.b);
    if (layer === 'under') {
      if (s.type === 'rect' && st.fill > 0) { g.fillStyle = rgba(st.color, st.fill / 100); g.fillRect(a.x, a.y, b.x - a.x, b.y - a.y); }
      continue;
    }
    g.strokeStyle = rgba(st.color, (st.alpha ?? 100) / 100); g.lineWidth = st.width; g.setLineDash(DASH[st.dash]);
    g.beginPath();
    if (s.type === 'rect') g.rect(a.x, a.y, b.x - a.x, b.y - a.y);
    else { const [p, q] = segmentOf(s); g.moveTo(p.x, p.y); g.lineTo(q.x, q.y); }
    g.stroke(); g.setLineDash([]); g.lineWidth = 1;
    if (s === shape || s === hover) for (const h of handles(s)) {
      g.beginPath(); g.arc(h.x, h.y, 5, 0, Math.PI * 2);
      g.fillStyle = '#11141c'; g.fill(); g.strokeStyle = st.color; g.lineWidth = 2; g.stroke(); g.lineWidth = 1;
    }
  }
}
function drawShapeTags() {
  for (const s of shapes) if ((s.type === 'hline' || s.type === 'ray') && s.a.p > scale.min && s.a.p < scale.max) tag(box().plotW + 1, yOf(s.a.p), price(s.a.p), s.style.color, 'left');
}

function moveHandle(s, key, pt) {
  if (key === 'a') s.a = pt;
  else if (key === 'b') s.b = pt;
  else if (key === 'p') s.a = { t: s.a.t, p: pt.p };
  else if (key === 'ab') { s.a = { t: pt.t, p: s.a.p }; s.b = { t: s.b.t, p: pt.p }; }
  else { s.b = { t: pt.t, p: s.b.p }; s.a = { t: s.a.t, p: pt.p }; }
}
function moveShape(s, orig, start, now) {
  const dt = s.type === 'hline' ? 0 : (indexAt(now.x) - indexAt(start.x)) * tfMs(), dp = priceAt(now.y) - priceAt(start.y);
  s.a = { t: orig.a.t + dt, p: roundPrice(orig.a.p + dp) };
  s.b = { t: orig.b.t + dt, p: roundPrice(orig.b.p + dp) };
}

// ─────────── построение ───────────
function placePoint(p, e) {
  if (tool === 'range') { if (anchor) finishRange(p.x); else startRange(p); return; }
  if (draft) { finishDraft(p, e); return; }
  const pt = pointAt(p, e), s = { type: tool, a: pt, b: { ...pt }, style: { ...STYLE[tool], ...settings.styles[tool] } };
  shapes.push(s);
  if (tool === 'hline' || tool === 'ray') { setTool('cursor'); selectShape(s); persist(); return; }
  draft = { s, x: p.x, y: p.y };
  hint('Кликните вторую точку');
  redraw();
}
function finishDraft(p, e) {
  if (Math.hypot(p.x - draft.x, p.y - draft.y) < 4) return;      // второй клик в ту же точку не считается
  const s = draft.s;
  s.b = pointAt(p, e); draft = null;
  setTool('cursor'); selectShape(s); persist();
}
function startRange(p) {
  const t = timeAt(p.x), r = { from: t, to: t + tfMs(), data: null };
  ranges.push(r); anchor = { t, range: r, x: p.x };
  selectRange(r);
  hint('Теперь кликните конец диапазона');
}
function preview(x) {
  const t = timeAt(x), r = anchor.range;
  r.from = Math.min(anchor.t, t); r.to = Math.max(anchor.t, t) + tfMs();
  r.data = null;
}
function finishRange(x) {
  preview(x);
  const r = anchor.range;
  r.follow = !!candles && candles.t.at(-1) + tfMs() >= Date.now() && r.to >= candles.t.at(-1) + tfMs();
  anchor = null;
  ranges.filter(x => x.demo).forEach(x => clearTimeout(x.timer));
  ranges = ranges.filter(x => !x.demo);              // свой диапазон заменяет пример
  setTool('cursor'); selectRange(r); remember(); calculate(r);
}

// ─────────── мышь, палец и клавиатура ───────────
function position(e) { const b = canvas.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; }

canvas.addEventListener('pointerdown', e => {
  if (!candles || e.button === 2) return;
  const p = position(e), { plotW, priceH } = box();
  canvas.setPointerCapture(e.pointerId);
  mouse = p;
  $('#tip').hidden = true;
  if (p.x > plotW) { drag = { type: 'scale', y: p.y, zoom: yZoom }; return; }
  if (tool !== 'cursor') { if (p.y < priceH || tool === 'range') placePoint(p, e); return; }
  const hit = p.y < priceH && shapeAt(p);
  const event = !(hit && hit.key && hit.s === shape) && sweepAt(p);        // ручки выделенного рисунка важнее значка
  if (event) { drag = { type: 'marker', event, x: p.x, y: p.y }; return; }
  if (hit) { selectShape(hit.s); drag = { type: hit.key ? 'handle' : 'move', key: hit.key, s: hit.s, start: p, orig: structuredClone(hit.s), moved: false }; return; }
  const edge = edgeAt(p);
  if (edge) {
    selectRange(edge.r); edge.r.demo = false; clearTimeout(edge.r.timer); edge.r.run = (edge.r.run || 0) + 1;
    drag = { type: 'edge', ...edge }; return;
  }
  const inside = rangeAt(p);
  deselect();                                     // клик в пустое место снимает выделение
  drag = { type: 'pan', x: p.x, y: p.y, end: view.end, shift: yShift, moved: false, inside };
});

canvas.addEventListener('pointermove', e => {
  if (!candles) return;
  mouse = position(e);
  const { plotW, priceH } = box(), inside = { x: Math.max(0, Math.min(mouse.x, plotW - 1)), y: mouse.y };
  if (anchor) preview(inside.x);
  if (draft) draft.s.b = pointAt(inside, e);
  if (drag?.type === 'pan') {
    if (Math.hypot(mouse.x - drag.x, mouse.y - drag.y) > 3) drag.moved = true;
    view.end = Math.max(20, Math.min(candles.t.length + view.n * 0.6, drag.end - (mouse.x - drag.x) / barW()));
    if (yZoom !== 1) yShift = drag.shift + (mouse.y - drag.y) * (scale.max - scale.min) / box().priceH;
  } else if (drag?.type === 'scale') {
    yZoom = Math.max(0.2, Math.min(8, drag.zoom * Math.exp((mouse.y - drag.y) / 200)));
  } else if (drag?.type === 'edge') {
    const t = timeAt(inside.x), r = drag.r;
    if (drag.side === 'from') r.from = Math.min(t, r.to - tfMs()); else { r.to = Math.max(t + tfMs(), r.from + tfMs()); r.follow = candles.t.at(-1) + tfMs() >= Date.now() && r.to >= candles.t.at(-1) + tfMs(); }
    r.data = null;
  } else if (drag?.type === 'handle' || drag?.type === 'move') {
    if (drag.moved || Math.hypot(mouse.x - drag.start.x, mouse.y - drag.start.y) > 3) {
      drag.moved = true;
      if (drag.type === 'handle') moveHandle(drag.s, drag.key, pointAt(inside, e)); else moveShape(drag.s, drag.orig, drag.start, mouse);
    }
  }
  const free = !drag && tool === 'cursor' && mouse.x < plotW && mouse.y < priceH;
  hover = free ? shapeAt(mouse)?.s || null : null;
  canvas.style.cursor = cursorFor(mouse);
  tooltip(); redraw();
});

function cursorFor(p) {
  const { plotW, priceH } = box();
  if (p.x > plotW) return 'ns-resize';
  if (drag?.type === 'pan' && drag.moved) return 'grabbing';
  if (drag?.type === 'move') return 'move';
  if (drag?.type === 'handle') return 'grabbing';
  if (tool !== 'cursor') return 'crosshair';
  const hit = p.y < priceH && shapeAt(p);
  if (!(hit && hit.key && hit.s === shape) && sweepAt(p)) return 'pointer';
  if (hit) return hit.key ? 'grab' : 'move';
  return edgeAt(p) ? 'ew-resize' : 'crosshair';
}

canvas.addEventListener('pointerup', e => {
  const p = position(e);
  if (anchor && Math.abs(p.x - anchor.x) > 12) finishRange(Math.min(p.x, box().plotW - 1));      // протянули с зажатой кнопкой
  if (draft && Math.hypot(p.x - draft.x, p.y - draft.y) > 12) finishDraft(p, e);
  if (drag?.type === 'edge') { remember(); calculate(drag.r); panel(); }
  if ((drag?.type === 'handle' || drag?.type === 'move') && drag.moved) persist();
  if (drag?.type === 'pan' && !drag.moved && drag.inside) selectRange(drag.inside);
  if (drag?.type === 'marker' && Math.hypot(p.x - drag.x, p.y - drag.y) < 8) openSweep(drag.event);
  drag = null;
  redraw();
});
canvas.addEventListener('pointercancel', () => { drag = null; });
canvas.addEventListener('pointerleave', () => { if (drag) return; mouse = null; hover = null; $('#tip').hidden = true; redraw(); });
canvas.addEventListener('contextmenu', e => { e.preventDefault(); if (e.pointerType !== 'touch' && tool !== 'cursor') setTool('cursor'); });
canvas.addEventListener('wheel', e => {
  e.preventDefault();
  if (!candles) return;
  const p = position(e), { plotW } = box(), at = view.end - view.n + p.x / barW();
  if (p.x > plotW) { yZoom = Math.max(0.2, Math.min(8, yZoom * Math.exp(e.deltaY * 0.0012))); redraw(); return; }
  view.n = Math.max(20, Math.min(3000, view.n * Math.exp(e.deltaY * 0.0012)));
  view.end = at + (plotW - p.x) / (plotW / view.n);
  redraw();
}, { passive: false });
canvas.addEventListener('dblclick', e => { if (position(e).x > box().plotW || !shapeAt(position(e))) { yZoom = 1; yShift = 0; redraw(); } });

document.addEventListener('keydown', e => {
  if (e.target.matches('input:not([type=checkbox]):not([type=color]):not([type=range]), select, textarea')) return;
  const hotkey = { KeyT: 'trend', KeyH: 'hline', KeyJ: 'ray', KeyR: 'rect' }[e.code];
  if (e.altKey && hotkey) { e.preventDefault(); setTool(hotkey); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeSelected(); }
  else if (e.key === 'Escape') { if (tool !== 'cursor') setTool('cursor'); else deselect(); }
});

function bindTools() {
  $('#tools').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.tool) setTool(tool === b.dataset.tool ? 'cursor' : b.dataset.tool);
    else if (b.dataset.action === 'delete') removeSelected();
    else if (b.dataset.action === 'clear') clearAll(b);
    else if (b.dataset.action === 'bookHeat') { settings.bookHeat=!settings.bookHeat; $('#bookOn').checked=settings.bookHeat; if(typeof resetUnifiedBooks==='function')resetUnifiedBooks(); settingsChanged(); }
    else {
      const key = b.dataset.action;                              // 'liq' или 'heat'
      settings[key] = !settings[key]; $('#' + key).checked = settings[key];
      closeSweep(); refreshStops(); settingsChanged();
    }
  });
  $('#props').addEventListener('input', e => {
    const key = e.target.dataset.prop;
    if (!key || !shape) return;
    shape.style[key] = e.target.type === 'checkbox' ? e.target.checked : key === 'width' || key === 'fill' || key === 'alpha' ? Number(e.target.value) : e.target.value;
    settings.styles[shape.type] = { ...shape.style };          // следующий такой же рисунок будет с этими настройками
    save('settings', settings); persist(); renderToolStyles(); redraw();
    if (e.target.tagName === 'SELECT') e.target.blur();        // чтобы Delete снова удалял
  });
  $('#props').addEventListener('click', e => { if (e.target.dataset.act === 'delete') removeSelected(); });
  renderToolStyles();
  $('#toolStyles').addEventListener('input', e => {
    const { type, prop } = e.target.dataset;
    settings.styles[type] = { ...STYLE[type], ...settings.styles[type], [prop]: prop === 'color' || prop === 'dash' ? e.target.value : Number(e.target.value) };
    save('settings', settings);
  });
  setTool('cursor');
}
