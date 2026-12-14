/**
 * Picks a storage backend. Every backend implements the same interface:
 *
 *   ensureAccess()               → Promise<'ok' | 'needs-password'>
 *   unlock(password)             → Promise<boolean>  (rejects with a message, e.g. too many tries)
 *   list()                       → Promise<Note[]>   (includes notes in trash)
 *   subscribe(onEvent, onStatus) → unsubscribe()
 *        onEvent({ type: 'upsert', note })        | onEvent({ type: 'delete', id })
 *        onEvent({ type: 'folder-upsert', folder }) | onEvent({ type: 'folder-delete', id })
 *        onStatus('connecting' | 'live' | 'offline')
 *   create(fields)               → Promise<Note>
 *   update(id, patch)            → Promise<Note>    (rejects NotFoundError if gone)
 *   cleanupTrash()               → Promise<void>    (drops trash older than 30 days)
 *   listVersions(noteId)         → Promise<Version[]> (earlier versions, newest first)
 *
 *   Bulletin board:
 *   listPins()                   → Promise<Pin[] | null>   (null = database not upgraded yet)
 *   createPin(fields) / updatePin(id, patch)   (remove = updatePin(id, { deleted_at }))
 *   uploadMedia(blob, folder)    → Promise<path>   (photos & voice memos, private)
 *   mediaUrl(path)               → Promise<url>    (short-lived link to view / play it)
 *
 *   Calls:
 *   getIceServers()              → Promise<{ iceServers, relay }>   (relay keys from /api/turn, members only)
 *   openCall({ me, onSignal, onPresence, onStatus }) → { send(payload), retrack(), close() }
 *        private members-only channel for ringing / set-up; presence = who has the app open
 *
 *   Settings (backgrounds):
 *   getSettings(keys)            → Promise<Setting[] | null>  (null = database not upgraded yet)
 *   setSetting(key, value, by)   → Promise<Setting>   keys: 'bg:shared' | 'bg:device:<clientId>'
 *        onEvent({ type: 'setting-upsert', setting }) also arrives through subscribe()
 *
 *   Voice memos on notes:
 *   listNoteMedia(noteId)        → Promise<Media[] | null>   (null = database not upgraded yet)
 *   addNoteMedia({ note_id, path, secs, created_by, editor_id }) / removeNoteMedia(id, by)
 *        onEvent({ type: 'media-upsert', media }) also arrives through subscribe()
 *        onEvent({ type: 'pin-upsert', pin }) also arrives through subscribe()
 *
 *   Whiteboard:
 *   listBoards()                 → Promise<Board[] | null>  (null = database not upgraded yet)
 *   createBoard(name) / renameBoard(id, name) / deleteBoard(id)   (delete only hides it)
 *   listStrokes(boardId)         → Promise<Stroke[]>  (visible lines, oldest first)
 *   addStroke(stroke)            → Promise<Stroke>
 *   hideStroke(id) / hideStrokes(ids) / unhideStrokes(ids)   (undo, redo, line eraser)
 *   clearBoard(boardId, batch) / unclearBoard(boardId, batch)
 *   openBoard(boardId, { onStroke, onDraft, onDraftEnd, onStatus }) → { sendDraft, sendEnd, close }
 *        onEvent({ type: 'board-upsert', board }) also arrives through subscribe()
 *
 *   listFolders()                → Promise<Folder[]>
 *   createFolder(name)           → Promise<Folder>
 *   renameFolder(id, name)       → Promise<Folder>
 *   deleteFolder(id)             → Promise<void>    (its notes become unfiled, never deleted)
 *
 * Note   = { id, title, body, pinned, folder_id, updated_by, editor_id,
 *            created_at, updated_at, deleted_at, deleted_by }
 * Folder = { id, name, created_at }
 * Version = { id, title, body, edited_by, edited_at }
 * Board  = { id, name, created_at, deleted_at }
 * Pin    = { id, kind: 'note'|'photo'|'plan'|'moment'|'voice', title, body, color, event_date, image_path, audio_path, audio_secs, x, y, rot, z, … }
 * Media  = { id, note_id, kind: 'voice', path, secs, created_by, created_at, deleted_at }
 * Stroke = { id, board_id, tool: 'pen'|'pencil'|'marker'|'highlighter'|'calligraphy'|'eraser'|'line'|'arrow'|'rect'|'ellipse'|'fill',
 *            color, size, opacity, filled, points: [x,y,x,y…] (fill: [scale, y, n, x0, x1, …]), author, editor_id, hidden_at }
 *
 * "Move to folder" means update(id, { folder_id }) (null = unfiled).
 *
 * "Delete" means update(id, { deleted_at, deleted_by }) → the note goes to Trash.
 * "Restore" means update(id, { deleted_at: null }).
 *
 * To add another backend (Firebase, PocketBase, your own API…), write a file
 * that returns this shape and add a branch below. Nothing else changes.
 */
import { CONFIG } from '../config.js';

export class NotFoundError extends Error {
  constructor() { super('Note no longer exists'); this.name = 'NotFoundError'; }
}

export const TRASH_DAYS = 30;

export async function createStore() {
  if (CONFIG.supabaseUrl && CONFIG.supabaseKey) {
    const { createSupabaseStore } = await import('./supabaseStore.js');
    return { mode: 'supabase', store: createSupabaseStore(CONFIG) };
  }
  const { createLocalStore } = await import('./localStore.js');
  return { mode: 'local', store: createLocalStore() };
}
