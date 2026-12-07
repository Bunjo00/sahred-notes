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
