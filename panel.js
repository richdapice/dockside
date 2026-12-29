import {
  groupByDomain, withPinnedSites, filterGroups, arrange, pinAt, unpin, moveDomain, siteName,
} from './shelf.js';
import { stashedTab, stashGroupIds } from './stash.js';

const grid = document.getElementById('grid');
const folder = document.getElementById('folder');
const empty = document.getElementById('empty');
const noMatches = document.getElementById('no-matches');
const filterBar = document.getElementById('filter-bar');
const filter = document.getElementById('filter');
const back = document.getElementById('back');
const header = document.querySelector('header');
const heading = document.getElementById('heading');
const closeAll = document.getElementById('close-all');
const actions = document.getElementById('actions');
const cacheTabs = document.getElementById('cache-tabs');
const masthead = document.getElementById('masthead');
const count = document.getElementById('count');
const clearDock = document.getElementById('clear-dock');
const keepOpenButton = document.getElementById('keep-open');
const showLabelsButton = document.getElementById('show-labels');

// The same page runs in the side panel and as each window's pinned home tab.
const isPanel = !new URLSearchParams(location.search).has('home');
if (!isPanel) document.body.classList.add('home');

let shelf = [];
let pins = {};
// What a pinned site's tile needs once none of its tabs are docked, kept from when it was pinned:
// { domain: { home, page } }, the home page it opens and a page Chrome has the site's icon for.
let pinnedSites = {};
let keepOpen = false;
let showLabels = true;
let dragging = null;
let openDomain = null;
// Every site in the order it's arranged, and the groups on screen: the same sites unless a filter hides some.
let order = [];
let shown = [];
// Docked tabs still open in a ⚓ group, for the home tab's count. The rest were unloaded or their window closed.
// Null until first counted, so the count never shows a made-up number.
let loaded = null;
let loadedRun = 0;
// Where focus should land after the next render, as { key, index }. Renders rebuild every node, so focus is
// carried over by key (domain for tiles, URL for rows), falling back to the same position.
let restoreFocus = null;

function favicon(url, size) {
  return chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(url)}&size=${size}`);
}

// Chrome hands back the same generic globe for every site it has no icon for, which leaves those tiles looking
// alike. Comparing bytes with the globe for a made-up address spots it, and the tile shows a letter instead.
const globe = faviconBytes('https://dockside.invalid/');
const hasIcon = new Map();

async function faviconBytes(url) {
  const res = await fetch(favicon(url, 32));
  if (!res.ok) throw new Error(`Favicon fetch failed with ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

function hasRealIcon(url) {
  if (!hasIcon.has(url)) {
    hasIcon.set(url, Promise.all([faviconBytes(url), globe])
      .then(([icon, g]) => icon.length !== g.length || icon.some((byte, i) => byte !== g[i])));
  }
  return hasIcon.get(url);
}

// Dark enough for white text in both themes. A site keeps its color, since it's picked by hashing the name.
const LETTER_COLORS = ['#e5484d', '#e2620e', '#2f9e5f', '#0f9b8e', '#2b7de9', '#5b5bd6', '#8e4ec6', '#d6409f'];

// FNV-1a: cheap, and spreads similar names (most end in ".com") across the colors.
function hash(text) {
  let h = 0x811c9dc5;
  for (const c of text) h = Math.imul(h ^ c.codePointAt(0), 0x01000193) >>> 0;
  return h;
}

// Shows the first of urls Chrome has a real icon for.
function tileIcon(urls, site) {
  // Images are draggable on their own, which would drag the favicon URL instead of the tile. Hidden until it's
  // known not to be the globe, so the globe never flashes up.
  const img = el('img', { src: favicon(urls[0], 32), alt: '', draggable: false, className: 'pending' });
  (async () => {
    for (const url of urls) if (await hasRealIcon(url)) return url;
    return null;
  })().then((url) => {
    if (url) {
      img.src = favicon(url, 32);
      img.classList.remove('pending');
      return;
    }
    const letter = el('span', { className: 'letter', textContent: [...site][0].toUpperCase() });
    letter.style.background = LETTER_COLORS[hash(site) % LETTER_COLORS.length];
    img.replaceWith(letter);
  }, (e) => {
    img.classList.remove('pending');
    console.error(e);
  });
  return el('div', { className: 'icon' }, [img]);
}

