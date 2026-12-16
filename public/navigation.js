'use strict';

const menu = (() => {
  const sidebar = document.getElementById('sidebar');
  const main = document.querySelector('.main-area');
  const nav = document.getElementById('navigation');
  const search = document.getElementById('menuSearch');
  const shade = document.getElementById('menuShade');
  const close = document.getElementById('closeMenu');
  const openers = document.querySelectorAll('[aria-controls="sidebar"]');
  const small = matchMedia('(max-width: 900px)');
  const settings = document.getElementById('navSettings');
  const destinations = {
    house: ['Haus & Update', 'update hausbezeichnung'],
    automation: ['Automatische Prüfungen', 'automatik automatische prüfungen'],
    routing: ['Belegzuordnung', 'belegzuordnung scannerregeln'],
    learning: ['Lernzentrum', 'mitlernen lernstand lernmuster'],
    archive: ['Paperless', 'paperless archiv'],
    mail: ['Gmail', 'gmail mailregeln werbefilter']
  };
  let destination;
  let opener;

  function filter() {
    const query = search.value.toLocaleLowerCase('de').trim();
    destination = query && !settings.hidden && Object.keys(destinations).find(key=>destinations[key].join(' ').toLocaleLowerCase('de').includes(query));
    settings.querySelector('small')?.remove();
    if (destination) {
      const hint = document.createElement('small');
      hint.textContent = destinations[destination][0];
      settings.append(hint);
    }
    let first;
    for (const group of nav.querySelectorAll(':scope > div')) {
      const title = group.querySelector('.side-label')?.textContent || '';
      let matches = 0;
      for (const item of group.querySelectorAll('button')) {
        const description = [title, item.textContent, item.dataset.keys].join(' ').toLocaleLowerCase('de');
        // Keep permission checks (hidden) independent of the search filter.
        const match = !item.hidden && (description.includes(query) || (item===settings && !!destination));
        item.classList.toggle('filtered', !match);
        if (match) { matches++; first ||= item; }
      }
      group.hidden = !matches;
    }
    document.getElementById('menuEmpty').hidden = Boolean(first);
    return first;
  }

  function drawer(show, restoreFocus = true) {
    sidebar.classList.toggle('open', show);
    sidebar.inert = small.matches && !show;
    main.inert = show;
    shade.hidden = !show;
    document.body.classList.toggle('menu-open', show);
    for (const button of openers) button.setAttribute('aria-expanded', String(show));
    if (show) {
      close.focus();
      nav.querySelector('[aria-current]')?.scrollIntoView({block:'nearest'});
    } else {
      search.value = '';
      filter();
      if (restoreFocus && opener) opener.focus();
      opener = null;
    }
  }

  function select(name) {
    drawer(false, false);
    for (const item of document.querySelectorAll('#navigation button, #shortcuts [data-nav]')) {
      const current = item.dataset.nav === name;
      item.classList.toggle('active', current);
      if (current) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
    document.getElementById('moreMenu').classList.toggle('active', !document.querySelector('#shortcuts [aria-current]'));
    if (!small.matches) nav.querySelector('[aria-current]')?.scrollIntoView({block:'nearest'});
    document.getElementById('content').focus({preventScroll:true});
  }

  for (const button of openers) button.onclick = () => { opener = button; drawer(true); };
  close.onclick = shade.onclick = () => drawer(false);
  small.addEventListener('change', () => drawer(false));
  search.oninput = () => { filter(); nav.scrollTop = 0; };
  sidebar.addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.target === search) {
      event.preventDefault();
      filter()?.click();
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (search.value) { search.value = ''; filter(); search.focus(); }
      else if (small.matches) drawer(false);
    }
  });
  drawer(false);
  return {filter, select, get destination(){return destination;}};
})();
