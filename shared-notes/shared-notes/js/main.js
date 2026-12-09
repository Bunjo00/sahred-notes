/** Wires the store, state and UI modules together. */
import { CONFIG } from './config.js';
import { $, el, safeStorage, timeAgo } from './lib/utils.js';
import { identity } from './lib/identity.js';
import { createNotesState } from './state.js';
import { createStore, TRASH_DAYS } from './store/index.js';
import { createList } from './ui/list.js';
import { createEditor } from './ui/editor.js';
import { confirmDialog, askName, askPassword, askText, showFatal, choose } from './ui/dialog.js';
import { backupJSON, backupText, backupFileName, readBackup, saveFile } from './lib/backup.js';
import { createFolderBar } from './ui/folders.js';
import { setStatus, showBanner } from './ui/status.js';
import { maybeShowInstallHint } from './ui/installHint.js';
import { openHistory } from './ui/history.js';
import { createWhiteboard } from './ui/whiteboard.js';
import { createPinboard } from './ui/pinboard.js';
import { recordVoice, voicePlayer, canRecord } from './ui/voice.js';
import { createBackground } from './ui/background.js';
import { createCalls } from './ui/call.js';

const state = createNotesState();
let store = null;
let view = 'notes';   // 'notes' | 'trash'

// Folders: 'all' | 'unfiled' | a folder id. Remembered per device.
const FOLDER_KEY = 'shared-notes.folder';
let folderSel = safeStorage.get(FOLDER_KEY) || 'all';
let foldersEnabled = false;   // false until the database has the folders table
const folderName = (id) => (id && state.folder(id)?.name) || '';
// The folder actually shown: falls back to 'all' if the saved one was deleted
// (without forgetting the saved choice while folders are still loading).
function currentFolder() {
  if (!foldersEnabled) return 'all';
  if (folderSel === 'all' || folderSel === 'unfiled' || state.folder(folderSel)) return folderSel;
  return 'all';
}

const list = createList({
  container: $('list'),
  searchInput: $('search'),
  onOpen: (id) => openNote(id),
});

const folderBar = createFolderBar({
  bar: $('folderBar'),
  container: $('folders'),
  addButton: $('addFolderBtn'),
  actions: $('folderActions'),
  onSelect: (id) => selectFolder(id),
  onCreate: () => newFolder(),
  onRename: (f) => renameFolder(f),
  onDelete: (f) => deleteFolder(f),
});

const editor = createEditor({
  autosaveDelayMs: CONFIG.autosaveDelayMs,
  async onSave(id, patch) {
    const note = await store.update(id, { ...patch, updated_by: identity.displayName, editor_id: identity.clientId });
    state.upsert(note);
    return note;
  },
  async onPin(note) {
    try {
      const updated = await store.update(note.id, { pinned: !note.pinned });
      state.upsert(updated);
      editor.applyRemote(state.get(note.id));
    } catch { showBanner('Couldn’t change the pin. Try again.'); }
  },
  async onDelete(note) {
    const ok = await confirmDialog('Move to trash?', `Anyone can restore it from Trash for ${TRASH_DAYS} days.`, 'Move to trash');
    if (!ok) return;
    closeNote();
    try { state.upsert(await store.update(note.id, { deleted_at: new Date().toISOString(), deleted_by: identity.displayName })); }
    catch { showBanner('Couldn’t delete the note. Try again.'); refresh(); }
  },
  async onRestore(note) {
    try {
      state.upsert(await store.update(note.id, { deleted_at: null, deleted_by: null }));
      setView('notes');
      await openNote(note.id);
      showBanner('Note restored.', 3000);
    } catch { showBanner('Couldn’t restore the note. Try again.'); }
  },
  async onMove(note, folderId) {
    try {
      state.upsert(await store.update(note.id, { folder_id: folderId }));
      editor.applyRemote(state.get(note.id));
      showBanner(folderId ? `Moved to “${folderName(folderId)}”.` : 'Removed from its folder.', 2500);
    } catch { showBanner('Couldn’t move the note. Try again.'); editor.renderMeta(); }
  },
  async onHistory(note) {
    const v = await openHistory({ note, load: (id) => store.listVersions(id) });
    if (!v || editor.currentId !== note.id) return;
    try {
      const updated = await store.update(note.id, {
        title: v.title, body: v.body, updated_by: identity.displayName, editor_id: identity.clientId,
      });
      state.upsert(updated);
      editor.applyRemote(state.get(note.id));
      showBanner('Earlier version restored. The text it replaced is in History too.', 4000);
    } catch { showBanner('Couldn’t restore that version. Try again.'); }
  },
  onClose: () => closeNote(),
});

