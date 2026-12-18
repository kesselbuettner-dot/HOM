'use strict';

// Top navigation: tabs with drop-down menus, the inbox sub navigation, the mobile tab bar with its
// bottom sheet, colour scheme controls and the command palette (Ctrl+K).
// app.js uses menu.filter() after permissions change, menu.select(view) on every page change and
// menu.destination to open a settings area directly.
const menu = (() => {
  const $ = id => document.getElementById(id);
  const topnav = $('topnav');
  const subnav = $('subnav');
  const shortcuts = $('shortcuts');
  const sheet = $('sheet');
  const palette = $('palette');
  const paletteInput = $('paletteInput');
  const paletteList = $('paletteList');
  const settings = $('navSettings');
  const inboxViews = ['post', 'ki', 'documentCleanup'];
  const groups = {
    finance: ['invoices', 'payments', 'report', 'forecast'],
    house: ['households', 'meters', 'tariffs'],
    account: ['profile', 'settings', 'users', 'backup']
  };
  // Settings areas reachable from the palette (keys match data-area in settingsPage()).
  const destinations = {
    house: ['Haus & Update', 'update hausbezeichnung'],
    automation: ['Automatische Prüfungen', 'automatik automatische prüfungen'],
    routing: ['Belegzuordnung', 'belegzuordnung scannerregeln'],
    learning: ['Lernzentrum', 'mitlernen lernstand lernmuster'],
    archive: ['Paperless', 'paperless archiv'],
    mail: ['Gmail', 'gmail mailregeln werbefilter']
  };
  let destination = null;
  let current = 'dashboard';
  let menuOpener = null;
  let sheetOpener = null;
  let paletteOpener = null;
  let entries = [];
  let selected = 0;

  /* ---------- Drop-down menus ---------- */
  function openMenus() { return [...document.querySelectorAll('.dd-menu:not([hidden])')]; }
  function closeMenus(restoreFocus = false) {
    for (const panel of openMenus()) panel.hidden = true;
    for (const button of document.querySelectorAll('[data-menu]')) button.setAttribute('aria-expanded', 'false');
    if (restoreFocus && menuOpener) menuOpener.focus();
    menuOpener = null;
  }
  function toggleMenu(button) {
    const panel = $(button.dataset.menu);
    const show = panel.hidden;
    closeMenus();
    if (!show) return;
    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    menuOpener = button;
    panel.querySelector('button:not([hidden]),[tabindex]')?.focus({preventScroll: true});
  }
  function menuItems(panel) {
    return [...panel.querySelectorAll('button')].filter(item => !item.hidden && item.offsetParent !== null);
  }

  /* ---------- Colour scheme controls ---------- */
  function themeControls() {
    const theme = window.homTheme;
    if (!theme) return '';
    return '<div class="theme-label">Farbschema</div><div class="swatches">' +
      Object.entries(theme.accents).map(([key, label]) =>
        '<button type="button" class="swatch" data-accent="' + key + '" aria-pressed="false"><span class="chip" aria-hidden="true"></span>' + label + '</button>').join('') +
      '</div><div class="theme-label">Darstellung</div><div class="seg" role="group" aria-label="Darstellung">' +
      [['light', 'i-sun'], ['dark', 'i-moon'], ['system', 'i-monitor']].map(([key, icon]) =>
        '<button type="button" data-mode="' + key + '" aria-pressed="false"><svg class="symbol" aria-hidden="true"><use href="#' + icon + '"/></svg>' + theme.modes[key] + '</button>').join('') +
      '</div>';
  }
  function syncTheme() {
    const theme = window.homTheme;
    if (!theme) return;
    for (const button of document.querySelectorAll('.swatch')) button.setAttribute('aria-pressed', String(button.dataset.accent === theme.accent));
    for (const button of document.querySelectorAll('.seg [data-mode]')) button.setAttribute('aria-pressed', String(button.dataset.mode === theme.mode));
  }
  for (const box of document.querySelectorAll('[data-theme-controls]')) {
    box.innerHTML = themeControls();
    box.addEventListener('click', event => {
      const swatch = event.target.closest('[data-accent]');
      const mode = event.target.closest('[data-mode]');
      if (swatch) window.homTheme.setAccent(swatch.dataset.accent);
      if (mode) window.homTheme.setMode(mode.dataset.mode);
    });
  }
  window.homTheme?.onChange(syncTheme);
  syncTheme();

  /* ---------- Year arrows around the existing select ---------- */
  for (const button of document.querySelectorAll('[data-year-step]')) {
    button.addEventListener('click', () => {
      const select = $('yearPick');
      const next = select.selectedIndex + Number(button.dataset.yearStep);
      if (next < 0 || next >= select.options.length) return;
      select.selectedIndex = next;
      select.dispatchEvent(new Event('change', {bubbles: true}));
    });
  }

  /* ---------- Mobile: create menu, badge mirror, bottom sheet ---------- */
  const mobileCreate = $('menuCreateMobile');
  for (const item of $('menuCreate').children) mobileCreate.append(item.cloneNode(true));
  const badge = $('navPostCount');
  const shortBadge = $('shortPostCount');
  new MutationObserver(() => {
    shortBadge.hidden = badge.hidden;
    shortBadge.textContent = badge.textContent;
  }).observe(badge, {attributes: true, childList: true, characterData: true, subtree: true});

  function cloneItem(item) {
    const copy = item.cloneNode(true);
    copy.removeAttribute('id');
    for (const inner of copy.querySelectorAll('[id]')) inner.removeAttribute('id');
    copy.removeAttribute('aria-current');
    copy.classList.remove('nav-tab', 'active');
    if (copy.dataset.nav === current) copy.setAttribute('aria-current', 'page');
    return copy;
  }
  function buildSheet() {
    const sections = [
      ['Posteingang', [$('navPost'), $('navKi'), $('navDocumentCleanup'), $('navMyTasks')]],
      ['Finanzen', [...$('menuFinance').children]],
      ['Haus', [...$('menuHouse').children]],
      ['Konto', [...$('menuAccount').querySelectorAll(':scope > button')]]
    ];
    const box = $('sheetNav');
    box.replaceChildren();
    for (const [title, items] of sections) {
      const visible = items.filter(item => item && !item.hidden);
      if (!visible.length) continue;
      const label = document.createElement('div');
      label.className = 'sheet-label';
      label.textContent = title;
      const list = document.createElement('div');
      list.className = 'sheet-list';
      list.append(...visible.map(cloneItem));
      box.append(label, list);
    }
    box.append($('menuAccount').querySelector('.logout-form').cloneNode(true));
  }
  function showSheet(show) {
    if (show) {
      buildSheet();
      sheetOpener = document.activeElement;
    }
    sheet.hidden = !show;
    document.body.classList.toggle('sheet-open', show);
    $('moreMenu').setAttribute('aria-expanded', String(show));
    if (show) sheet.querySelector('[data-close-sheet]').focus();
    else if (sheetOpener?.isConnected) sheetOpener.focus({preventScroll: true});
    if (!show) sheetOpener = null;
  }
  $('moreMenu').addEventListener('click', () => { closeMenus(); showSheet(true); });
  sheet.addEventListener('click', event => {
    if (event.target === sheet || event.target.closest('[data-close-sheet]')) showSheet(false);
  });

  /* ---------- Command palette ---------- */
  function label(item) {
    return (item.querySelector('b')?.textContent || item.textContent).replace(/\s+/g, ' ').trim();
  }
  function collect() {
    const seen = new Set();
    const list = [];
    const add = (group, item) => {
      if (!item || item.hidden || seen.has(item.dataset.nav)) return;
      seen.add(item.dataset.nav);
      list.push({group, text: label(item), keys: item.dataset.keys || '', run: () => item.click()});
    };
    add('Seite', topnav.querySelector('.nav-tab[data-nav="dashboard"]'));
    for (const id of ['navPost', 'navKi', 'navDocumentCleanup', 'navMyTasks']) add('Posteingang', $(id));
    for (const item of $('menuFinance').children) add('Finanzen', item);
    for (const item of $('menuHouse').children) add('Haus', item);
    for (const item of $('menuAccount').querySelectorAll(':scope > button')) add('Konto', item);
    if (!settings.hidden) {
      for (const [key, [text, keys]] of Object.entries(destinations))
        list.push({group: 'Einstellungen', text: 'Hauseinstellungen · ' + text, keys, run: () => { destination = key; settings.click(); }});
    }
    for (const item of $('menuCreate').children)
      list.push({group: 'Erfassen', text: label(item) + ' erfassen', keys: 'neu anlegen hinzufügen', run: () => item.click()});
    const theme = window.homTheme;
    if (theme) {
      list.push({group: 'Darstellung', text: 'Dunkles Design', keys: 'dark nacht', run: () => theme.setMode('dark')});
      list.push({group: 'Darstellung', text: 'Helles Design', keys: 'light tag', run: () => theme.setMode('light')});
      list.push({group: 'Darstellung', text: 'Design wie System', keys: 'auto automatisch', run: () => theme.setMode('system')});
      for (const [key, text] of Object.entries(theme.accents))
        list.push({group: 'Farbschema', text: 'Farbschema ' + text, keys: 'farbe theme', run: () => theme.setAccent(key)});
    }
    list.push({group: 'Konto', text: 'Abmelden', keys: 'logout', run: () => $('menuAccount').querySelector('.logout-form').requestSubmit()});
    return list;
  }
  function renderPalette() {
    const query = paletteInput.value.toLocaleLowerCase('de').trim();
    const words = query.split(/\s+/).filter(Boolean);
    const shown = entries.filter(entry => {
      const text = (entry.group + ' ' + entry.text + ' ' + entry.keys).toLocaleLowerCase('de');
      return words.every(word => text.includes(word));
    });
    selected = Math.min(selected, Math.max(0, shown.length - 1));
    paletteList.replaceChildren(...shown.map((entry, index) => {
      const row = document.createElement('li');
      row.id = 'palette-' + index;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(index === selected));
      row.dataset.index = String(index);
      const text = document.createElement('span');
      text.textContent = entry.text;
      const group = document.createElement('small');
      group.textContent = entry.group;
      row.append(text, group);
      return row;
    }));
    if (!shown.length) {
      const row = document.createElement('li');
      row.className = 'palette-empty';
      row.textContent = 'Nichts gefunden.';
      paletteList.append(row);
    }
    paletteInput.setAttribute('aria-activedescendant', shown.length ? 'palette-' + selected : '');
    paletteList.querySelector('[aria-selected="true"]')?.scrollIntoView({block: 'nearest'});
    return shown;
  }
  let shownEntries = [];
  function showPalette(show) {
    if (show) {
      closeMenus();
      paletteOpener = document.activeElement;
      entries = collect();
      paletteInput.value = '';
      selected = 0;
      shownEntries = renderPalette();
    }
    palette.hidden = !show;
    if (show) paletteInput.focus();
    else if (paletteOpener?.isConnected) paletteOpener.focus({preventScroll: true});
  }
  function run(entry) {
    if (!entry) return;
    showPalette(false);
    entry.run();
  }
  $('openPalette').addEventListener('click', () => showPalette(true));
  paletteInput.addEventListener('input', () => { selected = 0; shownEntries = renderPalette(); });
  paletteInput.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      selected = Math.max(0, Math.min(shownEntries.length - 1, selected + (event.key === 'ArrowDown' ? 1 : -1)));
      shownEntries = renderPalette();
    }
    if (event.key === 'Enter') { event.preventDefault(); run(shownEntries[selected]); }
  });
  paletteList.addEventListener('click', event => {
    const row = event.target.closest('[data-index]');
    if (row) run(shownEntries[Number(row.dataset.index)]);
  });
  palette.addEventListener('click', event => { if (event.target === palette) showPalette(false); });

  /* ---------- Global pointer and keyboard handling ---------- */
  document.addEventListener('click', event => {
    const toggle = event.target.closest('[data-menu]');
    if (toggle) { toggleMenu(toggle); return; }
    const panel = event.target.closest('.dd-menu');
    if (panel) {
      // Theme choices stay open so several can be tried; every other item closes the menu.
      if (!event.target.closest('[data-theme-controls]') && event.target.closest('button')) closeMenus();
      return;
    }
    if (openMenus().length) closeMenus();
  });
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      showPalette(palette.hidden);
      return;
    }
    if (event.key === 'Escape') {
      if (!palette.hidden) { event.preventDefault(); showPalette(false); }
      else if (!sheet.hidden) { event.preventDefault(); showSheet(false); }
      else if (openMenus().length) { event.preventDefault(); closeMenus(true); }
      return;
    }
    const panel = event.target.closest?.('.dd-menu');
    if (panel && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const items = menuItems(panel);
      const index = items.indexOf(event.target.closest('button'));
      items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    }
  });
  addEventListener('resize', () => { if (innerWidth > 900 && !sheet.hidden) showSheet(false); });

  /* ---------- Public interface ---------- */
  function filter() {
    // Called after permissions are known: groups without visible items disappear, the avatar
    // shows the account's initials.
    const name = $('accountName').textContent.trim();
    const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]).join('').toLocaleUpperCase('de');
    $('accountInitials').textContent = initials || '·';
    const role = typeof account !== 'undefined' && account?.role;
    $('accountRole').textContent = role === 'admin' ? 'Administrator' : role ? 'Mitglied' : '';
    syncTheme();
    return null;
  }
  function select(name) {
    current = name;
    destination = null;
    closeMenus();
    if (!sheet.hidden) showSheet(false);
    const inbox = inboxViews.includes(name);
    for (const item of document.querySelectorAll('#topnav [data-nav], #shortcuts [data-nav]')) {
      const active = item.dataset.nav === name || (inbox && item.dataset.nav === 'post' && !item.closest('#subnav'));
      item.classList.toggle('active', active);
      if (item.dataset.nav === name) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
    for (const [group, views] of Object.entries(groups)) {
      const opener = topnav.querySelector('[data-group="' + group + '"] > .nav-tab');
      opener?.classList.toggle('active', views.includes(name));
    }
    $('accountButton').classList.toggle('active', groups.account.includes(name));
    subnav.hidden = !inbox || $('navPost').hidden;
    $('moreMenu').classList.toggle('active', !shortcuts.querySelector('[aria-current]') && !(inbox && !$('shortPost').hidden));
    document.getElementById('content').focus({preventScroll: true});
  }
  return {
    filter, select,
    get destination() { return destination; },
    set destination(value) { destination = Object.hasOwn(destinations, value) ? value : null; }
  };
})();
