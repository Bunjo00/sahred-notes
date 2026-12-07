/**
 * Custom backgrounds behind the notes app.
 *  • Shared       – both of you see it ('bg:shared')
 *  • This device  – just this phone/computer; wins over the shared one ('bg:device:<id>')
 * A background can be a picture, an animated GIF/WebP, or a short silent looping video.
 * value = { path, type: 'image' | 'video', dim: 0–80 }   (null = none)
 */
import { $, el, debounce } from '../lib/utils.js';
import { identity } from '../lib/identity.js';
import { showBanner } from './status.js';

const MAX_MB = 20;
const VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'];

/** Big still photos are resized (max 2560px); GIFs, WebPs and videos are kept as they are so they stay animated. */
async function prepare(file) {
  if (file.size > MAX_MB * 1024 * 1024) throw new Error(`That file is over ${MAX_MB} MB. Try a smaller or shorter one.`);
  if (VIDEO_TYPES.includes(file.type)) return { blob: file, type: 'video' };
  if (!file.type.startsWith('image/')) throw new Error('Pick a picture, a GIF or a video (MP4/WebM).');
  if (file.type === 'image/gif' || file.type === 'image/webp') return { blob: file, type: 'image' };
  const img = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null);
  if (!img) throw new Error('That picture couldn’t be read. Try a JPEG or PNG.');
  const k = Math.min(1, 2560 / Math.max(img.width, img.height));
  if (k === 1 && file.size < 3 * 1024 * 1024) return { blob: file, type: 'image' };
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return { blob: await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.86)), type: 'image' };
}

