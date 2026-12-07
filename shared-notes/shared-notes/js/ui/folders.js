/**
 * Folder bar: a row of tabs above the note list, with "+ Folder" pinned on the right.
 *   All · <each folder> · No folder        [+ Folder]
 * When a real folder is selected, a small row offers Rename / Delete folder.
 *
 * Selection ids: 'all', 'unfiled', or a folder id.
 */
import { el } from '../lib/utils.js';

export function createFolderBar({ bar, container, addButton, actions, onSelect, onCreate, onRename, onDelete }) {
  let lastSelected = null;
  addButton.addEventListener('click', () => onCreate());

  // ── Getting through a long row of folders ──────────────────
  //  ‹ › arrows, a bar underneath you can drag, and (with a mouse) dragging the row itself.
  const prev = document.getElementById('folderPrev'), next = document.getElementById('folderNext');
  const track = document.getElementById('folderScroll'), thumb = document.getElementById('folderThumb');

  function updateScroller() {
    const max = container.scrollWidth - container.clientWidth;
    const overflow = max > 2;
    prev.hidden = next.hidden = track.hidden = !overflow;
    bar.classList.toggle('overflow', overflow);
    if (!overflow) return;
    prev.disabled = container.scrollLeft <= 1;
    next.disabled = container.scrollLeft >= max - 1;
    const tw = track.clientWidth;
    const w = Math.max(28, (container.clientWidth / container.scrollWidth) * tw);
    thumb.style.width = `${w}px`;
    thumb.style.transform = `translateX(${(container.scrollLeft / max) * (tw - w)}px)`;
  }
  const page = (dir) => container.scrollBy({ left: dir * container.clientWidth * 0.7, behavior: 'smooth' });
  prev.addEventListener('click', () => page(-1));
  next.addEventListener('click', () => page(1));
  container.addEventListener('scroll', updateScroller, { passive: true });
  window.addEventListener('resize', updateScroller);

  // Drag the bar (or tap anywhere on it to jump there)
  let barDrag = null;
  track.addEventListener('pointerdown', (e) => {
    track.setPointerCapture(e.pointerId);
    const r = track.getBoundingClientRect(), tr = thumb.getBoundingClientRect();
    const onThumb = e.clientX >= tr.left && e.clientX <= tr.right;
    if (!onThumb) {   // jump so the thumb centres under the finger
      const max = container.scrollWidth - container.clientWidth;
      container.scrollLeft = ((e.clientX - r.left - tr.width / 2) / (r.width - tr.width)) * max;
    }
    barDrag = { x: e.clientX, start: container.scrollLeft };
    track.classList.add('dragging');
  });
  track.addEventListener('pointermove', (e) => {
    if (!barDrag) return;
    const max = container.scrollWidth - container.clientWidth;
    const room = track.clientWidth - thumb.clientWidth;
    container.scrollLeft = barDrag.start + ((e.clientX - barDrag.x) / Math.max(1, room)) * max;
  });
  const endBar = () => { barDrag = null; track.classList.remove('dragging'); };
  track.addEventListener('pointerup', endBar);
  track.addEventListener('pointercancel', endBar);

  // With a mouse: click-and-drag the row of folders sideways
  let rowDrag = null, justDragged = false;
  container.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    rowDrag = { x: e.clientX, start: container.scrollLeft, moved: false, id: e.pointerId };
  });
  container.addEventListener('pointermove', (e) => {
    if (!rowDrag) return;
    const dx = e.clientX - rowDrag.x;
    if (!rowDrag.moved && Math.abs(dx) > 5) { rowDrag.moved = true; container.setPointerCapture(rowDrag.id); container.classList.add('dragging'); }
    if (rowDrag.moved) container.scrollLeft = rowDrag.start - dx;
  });
  const endRow = () => {
    if (rowDrag?.moved) { justDragged = true; setTimeout(() => { justDragged = false; }, 0); }
    rowDrag = null; container.classList.remove('dragging');
  };
  container.addEventListener('pointerup', endRow);
  container.addEventListener('pointercancel', endRow);
  container.addEventListener('click', (e) => { if (justDragged) { e.stopPropagation(); e.preventDefault(); } }, true);
  // A mouse wheel scrolls the row sideways too
  container.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && container.scrollWidth > container.clientWidth) {
      container.scrollLeft += e.deltaY; e.preventDefault();
    }
  }, { passive: false });

  function render({ folders, notes, selected, visible }) {
    bar.hidden = !visible;
    const folder = folders.find((f) => f.id === selected);
    actions.hidden = !visible || !folder;
    if (!visible) return;

    const live = notes.filter((n) => !n.deleted_at);
    const known = new Set(folders.map((f) => f.id));
    const count = (pred) => live.filter(pred).length;
    const unfiled = count((n) => !n.folder_id || !known.has(n.folder_id));

    const chips = [chip('all', 'All', live.length, selected)];
    for (const f of folders) chips.push(chip(f.id, f.name, count((n) => n.folder_id === f.id), selected));
    if (folders.length) chips.push(chip('unfiled', 'No folder', unfiled, selected));
    container.replaceChildren(...chips);

    actions.replaceChildren();
    if (folder) {
      actions.append(
        el('span', { className: 'fa-name' }, folder.name),
        el('button', { className: 'fa-btn', type: 'button', onclick: () => onRename(folder) }, 'Rename'),
        el('button', { className: 'fa-btn del', type: 'button', onclick: () => onDelete(folder) }, 'Delete folder'),
      );
    }

    // Scroll the chosen tab into view when the selection changes (long folder lists on phones).
    if (selected !== lastSelected) {
      lastSelected = selected;
      const on = container.querySelector('.chip.on');
      if (on) container.scrollLeft = Math.max(0, on.offsetLeft - container.clientWidth / 2 + on.clientWidth / 2);
    }
    requestAnimationFrame(updateScroller);
  }

  function chip(id, label, n, selected) {
    return el('button', {
      className: `chip${id === selected ? ' on' : ''}`,
      type: 'button',
      onclick: () => onSelect(id),
    }, el('span', { className: 'chip-label' }, label), el('span', { className: 'n' }, String(n)));
  }

  return { render };
}
