/**
 * Shared whiteboard.
 * - Draw with a finger, pen or mouse. Lines show up for the other person while
 *   they're being drawn, and are saved when the finger/pen lifts.
 * - Tips: pen, pencil, marker, highlighter, calligraphy. Size + opacity sliders.
 * - Colour wheel with brightness, hex, recent colours and an eyedropper.
 * - Eraser: rub out (paints paper colour) or remove whole lines. Own size.
 * - Fill bucket, shapes (line, arrow, rectangle, circle; outline or filled).
 * - Undo / redo your own actions; Clear (undoable). Hand tool, zoom, fit.
 * - Two fingers (or Ctrl + wheel / right-drag) to zoom and move around.
 * The board is a fixed 1500 × 2000 "paper" so it looks the same on every device.
 * Nothing is ever deleted: undo / erase-line / clear only hide lines.
 */
import { $, el, randomId, safeStorage } from '../lib/utils.js';
import { identity } from '../lib/identity.js';
import { showBanner } from './status.js';
import { choose, confirmDialog, askText } from './dialog.js';
import { saveFile } from '../lib/backup.js';

const W = 1500, H = 2000;
const PAPER = '#fffdf9';
const PALETTE = ['#24211d', '#ffffff', '#8a8175', '#d23a2a', '#d9643a', '#e0a526', '#f4d03f', '#3f9b5b',
  '#2bb3a3', '#3b73c9', '#8a54c9', '#e46c9d', '#8a5a3c', '#f5cba7'];
const TIPS = {
  pen:         { label: 'Pen',         icon: '🖊️', size: 8,  alpha: 1,    hint: 'Smooth, round' },
  pencil:      { label: 'Pencil',      icon: '✏️', size: 3,  alpha: 0.85, hint: 'Thin, for details' },
  marker:      { label: 'Marker',      icon: '🖍️', size: 18, alpha: 0.95, hint: 'Bold, square tip' },
  highlighter: { label: 'Highlighter', icon: '🟨', size: 30, alpha: 0.35, hint: 'See-through, flat' },
  calligraphy: { label: 'Calligraphy', icon: '✒️', size: 14, alpha: 1,    hint: 'Slanted nib, thick & thin' },
};
const SHAPES = {
  line:    { label: 'Line',      icon: '╱' },
  arrow:   { label: 'Arrow',     icon: '↗' },
  rect:    { label: 'Rectangle', icon: '▭' },
  ellipse: { label: 'Circle',    icon: '◯' },
};
const FREEHAND = new Set(['pen', 'pencil', 'marker', 'highlighter', 'calligraphy', 'eraser']);
const MAX_POINTS = 3000;        // long lines are split into pieces of this many points
const DRAFT_EVERY_MS = 50;
const PREFS_KEY = 'shared-notes.board-tools';

// ── Colour helpers ───────────────────────────────────────────
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
function hsvToHex(h, s, v) {
  const f = (n) => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return `#${[f(5), f(3), f(1)].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('')}`;
}
function hexToHsv(hex) {
  const n = parseInt(hex.slice(1), 16), r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), d = mx - Math.min(r, g, b);
  let h = 0;
  if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s: mx ? d / mx : 0, v: mx };
}
const validHex = (v) => /^#[0-9a-f]{6}$/i.test(v);

// ── Turning a saved line into something drawable ─────────────
function smoothPath(pts) {
  const p = new Path2D();
  if (!pts || pts.length < 2) return p;
  p.moveTo(pts[0], pts[1]);
  if (pts.length === 2) { p.lineTo(pts[0] + 0.01, pts[1]); return p; }
  for (let i = 2; i < pts.length - 2; i += 2) {
    p.quadraticCurveTo(pts[i], pts[i + 1], (pts[i] + pts[i + 2]) / 2, (pts[i + 1] + pts[i + 3]) / 2);
  }
  p.lineTo(pts[pts.length - 2], pts[pts.length - 1]);
  return p;
}
function nibPath(pts, size) {        // calligraphy: a slanted nib swept along the line
  const p = new Path2D();
  const nx = Math.cos(-Math.PI / 4) * size / 2, ny = Math.sin(-Math.PI / 4) * size / 2;
  const quad = (ax, ay, bx, by) => { p.moveTo(ax + nx, ay + ny); p.lineTo(bx + nx, by + ny); p.lineTo(bx - nx, by - ny); p.lineTo(ax - nx, ay - ny); p.closePath(); };
  if (pts.length < 4) { quad(pts[0] - 0.5, pts[1], pts[0] + 0.5, pts[1]); return p; }
  for (let i = 0; i < pts.length - 2; i += 2) quad(pts[i], pts[i + 1], pts[i + 2], pts[i + 3]);
  return p;
}
function shapePath(tool, pts, size) {
  const p = new Path2D();
  const [x1, y1, x2, y2] = pts.length >= 4 ? pts : [pts[0], pts[1], pts[0], pts[1]];
  if (tool === 'line' || tool === 'arrow') {
    p.moveTo(x1, y1); p.lineTo(x2, y2);
    if (tool === 'arrow' && (x1 !== x2 || y1 !== y2)) {
      const a = Math.atan2(y2 - y1, x2 - x1), L = Math.max(16, size * 3.2);
      p.moveTo(x2, y2); p.lineTo(x2 - L * Math.cos(a - 0.45), y2 - L * Math.sin(a - 0.45));
      p.moveTo(x2, y2); p.lineTo(x2 - L * Math.cos(a + 0.45), y2 - L * Math.sin(a + 0.45));
    }
  } else if (tool === 'rect') {
    p.rect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
  } else if (tool === 'ellipse') {
    p.ellipse((x1 + x2) / 2, (y1 + y2) / 2, Math.abs(x2 - x1) / 2 || 0.5, Math.abs(y2 - y1) / 2 || 0.5, 0, 0, Math.PI * 2);
  }
  return p;
}
function fillPath(pts) {             // fill bucket: [scale, y, n, x0, x1, …] rows of runs
  const p = new Path2D();
  const sc = pts[0];
  for (let i = 1; i < pts.length;) {
    const y = pts[i], n = pts[i + 1]; i += 2;
    for (let k = 0; k < n; k++, i += 2) p.rect(pts[i] * sc, y * sc, (pts[i + 1] - pts[i]) * sc, sc);
  }
  return p;
}
function buildPath(s) {
  if (s.tool === 'fill') return fillPath(s.points);
  if (s.tool === 'calligraphy') return nibPath(s.points, s.size);
  if (SHAPES[s.tool]) return shapePath(s.tool, s.points, s.size);
  return smoothPath(s.points);
}
function paint(c, s, path) {
  c.save();
  c.globalAlpha = s.tool === 'eraser' ? 1 : clamp(s.opacity ?? 1, 0.05, 1);
  const colour = s.tool === 'eraser' ? PAPER : s.color;
  if (s.tool === 'fill' || s.tool === 'calligraphy') { c.fillStyle = colour; c.fill(path); c.restore(); return; }
  c.strokeStyle = colour; c.lineWidth = s.size;
  c.lineCap = s.tool === 'marker' ? 'square' : s.tool === 'highlighter' ? 'butt' : 'round';
  c.lineJoin = s.tool === 'marker' ? 'bevel' : 'round';
  if ((s.tool === 'rect' || s.tool === 'ellipse') && s.filled) { c.fillStyle = colour; c.fill(path); }
  c.stroke(path);
  c.restore();
}

