import { savedOrder } from './legacy.js';
const secondary = 'var(--text-muted)', cutout = 'var(--surface-secondary)';
const path = (d, fill = 'currentColor') => ['path', { d, fill }];
const rect = (x, y, width, height, rx, fill = 'currentColor') => ['rect', { x, y, width, height, rx, fill }];
const ellipse = (cx, cy, rx, ry, fill = 'currentColor') => ['ellipse', { cx, cy, rx, ry, fill }];

function glyph(viewBox, ...shapes) {
  return svg => {
    svg.setAttribute('viewBox', viewBox);
    for (const [tag, attributes] of shapes) {
      const shape = document.createElementNS(svg.namespaceURI, tag);
      for (const [key, value] of Object.entries(attributes)) shape.setAttribute(key, value);
      svg.append(shape);
    }
  };
}

export const apps = [
  { id: 'ledger', name: '記帳', tab: 'life', href: '#ledger', module: 'finance',
    icon: glyph('221 115 127 108',
      ellipse(309.5, 134, 38.5, 18.5),
      path('M271 149 C289 167 332 168 348 149 V159 C348 170 331 178 309.5 178 C288 178 271 169 271 159 Z'),
      path('M298 188 C319 190 338 183 348 174 V185 C348 196 325 204 298 202 Z'),
      ellipse(256.5, 180.5, 35.5, 17.5, secondary),
      path('M221 195 C237 211 276 212 292 195 V205 C292 216 276 223 256.5 223 C237 223 221 216 221 205 Z', secondary)) },
  { id: 'food', name: '飲食', tab: 'life', href: '#food', module: 'food', page: true, icon: glyph('659 329 92 132',
    path('M659 335 Q659 329 665 329 Q671 329 671 335 V364 Q671 369 675 369 Q679 369 679 364 V335 Q679 329 684 329 Q689 329 689 335 V364 Q689 369 693 369 Q697 369 697 364 V335 Q697 329 703 329 Q709 329 709 335 V366 Q709 384 693 392 L695 451 Q695 461 684 461 Q673 461 673 451 L675 392 Q659 385 659 366 Z'),
    path('M745 330 Q751 328 751 336 V451 Q751 461 741 461 Q730 461 730 451 V400 Q717 396 718 380 C718 357 729 331 745 330 Z', secondary)) },
  { id: 'exercise', href: '#exercise', module: 'exercise', page: true, name: '運動', tab: 'life', icon: glyph('479 124 152 75',
    rect(479, 141, 18, 40, 8), rect(503, 124, 23, 75, 11.5), rect(532, 153, 47, 16, 3, secondary),
    rect(585, 124, 23, 75, 11.5), rect(614, 141, 17, 40, 8)) },
  { id: 'calendar', name: '日曆', tab: 'life', href: '#calendar', module: 'calendar', page: true, icon: glyph('0 0 32 32',
    rect(1, 4, 30, 27, 5), rect(7, 1, 4, 8, 2, secondary), rect(21, 1, 4, 8, 2, secondary),
    path('M1 11h30v3H1z M7 18h6v6H7z M18 18h6v6h-6z', cutout)) },
  { id: 'bible', name: '聖經筆記', tab: 'life', href: '#bible', module: 'bible', page: true, icon: glyph('0 0 32 32',
    path('M1 5q8-3 14 1v23q-6-4-14-1z'), path('M17 6q6-4 14-1v23q-8-3-14 1z', secondary)) },
  { id: 'todo', name: '專案待辦', tab: 'work', href: '#todo', module: 'todo', page: true, icon: glyph('0 0 32 32',
    rect(3, 3, 26, 28, 4), rect(10, 0, 12, 7, 3, secondary), path('m7 18 3-3 4 4 8-9 3 3-11 12z', cutout)) },
  { id: 'team', name: '團隊進度', tab: 'work', href: '#team', module: 'team', page: true, icon: glyph('0 0 32 32',
    ellipse(10, 8, 6, 6), path('M0 29v-4a10 10 0 0 1 20 0v4z'),
    ellipse(24, 10, 5, 5, secondary), path('M22 29v-4q0-5-3-8 12-4 13 7v5z', secondary)) },
  { id: 'agents', name: 'Agents', tab: 'work', href: '#agents', module: 'agents', page: true, icon: glyph('0 0 32 32',
    rect(14, 2, 4, 9, 2, secondary), rect(1, 9, 30, 21, 6), rect(6, 15, 20, 8, 4, cutout),
    ellipse(11, 19, 2, 2, secondary), ellipse(21, 19, 2, 2, secondary)) },
  { id: 'notes', name: '筆記', tab: 'data', href: '#notes', module: 'notes', page: true, icon: glyph('69 323 108 127',
    path('M88 339 V330 A7 7 0 0 1 102 330 V339 H115 V330 A7 7 0 0 1 129 330 V339 H143 V330 A7 7 0 0 1 157 330 V339 H160 Q177 339 177 357 V432 Q177 450 159 450 H87 Q69 450 69 432 V357 Q69 339 88 339 Z'),
    rect(86, 364, 74, 12, 6, cutout), rect(86, 387, 74, 12, 6, cutout), rect(86, 411, 50, 12, 6, cutout)) },
  { id: 'research', name: '研究', tab: 'data', href: '#research', module: 'research', page: true, icon: glyph('0 0 32 32',
    path('m19 22 4-4 9 10-4 4z', secondary), ellipse(13, 13, 12, 12), ellipse(13, 13, 7, 7, cutout)) },
  { id: 'literature', name: '文獻', tab: 'data', href: '#literature', module: 'literature', page: true, icon: glyph('0 0 32 32',
    rect(2, 7, 22, 23, 3, secondary), rect(7, 2, 23, 24, 3), rect(11, 8, 15, 2, 1, cutout), rect(11, 14, 10, 2, 1, cutout)) },
  { id: 'files', name: '檔案', tab: 'data', href: '#files', module: 'files', page: true, icon: glyph('0 0 32 32',
    path('M1 25V6q0-3 3-3h8l4 4h11q3 0 3 3v15z', secondary), rect(1, 11, 30, 18, 3)) },
  { id: 'music', name: '音樂', tab: 'life', href: '#music', module: 'music', page: true, icon: glyph('204 580 114 114',
    path('M237 601 Q237 596 243 595 L310 582 Q318 580 318 588 V653 C318 666 307 676 294 678 C281 680 272 673 272 663 C272 649 289 639 304 642 V609 L251 621 V669 C251 682 239 693 225 693 C212 693 204 685 205 674 C206 662 221 651 237 656 Z')) },
  { id: 'video', name: '影片', tab: 'life', href: '#video', module: 'video', page: true, icon: glyph('490 601 131 92',
    rect(490, 601, 131, 92, 27), path('M540 628 Q540 621 546 625 L579 645 Q585 648 579 652 L546 672 Q540 675 540 668 Z', cutout)) }
];

