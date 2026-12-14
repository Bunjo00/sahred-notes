/**
 * Bulletin board: a corkboard you both pin things to.
 *   📝 Note   – a sticky note
 *   📷 Photo  – a picture with a caption
 *   📅 Plan   – something to do, with a date and a countdown
 *   ✨ Moment – a memory: date, words and (optionally) a photo
 *   🎙️ Voice  – a recorded message (any other pin can carry one too)
 * Drag pins to move them (the other person sees it). Tap a pin to open it.
 * One finger on the cork moves around, two fingers (or Ctrl + scroll) zoom.
 */
import { $, el } from '../lib/utils.js';
import { identity } from '../lib/identity.js';
import { showBanner } from './status.js';
import { choose, confirmDialog } from './dialog.js';
import { recordVoice, voicePlayer, canRecord } from './voice.js';

const W = 1400, H = 1800;
const CARD_W = 250;
export const PIN_KINDS = {
  note:   { label: 'Note',   icon: '📝', hint: 'A sticky note' },
  photo:  { label: 'Photo or GIF', icon: '📷', hint: 'A picture or animated GIF with a caption' },
  plan:   { label: 'Plan',   icon: '📅', hint: 'Something to do, with a date' },
  moment: { label: 'Moment', icon: '✨', hint: 'A memory to keep, with a date' },
  voice:  { label: 'Voice memo', icon: '🎙️', hint: 'Record a message' },
};
const COLORS = ['yellow', 'pink', 'blue', 'green', 'white'];

const dateOnly = (v) => (v ? new Date(`${v}T12:00:00`) : null);
const fmtDate = (v, opts = { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) =>
  dateOnly(v)?.toLocaleDateString(undefined, opts) || '';
function countdown(v) {
  const d = dateOnly(v); if (!d) return '';
  const today = new Date(); today.setHours(12, 0, 0, 0);
  const days = Math.round((d - today) / 86400000);
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  return days > 0 ? `in ${days} days` : `${-days} days ago`;
}

const GIF_MAX_MB = 15;

/**
 * Get a picture ready to upload.
 *  • GIFs and WebPs are kept exactly as they are, so they stay animated (up to 15 MB).
 *  • Other photos are shrunk to max 1600px JPEG so they load fast.
 */
async function shrinkImage(file) {
  if (file.type === 'image/gif' || file.type === 'image/webp') {
    if (file.size > GIF_MAX_MB * 1024 * 1024) throw new Error(`That GIF is over ${GIF_MAX_MB} MB. Try a shorter or smaller one.`);
    return file;
  }
  const img = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null);
  if (!img) throw new Error('That photo couldn’t be read. Try a JPEG, PNG or GIF.');
  const k = Math.min(1, 1600 / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.82));
}