// ── Whiteboard ───────────────────────────────────────────────
let board = null;          // created once the store is ready
let boardsEnabled = false; // false until the database has the boards table

async function openBoardView(id, { fromHistory = false } = {}) {
  if (!board || !boardsEnabled) return;
  await editor.flush();
  if (pinboard?.isOpen) closePinsView({ fromHistory: true });
  const opened = await board.open(id);
  if (opened && !fromHistory && location.hash !== `#b-${opened}`) {
    try {
      if (history.state?.note || history.state?.board) history.replaceState({ board: opened }, '', `#b-${opened}`);
      else history.pushState({ board: opened }, '', `#b-${opened}`);
    } catch { /* ignore */ }
  }
}

function closeBoardView({ fromHistory = false } = {}) {
  if (!board?.isOpen) return;
  board.close();
  if (!fromHistory && location.hash.startsWith('#b-')) {
    try {
      if (history.state?.board) history.back();
      else history.replaceState(null, '', location.pathname + location.search);
    } catch { /* ignore */ }
  }
}

async function refreshBoards() {
  try {
    const list = await store.listBoards?.();
    boardsEnabled = Array.isArray(list);
    $('boardBtn').hidden = !boardsEnabled;
    if (boardsEnabled) board.setBoards(list);
  } catch { /* keep what we have */ }
  if (!memosEnabled && store.listNoteMedia) {
    try { memosEnabled = Array.isArray(await store.listNoteMedia('00000000-0000-0000-0000-000000000000')); } catch { /* not yet */ }
    if (memosEnabled && editor.currentId) { renderMemos(); loadMemos(editor.currentId); }
  }
  try {
    pinsEnabled = (await pinboard.load()) || pinsEnabled;
    $('pinsBtn').hidden = !pinsEnabled;
  } catch { /* keep what we have */ }
  $('spaces').hidden = !boardsEnabled && !pinsEnabled;
}

let background = null;

// ── Calls ────────────────────────────────────────────────────
let calls = null;
function setupCalls() {
  if (!window.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) return;   // very old browser
  calls = createCalls({ store });
  $('callBar').hidden = false;
  const priv = $('callPrivate');
  const renderPriv = () => {
    priv.setAttribute('aria-pressed', calls.privateMode ? 'true' : 'false');
    priv.title = calls.privateMode
      ? 'Private mode ON: calls go through the relay, so your IP address stays hidden'
      : 'Private mode OFF: calls connect directly when possible (tap to hide your IP address)';
  };
  renderPriv();
  priv.onclick = async () => {
    if (!calls.privateMode && !(await calls.relayAvailable())) {
      return showBanner('Private mode needs the call relay set up first (see “Calls” in the README).', 6000);
    }
    calls.setPrivateMode(!calls.privateMode); renderPriv();
    showBanner(calls.privateMode ? 'Private mode on: your IP address stays hidden on calls.' : 'Private mode off.', 2500);
  };
  calls.onPresence((list) => {
    const names = [...new Set(list.map((p) => p.name || 'Someone'))];
    $('callBar').classList.toggle('someone', names.length > 0);
    $('presenceText').textContent = names.length ? `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} online` : 'Nobody else is online';
    $('callVoice').disabled = $('callVideo').disabled = !names.length;
    $('callVoice').title = names.length ? `Voice call ${names.join(', ')}` : 'Voice call (nobody else is online)';
    $('callVideo').title = names.length ? `Video call ${names.join(', ')}` : 'Video call (nobody else is online)';
  });
  const askNotify = () => { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {}); };
  $('callVoice').onclick = () => { askNotify(); calls.start(false); };
  $('callVideo').onclick = () => { askNotify(); calls.start(true); };
}

// ── Bulletin board ───────────────────────────────────────────
let pinboard = null;
let pinsEnabled = false;

async function openPinsView({ fromHistory = false } = {}) {
  if (!pinboard || !pinsEnabled) return;
  await editor.flush();
  if (board?.isOpen) closeBoardView({ fromHistory: true });
  await pinboard.open();
  if (!fromHistory && location.hash !== '#pins') {
    try {
      if (history.state?.note || history.state?.board) history.replaceState({ pins: true }, '', '#pins');
      else history.pushState({ pins: true }, '', '#pins');
    } catch { /* ignore */ }
  }
}

