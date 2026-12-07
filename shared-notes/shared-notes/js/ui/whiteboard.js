/**
 * Shared whiteboard.
 * - Draw with a finger, pen or mouse. Lines show up for the other person while
 *   they're being drawn, and are saved when the finger/pen lifts.
 * - Two fingers (or mouse wheel / right-drag) to zoom and move around.
 * - Undo hides your own last line; Clear hides everything and can be undone.
 * The board is a fixed 1500 × 2000 "paper" so it looks the same on every device.
 */
import { $, el, randomId } from '../lib/utils.js';
import { identity } from '../lib/identity.js';
import { showBanner } from './status.js';
import { choose, confirmDialog, askText } from './dialog.js';
import { saveFile } from '../lib/backup.js';

const W = 1500, H = 2000;
const PAPER = '#fffdf9';
const COLORS = ['#24211d', '#d9643a', '#e0a526', '#3f9b5b', '#3b73c9', '#8a54c9', '#e46c9d', '#8a5a3c'];
const SIZES = [{ v: 4, label: 'Thin' }, { v: 10, label: 'Medium' }, { v: 24, label: 'Thick' }];
const ERASER_SIZE = 40;
const MAX_POINTS = 3000;        // long lines are split into pieces of this many points
const DRAFT_EVERY_MS = 50;

