/**
 * Supabase backend: Postgres table + realtime change feed.
 * Access: each device signs in anonymously, then enters the group password
 * once (checked inside the database by join_group). Only members can see notes.
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { NotFoundError } from './index.js';

export function createSupabaseStore({ supabaseUrl, supabaseKey, table = 'notes' }) {
  const sb = createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: 'shared-notes.auth' },
  });

  const mediaUrls = new Map();   // file path → { url, until }

  const check = ({ data, error }) => {
    if (error) {
      // PGRST116 = .single() matched zero rows → gone, or no longer allowed
      if (error.code === 'PGRST116') throw new NotFoundError();
      throw new Error(error.message || 'Database error');
    }
    return data;
  };

  return {
    async ensureAccess() {
      const { data: { session } } = await sb.auth.getSession();
      if (!session) {
        const { error } = await sb.auth.signInAnonymously();
        if (error) {
          throw new Error(/anonymous/i.test(error.message)
            ? 'Anonymous sign-ins are turned off in Supabase. Turn them on (README, step 1).'
            : error.message);
        }
      }
      const isMember = check(await sb.rpc('is_member'));
      return isMember ? 'ok' : 'needs-password';
    },

    async unlock(password) {
      return check(await sb.rpc('join_group', { p_password: password })) === true;
    },

    async list() {
      return check(await sb.from(table).select('*').order('updated_at', { ascending: false }).limit(1000));
    },

    subscribe(onEvent, onStatus = () => {}) {
      onStatus('connecting');
      const channel = sb
        .channel(`${table}-live`)
        .on('postgres_changes', { event: '*', schema: 'public', table }, (p) => {
          if (p.eventType === 'DELETE') onEvent({ type: 'delete', id: p.old?.id });
          else onEvent({ type: 'upsert', note: p.new });
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'folders' }, (p) => {
          if (p.eventType === 'DELETE') onEvent({ type: 'folder-delete', id: p.old?.id });
          else onEvent({ type: 'folder-upsert', folder: p.new });
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'boards' }, (p) => {
          if (p.new?.id) onEvent({ type: 'board-upsert', board: p.new });
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'pins' }, (p) => {
          if (p.new?.id) onEvent({ type: 'pin-upsert', pin: p.new });
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'note_media' }, (p) => {
          if (p.new?.id) onEvent({ type: 'media-upsert', media: p.new });
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'app_settings' }, (p) => {
          if (p.new?.key) onEvent({ type: 'setting-upsert', setting: p.new });
        })
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') onStatus('live');
          else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') onStatus('offline');
        });
      return () => sb.removeChannel(channel);
    },

    async create(fields) {
      return check(await sb.from(table).insert(fields).select().single());
    },

    async update(id, patch) {
      return check(await sb.from(table).update(patch).eq('id', id).select().single());
    },

    async listVersions(noteId) {
      const { data, error } = await sb.from('note_versions')
        .select('id, title, body, edited_by, edited_at')
        .eq('note_id', noteId).order('saved_at', { ascending: false }).limit(100);
      if (error) {
        // Database not upgraded yet (add-history.sql not run): no history.
        if (/note_versions/i.test(error.message || '')) return [];
        throw new Error(error.message);
      }
      return data;
    },

    // ── Bulletin board ──────────────────────────────────────
    async listPins() {
      const { data, error } = await sb.from('pins').select('*').is('deleted_at', null).order('z').limit(2000);
      if (error) {
        if (/pins/i.test(error.message || '')) return null;   // add-bulletin.sql not run yet
        throw new Error(error.message);
      }
      return data;
    },
    async createPin(fields) { return check(await sb.from('pins').insert(fields).select().single()); },
    async updatePin(id, patch) { return check(await sb.from('pins').update(patch).eq('id', id).select().single()); },
    // ── Photos & voice memos (private "media" bucket) ────────
    async uploadMedia(blob, folder = 'photos') {
      const type = (blob.type || 'application/octet-stream').split(';')[0];
      const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a',
        'audio/aac': 'aac', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/wav': 'wav' }[type] || 'bin';
      const d = new Date();
      const path = `${folder}/${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${crypto.randomUUID()}.${ext}`;
      const { error } = await sb.storage.from('media').upload(path, blob, { contentType: type, upsert: false });
      if (error) throw new Error(error.message);
      return path;
    },
    async mediaUrl(path) {
      const hit = mediaUrls.get(path);
      if (hit && hit.until > Date.now()) return hit.url;
      const { data, error } = await sb.storage.from('media').createSignedUrl(path, 60 * 60 * 24);
      if (error) throw new Error(error.message);
      mediaUrls.set(path, { url: data.signedUrl, until: Date.now() + 60 * 60 * 23 * 1000 });
      return data.signedUrl;
    },

    // ── Calls ───────────────────────────────────────────────
    /** Relay ("TURN") servers from our Worker, members only. Falls back to Cloudflare's free STUN. */
    async getIceServers() {
      const stun = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] }];
      try {
        const { data } = await sb.auth.getSession();
        const token = data?.session?.access_token;
        if (!token) return { iceServers: stun, relay: false };
        const res = await fetch('/api/turn', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) return { iceServers: stun, relay: false };
        const body = await res.json();
        return body.iceServers ? { iceServers: body.iceServers, relay: true } : { iceServers: stun, relay: false };
      } catch { return { iceServers: stun, relay: false }; }
    },

    /** Private, members-only channel for ringing + connection set-up, plus who's online. */
    openCall({ me, onSignal, onPresence, onStatus = () => {} }) {
      let ch = null, closed = false;
      (async () => {
        try { await sb.realtime.setAuth?.(); } catch { /* older client sets auth itself */ }
        if (closed) return;
        ch = sb.channel('call:couple', { config: { private: true, broadcast: { self: false }, presence: { key: me.id } } })
          .on('broadcast', { event: 'sig' }, ({ payload }) => onSignal(payload))
          .on('presence', { event: 'sync' }, () => {
            const state = ch.presenceState();
            onPresence(Object.entries(state).filter(([k]) => k !== me.id).map(([id, metas]) => ({ id, ...(metas[0] || {}) })));
          })
          .subscribe(async (st) => {
            onStatus(st);
            if (st === 'SUBSCRIBED') { try { await ch.track({ name: me.name, at: Date.now() }); } catch { /* ignore */ } }
          });
      })();
      return {
        send: (payload) => ch?.send({ type: 'broadcast', event: 'sig', payload }),
        retrack: () => ch?.track({ name: me.name, at: Date.now() }),
        close: () => { closed = true; if (ch) sb.removeChannel(ch); },
      };
    },

    // ── Settings (backgrounds) ──────────────────────────────
    async getSettings(keys) {
      const { data, error } = await sb.from('app_settings').select('*').in('key', keys);
      if (error) {
        if (/app_settings/i.test(error.message || '')) return null;   // add-backgrounds.sql not run yet
        throw new Error(error.message);
      }
      return data;
    },
    async setSetting(key, value, by) {
      return check(await sb.from('app_settings').upsert({ key, value, updated_by: by }).select().single());
    },

    // ── Voice memos on notes ────────────────────────────────
    async listNoteMedia(noteId) {
      const { data, error } = await sb.from('note_media').select('*')
        .eq('note_id', noteId).is('deleted_at', null).order('created_at');
      if (error) {
        if (/note_media/i.test(error.message || '')) return null;   // add-voice-notes.sql not run yet
        throw new Error(error.message);
      }
      return data;
    },
    async addNoteMedia(fields) { return check(await sb.from('note_media').insert(fields).select().single()); },
    async removeNoteMedia(id, by) {
      return check(await sb.from('note_media').update({ deleted_at: new Date().toISOString(), deleted_by: by }).eq('id', id).select().single());
    },

    // ── Whiteboard ──────────────────────────────────────────
    async listBoards() {
      const { data, error } = await sb.from('boards').select('*').is('deleted_at', null).order('created_at');
      if (error) {
        if (/boards/i.test(error.message || '')) return null;   // add-whiteboard.sql not run yet
        throw new Error(error.message);
      }
      return data;
    },
    async createBoard(name) { return check(await sb.from('boards').insert({ name }).select().single()); },
    async renameBoard(id, name) { return check(await sb.from('boards').update({ name }).eq('id', id).select().single()); },
    async deleteBoard(id) { return check(await sb.from('boards').update({ deleted_at: new Date().toISOString() }).eq('id', id).select().single()); },

    async listStrokes(boardId) {
      const all = [];
      for (let from = 0; ; from += 1000) {
        const page = check(await sb.from('board_strokes').select('*')
          .eq('board_id', boardId).is('hidden_at', null).order('seq').range(from, from + 999));
        all.push(...page);
        if (page.length < 1000) return all;
      }
    },
    async addStroke(stroke) { return check(await sb.from('board_strokes').insert(stroke).select().single()); },
    async hideStroke(id) {
      check(await sb.from('board_strokes').update({ hidden_at: new Date().toISOString() }).eq('id', id));
    },
    async hideStrokes(ids) {
      if (!ids.length) return;
      check(await sb.from('board_strokes').update({ hidden_at: new Date().toISOString() }).in('id', ids));
    },
    async unhideStrokes(ids) {
      if (!ids.length) return;
      check(await sb.from('board_strokes').update({ hidden_at: null }).in('id', ids));
    },
    async clearBoard(boardId, batch) {
      check(await sb.from('board_strokes').update({ hidden_at: new Date().toISOString(), hidden_batch: batch })
        .eq('board_id', boardId).is('hidden_at', null));
    },
    async unclearBoard(boardId, batch) {
      check(await sb.from('board_strokes').update({ hidden_at: null }).eq('board_id', boardId).eq('hidden_batch', batch));
    },

    /** Live board: saved lines via the change feed, lines-in-progress via a private channel. */
    openBoard(boardId, { onStroke, onDraft, onDraftEnd, onStatus = () => {} }) {
      const saved = sb.channel(`strokes-${boardId}`)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'board_strokes', filter: `board_id=eq.${boardId}` },
          (p) => { if (p.new?.id) onStroke(p.new); })
        .subscribe((st) => {
          if (st === 'SUBSCRIBED') onStatus('live');
          else if (st === 'CHANNEL_ERROR' || st === 'TIMED_OUT' || st === 'CLOSED') onStatus('offline');
        });
      let live = null;
      (async () => {
        try { await sb.realtime.setAuth?.(); } catch { /* older client: sets auth itself */ }
        live = sb.channel(`board:${boardId}`, { config: { private: true, broadcast: { self: false } } })
          .on('broadcast', { event: 'draft' }, ({ payload }) => onDraft(payload))
          .on('broadcast', { event: 'end' }, ({ payload }) => onDraftEnd(payload))
          .subscribe();
      })();
      return {
        sendDraft: (payload) => live?.send({ type: 'broadcast', event: 'draft', payload }),
        sendEnd: (payload) => live?.send({ type: 'broadcast', event: 'end', payload }),
        close: () => { sb.removeChannel(saved); if (live) sb.removeChannel(live); },
      };
    },

    async cleanupTrash() {
      await sb.rpc('purge_old_trash');
    },

    async listFolders() {
      const { data, error } = await sb.from('folders').select('*').order('name');
      if (error) {
        // Database not upgraded yet (add-folders.sql not run): work without folders.
        if (/folders/i.test(error.message || '') && /(does not exist|schema cache|not find)/i.test(error.message || '')) return null;
        throw new Error(error.message);
      }
      return data;
    },

    async createFolder(name) {
      return check(await sb.from('folders').insert({ name }).select().single());
    },

    async renameFolder(id, name) {
      return check(await sb.from('folders').update({ name }).eq('id', id).select().single());
    },

    async deleteFolder(id) {
      check(await sb.from('folders').delete().eq('id', id));
    },
  };
}
