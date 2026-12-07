/**
 * "History" panel: earlier versions of a note, with a preview and Restore.
 * Resolves the chosen version, or null if closed.
 */
import { $, el, timeAgo } from '../lib/utils.js';

const fullDate = (v) => new Date(v).toLocaleString(undefined, {
  weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

export function openHistory({ note, load }) {
  const modal = $('historyModal'), list = $('historyList'), preview = $('historyPreview');
  const restore = $('historyRestore'), close = $('historyClose'), info = $('historyInfo');
  let chosen = null;

  const showVersion = (v, btn) => {
    chosen = v;
    for (const b of list.querySelectorAll('.hv')) b.classList.toggle('active', b === btn);
    info.textContent = `${v.edited_by || 'Someone'} · ${fullDate(v.edited_at)}`;
    preview.replaceChildren(
      el('div', { className: 'hp-title' }, v.title || 'Untitled'),
      el('div', { className: 'hp-body' }, v.body || '(empty)'),
    );
    restore.disabled = false;
    modal.classList.add('previewing');
  };

  list.replaceChildren(el('div', { className: 'empty-list' }, 'Loading…'));
  preview.replaceChildren();
  info.textContent = 'Pick a version to see it';
  restore.disabled = true;
  modal.classList.remove('previewing');
  modal.classList.add('show');

  load(note.id).then((versions) => {
    if (!versions.length) {
      list.replaceChildren(el('div', { className: 'empty-list' },
        'No earlier versions yet. They’re saved automatically as the note changes.'));
      return;
    }
    list.replaceChildren(...versions.map((v) => {
      const btn = el('button', { type: 'button', className: 'hv' },
        el('div', { className: 't' }, timeAgo(v.edited_at)),
        el('div', { className: 'm' }, `${v.edited_by || 'Someone'} · ${(v.body || '').length.toLocaleString()} characters`),
      );
      btn.onclick = () => showVersion(v, btn);
      return btn;
    }));
  }).catch(() => {
    list.replaceChildren(el('div', { className: 'empty-list' }, 'Couldn’t load the history. Try again.'));
  });

  return new Promise((resolve) => {
    const done = (result) => {
      modal.classList.remove('show', 'previewing');
      restore.onclick = close.onclick = modal.onclick = document.onkeydown = null;
      $('historyBack').onclick = null;
      resolve(result);
    };
    restore.onclick = () => chosen && done(chosen);
    close.onclick = () => done(null);
    $('historyBack').onclick = () => modal.classList.remove('previewing');   // phones: back to the list
    modal.onclick = (e) => { if (e.target === modal) done(null); };
    document.onkeydown = (e) => { if (e.key === 'Escape') done(null); };
  });
}
