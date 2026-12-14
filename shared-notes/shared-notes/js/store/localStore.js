/**
 * Demo backend: saves in this browser's localStorage and syncs between tabs.
 * Used automatically when js/config.js has no Supabase details. Handy for
 * trying the app or working on the UI offline. No password in demo mode.
 */
import { safeStorage, randomId } from '../lib/utils.js';
import { NotFoundError, TRASH_DAYS } from './index.js';

const KEY = 'shared-notes.local-db';

export function createLocalStore() {
  const read = () => { try { return JSON.parse(safeStorage.get(KEY) || '{}'); } catch { return {}; } };
  const write = (db) => safeStorage.set(KEY, JSON.stringify(db));
  const channel = 'BroadcastChannel' in window ? new BroadcastChannel(KEY) : null;
  const broadcast = (msg) => channel?.postMessage(msg);
  const now = () => new Date().toISOString();
  const FKEY = `${KEY}.folders`;
  const readFolders = () => { try { return JSON.parse(safeStorage.get(FKEY) || '{}'); } catch { return {}; } };
  const writeFolders = (f) => safeStorage.set(FKEY, JSON.stringify(f));
  const VKEY = `${KEY}.versions`;
  const BKEY = `${KEY}.boards`, SKEY = `${KEY}.strokes`;
  const PKEY = `${KEY}.pins`, MKEY = `${KEY}.media`, GKEY = `${KEY}.settings`;
  const readJSON = (k) => { try { return JSON.parse(safeStorage.get(k) || '{}'); } catch { return {}; } };
  const writeJSON = (k, v) => safeStorage.set(k, JSON.stringify(v));
  const boardBus = 'BroadcastChannel' in window ? new BroadcastChannel(`${KEY}.board`) : null;
  const readVersions = () => { try { return JSON.parse(safeStorage.get(VKEY) || '{}'); } catch { return {}; } };

  // Mirrors notes_snapshot() in supabase/schema.sql.
  function snapshot(old, note) {
    if (!old.title && !old.body) return;
    const all = readVersions();
    const list = all[old.id] || [];
    const last = list[0] ? Date.parse(list[0].saved_at) : 0;
    if (Date.now() - last > 10 * 60e3 || note.editor_id !== old.editor_id || note.body.length < old.body.length / 2) {
      list.unshift({ id: randomId(), title: old.title, body: old.body, edited_by: old.updated_by, edited_at: old.updated_at, saved_at: now() });
      all[old.id] = list.slice(0, 100);
      safeStorage.set(VKEY, JSON.stringify(all));
    }
  }

  return {
    async ensureAccess() { return 'ok'; },
    async unlock() { return true; },

    async list() {
      return Object.values(read());
    },

    subscribe(onEvent, onStatus = () => {}) {
      const handler = (e) => onEvent(e.data);
      channel?.addEventListener('message', handler);
      setTimeout(() => onStatus('live'), 0);
      return () => channel?.removeEventListener('message', handler);
    },

    async create(fields) {
      const db = read();
      const t = now();
      const note = { title: '', body: '', pinned: false, ...fields, id: randomId(), created_at: t, updated_at: t, deleted_at: null, deleted_by: null };
      db[note.id] = note; write(db);
      broadcast({ type: 'upsert', note });
      return note;
    },

    // Mirrors the rules the database trigger enforces in supabase/schema.sql.
    async update(id, patch) {
      const db = read();
      const old = db[id];
      if (!old) throw new NotFoundError();
      const note = { ...old, ...patch };
      const textChanged = note.title !== old.title || note.body !== old.body;
      if (textChanged) { note.updated_at = now(); snapshot(old, note); }
      else Object.assign(note, { updated_at: old.updated_at, updated_by: old.updated_by, editor_id: old.editor_id });
      if (note.deleted_at && !old.deleted_at) note.deleted_at = now();
      else if (note.deleted_at) note.deleted_at = old.deleted_at;
      if (!note.deleted_at) { note.deleted_at = null; note.deleted_by = null; }
      db[id] = note; write(db);
      broadcast({ type: 'upsert', note });
      return note;
    },

    async listVersions(noteId) {
      return readVersions()[noteId] || [];
    },

    // ── Bulletin board (demo) ────────────────────────────────
    async listPins() { return Object.values(readJSON(PKEY)).filter((p) => !p.deleted_at).sort((a, b) => a.z - b.z); },
    async createPin(fields) {
      const t = now();
      const p = { title: '', body: '', color: 'yellow', event_date: null, image_path: null, x: 100, y: 100, rot: 0, z: 0,
        ...fields, id: randomId(), created_at: t, updated_at: t, deleted_at: null, deleted_by: null };
      const all = readJSON(PKEY); all[p.id] = p; writeJSON(PKEY, all);
      broadcast({ type: 'pin-upsert', pin: p });
      return p;
    },
    async updatePin(id, patch) {
      const all = readJSON(PKEY); if (!all[id]) throw new NotFoundError();
      const p = { ...all[id], ...patch };
      if (p.deleted_at && !all[id].deleted_at) p.deleted_at = now();
      all[id] = p; writeJSON(PKEY, all);
      broadcast({ type: 'pin-upsert', pin: p });
      return p;
    },
    async uploadMedia(blob) {
      return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
    },
    async mediaUrl(path) { return path; },

    // ── Calls (demo: between tabs of this browser) ────────────
    async getIceServers() { return { iceServers: [], relay: false }; },
    openCall({ me, onSignal, onPresence, onStatus = () => {} }) {
      const bus = 'BroadcastChannel' in window ? new BroadcastChannel(`${KEY}.call`) : null;
      const peers = new Map();
      const report = () => { const now = Date.now(); for (const [k, v] of peers) if (now - v.at > 5000) peers.delete(k); onPresence([...peers.values()]); };
      const hello = () => bus?.postMessage({ t: 'hello', id: me.id, name: me.name });
      bus?.addEventListener('message', ({ data }) => {
        if (data.t === 'hello' && data.id !== me.id) { const fresh = !peers.has(data.id); peers.set(data.id, { id: data.id, name: data.name, at: Date.now() }); if (fresh) hello(); report(); }
        else if (data.t === 'bye') { peers.delete(data.id); report(); }
        else if (data.t === 'sig') onSignal(data.payload);
      });
      const timer = setInterval(() => { hello(); report(); }, 2000);
      setTimeout(() => { onStatus('SUBSCRIBED'); hello(); }, 0);
      return {
        send: (payload) => bus?.postMessage({ t: 'sig', payload }),
        retrack: hello,
        close: () => { clearInterval(timer); bus?.postMessage({ t: 'bye', id: me.id }); bus?.close(); },
      };
    },

    async getSettings(keys) { const all = readJSON(GKEY); return keys.filter((k) => all[k]).map((k) => all[k]); },
    async setSetting(key, value, by) {
      const all = readJSON(GKEY); all[key] = { key, value, updated_by: by, updated_at: now() }; writeJSON(GKEY, all);
      broadcast({ type: 'setting-upsert', setting: all[key] });
      return all[key];
    },

    async listNoteMedia(noteId) {
      return Object.values(readJSON(MKEY)).filter((m) => m.note_id === noteId && !m.deleted_at).sort((a, b) => a.created_at.localeCompare(b.created_at));
    },
    async addNoteMedia(fields) {
      const m = { kind: 'voice', ...fields, id: randomId(), created_at: now(), deleted_at: null, deleted_by: null };
      const all = readJSON(MKEY); all[m.id] = m; writeJSON(MKEY, all);
      broadcast({ type: 'media-upsert', media: m });
      return m;
    },
    async removeNoteMedia(id, by) {
      const all = readJSON(MKEY); if (!all[id]) throw new NotFoundError();
      all[id] = { ...all[id], deleted_at: now(), deleted_by: by }; writeJSON(MKEY, all);
      broadcast({ type: 'media-upsert', media: all[id] });
      return all[id];
    },

    // ── Whiteboard (demo: this browser only, synced between tabs) ──
    async listBoards() { return Object.values(readJSON(BKEY)).filter((b) => !b.deleted_at); },
    async createBoard(name) {
      const b = { id: randomId(), name: name.trim(), created_at: now(), deleted_at: null };
      const all = readJSON(BKEY); all[b.id] = b; writeJSON(BKEY, all);
      broadcast({ type: 'board-upsert', board: b });
      return b;
    },
    async renameBoard(id, name) {
      const all = readJSON(BKEY); if (!all[id]) throw new NotFoundError();
      all[id] = { ...all[id], name: name.trim() }; writeJSON(BKEY, all);
      broadcast({ type: 'board-upsert', board: all[id] });
      return all[id];
    },
    async deleteBoard(id) {
      const all = readJSON(BKEY); if (!all[id]) throw new NotFoundError();
      all[id] = { ...all[id], deleted_at: now() }; writeJSON(BKEY, all);
      broadcast({ type: 'board-upsert', board: all[id] });
      return all[id];
    },
    async listStrokes(boardId) {
      return Object.values(readJSON(SKEY)).filter((s) => s.board_id === boardId && !s.hidden_at).sort((a, b) => a.seq - b.seq);
    },
    async addStroke(stroke) {
      const all = readJSON(SKEY);
      const s = { ...stroke, seq: Date.now() + Math.random(), created_at: now(), hidden_at: null, hidden_batch: null };
      all[s.id] = s; writeJSON(SKEY, all);
      boardBus?.postMessage({ type: 'stroke', stroke: s });
      return s;
    },
    async hideStroke(id) {
      const all = readJSON(SKEY); if (!all[id]) return;
      all[id] = { ...all[id], hidden_at: now() }; writeJSON(SKEY, all);
      boardBus?.postMessage({ type: 'stroke', stroke: all[id] });
    },
    async hideStrokes(ids) { for (const id of ids) await this.hideStroke(id); },
    async unhideStrokes(ids) {
      const all = readJSON(SKEY);
      for (const id of ids) if (all[id]) { all[id] = { ...all[id], hidden_at: null, hidden_batch: null }; boardBus?.postMessage({ type: 'stroke', stroke: all[id] }); }
      writeJSON(SKEY, all);
    },
    async clearBoard(boardId, batch) {
      const all = readJSON(SKEY);
      for (const s of Object.values(all)) {
        if (s.board_id === boardId && !s.hidden_at) {
          Object.assign(s, { hidden_at: now(), hidden_batch: batch });
          boardBus?.postMessage({ type: 'stroke', stroke: s });
        }
      }
      writeJSON(SKEY, all);
    },
    async unclearBoard(boardId, batch) {
      const all = readJSON(SKEY);
      for (const s of Object.values(all)) {
        if (s.board_id === boardId && s.hidden_batch === batch) {
          Object.assign(s, { hidden_at: null, hidden_batch: null });
          boardBus?.postMessage({ type: 'stroke', stroke: s });
        }
      }
      writeJSON(SKEY, all);
    },
    openBoard(boardId, { onStroke, onDraft, onDraftEnd, onStatus = () => {} }) {
      const handler = ({ data: m }) => {
        if (m.type === 'stroke' && m.stroke.board_id === boardId) onStroke(m.stroke);
        else if (m.board === boardId && m.type === 'draft') onDraft(m.payload);
        else if (m.board === boardId && m.type === 'end') onDraftEnd(m.payload);
      };
      boardBus?.addEventListener('message', handler);
      setTimeout(() => onStatus('live'), 0);
      return {
        sendDraft: (payload) => boardBus?.postMessage({ type: 'draft', board: boardId, payload }),
        sendEnd: (payload) => boardBus?.postMessage({ type: 'end', board: boardId, payload }),
        close: () => boardBus?.removeEventListener('message', handler),
      };
    },

    async cleanupTrash() {
      const db = read();
      const cutoff = Date.now() - TRASH_DAYS * 86400e3;
      for (const [id, n] of Object.entries(db)) {
        if (n.deleted_at && Date.parse(n.deleted_at) < cutoff) {
          delete db[id];
          broadcast({ type: 'delete', id });
        }
      }
      write(db);
    },

    async listFolders() {
      return Object.values(readFolders());
    },

    async createFolder(name) {
      const f = readFolders();
      const folder = { id: randomId(), name: name.trim(), created_at: now() };
      f[folder.id] = folder; writeFolders(f);
      broadcast({ type: 'folder-upsert', folder });
      return folder;
    },

    async renameFolder(id, name) {
      const f = readFolders();
      if (!f[id]) throw new NotFoundError();
      f[id] = { ...f[id], name: name.trim() }; writeFolders(f);
      broadcast({ type: 'folder-upsert', folder: f[id] });
      return f[id];
    },

    // Mirrors the database: deleting a folder un-files its notes.
    async deleteFolder(id) {
      const f = readFolders();
      delete f[id]; writeFolders(f);
      const db = read();
      for (const n of Object.values(db)) {
        if (n.folder_id === id) { n.folder_id = null; broadcast({ type: 'upsert', note: n }); }
      }
      write(db);
      broadcast({ type: 'folder-delete', id });
    },
  };
}