export function createPinboard({ store, onClose }) {
  const root = $('pinboard'), stage = $('pinStage'), cork = $('cork');
  const pins = new Map();         // id → pin
  const cards = new Map();        // id → element
  let view = { s: 1, x: 0, y: 0 }, fitScale = 1;
  let drag = null;                // { id, el, sx, sy, px, py, moved }
  let pan = null;                 // { sx, sy, vx, vy }
  let gesture = null;
  const pointers = new Map();
  let loaded = false;

  $('pinClose').onclick = () => onClose();
  $('pinFit').onclick = () => (Math.abs(view.s - fitScale) < 1e-3 ? home() : fit());
  $('pinAdd').onclick = () => addPin();

  // ── Rendering ──────────────────────────────────────────────
  function applyView() {
    cork.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.s})`;
  }

  function cardFor(p) {
    let card = cards.get(p.id);
    if (!card) {
      card = el('div', { className: 'pin' });
      card.dataset.id = p.id;
      cards.set(p.id, card);
      cork.append(card);
    }
    const key = JSON.stringify([p.kind, p.title, p.body, p.color, p.event_date, p.image_path, p.audio_path]);
    if (card.dataset.key !== key) {
      card.dataset.key = key;
      card.className = `pin pin-${p.kind} c-${p.color || 'yellow'}`;
      const parts = [el('span', { className: 'tack' })];
      if ((p.kind === 'photo' || p.kind === 'moment') && p.image_path) {
        const img = el('img', { alt: p.title || 'Photo', draggable: false, decoding: 'async' });
        store.mediaUrl(p.image_path).then((u) => { img.src = u; }).catch(() => { img.alt = 'Photo couldn’t load'; });
        parts.push(el('div', { className: 'photo' }, img));
      } else if (p.kind === 'photo') {
        parts.push(el('div', { className: 'photo empty' }, 'No photo'));
      }
      if (p.kind === 'voice') parts.push(el('div', { className: 'mic' }, '🎙️'));
      if (p.kind === 'plan') parts.push(el('div', { className: 'kicker' }, 'PLAN'));
      if (p.title) parts.push(el('div', { className: 'pt' }, p.title));
      if ((p.kind === 'plan' || p.kind === 'moment') && p.event_date) {
        parts.push(el('div', { className: 'pd' },
          p.kind === 'plan' ? `${fmtDate(p.event_date, { weekday: 'short', month: 'short', day: 'numeric' })} · ${countdown(p.event_date)}` : fmtDate(p.event_date, { month: 'long', day: 'numeric', year: 'numeric' })));
      }
      if (p.body && p.kind !== 'photo') parts.push(el('div', { className: 'pb' }, p.body));
      if (p.audio_path) {
        const path = p.audio_path;
        parts.push(el('div', { className: 'pv' }, voicePlayer(() => store.mediaUrl(path), p.audio_secs, { compact: p.kind !== 'voice' })));
      }
      card.querySelector('.vp')?.stop?.();
      card.replaceChildren(...parts);
    }
    if (drag?.id !== p.id) {
      card.style.transform = `translate(${p.x}px, ${p.y}px) rotate(${p.rot || 0}deg)`;
      card.style.zIndex = String(p.z || 0);
    }
    return card;
  }

  function render() {
    for (const [id, card] of cards) if (!pins.has(id)) { card.remove(); cards.delete(id); }
    for (const p of pins.values()) cardFor(p);
    $('pinEmpty').hidden = pins.size > 0 || !loaded;
  }

  function upsert(p) {
    if (p.deleted_at) pins.delete(p.id); else pins.set(p.id, { ...(pins.get(p.id) || {}), ...p });
    if (!root.hidden) render();
  }

  // ── Adding & editing ───────────────────────────────────────
  const topZ = () => Math.max(0, ...[...pins.values()].map((p) => p.z || 0)) + 1;

  async function addPin() {
    const kind = await choose({
      title: 'Pin something',
      options: Object.entries(PIN_KINDS).map(([value, k]) => ({ value, label: `${k.icon}  ${k.label}`, hint: k.hint })),
    });
    if (!kind) return;
    const r = stage.getBoundingClientRect();
    const cx = (r.width / 2 - view.x) / view.s, cy = (r.height / 2 - view.y) / view.s;
    const spot = freeSpot(cx, cy);
    const draft = {
      kind, title: '', body: '', color: kind === 'note' ? 'yellow' : 'white', event_date: null, image_path: null,
      x: spot.x, y: spot.y, rot: Math.round((Math.random() * 6 - 3) * 10) / 10,
    };
    edit(draft, true);
  }

  /** The free place nearest to (cx, cy), so new pins don't cover old ones. */
  function freeSpot(cx, cy) {
    const boxes = [...pins.values()].map((p) => {
      const c = cards.get(p.id);
      return { x: p.x, y: p.y, w: CARD_W, h: c?.offsetHeight || 260 };
    });
    const clampX = (x) => Math.round(Math.min(W - CARD_W - 30, Math.max(30, x)));
    const clampY = (y) => Math.round(Math.min(H - 320, Math.max(30, y)));
    const free = (x, y) => boxes.every((b) => x + CARD_W + 20 < b.x || b.x + b.w + 20 < x || y + 280 < b.y || b.y + b.h + 20 < y);
    const sx = CARD_W + 30, sy = 300;
    for (let ring = 0; ring < 12; ring++) {
      for (let i = -ring; i <= ring; i++) {
        for (const [gx, gy] of [[i, -ring], [i, ring], [-ring, i], [ring, i]]) {
          const x = clampX(cx - CARD_W / 2 + gx * sx), y = clampY(cy - 140 + gy * sy);
          if (free(x, y)) return { x, y };
        }
      }
    }
    return { x: clampX(cx - CARD_W / 2 + Math.random() * 80 - 40), y: clampY(cy - 140 + Math.random() * 80 - 40) };
  }

  async function edit(p, isNew = false) {
    const modal = $('pinModal');
    const f = { title: $('pinTitle'), body: $('pinBody'), date: $('pinDate'), file: $('pinFile') };
    const k = PIN_KINDS[p.kind];
    $('pinModalTitle').textContent = `${k.icon} ${isNew ? `New ${k.label.toLowerCase()}` : k.label}`;
    f.title.value = p.title || '';
    f.title.placeholder = { note: 'Title (optional)', photo: 'Caption', plan: 'What’s the plan?', moment: 'What happened?', voice: 'Title (optional)' }[p.kind];
    f.body.value = p.body || '';
    f.body.placeholder = { note: 'Write something…', plan: 'Details, ideas, things to bring…', moment: 'Tell the story…', voice: 'Add a few words (optional)' }[p.kind] || '';
    $('pinBodyRow').hidden = p.kind === 'photo';
    $('pinDateRow').hidden = !(p.kind === 'plan' || p.kind === 'moment');
    f.date.value = p.event_date || (isNew && p.kind === 'moment' ? new Date().toLocaleDateString('en-CA') : '');
    $('pinPhotoRow').hidden = !(p.kind === 'photo' || p.kind === 'moment');
    $('pinColorRow').hidden = p.kind !== 'note';
    // Voice memo (every kind can have one; "Voice memo" pins are mostly that)
    let newAudio = null, dropAudio = false;
    const vRow = $('pinVoiceRow'), vPlayer = $('pinVoicePlayer'), vBtn = $('pinVoiceBtn'), vDel = $('pinVoiceDel');
    vRow.hidden = !canRecord() && !p.audio_path;
    const showVoice = () => {
      const has = newAudio || (p.audio_path && !dropAudio);
      vPlayer.replaceChildren(newAudio ? voicePlayer(async () => URL.createObjectURL(newAudio.blob), newAudio.secs)
        : has ? voicePlayer(() => store.mediaUrl(p.audio_path), p.audio_secs) : '');
      vBtn.textContent = has ? '🎙️ Record again' : '🎙️ Record';
      vBtn.hidden = !canRecord();
      vDel.hidden = !has;
    };
    showVoice();
    vBtn.onclick = async () => {
      vPlayer.querySelector('.vp')?.stop?.();
      const r = await recordVoice({ title: p.title || 'Voice memo' });
      if (r) { newAudio = r; dropAudio = false; showVoice(); }
    };
    vDel.onclick = () => { vPlayer.querySelector('.vp')?.stop?.(); newAudio = null; dropAudio = true; showVoice(); };
    $('pinRemove').hidden = isNew;
    $('pinMeta').textContent = isNew ? '' : `Added by ${p.created_by || 'someone'}${p.updated_by && p.updated_by !== p.created_by ? ` · edited by ${p.updated_by}` : ''}`;

    let color = p.color || 'yellow';
    const colorBtns = COLORS.map((c) => {
      const b = el('button', { type: 'button', className: `pc c-${c}`, title: c, ariaLabel: c });
      b.onclick = () => { color = c; colorBtns.forEach((x) => x.classList.toggle('on', x === b)); };
      b.classList.toggle('on', c === color);
      return b;
    });
    $('pinColors').replaceChildren(...colorBtns);

    let newImage = null;   // Blob waiting to upload
    const preview = $('pinPreview');
    const showPreview = (src) => { preview.replaceChildren(src ? el('img', { src, alt: '' }) : el('span', {}, 'No photo yet')); };
    showPreview(null);
    if (p.image_path) store.mediaUrl(p.image_path).then(showPreview).catch(() => {});
    $('pinPhotoBtn').textContent = p.image_path ? 'Change photo or GIF' : 'Add photo or GIF';
    f.file.value = '';
    f.file.onchange = async () => {
      const file = f.file.files?.[0]; if (!file) return;
      try {
        newImage = await shrinkImage(file);
        showPreview(URL.createObjectURL(newImage));
        $('pinPhotoBtn').textContent = 'Change photo or GIF';
      } catch (err) { showBanner(err.message); }
    };
    $('pinPhotoBtn').onclick = () => f.file.click();

    modal.classList.add('show');
    setTimeout(() => (p.kind === 'photo' && isNew ? $('pinPhotoBtn') : f.title).focus(), 30);
    if (isNew && p.kind === 'voice' && canRecord()) setTimeout(() => vBtn.click(), 60);   // start with the recorder

    const result = await new Promise((resolve) => {
      const done = (v) => { vPlayer.querySelector('.vp')?.stop?.(); modal.classList.remove('show'); document.onkeydown = null; resolve(v); };
      $('pinSave').onclick = () => done('save');
      $('pinCancel').onclick = () => done(null);
      $('pinRemove').onclick = () => done('remove');
      modal.onclick = (e) => { if (e.target === modal) done(null); };
      document.onkeydown = (e) => { if (e.key === 'Escape') done(null); };
    });

    if (result === 'remove') {
      const ok = await confirmDialog('Remove this pin?', 'It comes off the board for both of you.', 'Remove');
      if (!ok) return;
      try { upsert(await store.updatePin(p.id, { deleted_at: new Date().toISOString(), deleted_by: identity.displayName })); }
      catch { showBanner('Couldn’t remove the pin. Try again.'); }
      return;
    }
    if (result !== 'save') return;

    const fields = {
      title: f.title.value.trim().slice(0, 120),
      body: f.body.value.slice(0, 4000),
      color: p.kind === 'note' ? color : 'white',
      event_date: (p.kind === 'plan' || p.kind === 'moment') && f.date.value ? f.date.value : null,
      updated_by: identity.displayName, editor_id: identity.clientId,
    };
    if (dropAudio) { fields.audio_path = null; fields.audio_secs = null; }
    const empty = !fields.title && !fields.body.trim() && !newImage && !p.image_path && !newAudio && !(p.audio_path && !dropAudio);
    if (isNew && empty) return;

    try {
      if (newImage) {
        showBanner('Uploading photo…', 0);
        fields.image_path = await store.uploadMedia(newImage, 'photos');
      }
      if (newAudio) {
        showBanner('Uploading voice memo…', 0);
        fields.audio_path = await store.uploadMedia(newAudio.blob, 'voice');
        fields.audio_secs = newAudio.secs;
      }
      if (isNew) upsert(await store.createPin({ ...p, ...fields, z: topZ(), created_by: identity.displayName }));
      else upsert(await store.updatePin(p.id, fields));
      if (newImage || newAudio) showBanner('Pinned.', 2000);
    } catch (err) {
      showBanner(`Couldn’t save the pin: ${err.message || 'try again'}`);
    }
  }

  // ── Moving around & dragging pins ──────────────────────────
  function resize() {
    const r = stage.getBoundingClientRect();
    const prevFit = fitScale;
    fitScale = Math.min(r.width / W, r.height / H) * 0.98;
    // Phones: start zoomed so pins are readable (fit width, not the whole board).
    if (!view.set || Math.abs(view.s - prevFit) < 1e-6 || Math.abs(view.s - startScale(prevFit, r)) < 1e-6) home();
    else clamp();
  }
  // Open at a size where pins are easy to read (~135px wide on phones, ~210px on computers).
  const startScale = (fs, r) => Math.max(fs, Math.min(1, (r.width < 700 ? 135 : 210) / CARD_W));
  function home() {
    const r = stage.getBoundingClientRect();
    const s = startScale(fitScale, r);
    let cx = W / 2, cy = H / 2;
    if (pins.size) {
      const ps = [...pins.values()];
      const minX = Math.min(...ps.map((p) => p.x)), maxX = Math.max(...ps.map((p) => p.x)) + CARD_W;
      const minY = Math.min(...ps.map((p) => p.y)), maxY = Math.max(...ps.map((p) => p.y)) + 260;
      cx = (minX + maxX) / 2;
      cy = Math.min((minY + maxY) / 2, minY + (r.height / s) / 2 - 40);   // start at the top of the pins
    }
    view = { s, x: r.width / 2 - cx * s, y: r.height / 2 - cy * s, set: true };
    clamp();
  }
  function fit() {
    const r = stage.getBoundingClientRect();
    view = { s: fitScale, x: (r.width - W * fitScale) / 2, y: (r.height - H * fitScale) / 2, set: true };
    applyView();
  }
  function clamp() {
    const r = stage.getBoundingClientRect();
    view.s = Math.min(Math.max(view.s, fitScale * 0.8), 2.5);
    const bw = W * view.s, bh = H * view.s, m = 60;
    view.x = bw < r.width ? (r.width - bw) / 2 : Math.min(m, Math.max(r.width - bw - m, view.x));
    view.y = bh < r.height ? (r.height - bh) / 2 : Math.min(m, Math.max(r.height - bh - m, view.y));
    applyView();
  }
  function zoomAt(cx, cy, factor) {
    const r = stage.getBoundingClientRect(), px = cx - r.left, py = cy - r.top;
    const s = Math.min(Math.max(view.s * factor, fitScale * 0.8), 2.5);
    view.x = px - ((px - view.x) * s) / view.s; view.y = py - ((py - view.y) * s) / view.s; view.s = s;
    clamp();
  }
  const two = () => { const [a, b] = [...pointers.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 }; };

  stage.addEventListener('pointerdown', (e) => {
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      if (drag) { cardFor(pins.get(drag.id)); drag = null; }
      pan = null;
      gesture = { ...two(), view: { ...view } };
      return;
    }
    const card = e.target.closest?.('.pin');
    if (card && pins.has(card.dataset.id) && e.button === 0) {
      const p = pins.get(card.dataset.id);
      drag = { id: p.id, el: card, sx: e.clientX, sy: e.clientY, px: p.x, py: p.y, moved: false };
    } else {
      pan = { sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y };
    }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (gesture && pointers.size >= 2) {
      const g = two(), r = stage.getBoundingClientRect();
      const s = Math.min(Math.max(gesture.view.s * (g.d / gesture.d), fitScale * 0.8), 2.5);
      const wx = (gesture.cx - r.left - gesture.view.x) / gesture.view.s, wy = (gesture.cy - r.top - gesture.view.y) / gesture.view.s;
      view = { s, x: g.cx - r.left - wx * s, y: g.cy - r.top - wy * s, set: true };
      clamp(); return;
    }
    if (drag) {
      const dx = (e.clientX - drag.sx) / view.s, dy = (e.clientY - drag.sy) / view.s;
      if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 6) return;
      if (!drag.moved) { drag.moved = true; drag.el.classList.add('lifted'); drag.el.style.zIndex = String(topZ() + 1000); }
      const p = pins.get(drag.id);
      drag.x = Math.round(Math.min(W - 60, Math.max(-60, drag.px + dx)));
      drag.y = Math.round(Math.min(H - 60, Math.max(-20, drag.py + dy)));
      drag.el.style.transform = `translate(${drag.x}px, ${drag.y}px) rotate(${p?.rot || 0}deg)`;
      return;
    }
    if (pan) { view.x = pan.vx + (e.clientX - pan.sx); view.y = pan.vy + (e.clientY - pan.sy); clamp(); }
  });
  const up = async (e) => {
    pointers.delete(e.pointerId);
    if (gesture) { if (!pointers.size) gesture = null; return; }
    pan = null;
    const d = drag; drag = null;
    if (!d) return;
    d.el.classList.remove('lifted');
    const p = pins.get(d.id);
    if (!p) return;
    if (!d.moved) { if (e.type === 'pointerup') edit(p); return; }
    const moved = { x: d.x, y: d.y, z: topZ() };
    pins.set(p.id, { ...p, ...moved });
    cardFor(pins.get(p.id));
    try { upsert(await store.updatePin(p.id, moved)); }
    catch { showBanner('Couldn’t move the pin. Try again.'); pins.set(p.id, p); cardFor(p); }
  };
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.01));
    else { view.x -= e.deltaX; view.y -= e.deltaY; clamp(); }
  }, { passive: false });
  for (const ev of ['gesturestart', 'gesturechange']) root.addEventListener(ev, (e) => e.preventDefault());
  window.addEventListener('resize', () => { if (!root.hidden) resize(); });

  async function load() {
    try {
      const list = await store.listPins();
      if (!Array.isArray(list)) return false;
      pins.clear();
      for (const p of list) pins.set(p.id, p);
      loaded = true;
      if (!root.hidden) render();
      return true;
    } catch { return false; }
  }

  return {
    load,
    upsert,
    all: () => [...pins.values()],
    get isOpen() { return !root.hidden; },
    async open() {
      root.hidden = false;
      document.body.classList.add('on-board');
      const first = !view.set;
      resize();
      render();
      await load();
      if (first) home();
    },
    close() {
      root.hidden = true;
      document.body.classList.remove('on-board');
      drag = null; pan = null; gesture = null; pointers.clear();
    },
  };
}
