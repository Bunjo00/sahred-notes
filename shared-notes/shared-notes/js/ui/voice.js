/**
 * Voice memos: a recorder (in-page dialog) and a small play button.
 *   recordVoice()            → Promise<{ blob, secs } | null>
 *   voicePlayer(getUrl, secs) → element with ▶ / ❚❚, progress and time
 */
import { $, el } from '../lib/utils.js';

export const MAX_SECS = 300;   // 5 minutes

const fmt = (s) => {
  s = Math.max(0, Math.round(s || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** The best recording format this browser supports (iPhone → mp4, others → webm/opus). */
function pickMime() {
  if (typeof MediaRecorder === 'undefined') return null;
  for (const t of ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']) {
    if (MediaRecorder.isTypeSupported?.(t)) return t;
  }
  return '';
}

export const canRecord = () => !!navigator.mediaDevices?.getUserMedia && pickMime() !== null;

/** Only one memo plays at a time. */
let playing = null;

export function voicePlayer(getUrl, secs, { compact = false } = {}) {
  const btn = el('button', { type: 'button', className: 'vp-btn', ariaLabel: 'Play voice memo' }, '▶');
  const bar = el('span', { className: 'vp-fill' });
  const time = el('span', { className: 'vp-time' }, fmt(secs));
  const wrap = el('span', { className: `vp${compact ? ' compact' : ''}` }, btn, el('span', { className: 'vp-bar' }, bar), time);
  let audio = null;

  const stopUI = () => { btn.textContent = '▶'; btn.ariaLabel = 'Play voice memo'; wrap.classList.remove('on'); };
  async function toggle(e) {
    e?.stopPropagation();
    if (audio && !audio.paused) { audio.pause(); return; }
    if (playing && playing !== audio) playing.pause();
    try {
      if (!audio) {
        btn.textContent = '…';
        audio = new Audio();
        audio.preload = 'auto';
        audio.src = await getUrl();
        audio.ontimeupdate = () => {
          const d = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : secs || 1;
          bar.style.width = `${Math.min(100, (audio.currentTime / d) * 100)}%`;
          time.textContent = fmt(audio.currentTime);
        };
        audio.onpause = stopUI;
        audio.onended = () => { stopUI(); bar.style.width = '0%'; time.textContent = fmt(secs); };
        audio.onerror = () => { stopUI(); time.textContent = 'can’t play'; };
      }
      playing = audio;
      await audio.play();
      btn.textContent = '❚❚'; btn.ariaLabel = 'Pause'; wrap.classList.add('on');
    } catch {
      stopUI(); time.textContent = 'can’t play';
    }
  }
  btn.addEventListener('click', toggle);
  // Don't let a tap on the player start dragging / open the card underneath.
  wrap.addEventListener('pointerdown', (e) => e.stopPropagation());
  wrap.stop = () => audio?.pause();
  return wrap;
}

/** Record a memo in a dialog. Resolves { blob, secs } or null if cancelled. */
export function recordVoice({ title = 'Voice memo' } = {}) {
  const modal = $('voiceModal'), recBtn = $('voiceRec'), timer = $('voiceTime');
  const status = $('voiceStatus'), level = $('voiceLevel'), previewBox = $('voicePreview');
  const save = $('voiceSave'), cancel = $('voiceCancel');
  $('voiceTitle').textContent = title;

  let stream = null, rec = null, chunks = [], started = 0, tick = null, raf = null, ctx = null;
  let result = null;

  const reset = () => {
    result = null; chunks = [];
    timer.textContent = `0:00 / ${fmt(MAX_SECS)}`;
    status.textContent = 'Tap the button to start recording';
    recBtn.className = 'rec-btn'; recBtn.ariaLabel = 'Start recording';
    previewBox.replaceChildren();
    level.style.transform = 'scaleX(0)';
    save.disabled = true;
  };

  function cleanup() {
    clearInterval(tick); cancelAnimationFrame(raf);
    try { if (rec && rec.state !== 'inactive') rec.stop(); } catch { /* ignore */ }
    stream?.getTracks().forEach((t) => t.stop()); stream = null;
    ctx?.close().catch(() => {}); ctx = null;
  }

  async function start() {
    reset();
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (err) {
      status.textContent = err?.name === 'NotAllowedError'
        ? 'Microphone blocked. Allow it for this site in your browser settings, then try again.'
        : 'No microphone found.';
      return;
    }
    const mime = pickMime();
    rec = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 64000 } : undefined);
    rec.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
    rec.onstop = () => {
      const secs = (Date.now() - started) / 1000;
      const blob = new Blob(chunks, { type: (rec.mimeType || mime || 'audio/webm').split(';')[0] });
      stream?.getTracks().forEach((t) => t.stop()); stream = null;
      ctx?.close().catch(() => {}); ctx = null;
      if (blob.size < 200) { status.textContent = 'That was too short. Try again.'; recBtn.className = 'rec-btn'; return; }
      result = { blob, secs: Math.min(MAX_SECS, Math.round(secs * 10) / 10) };
      const url = URL.createObjectURL(blob);
      previewBox.replaceChildren(voicePlayer(async () => url, result.secs));
      status.textContent = 'Listen back, then Save, or record again';
      recBtn.className = 'rec-btn again'; recBtn.ariaLabel = 'Record again';
      save.disabled = false;
    };
    rec.start(250);
    started = Date.now();
    recBtn.className = 'rec-btn on'; recBtn.ariaLabel = 'Stop recording';
    status.textContent = 'Recording… tap to stop';
    tick = setInterval(() => {
      const s = (Date.now() - started) / 1000;
      timer.textContent = `${fmt(s)} / ${fmt(MAX_SECS)}`;
      if (s >= MAX_SECS) stop();
    }, 200);
    // Live level meter
    try {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      const an = ctx.createAnalyser(); an.fftSize = 512;
      ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Uint8Array(an.fftSize);
      const draw = () => {
        an.getByteTimeDomainData(buf);
        let peak = 0; for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
        level.style.transform = `scaleX(${Math.min(1, peak / 70)})`;
        raf = requestAnimationFrame(draw);
      };
      draw();
    } catch { /* meter is optional */ }
  }

  function stop() {
    clearInterval(tick); cancelAnimationFrame(raf);
    level.style.transform = 'scaleX(0)';
    try { rec?.stop(); } catch { /* ignore */ }
  }

  const prevKey = document.onkeydown;
  reset();
  if (!canRecord()) status.textContent = 'This browser can’t record audio. Try Safari or Chrome.';
  modal.classList.add('show');

  return new Promise((resolve) => {
    const done = (v) => {
      cleanup();
      previewBox.querySelector('.vp')?.stop?.();
      modal.classList.remove('show');
      recBtn.onclick = save.onclick = cancel.onclick = modal.onclick = null;
      document.onkeydown = prevKey;
      resolve(v);
    };
    recBtn.onclick = () => (recBtn.classList.contains('on') ? stop() : start());
    save.onclick = () => result && done(result);
    cancel.onclick = () => done(null);
    modal.onclick = (e) => { if (e.target === modal) done(null); };
    document.onkeydown = (e) => { if (e.key === 'Escape') done(null); };
  });
}

export { fmt as formatSecs };