function closePinsView({ fromHistory = false } = {}) {
  if (!pinboard?.isOpen) return;
  pinboard.close();
  if (!fromHistory && location.hash === '#pins') {
    try {
      if (history.state?.pins) history.back();
      else history.replaceState(null, '', location.pathname + location.search);
    } catch { /* ignore */ }
  }
}

// ── Voice memos on notes ─────────────────────────────────────
let memosEnabled = false;            // false until the database has note_media
const memoCache = new Map();         // noteId → [media]

function renderMemos() {
  const box = $('memos'), id = editor.currentId;
  box.querySelectorAll('.vp').forEach((v) => v.stop?.());
  const list = (id && memoCache.get(id)) || [];
  box.hidden = !list.length;
  box.replaceChildren(...list.map((m) => {
    const x = el('button', { type: 'button', className: 'x', title: 'Remove this memo' }, 'Remove');
    x.onclick = () => removeMemo(m);
    return el('div', { className: 'memo' },
      voicePlayer(() => store.mediaUrl(m.path), m.secs),
      el('span', { className: 'who' }, `${m.created_by || 'Someone'} · ${timeAgo(m.created_at)}`),
      editor.currentInTrash ? null : x);
  }));
  $('recordBtn').hidden = !memosEnabled || !canRecord() || !id || editor.currentInTrash;
}

async function loadMemos(noteId) {
  if (!memosEnabled || !store.listNoteMedia) return;
  try {
    const list = await store.listNoteMedia(noteId);
    if (list === null) { memosEnabled = false; renderMemos(); return; }
    memoCache.set(noteId, list);
    if (editor.currentId === noteId) renderMemos();
  } catch { /* keep what we have */ }
}

function upsertMemo(m) {
  const list = (memoCache.get(m.note_id) || []).filter((x) => x.id !== m.id);
  if (!m.deleted_at) list.push(m);
  list.sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
  memoCache.set(m.note_id, list);
  if (editor.currentId === m.note_id) renderMemos();
}

async function recordMemo() {
  const noteId = editor.currentId;
  if (!noteId) return;
  await editor.flush();
  const r = await recordVoice({ title: state.get(noteId)?.title || 'Voice memo' });
  if (!r) return;
  try {
    showBanner('Saving voice memo…', 0);
    const path = await store.uploadMedia(r.blob, 'voice');
    upsertMemo(await store.addNoteMedia({ note_id: noteId, path, secs: r.secs, created_by: identity.displayName, editor_id: identity.clientId }));
    showBanner('Voice memo added.', 2000);
  } catch (err) { showBanner(`Couldn’t save the memo: ${err.message || 'try again'}`); }
}

async function removeMemo(m) {
  const ok = await confirmDialog('Remove this voice memo?', 'It’s removed for both of you.', 'Remove');
  if (!ok) return;
  try { upsertMemo(await store.removeNoteMedia(m.id, identity.displayName)); }
  catch { showBanner('Couldn’t remove the memo. Try again.'); }
}

// ── Collapsible sidebar (remembered per device) ──────────────
const SIDE_KEY = 'shared-notes.side-collapsed';
function setSideCollapsed(on) {
  $('app').classList.toggle('side-collapsed', on);
  safeStorage.set(SIDE_KEY, on ? '1' : '');
  (on ? $('sideExpand') : $('sideCollapse')).blur();
}
setSideCollapsed(safeStorage.get(SIDE_KEY) === '1');
$('sideCollapse').onclick = () => setSideCollapsed(true);
$('sideExpand').onclick = () => setSideCollapsed(false);
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === '\\') { e.preventDefault(); setSideCollapsed(!$('app').classList.contains('side-collapsed')); }
});

// ── Rendering & navigation ───────────────────────────────────
function render() {
  const folders = state.folders();
  const sel = currentFolder();
  folderBar.render({ folders, notes: state.all(), selected: sel, visible: foldersEnabled && view === 'notes' });
  editor.setFolders(folders, foldersEnabled);
  list.render(state.all(), editor.currentId, { view, folderId: sel, folderName });
  const trashCount = state.all().filter((n) => n.deleted_at).length;
  $('trashBtn').textContent = view === 'trash' ? '‹ Back to notes' : `Trash${trashCount ? ` (${trashCount})` : ''}`;
  editor.renderMeta();
  if (editor.currentId) $('recordBtn').hidden = !memosEnabled || !canRecord() || editor.currentInTrash;
}