export function createBackground({ store }) {
  const layer = $('bgLayer');
  const deviceKey = `bg:device:${identity.clientId}`;
  const values = { 'bg:shared': null, [deviceKey]: null };
  let enabled = false;
  let shownPath = null;
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

  const active = () => values[deviceKey]?.path ? values[deviceKey] : values['bg:shared']?.path ? values['bg:shared'] : null;

  async function apply() {
    const v = active();
    document.body.classList.toggle('has-bg', !!v);
    layer.style.setProperty('--bg-dim', String((v?.dim ?? 25) / 100));
    if (!v) { layer.replaceChildren(); shownPath = null; return; }
    if (v.path === shownPath) return;
    shownPath = v.path;
    let url;
    try { url = await store.mediaUrl(v.path); } catch { return; }
    if (shownPath !== v.path) return;
    let media;
    if (v.type === 'video') {
      media = el('video', { muted: true, loop: true, playsInline: true, autoplay: !reduceMotion.matches, preload: 'auto' });
      media.setAttribute('muted', ''); media.setAttribute('playsinline', '');
      media.src = url;
      if (!reduceMotion.matches) media.play?.().catch(() => {});
    } else {
      media = el('img', { alt: '', decoding: 'async' });
      media.src = url;
    }
    media.className = 'bg-media';
    layer.replaceChildren(media, el('div', { className: 'bg-dim' }));
  }

  // Pause a video background while the app is in the background (saves battery).
  document.addEventListener('visibilitychange', () => {
    const v = layer.querySelector('video');
    if (!v) return;
    if (document.hidden || reduceMotion.matches) v.pause(); else v.play().catch(() => {});
  });

  async function load() {
    if (!store.getSettings) return false;
    try {
      const list = await store.getSettings(['bg:shared', deviceKey]);
      if (!Array.isArray(list)) return false;
      enabled = true;
      for (const s of list) values[s.key] = s.value;
      apply();
      return true;
    } catch { return false; }
  }

  function upsert(s) {
    if (!(s.key in values)) return;
    values[s.key] = s.value;
    apply();
    if ($('bgModal').classList.contains('show')) renderPanel();
  }

  // ── Panel ──────────────────────────────────────────────────
  let scope = 'bg:shared';
  const dim = $('bgDim');
  const saveDim = debounce(async () => {
    const v = values[scope];
    if (!v?.path) return;
    try { upsert(await store.setSetting(scope, { ...v, dim: Number(dim.value) }, identity.displayName)); }
    catch { showBanner('Couldn’t save the dimming. Try again.'); }
  }, 400);

  function renderPanel() {
    for (const b of document.querySelectorAll('#bgScope button')) b.classList.toggle('on', b.dataset.scope === scope);
    const v = values[scope];
    const prev = $('bgPreview');
    prev.querySelector('video')?.pause();
    if (v?.path) {
      const m = v.type === 'video'
        ? el('video', { muted: true, loop: true, playsInline: true, autoplay: true })
        : el('img', { alt: '' });
      if (v.type === 'video') { m.setAttribute('muted', ''); m.setAttribute('playsinline', ''); }
      store.mediaUrl(v.path).then((u) => { m.src = u; m.play?.().catch(() => {}); }).catch(() => {});
      prev.replaceChildren(m);
    } else {
      prev.replaceChildren(el('span', {}, scope === 'bg:shared' ? 'No shared background yet' : 'Using the shared background'));
    }
    $('bgRemove').hidden = !v?.path;
    $('bgDimRow').hidden = !v?.path;
    dim.value = String(v?.dim ?? 25);
    $('bgDimValue').textContent = `${dim.value}%`;
    $('bgHint').textContent = scope === 'bg:shared'
      ? 'Both of you see this one (unless a device has its own).'
      : 'Only this device sees this one. It replaces the shared background here.';
    const other = scope === 'bg:shared' ? values[deviceKey] : null;
    $('bgNote').textContent = other?.path ? 'This device has its own background, so you won’t see the shared one here until you remove it.' : '';
  }

  async function upload(file) {
    let prepared;
    try { prepared = await prepare(file); } catch (err) { return showBanner(err.message); }
    try {
      showBanner(prepared.type === 'video' ? 'Uploading video…' : 'Uploading picture…', 0);
      const path = await store.uploadMedia(prepared.blob, 'backgrounds');
      upsert(await store.setSetting(scope, { path, type: prepared.type, dim: values[scope]?.dim ?? 25 }, identity.displayName));
      showBanner(scope === 'bg:shared' ? 'Shared background set.' : 'Background set for this device.', 2500);
      renderPanel();
    } catch (err) { showBanner(`Couldn’t set the background: ${err.message || 'try again'}`); }
  }

  for (const b of document.querySelectorAll('#bgScope button')) b.onclick = () => { scope = b.dataset.scope; renderPanel(); };
  dim.oninput = () => {
    $('bgDimValue').textContent = `${dim.value}%`;
    if (values[scope]) { values[scope] = { ...values[scope], dim: Number(dim.value) }; apply(); }
    saveDim();
  };
  $('bgUpload').onclick = () => $('bgFile').click();
  $('bgFile').onchange = () => { const f = $('bgFile').files?.[0]; $('bgFile').value = ''; if (f) upload(f); };
  $('bgRemove').onclick = async () => {
    try { upsert(await store.setSetting(scope, null, identity.displayName)); renderPanel(); }
    catch { showBanner('Couldn’t remove the background. Try again.'); }
  };

  function open() {
    if (!enabled) return;
    scope = values[deviceKey]?.path ? deviceKey : 'bg:shared';
    renderPanel();
    const modal = $('bgModal');
    modal.classList.add('show');
    const close = () => {
      modal.classList.remove('show');
      $('bgPreview').querySelector('video')?.pause();
      saveDim.pending?.() && saveDim();
      modal.onclick = document.onkeydown = $('bgDone').onclick = null;
    };
    $('bgDone').onclick = close;
    modal.onclick = (e) => { if (e.target === modal) close(); };
    document.onkeydown = (e) => { if (e.key === 'Escape') close(); };
  }

  // The panel keys use the device id
  document.querySelector('#bgScope [data-scope="device"]').dataset.scope = deviceKey;

  return { load, upsert, open, get enabled() { return enabled; } };
}