export function createWhiteboard({ store, onClose }) {
  const root = $('board'), stage = $('boardStage'), canvas = $('boardCanvas');
  const ctx = canvas.getContext('2d');
  const picker = $('boardSelect'), who = $('boardWho');

  let boards = [];
  let boardId = null;
  let conn = null;                       // live connection for the open board
  const strokes = new Map();             // id → stroke (visible + hidden; hidden are skipped)
  const paths = new Map();               // id → Path2D cache
  const drafts = new Map();              // id → { stroke, at }  other person's line in progress
  const undo = [];                       // my actions this session: { type: 'stroke', id } | { type: 'clear', batch }

  let tool = 'pen', color = COLORS[0], size = SIZES[1].v;
  let view = { s: 1, x: 0, y: 0 };       // screen = world * s + (x, y)   (CSS pixels)
  let fitScale = 1;
  let mine = null;                       // my line in progress
  let sentUpTo = 0, lastSend = 0;
  const pointers = new Map();            // pointerId → { x, y, type }
  let gesture = null;                    // { d, cx, cy, view }  two-finger zoom/pan
  let panning = null;                    // mouse right/middle drag
  let dirty = true;

  // ── Toolbar ────────────────────────────────────────────────
  const tools = $('boardTools');
  const swatches = COLORS.map((c) => {
    const b = el('button', { type: 'button', className: 'swatch', title: 'Colour', ariaLabel: `Colour ${c}` });
    b.style.setProperty('--c', c);
    b.onclick = () => { color = c; tool = 'pen'; renderTools(); };
    return b;
  });
  const sizeBtns = SIZES.map((sz) => {
    const b = el('button', { type: 'button', className: 'bt size', title: sz.label, ariaLabel: sz.label }, el('span', { className: 'dot' }));
    b.firstChild.style.setProperty('--d', `${Math.max(4, Math.min(18, sz.v * 0.75))}px`);
    b.onclick = () => { size = sz.v; if (tool === 'eraser') tool = 'pen'; renderTools(); };
    return b;
  });
  const eraserBtn = el('button', { type: 'button', className: 'bt', title: 'Eraser' }, 'Eraser');
  eraserBtn.onclick = () => { tool = tool === 'eraser' ? 'pen' : 'eraser'; renderTools(); };
  const undoBtn = el('button', { type: 'button', className: 'bt', title: 'Undo your last line' }, 'Undo');
  undoBtn.onclick = () => doUndo();
  const clearBtn = el('button', { type: 'button', className: 'bt', title: 'Clear the board' }, 'Clear');
  clearBtn.onclick = () => doClear();
  const fitBtn = el('button', { type: 'button', className: 'bt', title: 'Show the whole board' }, 'Fit');
  fitBtn.onclick = () => { fit(); };
  tools.replaceChildren(
    el('div', { className: 'bgroup colors' }, ...swatches),
    el('div', { className: 'bgroup' }, ...sizeBtns, eraserBtn),
    el('div', { className: 'bgroup' }, undoBtn, clearBtn, fitBtn),
  );

  function renderTools() {
    swatches.forEach((b, i) => b.classList.toggle('on', tool === 'pen' && COLORS[i] === color));
    sizeBtns.forEach((b, i) => b.classList.toggle('on', tool === 'pen' && SIZES[i].v === size));
    eraserBtn.classList.toggle('on', tool === 'eraser');
    undoBtn.disabled = !undo.length;
    stage.style.cursor = tool === 'eraser' ? 'cell' : 'crosshair';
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
    strokes.clear(); paths.clear(); drafts.clear(); undo.length = 0; mine = null;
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
    if (!paths.has(s.id)) paths.set(s.id, toPath(s.points));
  }

  function takeDraft(d) {
    let cur = drafts.get(d.id);
    if (!cur || d.reset) cur = { stroke: { id: d.id, tool: d.tool, color: d.color, size: d.size, author: d.author, points: [] } };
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

  // ── Drawing ────────────────────────────────────────────────
  function toPath(pts) {
    const p = new Path2D();
    if (!pts || pts.length < 2) return p;
    p.moveTo(pts[0], pts[1]);
    if (pts.length === 2) { p.lineTo(pts[0] + 0.01, pts[1]); return p; }
    for (let i = 2; i < pts.length - 2; i += 2) {
      const mx = (pts[i] + pts[i + 2]) / 2, my = (pts[i + 1] + pts[i + 3]) / 2;
      p.quadraticCurveTo(pts[i], pts[i + 1], mx, my);
    }
    p.lineTo(pts[pts.length - 2], pts[pts.length - 1]);
    return p;
  }

  function strokeStyle(s) {
    ctx.strokeStyle = s.tool === 'eraser' ? PAPER : s.color;
    ctx.lineWidth = s.size;
  }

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
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    const visible = [...strokes.values()].filter((s) => !s.hidden_at).sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity));
    for (const s of visible) { strokeStyle(s); ctx.stroke(paths.get(s.id) || toPath(s.points)); }
    for (const d of drafts.values()) { strokeStyle(d.stroke); ctx.stroke(toPath(d.stroke.points)); }
    if (mine) { strokeStyle(mine); ctx.stroke(toPath(mine.points)); }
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

  function startLine(e) {
    const [x, y] = toWorld(e.clientX, e.clientY);
    mine = {
      id: randomId(), board_id: boardId, tool, color, size: tool === 'eraser' ? ERASER_SIZE : size,
      author: identity.displayName, editor_id: identity.clientId, points: [r1(x), r1(y)],
    };
    sentUpTo = 0; lastSend = 0;
    sendDraft(true);
    dirty = true;
  }

  const r1 = (v) => Math.round(v * 10) / 10;

  function extendLine(e) {
    if (!mine) return;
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
      conn.sendDraft({ id: mine.id, reset, tool: mine.tool, color: mine.color, size: mine.size, author: mine.author, pts });
    } catch { /* live preview is best-effort */ }
  }

  function finishLine() {
    if (!mine) return;
    const s = mine; mine = null;
    if (s.points.length === 2) s.points.push(s.points[0] + 0.1, s.points[1]);   // a dot
    sendDraft(false);
    putStroke({ ...s });                         // show it right away; the saved copy replaces it
    undo.push({ type: 'stroke', id: s.id });
    renderTools();
    dirty = true;
    save(s, 0);
  }

  async function save(s, attempt) {
    try {
      const { id, board_id, tool: t, color: c, size: z, points, author, editor_id } = s;
      putStroke(await store.addStroke({ id, board_id, tool: t, color: c, size: z, points, author, editor_id }));
      try { conn?.sendEnd({ id: s.id }); } catch { /* ignore */ }
      dirty = true;
    } catch (err) {
      if (attempt < 3) setTimeout(() => save(s, attempt + 1), 1500 * (attempt + 1));
      else showBanner('A line couldn’t be saved. Check your connection.');
    }
  }

  function cancelLine() {
    if (!mine) return;
    try { conn?.sendEnd({ id: mine.id }); } catch { /* ignore */ }
    mine = null; dirty = true;
  }

  async function doUndo() {
    const last = undo.pop();
    renderTools();
    if (!last) return;
    try {
      if (last.type === 'stroke') {
        const s = strokes.get(last.id);
        if (s) { strokes.set(s.id, { ...s, hidden_at: new Date().toISOString() }); dirty = true; }
        await store.hideStroke(last.id);
      } else {
        await store.unclearBoard(boardId, last.batch);
        showBanner('Board brought back.', 2500);
      }
    } catch { showBanner('Couldn’t undo. Try again.'); }
  }

  async function doClear() {
    const ok = await confirmDialog('Clear the whole board?', 'It clears for both of you. Tap Undo right after if you change your mind.', 'Clear');
    if (!ok) return;
    const batch = randomId();
    for (const s of strokes.values()) if (!s.hidden_at) strokes.set(s.id, { ...s, hidden_at: 'now', hidden_batch: batch });
    dirty = true;
    try {
      await store.clearBoard(boardId, batch);
      undo.push({ type: 'clear', batch });
      renderTools();
    } catch { showBanner('Couldn’t clear the board.'); }
  }

  function savePicture(b) {
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const x = c.getContext('2d');
    x.fillStyle = PAPER; x.fillRect(0, 0, W, H);
    x.lineCap = 'round'; x.lineJoin = 'round';
    const visible = [...strokes.values()].filter((s) => !s.hidden_at).sort((a, z) => (a.seq ?? Infinity) - (z.seq ?? Infinity));
    for (const s of visible) {
      x.strokeStyle = s.tool === 'eraser' ? PAPER : s.color; x.lineWidth = s.size;
      x.stroke(paths.get(s.id) || toPath(s.points));
    }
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
    view.s = Math.min(Math.max(view.s, fitScale * 0.6), fitScale * 8);
    const bw = W * view.s, bh = H * view.s, m = 80;
    view.x = bw < r.width ? (r.width - bw) / 2 : Math.min(m, Math.max(r.width - bw - m, view.x));
    view.y = bh < r.height ? (r.height - bh) / 2 : Math.min(m, Math.max(r.height - bh - m, view.y));
  }

  function zoomAt(cx, cy, factor) {
    const r = stage.getBoundingClientRect();
    const px = cx - r.left, py = cy - r.top;
    const s = Math.min(Math.max(view.s * factor, fitScale * 0.6), fitScale * 8);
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
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    if (e.pointerType === 'mouse' && e.button !== 0) {
      panning = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
      return;
    }
    if (pointers.size === 2 && e.pointerType === 'touch') {
      cancelLine();
      const g = twoFinger();
      gesture = { ...g, view: { ...view } };
      return;
    }
    if (pointers.size === 1 && !gesture) startLine(e);
  });

  stage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    if (panning) {
      view.x = panning.vx + (e.clientX - panning.x); view.y = panning.vy + (e.clientY - panning.y);
      clampView(); dirty = true; return;
    }
    if (gesture && pointers.size >= 2) {
      const g = twoFinger(), r = stage.getBoundingClientRect();
      const s = Math.min(Math.max(gesture.view.s * (g.d / gesture.d), fitScale * 0.6), fitScale * 8);
      const wx = (gesture.cx - r.left - gesture.view.x) / gesture.view.s;
      const wy = (gesture.cy - r.top - gesture.view.y) / gesture.view.s;
      view = { s, x: g.cx - r.left - wx * s, y: g.cy - r.top - wy * s, set: true };
      clampView(); dirty = true; return;
    }
    extendLine(e);
  });

  const up = (e) => {
    pointers.delete(e.pointerId);
    if (panning) { panning = null; return; }
    if (gesture) { if (pointers.size === 0) gesture = null; return; }
    if (e.type === 'pointercancel') cancelLine(); else finishLine();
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
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); doUndo(); }
  });
  window.addEventListener('resize', () => { if (!root.hidden) resize(); });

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
      cancelLine();
      conn?.close(); conn = null;
      root.hidden = true;
      document.body.classList.remove('on-board');
    },
  };
}