function setView(v) {
  if (view === v) return;
  view = v;
  document.querySelector('.brand h1').textContent = v === 'trash' ? 'Trash' : CONFIG.appName;
  $('newBtn').hidden = v === 'trash';
  $('search').value = '';
  if (editor.currentId) closeNote();
  render();
}

// Each open note gets one history entry, so the phone's back button / swipe-back
// returns to the list instead of leaving the app.
async function openNote(id, { fromHistory = false } = {}) {
  const note = state.get(id);
  if (!note) return;
  await editor.open(note);
  renderMemos();
  loadMemos(id);
  if (!fromHistory && location.hash !== `#n-${id}`) {
    try {
      if (history.state?.note) history.replaceState({ note: id }, '', `#n-${id}`);
      else history.pushState({ note: id }, '', `#n-${id}`);
    } catch { /* ignore */ }
  }
  render();
}

function closeNote({ fromHistory = false } = {}) {
  editor.close();
  renderMemos();
  if (!fromHistory && location.hash) {
    try {
      if (history.state?.note) history.back();
      else history.replaceState(null, '', location.pathname + location.search);
    } catch { /* ignore */ }
  }
  render();
}

window.addEventListener('popstate', async () => {
  if (location.hash === '#pins') { if (!pinboard?.isOpen) openPinsView({ fromHistory: true }); return; }
  if (pinboard?.isOpen) closePinsView({ fromHistory: true });
  const b = location.hash.match(/^#b-(.+)$/);
  if (b) { if (board?.currentId !== b[1]) openBoardView(b[1], { fromHistory: true }); return; }
  if (board?.isOpen) closeBoardView({ fromHistory: true });
  const m = location.hash.match(/^#n-(.+)$/);
  if (m && state.has(m[1])) {
    if (editor.currentId !== m[1]) openNote(m[1], { fromHistory: true });
  } else if (editor.currentId) {
    await editor.flush();
    closeNote({ fromHistory: true });
  }
});

async function createNote() {
  if (!store) return;
  await editor.flush();
  $('newBtn').disabled = true;
  try {
    const fields = { title: '', body: '', updated_by: identity.displayName, editor_id: identity.clientId };
    if (state.folder(currentFolder())) fields.folder_id = currentFolder();   // new notes go in the open folder
    const note = await store.create(fields);
    state.upsert(note);
    await openNote(note.id);
    editor.focusTitle();
  } catch (err) {
    showBanner(`Couldn’t create a note: ${err.message || 'try again'}`);
  } finally {
    $('newBtn').disabled = false;
  }
}

// ── Folders ──────────────────────────────────────────────────
function selectFolder(id) {
  folderSel = id;
  safeStorage.set(FOLDER_KEY, id);
  render();
}

const findFolderByName = (name) =>
  state.folders().find((f) => f.name.localeCompare(name, undefined, { sensitivity: 'base' }) === 0);

async function newFolder() {
  const name = await askText({ title: 'New folder', placeholder: 'e.g. Trips, Shopping, Ideas', okLabel: 'Create' });
  if (!name) return;
  const existing = findFolderByName(name);
  if (existing) return selectFolder(existing.id);
  try {
    const f = await store.createFolder(name);
    state.upsertFolder(f);
    selectFolder(f.id);
  } catch (err) { showBanner(`Couldn’t create the folder: ${err.message || 'try again'}`); }
}

async function renameFolder(folder) {
  const name = await askText({ title: 'Rename folder', value: folder.name, okLabel: 'Rename' });
  if (!name || name === folder.name) return;
  const clash = findFolderByName(name);
  if (clash && clash.id !== folder.id) return showBanner(`There’s already a folder called “${clash.name}”.`);
  try { state.upsertFolder(await store.renameFolder(folder.id, name)); }
  catch (err) { showBanner(`Couldn’t rename the folder: ${err.message || 'try again'}`); }
}

async function deleteFolder(folder) {
  const n = state.all().filter((x) => x.folder_id === folder.id && !x.deleted_at).length;
  const ok = await confirmDialog(
    `Delete “${folder.name}”?`,
    n ? `Its ${n} note${n === 1 ? '' : 's'} won’t be deleted. They’ll move to “No folder”.` : 'The folder is empty.',
    'Delete folder');
  if (!ok) return;
  try {
    await store.deleteFolder(folder.id);
    state.removeFolder(folder.id);
    selectFolder('all');
  } catch (err) { showBanner(`Couldn’t delete the folder: ${err.message || 'try again'}`); }
}

// ── Backup & restore ─────────────────────────────────────────
async function backupMenu() {
  await editor.flush();
  const count = state.all().filter((n) => !n.deleted_at).length;
  const pick = await choose({
    title: 'Backup',
    text: `${count} note${count === 1 ? '' : 's'}. Save a copy now and then. Nothing here changes your notes.`,
    options: [
      { value: 'json', label: 'Download full backup', hint: '.json file, can be restored later' },
      { value: 'txt', label: 'Download as text', hint: '.txt file, easy to read anywhere' },
      { value: 'import', label: 'Restore from a backup', hint: 'Adds the notes into a new folder' },
    ],
  });
  if (pick === 'json') await saveFile(backupFileName('json'), backupJSON(state.all(), state.folders(), pinboard?.all() || []), 'application/json');
  else if (pick === 'txt') await saveFile(backupFileName('txt'), backupText(state.all(), state.folders(), pinboard?.all() || []), 'text/plain');
  else if (pick === 'import') $('importFile').click();
}

async function importBackup(file) {
  let backup;
  try { backup = readBackup(await file.text()); }
  catch (err) { return showBanner(err.message || 'Couldn’t read that file.'); }
  if (!backup.notes.length) return showBanner('That backup has no notes in it.');

  const when = backup.exportedAt
    ? new Date(backup.exportedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
    : 'file';
  let name = `Restored ${when}`.slice(0, 60);
  for (let i = 2; findFolderByName(name); i++) name = `Restored ${when} (${i})`.slice(0, 60);

  const n = backup.notes.length;
  const ok = await confirmDialog(`Restore ${n} note${n === 1 ? '' : 's'}?`,
    `They’ll be added as copies in a new folder, “${name}”. Your current notes stay exactly as they are.`,
    'Restore', false);
  if (!ok) return;

  if (!foldersEnabled) return showBanner('Folders aren’t set up in the database yet (see README), so restoring isn’t available.');
  const oldFolders = new Map(backup.folders.map((f) => [f.id, f.name]));
  let folder;
  try { folder = await store.createFolder(name); state.upsertFolder(folder); }
  catch (err) { return showBanner(`Couldn’t create the folder: ${err.message || 'try again'}`); }

  let done = 0;
  showBanner(`Restoring… 0 of ${n}`, 0);
  for (const note of [...backup.notes].reverse()) {   // oldest first, so the newest ends up on top
    // Folders are one level deep, so the old folder's name goes at the start of the title.
    const from = oldFolders.get(note.folder_id);
    const title = (from ? `[${from}] ${note.title}` : note.title).slice(0, 200);
    try {
      state.upsert(await store.create({
        title, body: note.body, pinned: note.pinned, folder_id: folder.id,
        updated_by: identity.displayName, editor_id: identity.clientId,
      }));
      done++;
      showBanner(`Restoring… ${done} of ${n}`, 0);
    } catch { /* keep going; reported below */ }
  }
  setView('notes');
  selectFolder(folder.id);
  showBanner(done === n ? `Restored ${n} note${n === 1 ? '' : 's'} into “${name}”.`
                        : `Restored ${done} of ${n} notes into “${name}”. Try again for the rest.`, 6000);
}

$('importFile').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (file) importBackup(file);
});

// ── Data sync ────────────────────────────────────────────────
async function refreshFolders() {
  try {
    const folders = await store.listFolders();
    if (folders === null) {           // database not upgraded yet
      if (foldersEnabled !== false) { foldersEnabled = false; render(); }
      return;
    }
    foldersEnabled = true;
    state.replaceFolders(folders);
  } catch { /* keep what we have */ }
}

async function refresh() {
  try {
    await refreshFolders();
    state.replaceAll(await store.list());
    if (editor.currentId && !state.has(editor.currentId)) closeNote();
  } catch {
    setStatus('warn', 'Can’t reach the database');
  }
}

function handleEvent(evt) {
  if (evt.type === 'folder-upsert') { if (evt.folder) state.upsertFolder(evt.folder); return; }
  if (evt.type === 'folder-delete') { if (evt.id) state.removeFolder(evt.id); return; }
  if (evt.type === 'board-upsert') { if (evt.board && board) board.upsertBoard(evt.board); return; }
  if (evt.type === 'pin-upsert') { if (evt.pin && pinboard) pinboard.upsert(evt.pin); return; }
  if (evt.type === 'media-upsert') { if (evt.media?.note_id) upsertMemo(evt.media); return; }
  if (evt.type === 'setting-upsert') { if (evt.setting && background) background.upsert(evt.setting); return; }
  if (evt.type === 'delete') {
    if (!evt.id) return;
    if (evt.id === editor.currentId) closeNote();
    state.remove(evt.id);
    return;
  }
  const n = evt.note;
  if (!n?.id) return;
  const prev = state.get(n.id);
  state.upsert(n);
  const now = state.get(n.id);

  if (n.id === editor.currentId && !!prev?.deleted_at !== !!now.deleted_at) {
    // The open note was moved to / out of trash by someone else.
    closeNote();
    showBanner(now.deleted_at
      ? `${now.deleted_by || 'Someone'} moved that note to trash. You can restore it from Trash.`
      : 'That note was restored by someone.');
    return;
  }
  editor.applyRemote(now);
}

// ── Access (group password) ──────────────────────────────────
async function unlock() {
  let error = '';
  for (;;) {
    const pw = await askPassword(error);
    if (!pw) { error = 'Type the password first.'; continue; }
    try {
      if (await store.unlock(pw)) return;
      error = 'That password isn’t right.';
    } catch (err) {
      error = err.message || 'Couldn’t check the password. Try again.';
    }
  }
}

function renderMe() {
  $('meBtn').textContent = `You: ${identity.displayName} ✎`;
}

// ── Start ────────────────────────────────────────────────────
async function init() {
  document.title = CONFIG.appName;
  document.querySelector('.brand h1').textContent = CONFIG.appName;
  state.onChange(render);

  const created = await createStore();
  store = created.store;
  board = createWhiteboard({ store, onClose: () => closeBoardView() });
  pinboard = createPinboard({ store, onClose: () => closePinsView() });
  background = createBackground({ store });
  setupCalls();
  background.load().then((ok) => { $('bgBtn').hidden = !ok; });
  $('bgBtn').onclick = () => background.open();

  setStatus('', 'Checking access…');
  let access;
  try { access = await store.ensureAccess(); }
  catch (err) { setStatus('warn', 'Setup problem'); return showFatal('Can’t open the notes', err.message || 'Unknown error'); }
  if (access === 'needs-password') await unlock();

  if (created.mode === 'local') {
    showBanner('Demo mode: notes are saved in this browser only. Add your Supabase details to js/config.js to share them.', 0);
  }
  if (!identity.name) identity.name = (await askName('', true)) || '';
  renderMe();
  $('meBtn').onclick = async () => {
    const n = await askName(identity.name);
    if (n !== null) { identity.name = n; renderMe(); calls?.rename(identity.displayName); }
  };
  $('newBtn').onclick = createNote;
  $('newBtn').disabled = false;
  $('trashBtn').onclick = () => setView(view === 'trash' ? 'notes' : 'trash');
  $('backupBtn').onclick = backupMenu;
  $('boardBtn').onclick = () => openBoardView();
  $('pinsBtn').onclick = () => openPinsView();
  $('recordBtn').onclick = recordMemo;

  // Subscribe first so nothing is missed while the first list loads.
  let wasOffline = false;
  const loadTimer = setTimeout(() => setStatus('warn', 'Still connecting…'), 10000);
  store.subscribe(handleEvent, (s) => {
    if (s === 'live') {
      clearTimeout(loadTimer);
      setStatus('live', 'Live · synced');
      if (wasOffline) { calls?.reconnect(); refresh(); if (board) refreshBoards(); if (background && !background.enabled) background.load().then((ok) => { $('bgBtn').hidden = !ok; }); }   // catch up on anything missed while offline
      wasOffline = false;
    } else if (s === 'offline') {
      wasOffline = true;
      setStatus('warn', 'Reconnecting…');
    } else {
      setStatus('', 'Connecting…');
    }
  });

  store.cleanupTrash().catch(() => {});
  if (created.mode !== 'local') maybeShowInstallHint();
  await refresh();
  await refreshBoards();

  const m = location.hash.match(/^#n-(.+)$/);
  if (m && state.has(m[1])) {
    if (state.get(m[1]).deleted_at) setView('trash');
    openNote(m[1]);
  }
  const bm = location.hash.match(/^#b-(.+)$/);
  if (bm) openBoardView(bm[1], { fromHistory: true });
  if (location.hash === '#pins') openPinsView({ fromHistory: true });

  // Keep "5m ago" labels fresh.
  setInterval(render, 60_000);
}

init().catch((err) => {
  console.error(err);
  setStatus('warn', 'Something went wrong — reload the page');
});