function el(tag, props = {}, children = []) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function ago(ms) {
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

// The background owns all shelf writes (it serializes them with docking), so changes go to it as messages.
async function removeFromDock(urls, closeTabs) {
  const res = await chrome.runtime.sendMessage({ type: 'remove', urls, closeTabs });
  if (res?.error) throw new Error(res.error);
}

// Takes items off the shelf and closes their stashed tabs, so nothing is left behind in the group.
async function removeItems(items) {
  await removeFromDock(items.map((i) => i.url), true);
}

async function openItem(item) {
  // New-tab pages are never shelved, so a blank one would be left behind: reuse it or close it.
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  const blank = active?.url === 'chrome://newtab/';
  const tab = await stashedTab(item);
  if (tab) {
    await chrome.tabs.ungroup(tab.id);
    if (tab.windowId !== active.windowId) await chrome.tabs.move(tab.id, { windowId: active.windowId, index: -1 });
    await chrome.tabs.update(tab.id, { active: true });
    if (blank) await chrome.tabs.remove(active.id);
  } else if (blank) {
    await chrome.tabs.update(active.id, { url: item.url });
  } else {
    await chrome.tabs.create({ url: item.url });
  }
  await removeFromDock([item.url], false);
  // Opening a tab is usually the end of a trip to the panel, so it gets out of the way unless told to stay.
  // window.close() in a side panel closes the panel.
  if (isPanel && !keepOpen) window.close();
  // Where it stays, it's back to the whole dock for the next trip.
  closeFilter();
}

// Tiles in the grid or rows in the open folder: whatever the arrow keys move between.
function navItems() {
  return [...(openDomain ? folder.querySelectorAll('.row') : grid.querySelectorAll('.tile'))];
}

// A bar's visible buttons, left to right: the folder header's Back and Close all, or the footer's, which change
// with the dock and the Clear dock confirmation.
function barButtons(bar) {
  return [...bar.querySelectorAll('button')].filter((b) => b.offsetParent !== null);
}

function render() {
  const focused = document.activeElement?.dataset.key ? document.activeElement : null;
  const prior = restoreFocus ?? (focused && { key: focused.dataset.key, index: navItems().indexOf(focused) });
  restoreFocus = null;

  const groups = arrange(withPinnedSites(groupByDomain(shelf), pins), pins);
  order = groups.map((g) => g.domain);
  shown = filterGroups(groups, filter.value);
  // A folder that dropped back to one item turns back into an app (or a pinned site with none), so leave it. One
  // that's only filtered down to an item, or none, stays open.
  if (groups.find((g) => g.domain === openDomain)?.kind !== 'folder') openDomain = null;
  const rows = shownItems(openDomain);
  const filtering = filter.value.trim() !== '';

  empty.hidden = groups.length > 0;
  noMatches.hidden = !groups.length || (openDomain ? rows : shown).length > 0;
  grid.hidden = openDomain !== null;
  folder.hidden = openDomain === null;
  header.hidden = openDomain === null;
  actions.hidden = openDomain !== null;
  clearDock.hidden = shelf.length === 0;
  masthead.hidden = isPanel || openDomain !== null;
  showCount();
  if (!isPanel) countLoaded().catch(console.error);
  syncPrompt();
  heading.textContent = openDomain ? siteName(openDomain) : '';
  // It only closes the tabs on screen, so it says how many while a filter hides the others.
  closeAll.textContent = filtering ? `Close these ${rows.length}` : 'Close all';
  closeAll.hidden = !rows.length;
  keepOpenButton.setAttribute('aria-pressed', String(keepOpen));
  document.body.classList.toggle('no-labels', !showLabels);
  showLabelsButton.setAttribute('aria-pressed', String(showLabels));

  if (openDomain) {
    folder.replaceChildren(...rows.map(folderRow));
  } else {
    grid.replaceChildren(...shown.map(tile));
  }

  if (prior) {
    const items = navItems();
    const item = items.find((n) => n.dataset.key === prior.key) ?? items[Math.min(prior.index, items.length - 1)];
    if (item) item.focus();
    else focusFilter();
  }
}

// The docked tabs on screen for a site: all of them, or the ones that match the filter.
function shownItems(domain) {
  return shown.find((g) => g.domain === domain)?.items ?? [];
}

// Does nothing while the field isn't showing, since hidden elements can't take focus.
function focusFilter() {
  filter.focus();
  filter.setSelectionRange(filter.value.length, filter.value.length);
}

function closeFilter() {
  if (filterBar.hidden) return;
  // Hiding the field drops its focus, so it moves to the first tile or row.
  if (document.activeElement === filter) restoreFocus = { key: null, index: 0 };
  filter.value = '';
  filterBar.hidden = true;
  render();
}

filter.addEventListener('input', () => {
  // The best place to see the matches from, wherever the dock was scrolled to.
  scrollTo(0, 0);
  render();
});

function showCount() {
  const docked = `${shelf.length} ${shelf.length === 1 ? 'tab' : 'tabs'} docked`;
  count.textContent = !shelf.length ? '' : loaded === null ? docked : `${docked} · ${loaded} loaded`;
}

// Counts the stash groups' tabs, so it stays right when the group changes without the dock changing (a window
// closing). Overlapping counts can finish out of order; only the newest is shown.
async function countLoaded() {
  const run = ++loadedRun;
  const tabs = await Promise.all((await stashGroupIds()).map((groupId) => chrome.tabs.query({ groupId })));
  const open = new Set(tabs.flat().map((t) => t.id));
  if (run !== loadedRun) return;
  loaded = shelf.filter((i) => open.has(i.tabId)).length;
  showCount();
}

function openFolder(domain) {
  openDomain = domain;
  restoreFocus = { key: null, index: 0 };
  render();
}

function leaveFolder() {
  restoreFocus = { key: openDomain, index: 0 };
  openDomain = null;
  render();
}

function rootOf(domain) {
  const item = shelf.find((i) => i.domain === domain);
  return pinnedSites[domain]?.home ?? (item ? `${new URL(item.url).origin}/` : `https://${domain}/`);
}

function tile(group) {
  const [first] = group.items;
  const site = siteName(group.domain);
  const root = rootOf(group.domain);
  // A pinned site shows its home page's icon. Chrome only has icons for pages it has shown, so failing that it falls
  // back to a docked tab's, then to the page it was pinned from.
  const pinnedIcons = [root, first?.url, pinnedSites[group.domain]?.page].filter(Boolean);
  const icon = tileIcon(group.domain in pins ? pinnedIcons : [first.url], site);
  if (group.kind === 'folder') icon.append(el('span', { className: 'badge', textContent: group.items.length }));

  // A card over the name shows an app's page title only while hovered or selected, so the grid stays calm otherwise.
  // A folder's card just names the site, for when labels are off.
  const name = el('span', { className: 'name' }, [
    el('span', { className: 'label', textContent: site }),
    el('span', { className: 'card', textContent: group.kind === 'app' ? first.title : site }),
  ]);
  const node = el('button', {
    className: `tile ${group.kind}`,
    ariaLabel: {
      app: `${first?.title}, ${site}`, folder: `${group.items.length} tabs from ${site}`, site: `Open ${site}`,
    }[group.kind],
  }, [icon, name]);
  node.dataset.key = group.domain;

  node.addEventListener('click', () => {
    if (group.kind === 'app') {
      openItem(first).catch(console.error);
    } else if (group.kind === 'site') {
      openItem({ url: root, tabId: null }).catch(console.error);
    } else {
      openFolder(group.domain);
    }
  });

  // A sibling of the tile button rather than a child, since buttons can't nest.
  // A pinned site's tile outlasts its tabs, so its × then unpins it.
  // While a filter hides some of a site's tabs, it only removes the ones the tile stands for.
  const some = group.items.length < shelf.filter((i) => i.domain === group.domain).length;
  const remove = el('button', {
    className: 'remove tile-remove',
    textContent: '×',
    title: {
      app: 'Remove from dock', folder: `Remove ${some ? 'these' : 'all'} ${group.items.length} tabs`, site: 'Unpin',
    }[group.kind],
  });
  remove.addEventListener('click', () => {
    if (group.kind === 'site') unpinSite(group.domain);
    else removeItems(group.items).catch(console.error);
  });
  const wrap = el('div', { className: 'tile-wrap', draggable: true }, [node, remove]);
  wrap.dataset.domain = group.domain;
  if (group.domain in pins) {
    const pin = el('button', { className: 'tile-pin', title: 'Pinned here. Click to unpin.', ariaLabel: `Unpin ${group.domain}` });
    pin.innerHTML = PIN_SVG;
    pin.addEventListener('click', () => unpinSite(group.domain));
    wrap.append(pin);
  }
  wrap.addEventListener('dragstart', (e) => {
    dragging = group.domain;
    e.dataTransfer.effectAllowed = 'move';
    wrap.classList.add('dragging');
  });
  wrap.addEventListener('dragend', () => {
    dragging = null;
    wrap.classList.remove('dragging');
    clearDropMarkers();
  });
  wrap.addEventListener('dragover', (e) => {
    if (!dragging || dragging === group.domain) return;
    e.preventDefault();
    clearDropMarkers();
    wrap.classList.add(dropsAfter(e, wrap) ? 'drop-after' : 'drop-before');
  });
  wrap.addEventListener('drop', (e) => {
    e.preventDefault();
    if (!dragging || dragging === group.domain) return;
    const index = moveDomain(order, dragging, group.domain, dropsAfter(e, wrap)).indexOf(dragging);
    pinSite(dragging, index);
  });
  return wrap;
}

const PIN_SVG = '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path fill="currentColor" '
  + 'd="M10.2 1.3l4.5 4.5-1.4.6-2.6 2.6.4 3.4-1.3 1.3-2.9-2.9-3.6 3.6-.9-.9 3.6-3.6-2.9-2.9 1.3-1.3 3.4.4 2.6-2.6z"/></svg>';

function pinSite(domain, index) {
  // Pinning a site that has tabs records it from one of them; an empty pinned site being dragged keeps what it has.
  const item = shelf.find((i) => i.domain === domain);
  const sites = item
    ? { ...pinnedSites, [domain]: { home: `${new URL(item.url).origin}/`, page: item.url } }
    : pinnedSites;
  chrome.storage.local.set({ pins: pinAt(pins, domain, index), pinnedSites: sites }).catch(console.error);
}

function unpinSite(domain) {
  const { [domain]: _, ...sites } = pinnedSites;
  chrome.storage.local.set({ pins: unpin(pins, domain), pinnedSites: sites }).catch(console.error);
}

function dropsAfter(e, wrap) {
  const box = wrap.getBoundingClientRect();
  return e.clientX > box.left + box.width / 2;
}

function clearDropMarkers() {
  grid.querySelectorAll('.drop-before, .drop-after').forEach((w) => w.classList.remove('drop-before', 'drop-after'));
}

function folderRow(item) {
  const { pathname, search } = new URL(item.url);
  const remove = el('button', { className: 'remove', textContent: '×', title: 'Remove from dock' });
  remove.addEventListener('click', (e) => {
    e.stopPropagation();
    removeItems([item]).catch(console.error);
  });

  const row = el('div', { className: 'row', title: item.url, tabIndex: 0, role: 'button' }, [
    el('img', { src: favicon(item.url, 16), alt: '' }),
    el('div', { className: 'text' }, [
      el('div', { className: 'title', textContent: item.title }),
      el('div', { className: 'meta', textContent: `${pathname}${search} · ${ago(item.shelvedAt)}` }),
    ]),
    remove,
  ]);
  row.dataset.key = item.url;
  row.addEventListener('click', () => openItem(item).catch(console.error));
  return row;
}

closeAll.addEventListener('click', () => {
  removeItems(shownItems(openDomain)).catch(console.error);
});

back.addEventListener('click', leaveFolder);

// The home tab is a tab, not the panel, so keeping it open means nothing there.
keepOpenButton.hidden = !isPanel;
keepOpenButton.addEventListener('click', () => {
  chrome.storage.local.set({ keepOpen: !keepOpen }).catch(console.error);
});

showLabelsButton.addEventListener('click', () => {
  chrome.storage.local.set({ showLabels: !showLabels }).catch(console.error);
});

// Clear dock and Dock all tabs can close a lot of live tabs at once, so they ask first, with Cancel focused.
const confirmPrompt = document.getElementById('confirm');
const confirmCancel = document.getElementById('confirm-cancel');
const confirmOk = document.getElementById('confirm-ok');
// What the prompt is asking about: 'clear', 'dock', or null.
let asking = null;
function ask(what) {
  const opener = asking === 'dock' ? cacheTabs : clearDock;
  asking = what;
  syncPrompt();
  (asking ? confirmCancel : opener).focus();
}
// Keeps Clear's count current if the dock changes while it's open, and drops it once there's nothing to clear.
function syncPrompt() {
  if (asking === 'clear' && !shelf.length) asking = null;
  confirmPrompt.hidden = !asking;
  // The prompt runs right up to the corner buttons.
  for (const button of [cacheTabs, clearDock, showLabelsButton]) button.classList.toggle('asking', asking !== null);
  document.getElementById('confirm-text').textContent = asking === 'dock'
    ? "Dock every tab except the one you're on, and close them?"
    : `Remove all ${shelf.length} ${shelf.length === 1 ? 'tab' : 'tabs'} from the dock and close them?`;
  // Docking keeps every tab, so it isn't shown in red like Clear.
  confirmOk.textContent = asking === 'dock' ? 'Dock all' : 'Clear';
  confirmOk.classList.toggle('keeps', asking === 'dock');
}
cacheTabs.addEventListener('click', () => ask('dock'));
clearDock.addEventListener('click', () => ask('clear'));
confirmCancel.addEventListener('click', () => ask(null));
confirmPrompt.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  e.stopPropagation();
  ask(null);
});
confirmOk.addEventListener('click', () => {
  const what = asking;
  asking = null;
  syncPrompt();
  if (what === 'dock') chrome.runtime.sendMessage({ type: 'cache' }).catch(console.error);
  else removeItems(shelf).catch(console.error);
});