const orderKey = tab => 'pimo.apps.' + tab;

function orderedApps(tab) {
  const entries = apps.filter(app => app.tab === tab);
  let saved;
  try { saved = JSON.parse(savedOrder(tab, orderKey(tab))); } catch {}
  if (!Array.isArray(saved)) return entries;
  const byId = new Map(entries.map(app => [app.id, app]));
  return [...new Set([...saved, ...byId.keys()])].filter(id => byId.has(id)).map(id => byId.get(id));
}

export function setupCatalog(announce) {
  const list = document.getElementById('module-list');
  const template = document.getElementById('app-tile');
  let tab, modules, editing = false, press;

  function tile(app) {
    const item = template.content.firstElementChild.cloneNode(true);
    item.dataset.id = app.id;
    item.querySelector('.app-name').textContent = app.name;
    app.icon(item.querySelector('svg'));
    return item;
  }
  function updateLinks() {
    for (const item of list.children) {
      const app = apps.find(entry => entry.id === item.dataset.id);
      const enabled = app.href && (!app.module || modules.some(m => m.id === app.module && m.enabled));
      const link = item.firstElementChild;
      if (enabled && !editing) link.setAttribute('href', app.href);
      else link.removeAttribute('href');
      link.setAttribute('aria-disabled', String(!enabled));
      link.lastElementChild.hidden = Boolean(enabled);
    }
  }
  function setEditing(value) {
    editing = value;
    list.classList.toggle('editing', value);
    updateLinks();
    if (value) announce('排序模式，拖曳圖示調整順序，按 Esc 結束。');
  }
  function finishEditing() {
    stopPress();
    setEditing(false);
  }
  document.addEventListener('pointerdown', event => {
    if (editing && !list.contains(event.target)) finishEditing();
  });

  function move(item, target) {
    const items = Array.from(list.children);
    const to = items.indexOf(target);
    if (to < 0 || item === target) return;
    list.insertBefore(item, items.indexOf(item) < to ? target.nextElementSibling : target);
    item.firstElementChild.focus({ preventScroll: true });
    try { localStorage.setItem(orderKey(tab), JSON.stringify(Array.from(list.children, li => li.dataset.id))); } catch {}
    announce(item.querySelector('.app-name').textContent + '，第 ' + (to + 1) + ' 個，共 ' + items.length + ' 個。');
  }
  list.onkeydown = event => {
    if (editing && event.key === 'Escape') return finishEditing();
    if ((!editing && !event.altKey) || !event.key.startsWith('Arrow')) return;
    const item = event.target.closest('li');
    if (!item) return;
    const columns = getComputedStyle(list).gridTemplateColumns.split(' ').length;
    const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns };
    event.preventDefault();
    move(item, list.children[Array.from(list.children).indexOf(item) + offsets[event.key]]);
  };

  function stopPress() {
    if (!press) return;
    clearTimeout(press.timer);
    press.item.classList.remove('dragging');
    if (list.hasPointerCapture(press.id)) list.releasePointerCapture(press.id);
    press = null;
  }
  function startDrag() {
    if (!editing) setEditing(true);
    list.setPointerCapture(press.id);
    press.item.classList.add('dragging');
    press.item.firstElementChild.focus({ preventScroll: true });
  }
  list.onpointerdown = event => {
    const item = event.target.closest('li');
    if (!item || !event.isPrimary || event.button !== 0) return;
    stopPress();
    press = { item, id: event.pointerId, x: event.clientX, y: event.clientY };
    if (editing) startDrag();
    else press.timer = setTimeout(startDrag, 500);
  };
  list.onpointermove = event => {
    if (event.pointerId !== press?.id) return;
    if (!editing) {
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8) stopPress();
      return;
    }
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('li');
    if (target?.parentElement === list) move(press.item, target);
  };
  list.onpointerup = list.onpointercancel = event => { if (event.pointerId === press?.id) stopPress(); };
  list.onpointerleave = event => { if (!editing && event.pointerId === press?.id) stopPress(); };
  list.onlostpointercapture = event => { if (event.target === list && event.pointerId === press?.id) stopPress(); };
  list.oncontextmenu = event => { if (press || editing) event.preventDefault(); };
  // A touch that started before edit mode still has the browser's original touch-action.
  list.addEventListener('touchmove', event => { if (editing && press && event.cancelable) event.preventDefault(); }, { passive: false });

  return (nextTab, serverModules = []) => {
    modules = serverModules;
    if (tab !== nextTab) {
      stopPress();
      tab = nextTab;
      list.replaceChildren(...(tab ? orderedApps(tab).map(tile) : []));
      setEditing(false);
    } else updateLinks();
  };
}