export function createWhiteboard({ store, onClose }) {
  const root = $('board'), stage = $('boardStage'), canvas = $('boardCanvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: false });
  const picker = $('boardSelect'), who = $('boardWho');
  const hitCtx = document.createElement('canvas').getContext('2d');

  let boards = [];
  let boardId = null;
  let conn = null;                       // live connection for the open board
  const strokes = new Map();             // id → stroke (visible + hidden; hidden are skipped)
  const paths = new Map();               // id → Path2D cache
  const drafts = new Map();              // id → { stroke, at }  other person's line in progress
  let undo = [], redo = [];              // my actions: { type: 'add'|'hide', ids } | { type: 'clear', batch }

  // Tool settings (remembered on this device)
  const prefs = (() => { try { return JSON.parse(safeStorage.get(PREFS_KEY) || '{}'); } catch { return {}; } })();
  let mode = 'draw';                     // draw | erase | fill | shape | hand | pick
  let tip = TIPS[prefs.tip] ? prefs.tip : 'pen';
  let shape = SHAPES[prefs.shape] ? prefs.shape : 'rect';
  let color = validHex(prefs.color || '') ? prefs.color : PALETTE[0];
  let opacity = clamp(Number(prefs.opacity) || 1, 0.05, 1);
  const sizes = { ...Object.fromEntries(Object.entries(TIPS).map(([k, t]) => [k, t.size])), ...(prefs.sizes || {}) };
  let shapeSize = clamp(Number(prefs.shapeSize) || 6, 1, 120);
  let shapeFilled = !!prefs.shapeFilled;
  let eraserSize = clamp(Number(prefs.eraserSize) || 40, 4, 120);
  let eraserMode = prefs.eraserMode === 'line' ? 'line' : 'paint';
  let recent = Array.isArray(prefs.recent) ? prefs.recent.filter(validHex).slice(0, 10) : [];
  const savePrefs = () => safeStorage.set(PREFS_KEY, JSON.stringify({ tip, shape, color, opacity, sizes, shapeSize, shapeFilled, eraserSize, eraserMode, recent }));

  let view = { s: 1, x: 0, y: 0 };       // screen = world * s + (x, y)   (CSS pixels)
  let fitScale = 1;
  let mine = null;                       // my line / shape in progress
  let erasing = null;                    // { ids: Set } line-eraser sweep in progress
  let sentUpTo = 0, lastSend = 0;
  const pointers = new Map();            // pointerId → { x, y, type }
  let gesture = null;                    // { d, cx, cy, view }  two-finger zoom/pan
  let panning = null;                    // hand tool / mouse right-drag
  let dirty = true;

  // ── Toolbar ────────────────────────────────────────────────
  const tools = $('boardTools');
  const pop = el('div', { className: 'board-pop', hidden: true });
  root.append(pop);
  const btn = (label, title, onclick, extra = '') => {
    const b = el('button', { type: 'button', className: `bt tool ${extra}`, title, ariaLabel: title });
    b.innerHTML = label;
    b.onclick = onclick;
    return b;
  };
  const tipBtn = btn('', 'Pen & tips (tap again for options)', () => { if (mode === 'draw') togglePop('tips', tipBtn); else { mode = 'draw'; closePop(); } renderTools(); });
  const colorBtn = btn('<span class="cdot"></span>', 'Colour', () => togglePop('color', colorBtn), 'colorbtn');
  const eraseBtn = btn('🧽<span class="lbl">Eraser</span>', 'Eraser (tap again for options)', () => { if (mode === 'erase') togglePop('eraser', eraseBtn); else { mode = 'erase'; closePop(); } renderTools(); });
  const fillBtn = btn('🪣<span class="lbl">Fill</span>', 'Fill bucket: tap inside a closed shape', () => { mode = 'fill'; closePop(); renderTools(); });
  const shapeBtn = btn('', 'Shapes (tap again for options)', () => { if (mode === 'shape') togglePop('shapes', shapeBtn); else { mode = 'shape'; closePop(); } renderTools(); });
  const handBtn = btn('✋<span class="lbl">Move</span>', 'Move around with one finger', () => { mode = mode === 'hand' ? 'draw' : 'hand'; closePop(); renderTools(); });
  const undoBtn = btn('↶', 'Undo (Ctrl+Z)', () => doUndo(), 'icon');
  const redoBtn = btn('↷', 'Redo (Ctrl+Shift+Z)', () => doRedo(), 'icon');
  const moreBtn = btn('⋯', 'More: zoom, fit, clear', () => togglePop('more', moreBtn), 'icon');
  tools.replaceChildren(
    el('div', { className: 'bgroup' }, tipBtn, colorBtn, eraseBtn, fillBtn, shapeBtn, handBtn),
    el('div', { className: 'bgroup' }, undoBtn, redoBtn, moreBtn),
  );

  function renderTools() {
    const t = TIPS[tip], sh = SHAPES[shape];
    tipBtn.innerHTML = `${t.icon}<span class="lbl">${t.label}</span>`;
    shapeBtn.innerHTML = `<span class="shp">${sh.icon}</span><span class="lbl">${sh.label}</span>`;
    tipBtn.classList.toggle('on', mode === 'draw');
    eraseBtn.classList.toggle('on', mode === 'erase');
    fillBtn.classList.toggle('on', mode === 'fill');
    shapeBtn.classList.toggle('on', mode === 'shape');
    handBtn.classList.toggle('on', mode === 'hand');
    colorBtn.querySelector('.cdot').style.background = color;
    colorBtn.querySelector('.cdot').style.opacity = String(Math.max(0.35, opacity));
    undoBtn.disabled = !undo.length;
    redoBtn.disabled = !redo.length;
    stage.style.cursor = mode === 'hand' ? 'grab' : mode === 'pick' ? 'copy' : mode === 'erase' ? 'cell' : mode === 'fill' ? 'pointer' : 'crosshair';
    stage.dataset.mode = mode;
  }

  // ── Option panels ──────────────────────────────────────────
  let popKind = null;
  function closePop() { pop.hidden = true; popKind = null; }
  function togglePop(kind, anchor) {
    if (popKind === kind) return closePop();
    popKind = kind;
    pop.replaceChildren(...({ tips: tipsPanel, color: colorPanel, eraser: eraserPanel, shapes: shapesPanel, more: morePanel })[kind]());
    pop.hidden = false;
    const r = anchor.getBoundingClientRect(), rr = root.getBoundingClientRect(), tb = tools.getBoundingClientRect();
    pop.style.bottom = `${rr.bottom - tb.top + 8}px`;
    const w = pop.offsetWidth;
    pop.style.left = `${clamp(r.left + r.width / 2 - w / 2 - rr.left, 8, rr.width - w - 8)}px`;
  }
  const slider = (label, min, max, step, value, fmt, oninput) => {
    const out = el('span', { className: 'sv' }, fmt(value));
    const input = el('input', { type: 'range', min, max, step, value });
    input.oninput = () => { out.textContent = fmt(Number(input.value)); oninput(Number(input.value)); };
    return el('label', { className: 'srow' }, el('span', { className: 'sl' }, label, out), input);
  };
  const preview = (draw) => {
    const c = el('canvas', { className: 'tprev', width: 240, height: 60 });
    const redrawPrev = () => {
      const x = c.getContext('2d'); x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, 240, 60);
      x.fillStyle = PAPER; x.fillRect(0, 0, 240, 60); draw(x);
    };
    redrawPrev();
    c.redraw = redrawPrev;
    return c;
  };
  const wave = (n = 24) => { const p = []; for (let i = 0; i <= n; i++) p.push(20 + i * 200 / n, 30 + Math.sin(i / n * Math.PI * 2) * 14); return p; };

  function tipsPanel() {
    const prev = preview((x) => { const s = { tool: tip, color, size: Math.min(sizes[tip], 40), opacity: opacity * TIPS[tip].alpha, points: wave() }; paint(x, s, buildPath(s)); });
    const list = el('div', { className: 'plist' }, ...Object.entries(TIPS).map(([k, t]) => {
      const b = el('button', { type: 'button', className: `pitem${k === tip ? ' on' : ''}` }, el('span', { className: 'pi' }, t.icon), el('span', {}, el('b', {}, t.label), el('small', {}, t.hint)));
      b.onclick = () => { tip = k; mode = 'draw'; savePrefs(); renderTools(); pop.replaceChildren(...tipsPanel()); };
      return b;
    }));
    return [
      el('div', { className: 'ptitle' }, 'Tip'), list, prev,
      slider('Size', 1, 120, 1, sizes[tip], (v) => `${v}`, (v) => { sizes[tip] = v; savePrefs(); prev.redraw(); }),
      slider('Opacity', 5, 100, 5, Math.round(opacity * 100), (v) => `${v}%`, (v) => { opacity = v / 100; savePrefs(); prev.redraw(); renderTools(); }),
    ];
  }

  function colorPanel() {
    let { h, s, v } = hexToHsv(color);
    const SZ = 180;
    const wheel = el('canvas', { className: 'wheel', width: SZ, height: SZ });
    const knob = el('span', { className: 'wknob' });
    const wrap = el('div', { className: 'wwrap' }, wheel, knob);
    const sw = el('span', { className: 'cprev' });
    const hex = el('input', { className: 'hex', value: color, maxLength: 7, spellcheck: false, ariaLabel: 'Colour code' });
    const drawWheel = () => {
      const x = wheel.getContext('2d'), img = x.createImageData(SZ, SZ), R = SZ / 2;
      for (let py = 0; py < SZ; py++) for (let px = 0; px < SZ; px++) {
        const dx = px - R + 0.5, dy = py - R + 0.5, d = Math.hypot(dx, dy), i = (py * SZ + px) * 4;
        if (d > R) { img.data[i + 3] = 0; continue; }
        const hh = (Math.atan2(dy, dx) * 180 / Math.PI + 360) % 360;
        const n = parseInt(hsvToHex(hh, d / R, v).slice(1), 16);
        img.data[i] = n >> 16 & 255; img.data[i + 1] = n >> 8 & 255; img.data[i + 2] = n & 255;
        img.data[i + 3] = d > R - 1 ? Math.round((R - d) * 255) : 255;
      }
      x.putImageData(img, 0, 0);
    };
    const place = () => {
      const a = h * Math.PI / 180;
      knob.style.left = `${50 + Math.cos(a) * s * 50}%`; knob.style.top = `${50 + Math.sin(a) * s * 50}%`;
      knob.style.background = color; sw.style.background = color; sw.style.opacity = String(opacity);
    };
    const set = (hexv, fromHex = false) => {
      color = hexv.toLowerCase(); if (!fromHex) hex.value = color;
      savePrefs(); place(); renderTools();
    };
    const pickAt = (e) => {
      const r = wheel.getBoundingClientRect();
      const dx = e.clientX - r.left - r.width / 2, dy = e.clientY - r.top - r.height / 2;
      h = (Math.atan2(dy, dx) * 180 / Math.PI + 360) % 360; s = Math.min(1, Math.hypot(dx, dy) / (r.width / 2));
      if (v < 0.15) { v = 1; bright.querySelector('input').value = '100'; bright.querySelector('.sv').textContent = '100%'; drawWheel(); }
      set(hsvToHex(h, s, v));
    };
    let down = false;
    wrap.onpointerdown = (e) => { down = true; wrap.setPointerCapture(e.pointerId); pickAt(e); };
    wrap.onpointermove = (e) => { if (down) pickAt(e); };
    wrap.onpointerup = wrap.onpointercancel = () => { down = false; };
    const bright = slider('Brightness', 0, 100, 1, Math.round(v * 100), (x) => `${x}%`, (x) => { v = x / 100; drawWheel(); set(hsvToHex(h, s, v)); });
    const op = slider('Opacity', 5, 100, 5, Math.round(opacity * 100), (x) => `${x}%`, (x) => { opacity = x / 100; savePrefs(); place(); renderTools(); });
    hex.oninput = () => {
      let t = hex.value.trim(); if (!t.startsWith('#')) t = `#${t}`;
      if (validHex(t)) { ({ h, s, v } = hexToHsv(t)); drawWheel(); bright.querySelector('input').value = String(Math.round(v * 100)); bright.querySelector('.sv').textContent = `${Math.round(v * 100)}%`; set(t, true); }
    };
    const chip = (c) => {
      const b = el('button', { type: 'button', className: 'chipc', title: c, ariaLabel: c });
      b.style.background = c;
      b.onclick = () => { ({ h, s, v } = hexToHsv(c)); drawWheel(); bright.querySelector('input').value = String(Math.round(v * 100)); bright.querySelector('.sv').textContent = `${Math.round(v * 100)}%`; set(c); };
      return b;
    };
    const pickBtn = el('button', { type: 'button', className: 'btn small' }, '💧 Pick from board');
    pickBtn.onclick = () => { prevMode = mode === 'pick' ? prevMode : mode; mode = 'pick'; closePop(); renderTools(); showBanner('Tap anywhere on the board to pick its colour.', 2500); };
    drawWheel(); place();
    return [
      el('div', { className: 'ptitle' }, 'Colour'),
      el('div', { className: 'crow' }, wrap, el('div', { className: 'ccol' }, sw, hex, pickBtn)),
      bright, op,
      el('div', { className: 'chips' }, ...PALETTE.map(chip)),
      recent.length ? el('div', { className: 'ptitle small' }, 'Recent') : '',
      recent.length ? el('div', { className: 'chips' }, ...recent.map(chip)) : '',
    ];
  }
  let prevMode = 'draw';

  function eraserPanel() {
    const modeBtn = (k, label, hint) => {
      const b = el('button', { type: 'button', className: `pitem${eraserMode === k ? ' on' : ''}` }, el('span', {}, el('b', {}, label), el('small', {}, hint)));
      b.onclick = () => { eraserMode = k; mode = 'erase'; savePrefs(); renderTools(); pop.replaceChildren(...eraserPanel()); };
      return b;
    };
    return [
      el('div', { className: 'ptitle' }, 'Eraser'),
      el('div', { className: 'plist two' },
        modeBtn('paint', 'Rub out', 'Erase just where you drag'),
        modeBtn('line', 'Whole lines', 'Touch a line to remove all of it')),
      slider('Eraser size', 4, 120, 2, eraserSize, (v) => `${v}`, (v) => { eraserSize = v; savePrefs(); }),
      el('p', { className: 'pnote' }, 'Erasing can always be undone with ↶.'),
    ];
  }

  function shapesPanel() {
    const list = el('div', { className: 'plist four' }, ...Object.entries(SHAPES).map(([k, t]) => {
      const b = el('button', { type: 'button', className: `pitem center${k === shape ? ' on' : ''}` }, el('span', { className: 'shp big' }, t.icon), el('small', {}, t.label));
      b.onclick = () => { shape = k; mode = 'shape'; savePrefs(); renderTools(); pop.replaceChildren(...shapesPanel()); };
      return b;
    }));
    const fillToggle = el('label', { className: 'check' }, el('input', { type: 'checkbox', checked: shapeFilled }), ' Filled (rectangles & circles)');
    fillToggle.querySelector('input').onchange = (e) => { shapeFilled = e.target.checked; savePrefs(); };
    return [
      el('div', { className: 'ptitle' }, 'Shapes'), list,
      slider('Line width', 1, 60, 1, shapeSize, (v) => `${v}`, (v) => { shapeSize = v; savePrefs(); }),
      fillToggle,
      el('p', { className: 'pnote' }, 'Drag on the board to draw the shape. Uses your current colour and opacity.'),
    ];
  }

  function morePanel() {
    const b = (label, fn) => { const x = el('button', { type: 'button', className: 'pitem' }, el('b', {}, label)); x.onclick = () => { closePop(); fn(); }; return x; };
    const r = () => stage.getBoundingClientRect();
    return [
      el('div', { className: 'plist' },
        b('➕ Zoom in', () => zoomAt(r().left + r().width / 2, r().top + r().height / 2, 1.4)),
        b('➖ Zoom out', () => zoomAt(r().left + r().width / 2, r().top + r().height / 2, 1 / 1.4)),
        b('⤢ Fit whole page', () => fit()),
        b('🗑️ Clear board…', () => doClear())),
    ];
  }

  // ── Board picker ───────────────────────────────────────────
  function renderPicker() {
    const opts = boards.map((b) => new Option(b.name, b.id));
    opts.push(new Option('+ New board…', '__new'));
    picker.replaceChildren(...opts);
    if (boardId) picker.value = boardId;
  }
  picker.onchange = async () => {
    if (picker.value === '__new') { picker.value = boardId || ''; return newBoard(); }
    openBoard(picker.value);
  };
  $('boardMenu').onclick = async () => {
    const b = boards.find((x) => x.id === boardId);
    if (!b) return;
    const pick = await choose({
      title: b.name,
      options: [
        { value: 'png', label: 'Save as picture', hint: 'Downloads the board as a .png image' },
        { value: 'rename', label: 'Rename board' },
        { value: 'delete', label: 'Delete board', hint: 'Hides it for both of you' },
      ],
    });
    if (pick === 'png') savePicture(b);
    else if (pick === 'rename') {
      const name = await askText({ title: 'Rename board', value: b.name, okLabel: 'Rename' });
      if (name && name !== b.name) {
        try { setBoard(await store.renameBoard(b.id, name)); } catch { showBanner('Couldn’t rename the board.'); }
      }
    } else if (pick === 'delete') {
      const ok = await confirmDialog(`Delete “${b.name}”?`, 'The board disappears for both of you.', 'Delete board');
      if (!ok) return;
      try {
        setBoard(await store.deleteBoard(b.id));
        const next = boards[0];
        if (next) openBoard(next.id); else { await ensureBoard(); }
      } catch { showBanner('Couldn’t delete the board.'); }
    }
  };
  $('boardClose').onclick = () => onClose();

  async function newBoard() {
    const name = await askText({ title: 'New board', placeholder: 'e.g. Doodles, Plans, Tic-tac-toe', okLabel: 'Create' });
    if (!name) return;
    try { const b = await store.createBoard(name); setBoard(b); openBoard(b.id); }
    catch { showBanner('Couldn’t create the board.'); }
  }

  function setBoard(b) {
    boards = boards.filter((x) => x.id !== b.id);
    if (!b.deleted_at) boards.push(b);
    boards.sort((a, c) => (a.created_at || '').localeCompare(c.created_at || ''));
    renderPicker();
    if (b.deleted_at && b.id === boardId && !root.hidden) {
      showBanner('This board was deleted.');
      if (boards[0]) openBoard(boards[0].id); else onClose();
    }
  }

  async function ensureBoard() {
    if (!boards.length) {
      try { setBoard(await store.createBoard('Our board')); } catch { /* shown below */ }
    }
    return boards[0]?.id || null;
  }

  // ── Opening a board ────────────────────────────────────────
  async function openBoard(id) {
    conn?.close(); conn = null;
    boardId = id;
    strokes.clear(); paths.clear(); drafts.clear(); undo = []; redo = []; mine = null; erasing = null;
    renderPicker(); renderTools();
    who.textContent = 'Loading…';
    dirty = true;
    conn = store.openBoard(id, {
      onStroke: (s) => { if (s.board_id === boardId) { putStroke(s); drafts.delete(s.id); dirty = true; } },
      onDraft: (d) => takeDraft(d),
      onDraftEnd: (d) => { drafts.delete(d.id); dirty = true; renderWho(); },
      onStatus: (st) => { if (st === 'offline') who.textContent = 'Reconnecting…'; else renderWho(); },
    });
    try {
      const list = await store.listStrokes(id);
      if (boardId !== id) return;
      for (const s of list) putStroke(s);
      dirty = true;
      renderWho();
    } catch {
      who.textContent = 'Couldn’t load the board';
    }
  }

  function putStroke(s) {
    const prev = strokes.get(s.id);
    strokes.set(s.id, prev ? { ...prev, ...s } : s);
    if (!paths.has(s.id)) paths.set(s.id, buildPath(strokes.get(s.id)));
  }

  function takeDraft(d) {
    let cur = drafts.get(d.id);
    if (!cur || d.reset) cur = { stroke: { id: d.id, tool: d.tool, color: d.color, size: d.size, opacity: d.opacity ?? 1, filled: !!d.filled, author: d.author, points: [] } };
    cur.stroke.points.push(...d.pts);
    cur.at = Date.now();
    drafts.set(d.id, cur);
    dirty = true;
    renderWho();
  }

  function renderWho() {
    const names = [...new Set([...drafts.values()].map((d) => d.stroke.author || 'Someone'))];
    who.textContent = names.length ? `${names.join(', ')} drawing…` : '';
  }

  // ── Drawing to the screen ──────────────────────────────────
  const visible = () => [...strokes.values()].filter((s) => !s.hidden_at && !erasing?.ids.has(s.id))
    .sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity));

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(view.s * dpr, 0, 0, view.s * dpr, view.x * dpr, view.y * dpr);
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,.12)'; ctx.shadowBlur = 18 * view.s * dpr; ctx.shadowOffsetY = 2;
    ctx.fillStyle = PAPER; ctx.fillRect(0, 0, W, H);
    ctx.restore();
    ctx.save();
    ctx.beginPath(); ctx.rect(0, 0, W, H); ctx.clip();
    for (const s of visible()) paint(ctx, s, paths.get(s.id) || buildPath(s));
    for (const d of drafts.values()) paint(ctx, d.stroke, buildPath(d.stroke));
    if (mine) paint(ctx, mine, buildPath(mine));
    ctx.restore();
  }

  function loop() {
    if (!root.hidden) {
      const now = Date.now();
      for (const [id, d] of drafts) if (now - d.at > 6000) { drafts.delete(id); dirty = true; renderWho(); }
      if (dirty) { dirty = false; draw(); }
    }
    requestAnimationFrame(loop);
  }

  function toWorld(cx, cy) {
    const r = stage.getBoundingClientRect();
    return [(cx - r.left - view.x) / view.s, (cy - r.top - view.y) / view.s];
  }
  const r1 = (v) => Math.round(v * 10) / 10;

  // ── Lines and shapes ───────────────────────────────────────
  function startLine(e) {
    const [x, y] = toWorld(e.clientX, e.clientY);
    const base = { id: randomId(), board_id: boardId, color, author: identity.displayName, editor_id: identity.clientId, filled: false };
    if (mode === 'erase') mine = { ...base, tool: 'eraser', size: eraserSize, opacity: 1, points: [r1(x), r1(y)] };
    else if (mode === 'shape') mine = { ...base, tool: shape, size: shapeSize, opacity, filled: shapeFilled && (shape === 'rect' || shape === 'ellipse'), points: [r1(x), r1(y), r1(x), r1(y)] };
    else mine = { ...base, tool: tip, size: sizes[tip], opacity: clamp(opacity * TIPS[tip].alpha, 0.05, 1), points: [r1(x), r1(y)] };
    sentUpTo = 0; lastSend = 0;
    sendDraft(true);
    dirty = true;
  }

  function extendLine(e) {
    if (!mine) return;
    if (SHAPES[mine.tool]) {
      let [x, y] = toWorld(e.clientX, e.clientY);
      if (e.shiftKey) {               // Shift: straight lines snap to 45°, boxes become squares/circles
        const dx = x - mine.points[0], dy = y - mine.points[1];
        if (mine.tool === 'line' || mine.tool === 'arrow') {
          const a = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4), L = Math.hypot(dx, dy);
          x = mine.points[0] + Math.cos(a) * L; y = mine.points[1] + Math.sin(a) * L;
        } else { const m = Math.max(Math.abs(dx), Math.abs(dy)); x = mine.points[0] + Math.sign(dx || 1) * m; y = mine.points[1] + Math.sign(dy || 1) * m; }
      }
      mine.points[2] = r1(x); mine.points[3] = r1(y);
      if (Date.now() - lastSend > DRAFT_EVERY_MS) sendDraft(true);
      dirty = true;
      return;
    }
    const events = e.getCoalescedEvents?.() || [e];
    for (const ev of events) {
      const [x, y] = toWorld(ev.clientX, ev.clientY);
      const n = mine.points.length;
      const dx = x - mine.points[n - 2], dy = y - mine.points[n - 1];
      if (dx * dx + dy * dy < (1.2 / view.s) ** 2) continue;
      mine.points.push(r1(x), r1(y));
    }
    if (mine.points.length >= MAX_POINTS * 2) {          // very long line: save this piece, keep drawing
      const piece = mine, last = mine.points.slice(-2);
      finishLine();
      mine = { ...piece, id: randomId(), points: last };
      sentUpTo = 0; sendDraft(true);
    }
    if (Date.now() - lastSend > DRAFT_EVERY_MS) sendDraft(false);
    dirty = true;
  }

  function sendDraft(reset) {
    if (!conn || !mine) return;
    const pts = mine.points.slice(reset ? 0 : sentUpTo);
    if (!pts.length && !reset) return;
    sentUpTo = mine.points.length;
    lastSend = Date.now();
    try {
      conn.sendDraft({ id: mine.id, reset, tool: mine.tool, color: mine.color, size: mine.size, opacity: mine.opacity, filled: mine.filled, author: mine.author, pts });
    } catch { /* live preview is best-effort */ }
  }

  function finishLine() {
    if (!mine) return;
    const s = mine; mine = null;
    if (SHAPES[s.tool] && Math.hypot(s.points[2] - s.points[0], s.points[3] - s.points[1]) < 3) { cancelDraft(s.id); dirty = true; return; }
    if (FREEHAND.has(s.tool) && s.points.length === 2) s.points.push(s.points[0] + 0.1, s.points[1]);   // a dot
    if (!SHAPES[s.tool]) sendDraft(false); else { mine = s; sendDraft(true); mine = null; }
    addMine(s);
  }

  function addMine(s) {
    putStroke({ ...s });                         // show it right away; the saved copy replaces it
    undo.push({ type: 'add', ids: [s.id] }); redo = [];
    if (s.tool !== 'eraser' && s.tool !== 'fill') rememberColor(s.color);
    renderTools();
    dirty = true;
    save(s, 0);
  }

  function rememberColor(c) {
    recent = [c, ...recent.filter((x) => x !== c)].slice(0, 10);
    savePrefs();
  }

  async function save(s, attempt) {
    try {
      const { id, board_id, tool: t, color: c, size: z, opacity: o, filled: f, points, author, editor_id } = s;
      putStroke(await store.addStroke({ id, board_id, tool: t, color: c, size: Math.round(z), opacity: o, filled: f, points, author, editor_id }));
      cancelDraft(id);
      dirty = true;
    } catch (err) {
      if (attempt < 3) setTimeout(() => save(s, attempt + 1), 1500 * (attempt + 1));
      else showBanner('A line couldn’t be saved. Check your connection.');
    }
  }
  const cancelDraft = (id) => { try { conn?.sendEnd({ id }); } catch { /* ignore */ } };

  function cancelLine() {
    if (mine) { cancelDraft(mine.id); mine = null; dirty = true; }
    if (erasing) { erasing = null; dirty = true; }
  }

  // ── Line eraser ────────────────────────────────────────────
  function eraseAt(e) {
    const [x, y] = toWorld(e.clientX, e.clientY);
    const reach = eraserSize / 2;
    for (const s of visible()) {
      if (s.tool === 'eraser') continue;
      const p = paths.get(s.id) || buildPath(s);
      hitCtx.lineWidth = (s.size || 1) + reach * 2;
      hitCtx.lineCap = 'round'; hitCtx.lineJoin = 'round';
      const solid = s.tool === 'fill' || s.tool === 'calligraphy' || ((s.tool === 'rect' || s.tool === 'ellipse') && s.filled);
      if ((solid && hitCtx.isPointInPath(p, x, y)) || hitCtx.isPointInStroke(p, x, y)) erasing.ids.add(s.id);
    }
    dirty = true;
  }
  async function finishErase() {
    const ids = [...(erasing?.ids || [])]; erasing = null;
    if (!ids.length) { dirty = true; return; }
    const now = new Date().toISOString();
    for (const id of ids) { const s = strokes.get(id); if (s) strokes.set(id, { ...s, hidden_at: now }); }
    undo.push({ type: 'hide', ids }); redo = [];
    renderTools(); dirty = true;
    try { await store.hideStrokes(ids); } catch { showBanner('Couldn’t erase those lines. Try again.'); }
  }

  // ── Fill bucket ────────────────────────────────────────────
  function computeFill(wx, wy) {
    if (wx < 0 || wy < 0 || wx >= W || wy >= H) return null;
    const target = parseInt(color.slice(1), 16);
    for (const sc of [1, 2, 4]) {
      const w = Math.ceil(W / sc), h = Math.ceil(H / sc);
      const off = document.createElement('canvas'); off.width = w; off.height = h;
      const c = off.getContext('2d', { willReadFrequently: true });
      c.setTransform(1 / sc, 0, 0, 1 / sc, 0, 0);
      c.fillStyle = PAPER; c.fillRect(0, 0, W, H);
      for (const s of visible()) paint(c, s, paths.get(s.id) || buildPath(s));
      const d = c.getImageData(0, 0, w, h).data;
      const sx = Math.floor(wx / sc), sy = Math.floor(wy / sc), si = (sy * w + sx) * 4;
      const r0 = d[si], g0 = d[si + 1], b0 = d[si + 2];
      if (Math.abs(r0 - (target >> 16 & 255)) + Math.abs(g0 - (target >> 8 & 255)) + Math.abs(b0 - (target & 255)) < 12 && opacity >= 0.99) return { same: true };
      const TOL = 60;
      const like = (i) => Math.abs(d[i] - r0) + Math.abs(d[i + 1] - g0) + Math.abs(d[i + 2] - b0) <= TOL;
      const mask = new Uint8Array(w * h);
      const stack = [sx, sy];
      while (stack.length) {
        const y = stack.pop(); let x = stack.pop();
        let i = y * w + x;
        while (x >= 0 && !mask[i] && like(i * 4)) { x--; i--; }
        x++; i++;
        let up = false, dn = false;
        while (x < w && !mask[i] && like(i * 4)) {
          mask[i] = 1;
          if (y > 0) { const j = i - w; if (!mask[j] && like(j * 4)) { if (!up) { stack.push(x, y - 1); up = true; } } else up = false; }
          if (y < h - 1) { const j = i + w; if (!mask[j] && like(j * 4)) { if (!dn) { stack.push(x, y + 1); dn = true; } } else dn = false; }
          x++; i++;
        }
      }
      // Grow by one pixel so the fill tucks under the edges of the lines around it.
      const grown = new Uint8Array(mask);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (mask[i]) continue;
        if ((x > 0 && mask[i - 1]) || (x < w - 1 && mask[i + 1]) || (y > 0 && mask[i - w]) || (y < h - 1 && mask[i + w])) grown[i] = 1;
      }
      const pts = [sc];
      for (let y = 0; y < h; y++) {
        const runs = [];
        for (let x = 0; x < w;) {
          if (!grown[y * w + x]) { x++; continue; }
          const x0 = x; while (x < w && grown[y * w + x]) x++;
          runs.push(x0, x);
        }
        if (runs.length) pts.push(y, runs.length / 2, ...runs);
      }
      if (pts.length <= 1) return null;
      if (pts.length <= 70000) return { points: pts };
    }
    return { tooBig: true };
  }

  function doFill(e) {
    const [x, y] = toWorld(e.clientX, e.clientY);
    const res = computeFill(x, y);
    if (!res) return;
    if (res.same) return showBanner('That area is already this colour.', 1800);
    if (res.tooBig) return showBanner('That area is too detailed to fill. Try a simpler shape.', 3000);
    addMine({ id: randomId(), board_id: boardId, tool: 'fill', color, size: 1, opacity, filled: true, points: res.points, author: identity.displayName, editor_id: identity.clientId });
  }

  // ── Eyedropper ─────────────────────────────────────────────
  function pickColor(e) {
    const r = stage.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    const px = ctx.getImageData(Math.round((e.clientX - r.left) * dpr), Math.round((e.clientY - r.top) * dpr), 1, 1).data;
    color = `#${[px[0], px[1], px[2]].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
    rememberColor(color);
    mode = prevMode === 'pick' ? 'draw' : prevMode;
    renderTools();
    showBanner(`Picked ${color}`, 1500);
  }

  // ── Undo / redo / clear ────────────────────────────────────
  const hideLocal = (ids, on) => { const now = new Date().toISOString(); for (const id of ids) { const s = strokes.get(id); if (s) strokes.set(id, { ...s, hidden_at: on ? now : null }); } dirty = true; };

  async function doUndo() {
    const last = undo.pop();
    if (!last) return;
    redo.push(last); renderTools();
    try {
      if (last.type === 'add') { hideLocal(last.ids, true); await store.hideStrokes(last.ids); }
      else if (last.type === 'hide') { hideLocal(last.ids, false); await store.unhideStrokes(last.ids); }
      else { await store.unclearBoard(boardId, last.batch); showBanner('Board brought back.', 2500); }
    } catch { showBanner('Couldn’t undo. Try again.'); }
  }

  async function doRedo() {
    const next = redo.pop();
    if (!next) return;
    undo.push(next); renderTools();
    try {
      if (next.type === 'add') { hideLocal(next.ids, false); await store.unhideStrokes(next.ids); }
      else if (next.type === 'hide') { hideLocal(next.ids, true); await store.hideStrokes(next.ids); }
      else {
        for (const s of strokes.values()) if (!s.hidden_at) strokes.set(s.id, { ...s, hidden_at: 'now', hidden_batch: next.batch });
        dirty = true;
        await store.clearBoard(boardId, next.batch);
      }
    } catch { showBanner('Couldn’t redo. Try again.'); }
  }

  async function doClear() {
    const ok = await confirmDialog('Clear the whole board?', 'It clears for both of you. Tap ↶ Undo right after if you change your mind.', 'Clear');
    if (!ok) return;
    const batch = randomId();
    for (const s of strokes.values()) if (!s.hidden_at) strokes.set(s.id, { ...s, hidden_at: 'now', hidden_batch: batch });
    dirty = true;
    try {
      await store.clearBoard(boardId, batch);
      undo.push({ type: 'clear', batch }); redo = [];
      renderTools();
    } catch { showBanner('Couldn’t clear the board.'); }
  }

  function savePicture(b) {
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const x = c.getContext('2d');
    x.fillStyle = PAPER; x.fillRect(0, 0, W, H);
    for (const s of visible()) paint(x, s, paths.get(s.id) || buildPath(s));
    c.toBlob((blob) => blob && saveFile(`${b.name.replace(/[^\p{L}\p{N} ._-]/gu, '').trim() || 'Board'}.png`, blob, 'image/png'), 'image/png');
  }

  // ── Zoom & pan ─────────────────────────────────────────────
  function resize() {
    const r = stage.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(r.width * dpr); canvas.height = Math.round(r.height * dpr);
    canvas.style.width = `${r.width}px`; canvas.style.height = `${r.height}px`;
    const prevFit = fitScale;
    fitScale = Math.min((r.width - 24) / W, (r.height - 24) / H);
    if (!view.set || Math.abs(view.s - prevFit) < 1e-6) fit(); else clampView();
    dirty = true;
  }

  function fit() {
    const r = stage.getBoundingClientRect();
    view = { s: fitScale, x: (r.width - W * fitScale) / 2, y: (r.height - H * fitScale) / 2, set: true };
    dirty = true;
  }

  function clampView() {
    const r = stage.getBoundingClientRect();
    view.s = Math.min(Math.max(view.s, fitScale * 0.6), fitScale * 10);
    const bw = W * view.s, bh = H * view.s, m = 80;
    view.x = bw < r.width ? (r.width - bw) / 2 : Math.min(m, Math.max(r.width - bw - m, view.x));
    view.y = bh < r.height ? (r.height - bh) / 2 : Math.min(m, Math.max(r.height - bh - m, view.y));
  }

  function zoomAt(cx, cy, factor) {
    const r = stage.getBoundingClientRect();
    const px = cx - r.left, py = cy - r.top;
    const s = Math.min(Math.max(view.s * factor, fitScale * 0.6), fitScale * 10);
    view.x = px - ((px - view.x) * s) / view.s;
    view.y = py - ((py - view.y) * s) / view.s;
    view.s = s;
    clampView(); dirty = true;
  }

  function twoFinger() {
    const [a, b] = [...pointers.values()];
    return { d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
  }

  stage.addEventListener('pointerdown', (e) => {
    if (!boardId) return;
    if (popKind) { closePop(); return; }      // first touch just closes the open panel
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    if ((e.pointerType === 'mouse' && e.button !== 0) || mode === 'hand') {
      panning = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
      if (mode === 'hand') stage.style.cursor = 'grabbing';
      return;
    }
    if (pointers.size === 2 && e.pointerType === 'touch') {
      cancelLine(); panning = null;
      const g = twoFinger();
      gesture = { ...g, view: { ...view } };
      return;
    }
    if (pointers.size !== 1 || gesture) return;
    if (mode === 'pick') return pickColor(e);
    if (mode === 'fill') return doFill(e);
    if (mode === 'erase' && eraserMode === 'line') { erasing = { ids: new Set() }; eraseAt(e); return; }
    startLine(e);
  });

  stage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    if (gesture && pointers.size >= 2) {
      const g = twoFinger(), r = stage.getBoundingClientRect();
      const s = Math.min(Math.max(gesture.view.s * (g.d / gesture.d), fitScale * 0.6), fitScale * 10);
      const wx = (gesture.cx - r.left - gesture.view.x) / gesture.view.s;
      const wy = (gesture.cy - r.top - gesture.view.y) / gesture.view.s;
      view = { s, x: g.cx - r.left - wx * s, y: g.cy - r.top - wy * s, set: true };
      clampView(); dirty = true; return;
    }
    if (panning) {
      view.x = panning.vx + (e.clientX - panning.x); view.y = panning.vy + (e.clientY - panning.y);
      clampView(); dirty = true; return;
    }
    if (erasing) { eraseAt(e); return; }
    extendLine(e);
  });

  const up = (e) => {
    pointers.delete(e.pointerId);
    if (panning) { panning = null; if (mode === 'hand') stage.style.cursor = 'grab'; return; }
    if (gesture) { if (pointers.size === 0) gesture = null; return; }
    if (e.type === 'pointercancel') { cancelLine(); return; }
    if (erasing) { finishErase(); return; }
    finishLine();
  };
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);
  stage.addEventListener('contextmenu', (e) => e.preventDefault());
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    // Trackpad pinch and Ctrl/Cmd + wheel zoom; plain scrolling moves around.
    if (e.ctrlKey || e.metaKey) zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.01));
    else { view.x -= e.deltaX; view.y -= e.deltaY; clampView(); dirty = true; }
  }, { passive: false });
  // Stop iOS Safari's own pinch-zoom of the page while on the board
  for (const ev of ['gesturestart', 'gesturechange']) root.addEventListener(ev, (e) => e.preventDefault());

  document.addEventListener('keydown', (e) => {
    if (root.hidden) return;
    if (e.key === 'Escape' && popKind) { closePop(); return; }
    if (/input|textarea|select/i.test(e.target?.tagName || '')) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); if (e.shiftKey) doRedo(); else doUndo(); return; }
    if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); doRedo(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const keys = { p: () => { mode = 'draw'; }, e: () => { mode = 'erase'; }, f: () => { mode = 'fill'; }, s: () => { mode = 'shape'; }, h: () => { mode = 'hand'; }, i: () => { prevMode = mode; mode = 'pick'; } };
    if (keys[k]) { keys[k](); closePop(); renderTools(); }
  });
  window.addEventListener('resize', () => { if (!root.hidden) { resize(); closePop(); } });

  renderTools();
  requestAnimationFrame(loop);

  return {
    /** Board list from the database (null = not set up yet). */
    setBoards(list) { boards = (list || []).slice(); renderPicker(); },
    upsertBoard: (b) => setBoard(b),
    get isOpen() { return !root.hidden; },
    get currentId() { return root.hidden ? null : boardId; },
    async open(id) {
      root.hidden = false;
      document.body.classList.add('on-board');
      resize();
      const target = (id && boards.some((b) => b.id === id)) ? id : (boardId && boards.some((b) => b.id === boardId) ? boardId : await ensureBoard());
      if (!target) { who.textContent = 'Couldn’t open a board'; return null; }
      if (target !== boardId || !conn) await openBoard(target);
      else { renderPicker(); dirty = true; }
      return target;
    },
    close() {
      cancelLine(); closePop();
      conn?.close(); conn = null;
      root.hidden = true;
      document.body.classList.remove('on-board');
    },
  };
}
