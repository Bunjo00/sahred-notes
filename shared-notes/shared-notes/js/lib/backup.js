/**
 * Backups: download every note as a file, and read a backup file back in.
 *  • .json  = full backup, can be restored into the app
 *  • .txt   = easy to read anywhere (phone, computer, print)
 */

export const BACKUP_APP = 'shared-notes';

const live = (notes) => notes.filter((n) => !n.deleted_at);

export function backupJSON(notes, folders, pins = []) {
  return JSON.stringify({
    app: BACKUP_APP,
    version: 1,
    exported_at: new Date().toISOString(),
    folders: folders.map(({ id, name, created_at }) => ({ id, name, created_at })),
    notes: notes.map(({ id, title, body, pinned, folder_id, updated_by, created_at, updated_at, deleted_at, deleted_by }) =>
      ({ id, title, body, pinned, folder_id, updated_by, created_at, updated_at, deleted_at, deleted_by })),
    // Bulletin board pins (text and dates; photos stay in the app)
    pins: pins.map(({ id, kind, title, body, color, event_date, image_path, audio_path, created_by, created_at }) =>
      ({ id, kind, title, body, color, event_date, has_photo: !!image_path, has_voice: !!audio_path, created_by, created_at })),
  }, null, 2);
}

const day = (v) => (v ? new Date(v).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');

export function backupText(notes, folders, pins = []) {
  const groups = [...folders].sort((a, b) => a.name.localeCompare(b.name))
    .map((f) => ({ name: f.name, notes: live(notes).filter((n) => n.folder_id === f.id) }));
  const known = new Set(folders.map((f) => f.id));
  groups.push({ name: 'No folder', notes: live(notes).filter((n) => !n.folder_id || !known.has(n.folder_id)) });

  const out = [`NOTES BACKUP · ${day(Date.now())} · ${live(notes).length} notes`, ''];
  for (const g of groups) {
    const withText = g.notes.filter((n) => n.title || n.body);
    if (!withText.length) continue;
    out.push('', `════════ ${g.name.toUpperCase()} ════════`, '');
    for (const n of withText.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''))) {
      out.push(`■ ${n.title || 'Untitled'}${n.pinned ? '  (pinned)' : ''}`);
      out.push(`  last edited by ${n.updated_by || 'someone'} · ${day(n.updated_at)}`, '');
      out.push((n.body || '').trim() || '(no text)', '', '────────', '');
    }
  }
  if (pins.length) {
    const label = { note: 'Note', photo: 'Photo', plan: 'Plan', moment: 'Moment', voice: 'Voice memo' };
    out.push('', '════════ BULLETIN BOARD ════════', '');
    for (const p of [...pins].sort((a, b) => (a.event_date || a.created_at || '').localeCompare(b.event_date || b.created_at || ''))) {
      const when = p.event_date ? ` · ${new Date(`${p.event_date}T12:00:00`).toLocaleDateString(undefined, { dateStyle: 'medium' })}` : '';
      out.push(`■ ${label[p.kind] || 'Pin'}${when}: ${p.title || '(no title)'}${p.image_path ? '  [photo]' : ''}${p.audio_path ? '  [voice memo]' : ''}`);
      if (p.body?.trim()) out.push('', p.body.trim());
      out.push('', '────────', '');
    }
  }
  return out.join('\n');
}

/** Read a .json backup. Returns { notes, folders, exportedAt } or throws a friendly message. */
export function readBackup(text) {
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('That file isn’t a notes backup (pick the .json file).'); }
  if (!data || data.app !== BACKUP_APP || !Array.isArray(data.notes)) {
    throw new Error('That file isn’t a notes backup (pick the .json file).');
  }
  const folders = Array.isArray(data.folders) ? data.folders : [];
  const notes = data.notes
    .filter((n) => n && !n.deleted_at && (n.title || n.body))
    .map((n) => ({
      title: String(n.title || '').slice(0, 200),
      body: String(n.body || '').slice(0, 100000),
      pinned: !!n.pinned,
      folder_id: n.folder_id || null,
    }));
  return { notes, folders, exportedAt: data.exported_at || null };
}

export function backupFileName(ext) {
  const d = new Date();
  const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `Notes backup ${ymd}.${ext}`;
}

/** Save a file on this device. Uses the share sheet on phones when plain downloads don't work. */
export async function saveFile(name, data, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (standalone && navigator.canShare) {
    const file = new File([blob], name, { type });
    if (navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); return; }
      catch (err) { if (err?.name === 'AbortError') return; }
    }
  }
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
