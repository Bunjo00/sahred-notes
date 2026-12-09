/**
 * Voice calls, video calls and screen sharing (WebRTC).
 *
 * Safety:
 *  • The call is always encrypted (WebRTC's DTLS-SRTP; browsers don't allow it off).
 *  • Audio/video go straight between the two devices, or through Cloudflare's relay,
 *    which only forwards encrypted packets. Nothing is recorded or stored.
 *  • Ringing / set-up messages use a private channel only members can use.
 *  • Both screens show a 4-emoji security code made from the two devices' encryption
 *    keys. Same code on both = nobody is in the middle.
 *  • "Private mode" sends everything through the relay so neither side sees the
 *    other's IP address (needs the relay to be set up).
 */
import { $, el, randomId, safeStorage } from '../lib/utils.js';
import { identity } from '../lib/identity.js';
import { showBanner } from './status.js';

const RING_SECS = 45;
const PRIVATE_KEY = 'shared-notes.call-private';
const EMOJI = ['🐶','🐱','🦊','🐼','🐨','🦁','🐸','🐵','🦄','🐝','🐢','🐙','🦋','🌵','🌻','🍄',
  '🌙','⭐','🔥','🌈','❄️','🍕','🍩','🍓','🍉','🥑','🎈','🎸','🚀','⚽','🎲','💎'];

const hasScreenShare = () => !!navigator.mediaDevices?.getDisplayMedia;
const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** Short code both sides can compare: hash of both DTLS fingerprints. */
async function securityCode(pc) {
  const fp = (sdp) => (sdp?.match(/a=fingerprint:\S+ ([0-9A-F:]+)/i)?.[1] || '').toUpperCase();
  const pair = [fp(pc.localDescription?.sdp), fp(pc.remoteDescription?.sdp)].sort().join('|');
  if (pair.length < 10) return '';
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pair)));
  return [0, 1, 2, 3].map((i) => EMOJI[h[i] % EMOJI.length]).join(' ');
}

/** Ring tones made with WebAudio (no files to load). */
function tone(kind) {
  let ctx, timer, stopped = false;
  try { ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return { stop() {} }; }
  const beep = (freqs, ms, vol) => {
    const g = ctx.createGain(); g.gain.value = vol; g.connect(ctx.destination);
    const oscs = freqs.map((f) => { const o = ctx.createOscillator(); o.frequency.value = f; o.connect(g); o.start(); return o; });
    setTimeout(() => oscs.forEach((o) => o.stop()), ms);
  };
  const play = () => {
    if (stopped) return;
    if (kind === 'incoming') { beep([660, 880], 350, 0.12); setTimeout(() => beep([660, 880], 350, 0.12), 450); navigator.vibrate?.([300, 150, 300]); }
    else beep([440, 480], 1200, 0.05);
  };
  play();
  timer = setInterval(play, kind === 'incoming' ? 2200 : 3500);
  return { stop() { stopped = true; clearInterval(timer); navigator.vibrate?.(0); ctx.close().catch(() => {}); } };
}