document.addEventListener('keydown', (e) => {
  // Enter and the arrows belong to the input method while it's composing a word.
  if (e.isComposing) return;

  // Option+P pins the selected tile where it is, or unpins it. By physical key, since Option+P types π on a Mac.
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyP') {
    const tile = document.activeElement?.closest('.tile');
    if (!tile) return;
    e.preventDefault();
    const { key } = tile.dataset;
    restoreFocus = { key, index: navItems().indexOf(tile) };
    if (key in pins) unpinSite(key);
    else pinSite(key, order.indexOf(key));
    return;
  }
  if (e.altKey || e.ctrlKey || e.metaKey) return;

  // Typing anywhere filters: the field takes focus before the character lands, so it's typed there. Space still
  // presses the selected item, and nothing is typed over a question.
  if (document.activeElement !== filter && e.key.length === 1 && e.key !== ' ' && order.length && !asking) {
    filterBar.hidden = false;
    focusFilter();
    return;
  }
  if (e.shiftKey) return;

  // Esc drops the filter first; again, and it leaves the folder.
  if (e.key === 'Escape' && !filterBar.hidden) {
    e.preventDefault();
    closeFilter();
    return;
  }
  if (document.activeElement === filter) {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (filter.value.trim()) navItems()[0]?.click();
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (e.key === 'ArrowDown') navItems()[0]?.focus();
      else if (openDomain) barButtons(header)[0]?.focus();
    }
    return;
  }

  // In the folder header or the footer, ← → move between its buttons, and ↓ (header) or ↑ (footer) goes back to
  // the list. Esc in the header still leaves the folder, below.
  const bar = [header, actions].find((el) => el.contains(document.activeElement));
  if (bar) {
    const buttons = barButtons(bar);
    const b = buttons.indexOf(document.activeElement);
    const next = { ArrowLeft: b - 1, ArrowRight: b + 1 }[e.key];
    if (next !== undefined) {
      e.preventDefault();
      buttons[Math.max(0, Math.min(buttons.length - 1, next))].focus();
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      if (bar === header && e.key === 'ArrowDown') (filterBar.hidden ? navItems()[0] : filter)?.focus();
      if (bar === actions && e.key === 'ArrowUp') (navItems().at(-1) ?? filter).focus();
      return;
    }
    if (bar === actions) return;
  }

  if (openDomain && ['Escape', 'ArrowLeft'].includes(e.key)) {
    e.preventDefault();
    leaveFolder();
    return;
  }

  const items = navItems();
  const at = items.indexOf(document.activeElement);
  const cols = openDomain ? 1 : getComputedStyle(grid).gridTemplateColumns.split(' ').length;
  const step = { ArrowDown: cols, ArrowUp: -cols, ...(openDomain ? {} : { ArrowRight: 1, ArrowLeft: -1 }) }[e.key];
  // ↓ from the last row of tiles drops into the footer.
  if (!openDomain && e.key === 'ArrowDown' && at !== -1 && Math.floor(at / cols) === Math.floor((items.length - 1) / cols)) {
    e.preventDefault();
    barButtons(actions)[0]?.focus();
    return;
  }
  // ↑ from the top row goes up to the filter, if there is one.
  if (!filterBar.hidden && e.key === 'ArrowUp' && at !== -1 && at < cols) {
    e.preventDefault();
    focusFilter();
    return;
  }
  // ↑ from the first row of a folder goes up to Back and Close all.
  if (openDomain && e.key === 'ArrowUp' && at === 0) {
    e.preventDefault();
    barButtons(header)[0]?.focus();
    return;
  }
  if (step !== undefined) {
    e.preventDefault();
    // Nothing selected yet: the first arrow press selects the first item rather than moving.
    const next = at === -1 ? 0 : Math.max(0, Math.min(items.length - 1, at + step));
    items[next]?.focus();
    return;
  }
  if (at === -1) return;

  const key = items[at].dataset.key;
  // Mac keyboards' delete key sends Backspace; Delete is fn+delete there and the Delete key elsewhere.
  if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    restoreFocus = { key: null, index: at };
    if (!openDomain && items[at].classList.contains('site')) {
      unpinSite(key);
      return;
    }
    removeItems(openDomain ? shelf.filter((i) => i.url === key) : shownItems(key)).catch(console.error);
  } else if (openDomain && (e.key === 'Enter' || e.key === ' ')) {
    // Tiles are buttons and handle Enter themselves; rows are divs.
    e.preventDefault();
    const item = shelf.find((i) => i.url === key);
    if (item) openItem(item).catch(console.error);
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  // The background re-adopts its groups after an extension reload or restart.
  if (area === 'session' && changes.stashGroups && !isPanel) countLoaded().catch(console.error);
  const watched = ['shelf', 'pins', 'pinnedSites', 'keepOpen', 'showLabels'];
  if (area !== 'local' || !watched.some((key) => changes[key])) return;
  if (changes.shelf) shelf = changes.shelf.newValue ?? [];
  if (changes.pins) pins = changes.pins.newValue ?? {};
  if (changes.pinnedSites) pinnedSites = changes.pinnedSites.newValue ?? {};
  if (changes.keepOpen) keepOpen = changes.keepOpen.newValue ?? false;
  if (changes.showLabels) showLabels = changes.showLabels.newValue ?? true;
  render();
});

({ shelf = [], pins = {}, pinnedSites = {}, keepOpen = false, showLabels = true } =
  await chrome.storage.local.get(['shelf', 'pins', 'pinnedSites', 'keepOpen', 'showLabels']));
render();

if (!isPanel) chrome.windows.onRemoved.addListener(() => countLoaded().catch(console.error));

if (isPanel) {
  // A freshly opened panel has keyboard focus; select the first tile so the arrow keys and Enter work at once.
  navItems()[0]?.focus();

  // Tell the background this window's panel is open, so the shortcut knows to close it.
  const { id: windowId } = await chrome.windows.getCurrent();
  const connect = () => {
    const port = chrome.runtime.connect({ name: 'panel' });
    // The service worker was stopped or restarted; check in with the new one.
    port.onDisconnect.addListener(connect);
    port.postMessage({ windowId });
  };
  connect();
}