export function createCalls({ store }) {
  const me = { id: identity.clientId, name: identity.displayName };
  const ui = {
    root: $('call'), remote: $('callRemote'), local: $('callLocal'), name: $('callName'), status: $('callStatus'),
    avatar: $('callAvatar'), code: $('callCode'), incoming: $('callIncoming'), controls: $('callControls'),
    mute: $('callMute'), cam: $('callCam'), flip: $('callFlip'), screen: $('callScreen'), end: $('callEnd'),
    accept: $('callAccept'), acceptVideo: $('callAcceptVideo'), decline: $('callDecline'),
  };
  let online = [];
  let call = null;          // the current call (see start / onRing)
  let signal = null;
  let ice = null;           // { iceServers, relay } cache
  let privateMode = safeStorage.get(PRIVATE_KEY) === '1';
  let onPresenceChange = () => {};

  // ── Members-only signalling channel ────────────────────────
  function connect() {
    signal?.close();
    signal = store.openCall({
      me,
      onSignal: (m) => handle(m).catch(() => {}),
      onPresence: (list) => {
        const seen = new Map();
        for (const p of list) if (p.id && p.id !== me.id) seen.set(p.id, p);
        online = [...seen.values()];
        onPresenceChange(online);
      },
    });
  }
  const send = (t, extra = {}) => { try { signal?.send({ t, callId: call?.id, from: me.id, fromName: me.name, ...extra }); } catch { /* offline */ } };

  async function iceConfig() {
    if (!ice) ice = await store.getIceServers();
    return ice;
  }

  // ── Starting / answering ───────────────────────────────────
  async function start(video) {
    if (call) return;
    if (!online.length) return showBanner('Nobody else has the app open right now.');
    const cfg = await iceConfig();
    if (privateMode && !cfg.relay) return showBanner('Private mode needs the call relay set up (see README). Turn it off to call directly.', 6000);
    call = { id: randomId(), role: 'caller', video, peer: null, state: 'ringing-out', pendingIce: [], cam: video, mic: true, screen: false };
    openUI();
    setName(online.map((p) => p.name).join(', '));
    setStatus('Calling…');
    try { await getMedia(video); } catch (err) { return fail(err); }
    call.ring = tone('outgoing');
    send('ring', { video });
    call.timeout = setTimeout(() => { if (call?.state === 'ringing-out') { send('cancel'); end('No answer'); } }, RING_SECS * 1000);
  }

  async function answer(video) {
    if (!call || call.state !== 'ringing-in') return;
    call.ring?.stop();
    call.state = 'connecting';
    call.cam = video;
    ui.incoming.hidden = true; ui.controls.hidden = false;
    setStatus('Connecting…');
    try { await getMedia(video); } catch (err) { send('decline', { to: call.peer }); return fail(err); }
    await makePeer();
    send('accept', { to: call.peer });
  }

  async function getMedia(video) {
    call.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: video ? { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } } : false,
    });
    call.facing = 'user';
    showLocal();
    renderControls();
  }

  function fail(err) {
    const msg = err?.name === 'NotAllowedError' ? 'Microphone/camera blocked. Allow them for this site in your browser settings.'
      : err?.name === 'NotFoundError' ? 'No microphone or camera found.' : 'Couldn’t start the call.';
    end(msg);
  }

  // ── Peer connection ────────────────────────────────────────
  async function makePeer() {
    const cfg = await iceConfig();
    if (privateMode && !cfg.relay) throw new Error('relay needed');
    const pc = new RTCPeerConnection({ iceServers: cfg.iceServers, iceTransportPolicy: privateMode ? 'relay' : 'all', bundlePolicy: 'max-bundle' });
    call.pc = pc;
    call.remoteStream = new MediaStream();
    ui.remote.srcObject = call.remoteStream;

    const a = call.stream.getAudioTracks()[0] || null;
    const v = call.stream.getVideoTracks()[0] || null;
    if (call.role === 'caller') {
      call.audioTx = pc.addTransceiver(a || 'audio', { direction: 'sendrecv', streams: [call.stream] });
      call.videoTx = pc.addTransceiver(v || 'video', { direction: 'sendrecv', streams: [call.stream] });
    }
    pc.ontrack = (e) => {
      if (!call.remoteStream.getTracks().includes(e.track)) call.remoteStream.addTrack(e.track);
      ui.remote.play?.().catch(() => {});
      renderRemote();
      e.track.onunmute = renderRemote; e.track.onmute = renderRemote;
    };
    pc.onicecandidate = (e) => { if (e.candidate) send('ice', { to: call.peer, cand: e.candidate.toJSON() }); };
    pc.onconnectionstatechange = () => onConnState(pc);
    return pc;
  }

  async function onConnState(pc) {
    if (!call || call.pc !== pc) return;
    const st = pc.connectionState;
    if (st === 'connected') {
      clearTimeout(call.lost);
      if (call.state !== 'active') {
        call.state = 'active'; call.started = Date.now();
        call.tick = setInterval(() => { if (call?.state === 'active') setStatus(fmt((Date.now() - call.started) / 1000)); }, 1000);
        wake();
      }
      setStatus(fmt((Date.now() - call.started) / 1000));
      const code = await securityCode(pc);
      const relayed = await usingRelay(pc);
      ui.code.textContent = code ? `🔒 Encrypted${relayed ? ' · via relay' : ''} · code ${code}` : '🔒 Encrypted';
      ui.code.title = 'If both of you see the same 4 emojis, nobody else is in the call.';
      sendMedia();
    } else if (st === 'disconnected') {
      setStatus('Reconnecting…');
      call.lost = setTimeout(() => { if (call?.pc === pc && pc.connectionState !== 'connected') restartIce(); }, 4000);
    } else if (st === 'failed') {
      if (!call.restarted) restartIce(); else end('Connection lost');
    }
  }

  async function usingRelay(pc) {
    try {
      const stats = await pc.getStats();
      let pair = null;
      stats.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId); });
      if (!pair) stats.forEach((r) => { if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r; });
      const local = pair && stats.get(pair.localCandidateId);
      return local?.candidateType === 'relay';
    } catch { return false; }
  }

  async function restartIce() {
    if (!call?.pc) return;
    call.restarted = true;
    setStatus('Reconnecting…');
    if (call.role === 'caller') {
      try { const offer = await call.pc.createOffer({ iceRestart: true }); await call.pc.setLocalDescription(offer); send('offer', { to: call.peer, sdp: call.pc.localDescription.toJSON() }); }
      catch { end('Connection lost'); }
    }
    call.lost = setTimeout(() => { if (call && call.pc?.connectionState !== 'connected') end('Connection lost'); }, 15000);
  }

  async function addIce(cand) {
    if (!call?.pc || !call.pc.remoteDescription) { call?.pendingIce.push(cand); return; }
    try { await call.pc.addIceCandidate(cand); } catch { /* stale candidate */ }
  }
  async function flushIce() { const q = call.pendingIce.splice(0); for (const c of q) await addIce(c); }

  // ── Incoming messages ──────────────────────────────────────
  async function handle(m) {
    if (!m || m.from === me.id) return;
    if (m.to && m.to !== me.id) {
      // Someone else (another of the callee's devices) answered or declined our ring.
      if (call?.id === m.callId && call.state === 'ringing-in' && (m.t === 'accept' || m.t === 'decline')) end(m.t === 'accept' ? 'Answered on another device' : '', true);
      return;
    }
    switch (m.t) {
      case 'ring':
        if (call) { if (call.id !== m.callId) send('busy', { to: m.from, callId: m.callId }); return; }
        call = { id: m.callId, role: 'callee', video: m.video, peer: m.from, state: 'ringing-in', pendingIce: [], mic: true, screen: false };
        openUI();
        setName(m.fromName || 'Someone');
        setStatus(m.video ? 'Incoming video call…' : 'Incoming call…');
        ui.incoming.hidden = false; ui.controls.hidden = true;
        ui.acceptVideo.hidden = false;
        call.ring = tone('incoming');
        call.timeout = setTimeout(() => { if (call?.state === 'ringing-in') end('Missed call', true); }, RING_SECS * 1000);
        if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
          try { new Notification(`${m.fromName || 'Someone'} is calling`, { body: 'Open the notes app to answer.', tag: 'call' }); } catch { /* ignore */ }
        }
        break;
      case 'cancel':
        if (call?.id === m.callId && call.state === 'ringing-in') end('Missed call', true);
        break;
      case 'accept':
        if (call?.id !== m.callId || call.state !== 'ringing-out') return;
        clearTimeout(call.timeout); call.ring?.stop();
        call.peer = m.from; call.state = 'connecting';
        setName(m.fromName || ui.name.textContent);
        setStatus('Connecting…');
        try {
          const pc = await makePeer();
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          send('offer', { to: call.peer, sdp: pc.localDescription.toJSON() });
        } catch { send('hangup', { to: call.peer }); end('Couldn’t connect'); }
        break;
      case 'decline':
        if (call?.id === m.callId && call.state === 'ringing-out') end(`${m.fromName || 'They'} can’t talk right now`);
        break;
      case 'busy':
        if (call?.id === m.callId && call.state === 'ringing-out' && !online.some((p) => p.id !== m.from)) end(`${m.fromName || 'They'} are on another call`);
        break;
      case 'offer':
        if (call?.id !== m.callId || !call.pc) return;
        await call.pc.setRemoteDescription(m.sdp);
        if (call.role === 'callee' && !call.audioTx) {
          const [at, vt] = call.pc.getTransceivers();
          call.audioTx = at; call.videoTx = vt;
          for (const t of [at, vt]) if (t) t.direction = 'sendrecv';
          await at?.sender.replaceTrack(call.stream.getAudioTracks()[0] || null);
          await vt?.sender.replaceTrack(call.stream.getVideoTracks()[0] || null);
          at?.sender.setStreams?.(call.stream); vt?.sender.setStreams?.(call.stream);
        }
        await flushIce();
        await call.pc.setLocalDescription(await call.pc.createAnswer());
        send('answer', { to: call.peer, sdp: call.pc.localDescription.toJSON() });
        break;
      case 'answer':
        if (call?.id !== m.callId || !call.pc) return;
        await call.pc.setRemoteDescription(m.sdp);
        await flushIce();
        break;
      case 'ice':
        if (call?.id === m.callId) await addIce(m.cand);
        break;
      case 'media':
        if (call?.id === m.callId) { call.remoteMedia = m; renderRemote(); }
        break;
      case 'hangup':
        if (call?.id === m.callId) end('Call ended', true);
        break;
      default:
    }
  }

  // ── In-call controls ───────────────────────────────────────
  const sendMedia = () => call?.peer && send('media', { to: call.peer, cam: !!call.cam, screen: !!call.screen, mic: !!call.mic });

  ui.mute.onclick = () => {
    if (!call?.stream) return;
    call.mic = !call.mic;
    for (const t of call.stream.getAudioTracks()) t.enabled = call.mic;
    renderControls(); sendMedia();
  };

  ui.cam.onclick = async () => {
    if (!call) return;
    if (call.cam) {
      const v = call.stream.getVideoTracks()[0];
      if (v) { v.stop(); call.stream.removeTrack(v); }
      call.cam = false;
      if (!call.screen) await call.videoTx?.sender.replaceTrack(null);
    } else {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: call.facing || 'user', width: { ideal: 1280 }, height: { ideal: 720 } } });
        const v = s.getVideoTracks()[0];
        call.stream.addTrack(v);
        call.cam = true;
        if (!call.screen) await call.videoTx?.sender.replaceTrack(v);
      } catch { showBanner('Couldn’t turn the camera on.'); }
    }
    showLocal(); renderControls(); sendMedia();
  };

  ui.flip.onclick = async () => {
    if (!call?.cam) return;
    const facing = call.facing === 'user' ? 'environment' : 'user';
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { exact: facing } } });
      const nv = s.getVideoTracks()[0], old = call.stream.getVideoTracks()[0];
      if (old) { old.stop(); call.stream.removeTrack(old); }
      call.stream.addTrack(nv); call.facing = facing;
      if (!call.screen) await call.videoTx?.sender.replaceTrack(nv);
      showLocal();
    } catch { showBanner('This device has only one camera.'); }
  };

  ui.screen.onclick = async () => {
    if (!call?.pc) return;
    if (call.screen) return stopScreen();
    try {
      const s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 30 } }, audio: false });
      const t = s.getVideoTracks()[0];
      t.contentHint = 'detail';
      call.screenTrack = t; call.screen = true;
      t.onended = () => stopScreen();
      await call.videoTx?.sender.replaceTrack(t);
      showLocal(); renderControls(); sendMedia();
    } catch { /* picker cancelled */ }
  };
  async function stopScreen() {
    if (!call?.screen) return;
    call.screenTrack?.stop(); call.screenTrack = null; call.screen = false;
    await call.videoTx?.sender.replaceTrack(call.cam ? call.stream.getVideoTracks()[0] || null : null);
    showLocal(); renderControls(); sendMedia();
  }

  ui.end.onclick = () => {
    if (!call) return;
    if (call.state === 'ringing-out') send('cancel'); else if (call.peer) send('hangup', { to: call.peer });
    end('Call ended');
  };
  ui.accept.onclick = () => answer(false);
  ui.acceptVideo.onclick = () => answer(true);
  ui.decline.onclick = () => { if (call?.state === 'ringing-in') { send('decline', { to: call.peer }); end('', true); } };

  window.addEventListener('pagehide', () => {
    if (!call) return;
    if (call.state === 'ringing-out') send('cancel'); else if (call.peer) send('hangup', { to: call.peer });
  });

  // ── Screen ─────────────────────────────────────────────────
  function openUI() {
    ui.root.hidden = false;
    document.body.classList.add('in-call');
    ui.incoming.hidden = true; ui.controls.hidden = false;
    ui.code.textContent = '';
    ui.avatar.textContent = '';
    ui.remote.srcObject = null;
    ui.local.srcObject = null;
    ui.root.classList.remove('has-remote-video', 'remote-screen', 'has-local-video');
    renderControls();
  }

  function setStatus(t) { ui.status.textContent = t; }
  function setName(n) { ui.name.textContent = n; ui.avatar.textContent = (n || '?').trim().charAt(0).toUpperCase(); }

  function showLocal() {
    const v = call?.screen ? call.screenTrack : call?.cam ? call.stream?.getVideoTracks()[0] : null;
    ui.local.srcObject = v ? new MediaStream([v]) : null;
    ui.local.classList.toggle('mirror', !!v && !call.screen && call.facing === 'user');
    ui.root.classList.toggle('has-local-video', !!v);
    if (v) ui.local.play?.().catch(() => {});
  }

  function renderRemote() {
    if (!call) return;
    const vt = call.remoteStream?.getVideoTracks()[0];
    const rm = call.remoteMedia || {};
    const showVideo = !!vt && !vt.muted && (rm.cam || rm.screen || rm.cam === undefined && !vt.muted);
    ui.root.classList.toggle('has-remote-video', showVideo);
    ui.root.classList.toggle('remote-screen', !!rm.screen);
    ui.root.classList.toggle('remote-muted', rm.mic === false);
  }

  function renderControls() {
    const c = call || {};
    ui.mute.classList.toggle('off', c.mic === false);
    ui.mute.ariaLabel = ui.mute.title = c.mic === false ? 'Unmute' : 'Mute';
    ui.cam.classList.toggle('off', !c.cam);
    ui.cam.ariaLabel = ui.cam.title = c.cam ? 'Turn camera off' : 'Turn camera on';
    ui.flip.hidden = !c.cam || !/Android|iPhone|iPad/i.test(navigator.userAgent);
    ui.screen.hidden = !hasScreenShare() || !c.pc;
    ui.screen.classList.toggle('on', !!c.screen);
    ui.screen.ariaLabel = ui.screen.title = c.screen ? 'Stop sharing your screen' : 'Share your screen';
  }

  let wakeLock = null;
  async function wake() { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not supported */ } }

  function end(message, quiet = false) {
    if (!call) return;
    const c = call; call = null;
    clearTimeout(c.timeout); clearTimeout(c.lost); clearInterval(c.tick);
    c.ring?.stop();
    try { c.pc?.close(); } catch { /* ignore */ }
    c.stream?.getTracks().forEach((t) => t.stop());
    c.screenTrack?.stop();
    wakeLock?.release?.().catch(() => {}); wakeLock = null;
    ui.remote.srcObject = null; ui.local.srcObject = null;
    ui.root.hidden = true;
    document.body.classList.remove('in-call');
    const secs = c.started ? (Date.now() - c.started) / 1000 : 0;
    if (message) showBanner(secs ? `${message} · ${fmt(secs)}` : message, quiet ? 4000 : 3000);
  }

  connect();

  return {
    start,
    get online() { return online; },
    get inCall() { return !!call; },
    onPresence(fn) { onPresenceChange = fn; fn(online); },
    get privateMode() { return privateMode; },
    setPrivateMode(on) { privateMode = on; safeStorage.set(PRIVATE_KEY, on ? '1' : ''); },
    async relayAvailable() { return (await iceConfig()).relay; },
    reconnect() { if (!call) connect(); },
    rename(name) { me.name = name; signal?.retrack?.(); },
  };
}
