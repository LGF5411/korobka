import { FORMATS, archChoices, buildCmdFile, buildPlan, decodeSet, encodeSet, fitsShell, isSafeId, joinLines, sizeFor, toItems } from './command.js';
import { treemap, withFloor } from './treemap.js';

const $ = (id) => document.getElementById(id);
const SYSTEMS = ['x64', 'x86', 'arm64'];
const ARCH_NAMES = { x64: 'x64', x86: 'x86', arm64: 'ARM64' };
const OPTION_DEFAULTS = { silent: true, agree: true, noUpgrade: false, format: 'loop' };
const FORMAT_NOTES = {
  loop: 'Программы ставятся по очереди. Если одна не встанет, остальные всё равно установятся.',
  lines: 'Каждая программа отдельной строкой, лишнюю легко удалить. Если Терминал переспросит про вставку нескольких строк, соглашайтесь.',
  single: 'Самая короткая, нужен winget 1.5 или новее. Если winget не найдёт хоть одну программу, остальные из того же вызова тоже не поставит.',
};
/** Куда вставлять команду. Строку для cmd PowerShell не поймёт, а некоторые программы не ставятся от администратора. */
const WHERE = {
  powershell: {
    admin: 'в Терминал (администратор)', user: 'в обычный Терминал, без прав администратора', inUser: 'в обычном Терминале',
    openAdmin: 'Нажмите правой кнопкой на «Пуск» и выберите «Терминал (администратор)» или «Windows PowerShell (администратор)».',
    openUser: 'Нажмите правой кнопкой на «Пуск» и выберите «Терминал» или «Windows PowerShell», без слова «администратор».',
  },
  cmd: {
    admin: 'в командную строку (администратор)', user: 'в обычную командную строку, без прав администратора', inUser: 'в обычной командной строке',
    openAdmin: 'Нажмите «Пуск», напечатайте cmd и выберите «Запуск от имени администратора».',
    openUser: 'Нажмите «Пуск», напечатайте cmd и нажмите Enter.',
  },
};

/** Небольшая замена createElement: текст всегда вставляется как текст, не как HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}

const plural = (n, one, few, many) => {
  const a = n % 100, b = n % 10;
  return `${n.toLocaleString('ru-RU')} ${a > 10 && a < 15 ? many : b === 1 ? one : b > 1 && b < 5 ? few : many}`;
};
const programs = (n) => plural(n, 'программа', 'программы', 'программ');

const NUM = [0, 1, 2].map((digits) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: digits }));
function formatSize(bytes) {
  if (bytes == null) return 'размер неизвестен';
  const mb = bytes / 1048576;
  if (mb >= 1000) return `${NUM[2].format(mb / 1024)} ГБ`;
  return `${NUM[mb < 10 ? 1 : 0].format(mb)} МБ`;
}
/** Маленький установщик, который скачает остальное сам: его размер — только нижняя граница. */
const sizeText = (app, bytes) => (app.web && bytes != null ? `от ${formatSize(bytes)}` : formatSize(bytes));

/* ---------- Хранилище ---------- */
const store = {
  get(key) { try { return JSON.parse(localStorage.getItem(`box:${key}`)); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(`box:${key}`, JSON.stringify(value)); } catch { /* приватный режим: просто не запомним */ } },
};

/* ---------- Состояние ---------- */
const apps = new Map();       // ключ -> программа
let categories = [];
let packs = [];
let fullIndex = null;         // все пакеты winget, грузятся при первом поиске
let selected = new Map();     // ключ -> выбранная разрядность или null (по умолчанию)
let unchecked = [];           // пакеты не из каталога, которые ещё не сверены с индексом winget
const prefer = new Map();     // разрядность, выбранная ещё до галочки
let system = 'x64';
let shell = 'powershell';
let options = { ...OPTION_DEFAULTS };
let sort = 'pick';            // порядок программ внутри категорий
let popularOn = '';           // на какую дату собрана популярность

const choicesOf = (app) => archChoices(app, system);
const runnable = (app) => choicesOf(app) !== null;
function choiceOf(app) {
  const c = choicesOf(app);
  if (!c) return null;
  const arch = selected.has(app.id) ? selected.get(app.id) : prefer.get(app.id);
  return arch && c.choices.includes(arch) ? arch : c.byDefault;
}
const sizeOf = (app) => sizeFor(app, choiceOf(app), system);

/** Выбранные программы, которые запустятся на этой системе; системные компоненты — первыми. */
function picked() {
  const list = [...selected.keys()].map((k) => apps.get(k)).filter((a) => a && runnable(a));
  return [...list.filter((a) => a.cat === 'runtimes'), ...list.filter((a) => a.cat !== 'runtimes')];
}

/* ---------- Определение системы ---------- */
async function detectSystem() {
  try {
    const d = await navigator.userAgentData?.getHighEntropyValues(['architecture', 'bitness', 'platform']);
    if (d?.platform === 'Windows') {
      if (d.architecture === 'arm') return 'arm64';
      if (d.bitness === '32') return 'x86';
    }
  } catch { /* браузер не сообщает — остаётся x64 */ }
  return 'x64';
}

/* ---------- Кирпичики ---------- */
function icon(app, size = 44) {
  const letter = () => h('span', { class: 'ic letter', 'aria-hidden': 'true' }, (app.name.match(/[\p{L}\p{N}]/u) ?? ['?'])[0].toUpperCase());
  if (!app.icon) return letter();
  const img = h('img', { class: app.plate ? 'ic plate' : 'ic', src: app.icon, alt: '', width: size, height: size, loading: 'lazy', decoding: 'async' });
  img.addEventListener('error', () => img.replaceWith(letter()), { once: true });
  return img;
}

const cleanVersion = (v) => (v && v !== 'Unknown' ? v.replace(/^(\d+(?:\.\d+){2})(?!\d)[.\w-]{8,}$/, '$1') : null);

let uid = 0;
function appRow(app) {
  const id = `app-${++uid}`;
  const box = h('input', { type: 'checkbox', id, onchange: () => toggle(app.id, box.checked) });
  const meta = h('div', { class: 'meta' });
  const size = h('div', { class: 'size' });
  let select = null, builtFor = null;
  const version = cleanVersion(app.version);
  const row = h('li', { class: 'app' }, icon(app), h('label', { htmlFor: id }, app.name), box, app.desc && h('p', { class: 'desc' }, app.desc), meta, size);
  // Подпись карточки накрывает её целиком, поэтому всплывающая подсказка живёт на самой карточке.
  row.title = [version !== app.version && version && `Версия ${app.version}`, app.web && 'Установщик маленький, остальное программа скачает из интернета'].filter(Boolean).join('. ');

  row.sync = () => {
    const c = choicesOf(app);
    const on = selected.has(app.id);
    box.checked = on && c !== null;
    box.disabled = !c;
    row.classList.toggle('is-in', on && c !== null);
    row.classList.toggle('is-off', !c);
    const bytes = c && sizeOf(app);
    size.textContent = bytes == null ? '' : sizeText(app, bytes);
    // Список разрядностей пересоздаём, только когда сменилась система: иначе он теряет фокус.
    if (builtFor === system) {
      if (select) select.value = choiceOf(app);
      return;
    }
    builtFor = system;
    select = null;
    meta.replaceChildren();
    if (app.custom) meta.append(h('span', { class: 'id' }, app.id));
    if (version) meta.append(h('span', { class: 'ver' }, version));
    if (!c) {
      meta.append(h('span', {}, `нет версии для ${system === 'x86' ? '32-разрядной Windows' : 'этой Windows'}`));
      return;
    }
    if (c.choices.length > 1) {
      select = h('select', { 'aria-label': `Разрядность: ${app.name}`, onchange: () => setArch(app.id, select.value) },
        c.choices.map((a) => h('option', { value: a }, a === 'all' ? c.choices.slice(1).map((x) => ARCH_NAMES[x]).join(' + ') : ARCH_NAMES[a])));
      select.value = choiceOf(app);
      meta.append(select);
    } else if (c.choices[0] === 'x86' && system !== 'x86') meta.append(h('span', {}, 'только x86'));
  };
  row.app = app;
  return row;
}

/* ---------- Изменение набора ---------- */
function toggle(key, on, { quiet = false } = {}) {
  if (on) selected.set(key, prefer.get(key) ?? null);
  else selected.delete(key);
  if (!quiet) changed([key]);
}
function setArch(key, arch) {
  const value = arch === choicesOf(apps.get(key))?.byDefault ? null : arch;
  prefer.set(key, value);
  if (selected.has(key)) selected.set(key, value);
  changed([key]);
}
function replaceAll(next) {
  selected = next;
  for (const [key, arch] of next) if (arch) prefer.set(key, arch);
  changed();
}
/** Возвращает только то, что убрали: добавленное после этого остаётся. */
function restore(before, removed) {
  const next = new Map();
  for (const [key, arch] of before) if (selected.has(key)) next.set(key, selected.get(key)); else if (removed.has(key)) next.set(key, arch);
  for (const [key, arch] of selected) if (!next.has(key)) next.set(key, arch);
  replaceAll(next);
}
/** Убирает программы и предлагает вернуть. */
function takeOut(keys, text) {
  const before = new Map(selected);
  const removed = new Set(keys.filter((k) => selected.delete(k)));
  changed([...removed]);
  toast(text, 'Вернуть', () => restore(before, removed));
}

function changed(keys) {
  if (fragileToast) hideToast();
  store.set('set', encodeSet([...selected, ...unchecked]));
  sync(keys);
}

/* ---------- Каталог ---------- */
let rows = [];
const packViews = [];

function renderCatalog() {
  const holder = $('catalog');
  holder.replaceChildren();
  const rail = $('rail');
  const jump = $('jump');
  jump.append(h('option', { value: 'packs' }, 'Готовые наборы'));
  rail.append(h('li', {}, h('a', { href: '#packs' }, h('span', {}, 'Готовые наборы'))));
  let lastGroup = null;
  for (const cat of categories) {
    const list = cat.apps.map((a) => appRow(a));
    rows.push(...list);
    const all = h('button', { type: 'button', class: 'link', onclick: () => {
      const usable = cat.apps.filter(runnable);
      const on = !usable.every((a) => selected.has(a.id));
      const touched = usable.filter((a) => selected.has(a.id) !== on).map((a) => a.id);
      for (const key of touched) toggle(key, on, { quiet: true });
      changed(touched);
    } });
    cat.list = h('ul', { class: 'apps' }, list);
    const section = h('section', { class: 'cat', id: `c-${cat.slug}`, 'aria-labelledby': `t-${cat.slug}` },
      h('div', { class: 'head' }, h('h2', { id: `t-${cat.slug}` }, cat.name), all), cat.list);
    cat.section = section;
    cat.rows = list;
    cat.badge = h('b', { hidden: true });
    cat.link = h('a', { href: `#c-${cat.slug}` }, h('span', {}, cat.name), cat.badge);
    cat.all = all;
    cat.syncAll = () => {
      const usable = cat.apps.filter(runnable);
      all.textContent = usable.length && usable.every((a) => selected.has(a.id)) ? 'Снять все' : 'Отметить все';
    };
    rail.append(h('li', { class: cat.group !== lastGroup && 'gap' }, cat.link));
    lastGroup = cat.group;
    jump.append(h('option', { value: `c-${cat.slug}` }, cat.name));
    holder.append(section);
  }

  // Подсветка текущей категории в колонке слева
  const seen = new Set();
  const marks = [{ section: $('packs'), link: rail.querySelector('a') }, ...categories];
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) e.isIntersecting ? seen.add(e.target) : seen.delete(e.target);
    const current = marks.find((m) => seen.has(m.section));
    if (!current) return;
    for (const m of marks) m.link.setAttribute('aria-current', String(m === current));
    const box = rail.parentElement, top = current.link.offsetTop;
    if (top < box.scrollTop + 60 || top > box.scrollTop + box.clientHeight - 60) box.scrollTop = top - box.clientHeight / 2;
    jump.value = current.section.id;
  }, { rootMargin: `-${document.querySelector('.finder').offsetHeight + 24}px 0px -50% 0px` });
  for (const m of marks) io.observe(m.section);
}

/* ---------- Порядок ---------- */
/** Точный размер, потом «от …» (сколько докачается, неизвестно), потом без размера. */
const sizeGroup = (app) => (!runnable(app) || sizeOf(app) == null ? 2 : app.web ? 1 : 0);
const bySize = (sign) => (a, b) => sizeGroup(a) - sizeGroup(b) || sign * ((sizeOf(a) ?? 0) - (sizeOf(b) ?? 0));
const SORTS = {
  pick: { note: '' },
  popular: {
    get note() { return `Внутри каждой категории, по загрузкам через winstall.app на ${popularOn}. Для программ из Microsoft Store и программ Яндекса место примерное, программы без данных в конце.`; },
    compare: (a, b) => (b.popular ?? -1) - (a.popular ?? -1),
  },
  light: { note: 'Внутри каждой категории сначала лёгкие. Программы с пометкой «от» стоят ниже: они докачивают остальное, и полный размер неизвестен.', compare: bySize(1) },
  heavy: { note: 'Внутри каждой категории сначала тяжёлые. Программы с пометкой «от» стоят ниже: они докачивают остальное, и полный размер неизвестен.', compare: bySize(-1) },
};
/** Переставляет программы внутри категорий. При смене разрядности одной программы не вызывается: строка убежала бы из-под руки. */
function arrange() {
  const { note, compare } = SORTS[sort];
  for (const cat of categories) cat.list.append(...(compare ? [...cat.rows].sort((a, b) => compare(a.app, b.app)) : cat.rows));
  $('sort-note').textContent = note;
  $('sort-note').hidden = !note;
}

/* ---------- Наборы ---------- */
let openPack = null;

/** Состав открывается под своим рядом карточек, во всю ширину: сами карточки не сдвигаются и дыр в сетке нет. */
function placePanel() {
  if (!openPack) return;
  const { card, panel } = openPack;
  const columns = getComputedStyle($('pack-grid')).gridTemplateColumns.split(' ').length;
  const row = Math.floor(packs.indexOf(openPack) / columns);
  panel.style.order = Math.min((row + 1) * columns, packs.length) * 2 - 1;
  panel.style.setProperty('--notch', `${card.offsetLeft - $('pack-grid').offsetLeft + card.offsetWidth / 2}px`);
}
function showPack(pack) {
  const was = openPack;
  const top = pack?.card.getBoundingClientRect().top;
  openPack = pack;
  for (const p of [was, pack]) {
    if (!p) continue;
    const on = p === pack;
    p.panel.hidden = !on;
    p.card.classList.toggle('is-open', on);
    p.opener.setAttribute('aria-expanded', String(on));
  }
  placePanel();
  if (!pack) return;
  // Закрылся состав набора выше: возвращаем карточку туда, где на неё нажали, и показываем её состав.
  scrollBy(0, pack.card.getBoundingClientRect().top - top);
  // Карточка была выше экрана (пришли из сообщения): показываем состав с начала, а не с конца.
  pack.panel.scrollIntoView({ block: top < 0 ? 'start' : 'nearest' });
}

function renderPacks() {
  for (const pack of packs) {
    // Шесть одинаковых значков Visual C++ ничего не говорят о наборе: из каждой серии версий берём один
    const kinds = [...new Map([...pack.apps].reverse().map((a) => [a.name.replace(/\s*\d.*$/, ''), a])).values()].reverse();
    const strip = h('div', { class: 'strip', 'aria-hidden': 'true' }, kinds.map((a) => icon(a, 26)));
    const weight = h('span', { class: 'pack-weight' });
    const count = h('span', { class: 'pack-count' });
    const add = h('button', { type: 'button' });
    const panelId = `pack-${pack.slug}`;
    const items = pack.apps.map((app) => {
      const box = h('input', { type: 'checkbox', onchange: () => toggle(app.id, box.checked) });
      const size = h('span', { class: 'size' });
      const el = h('label', { class: 'pack-item' }, box, icon(app, 24), h('span', { class: 'name' }, app.name), size);
      el.sync = () => {
        box.disabled = !runnable(app);
        box.checked = selected.has(app.id) && runnable(app);
        size.textContent = runnable(app) && sizeOf(app) != null ? sizeText(app, sizeOf(app)) : '';
      };
      return el;
    });
    // Название — кнопка, которая накрывает всю карточку: нажатие в любом месте показывает состав.
    pack.opener = h('button', { type: 'button', class: 'pack-open', 'aria-expanded': 'false', 'aria-controls': panelId, onclick: () => showPack(openPack === pack ? null : pack) }, pack.name);
    pack.panel = h('div', { class: 'pack-panel', id: panelId, role: 'group', 'aria-label': `Состав набора «${pack.name}»`, hidden: true }, items);
    pack.card = h('article', { class: 'pack' }, h('h3', {}, pack.opener), h('p', {}, pack.desc), strip,
      h('div', { class: 'pack-foot' }, h('div', { class: 'pack-info' }, weight, count), add));
    pack.card.style.order = packs.indexOf(pack) * 2;
    const usable = () => pack.apps.filter(runnable);
    const isFull = (p) => p.apps.filter(runnable).every((a) => selected.has(a.id));
    pack.add = () => {
      const missing = usable().filter((a) => !selected.has(a.id)).map((a) => a.id);
      for (const key of missing) toggle(key, true, { quiet: true });
      changed(missing);
      toast(`Набор «${pack.name}» в коробке`, openPack === pack ? null : 'Убрать лишнее', () => {
        openBox(false);
        leaveSearch();
        showPack(pack);
        pack.opener.focus({ preventScroll: true });
      });
    };
    add.addEventListener('click', () => {
      if (!isFull(pack)) { pack.add(); return; }
      // Не трогаем то, что входит в другой набор, который тоже добавлен целиком.
      const keep = new Set(packs.filter((p) => p !== pack && isFull(p)).flatMap((p) => p.apps.map((a) => a.id)));
      const extra = pack.apps.map((a) => a.id).filter((k) => selected.has(k) && !keep.has(k));
      if (extra.length) takeOut(extra, `Набор «${pack.name}» убран`);
      else toast('Эти программы входят и в другие добавленные наборы, поэтому остались в коробке.');
    });
    const own = new Set(pack.apps.map((a) => a.id));
    packViews.push({
      has: (key) => own.has(key),
      sync() {
        const list = usable();
        const left = list.filter((a) => !selected.has(a.id)).length;
        const total = list.reduce((s, a) => s + (sizeOf(a) ?? 0), 0);
        weight.replaceChildren(`${list.some((a) => a.web || sizeOf(a) == null) ? 'от ' : ''}${formatSize(total)}`);
        count.textContent = programs(list.length);
        add.className = left ? 'accent' : 'soft';
        add.textContent = !left ? 'Убрать' : left === list.length ? 'Добавить' : `Добавить ${left}`;
        add.setAttribute('aria-label', `${add.textContent}${left && left < list.length ? ' недостающих' : ''}: набор «${pack.name}»`);
        items.forEach((i) => i.sync());
      },
    });
    $('pack-grid').append(pack.card, pack.panel);
  }
  new ResizeObserver(placePanel).observe($('pack-grid'));
}

/* ---------- Коробка ---------- */
const tiles = new Map();
let crateSize = { w: 0, h: 0 };

function layoutCrate(list) {
  const crate = $('crate');
  const pad = 8, gap = 4;
  const w = crateSize.w - pad * 2 + gap, h2 = crateSize.h - pad * 2 + gap;
  const sorted = list.map((app) => ({ app, size: sizeOf(app) })).sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
  const rects = treemap(withFloor(sorted.map((s) => s.size), Math.min(0.018, 0.6 / Math.max(sorted.length, 1))).sort((a, b) => b - a), w, h2);
  const alive = new Set();
  sorted.forEach(({ app, size }, i) => {
    alive.add(app.id);
    let tile = tiles.get(app.id);
    if (!tile) {
      const say = () => { $('hint').textContent = `${app.name}, ${sizeText(app, sizeOf(app))}. Нажмите, чтобы убрать.`; };
      tile = h('button', { type: 'button', class: 'tile is-new', onmouseenter: say, onfocus: () => tile.matches(':focus-visible') && say(), onmouseleave: hintDefault, onblur: hintDefault,
        onclick: () => remove(app.id) }, icon(app));
      tiles.set(app.id, tile);
      crate.append(tile);
    }
    const r = rects[i];
    const tw = Math.max(r.w - gap, 4), th = Math.max(r.h - gap, 4);
    Object.assign(tile.style, { width: `${tw}px`, height: `${th}px`, transform: `translate(${pad + r.x}px, ${pad + r.y}px)` });
    const roomy = tw > 84 && th > 104;
    const px = Math.max(10, Math.min(roomy ? 44 : 38, tw - 8, th - 8));
    const ic = tile.querySelector('.ic');
    Object.assign(ic.style, { width: `${px}px`, height: `${px}px`, fontSize: `${Math.round(px * 0.6)}px`, borderRadius: `${Math.round(px * 0.2)}px` });
    tile.querySelectorAll('b, i').forEach((n) => n.remove());
    if (roomy) tile.append(h('b', {}, app.name), ...(size == null ? [] : [h('i', {}, sizeText(app, size))]));
    tile.setAttribute('aria-label', `Убрать ${app.name}, ${sizeText(app, size)}`);
  });
  for (const [key, tile] of tiles) if (!alive.has(key)) { tile.remove(); tiles.delete(key); }
}

let hintText = '';
const hintDefault = () => { $('hint').textContent = hintText; };

/** Убирает программу из коробки. Кнопка исчезает вместе с ней, поэтому фокус переходит на соседнюю. */
function remove(key) {
  const now = document.activeElement;
  const group = now?.closest('#crate') ? '#crate .tile' : now?.closest('#picked') ? '#picked button' : null;
  const at = group ? [...document.querySelectorAll(group)].indexOf(now) : -1;
  takeOut([key], `${apps.get(key).name}: убрано`);
  if (at < 0) return;
  const left = document.querySelectorAll(group);
  focusBox(left[Math.min(at, left.length - 1)]);
}
/** Ставит фокус на элемент коробки, а если его нет — на первую кнопку пустой коробки. */
function focusBox(el = $('crate').querySelector('.empty button, .tile')) {
  if (el?.checkVisibility?.() === false) el = $('box-bar');
  el?.focus({ preventScroll: true });
}

function currentItems(list) {
  return list.flatMap((app) => toItems(app, choiceOf(app), system));
}

let plan = { admin: [], user: [] };
function syncBox() {
  const list = picked();
  const items = currentItems(list);
  const sizes = list.map(sizeOf);
  const total = sizes.reduce((a, b) => a + (b ?? 0), 0);
  const unknown = sizes.filter((s) => s == null).length;
  const web = list.filter((a) => a.web && sizeOf(a) != null).length;
  const n = list.length;
  const atLeast = web + unknown > 0;

  $('weight').replaceChildren(...(n && unknown === n ? ['? МБ'] : [atLeast && h('small', {}, 'от '), formatSize(total)].filter(Boolean)));
  $('count').textContent = n ? programs(n) : 'Коробка пуста';
  $('clear').hidden = !n;
  $('bar-text').textContent = !n ? 'Коробка пуста' : unknown === n ? programs(n) : `${programs(n)}, ${atLeast ? 'от ' : ''}${formatSize(total)}`;
  hintText = !n ? '' : [
    web && `${plural(web, 'программа докачает', 'программы докачают', 'программ докачают')} остальное из интернета.`,
    unknown && `${plural(unknown, 'программа', 'программы', 'программ')} без размера.`,
  ].filter(Boolean).join(' ') || 'Чем больше плитка, тем тяжелее установщик.';

  let empty = $('crate').querySelector('.empty');
  if (!n && !empty) {
    empty = h('div', { class: 'empty' }, h('p', {}, 'Отметьте программы в каталоге или начните с набора:'),
      h('div', {}, packs.slice(0, 3).map((p) => h('button', { type: 'button', onclick: () => { p.add(); focusBox(); } }, p.name))));
    $('crate').append(empty);
  } else if (n) empty?.remove();
  layoutCrate(list);
  hintDefault();

  $('list-fold').hidden = !n;
  $('picked').replaceChildren(...list.map((app) => h('li', {}, icon(app, 26), h('span', { class: 'name' }, app.name),
    h('span', { class: 'size' }, sizeOf(app) == null ? '' : sizeText(app, sizeOf(app))),
    h('button', { type: 'button', 'aria-label': `Убрать ${app.name}`, onclick: () => remove(app.id) }, 'Убрать'))));

  plan = buildPlan(items, options, shell);
  const onlyUser = !plan.admin.length && plan.user.length > 0;
  const main = onlyUser ? plan.user : plan.admin;
  $('command').textContent = n ? joinLines(main, shell, options.format) : 'winget install …';
  const fits = fitsShell(main, shell, options.format);
  $('too-long').hidden = fits;
  const names = list.filter((a) => a.noAdmin).map((a) => a.name).join(', ');
  $('user-part').hidden = !plan.user.length;
  const where = WHERE[shell];
  $('user-note').textContent = onlyUser
    ? `${names}: запускайте ${where.inUser}, без прав администратора.`
    : `${names}: не ставится от администратора. Выполните отдельно ${where.inUser}:`;
  $('howto-open').textContent = onlyUser ? where.openUser : where.openAdmin;
  $('user-command').hidden = $('copy-user').hidden = onlyUser;
  $('user-command').textContent = joinLines(plan.user, shell, options.format);
  // Вопрос о лицензии прочитал бы следующую вставленную строку как ответ, и та программа не поставилась бы.
  $('format-note').textContent = FORMAT_NOTES[options.format]
    + (options.format === 'lines' && !options.agree ? ' Включите «Принимать лицензии автоматически», иначе вопрос winget о лицензии собьёт следующие строки.' : '');
  for (const id of ['download', 'share']) $(id).disabled = !n;
  $('copy').disabled = !n || !fits;
}

/** Обновляет страницу; если известно, какие программы изменились, трогает только их. */
function sync(keys) {
  const only = keys && new Set(keys);
  for (const r of rows) if (!only || only.has(r.app.id)) r.sync();
  for (const p of packViews) if (!only || keys.some(p.has)) p.sync();
  for (const cat of categories) {
    const n = cat.apps.filter((a) => selected.has(a.id) && runnable(a)).length;
    cat.badge.hidden = !n;
    cat.badge.textContent = n;
    cat.badge.title = `В коробке: ${n}`;
    cat.syncAll();
  }
  syncBox();
}

/* ---------- Поиск ---------- */
const fold = (s) => s.toLowerCase().replaceAll('ё', 'е');
const KEYS_EN = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`";
const KEYS_RU = 'йцукенгшщзхъфывапролджэячсмитьбюё';
const swapLayout = (s) => [...s].map((c) => {
  const en = KEYS_EN.indexOf(c), ru = KEYS_RU.indexOf(c);
  return en >= 0 ? KEYS_RU[en] : ru >= 0 ? KEYS_EN[ru] : c;
}).join('');

let moreShown = 0;
let moreFound = [];
let searchTurn = 0;

function matches(query) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  return (hay) => words.every((w) => hay.includes(w));
}

async function search() {
  const turn = ++searchTurn;
  const query = $('search').value.trim();
  const active = query.length > 0;
  // Слово, набранное не в той раскладке, ищем и в каталоге, и в полном списке winget.
  const other = query.length > 2 ? swapLayout(query.toLowerCase()) : null;
  let used = query;
  const inCatalog = (q) => { const has = matches(q); return categories.some((c) => c.apps.some((a) => has(a.hay))); };
  if (other && !inCatalog(query) && inCatalog(other)) used = other;
  const test = matches(used);
  let found = 0;
  for (const cat of categories) {
    let here = 0;
    for (const r of cat.rows) {
      const ok = !active || test(r.app.hay);
      r.hidden = !ok;
      if (ok) here++;
    }
    cat.section.hidden = !here;
    cat.all.hidden = active;
    found += here;
  }
  $('packs').hidden = active;
  // Искали из середины каталога: возвращаемся к началу результатов.
  const finder = document.querySelector('.finder');
  if (active && scrollY > finder.previousElementSibling.offsetHeight) scrollTo(0, finder.previousElementSibling.offsetHeight);
  const more = $('more');
  $('nothing').hidden = true;
  if (!active) {
    more.hidden = true;
    clearMore();
    $('found').textContent = '';
    return;
  }
  if (query.length < 2) { more.hidden = true; $('found').textContent = `В каталоге: ${found}`; return; }

  if (!found && !fullIndex) showNothing('Ищу в полном списке winget…');
  try {
    await loadIndex();
  } catch {
    if (turn !== searchTurn) return;
    $('nothing').hidden = true;
    more.hidden = true;
    $('found').textContent = `В каталоге: ${found}`;
    if (!found) showNothing(`В каталоге нет «${query}», а полный список winget не загрузился. Проверьте интернет и повторите поиск.`);
    return;
  }
  if (turn !== searchTurn) return;
  $('nothing').hidden = true;
  moreFound = findInIndex(used);
  if (!found && !moreFound.length && other) moreFound = findInIndex(other);
  clearMore();
  moreShown = 0;
  more.hidden = !moreFound.length;
  showMore();
  if (found || moreFound.length) $('found').textContent = `В каталоге: ${found}${moreFound.length ? `, ещё в winget: ${moreFound.length}` : ''}`;
  else showNothing(`В winget нет пакета «${query}». Попробуйте английское название или имя издателя.`);
}
function findInIndex(query) {
  const q = fold(query), test = matches(query), first = q.split(/\s+/)[0];
  const rank = (p) => (fold(p[0]) === q || fold(p[1]) === q ? 0 : fold(p[1]).startsWith(first) ? 1 : 2);
  return fullIndex.list
    .filter((p) => !fullIndex.inCatalog.has(p[0].toLowerCase()) && test(p[2]))
    .sort((a, b) => rank(a) - rank(b) || a[2].length - b[2].length);
}
function clearMore() {
  rows = rows.filter((r) => !r.app.custom);
  $('more-list').replaceChildren();
}
function showNothing(text) {
  $('nothing').textContent = $('found').textContent = text;
  $('nothing').hidden = false;
}
function showMore() {
  const next = moreFound.slice(moreShown, moreShown + 24).map((p) => appRow(customApp(p[0])));
  moreShown += next.length;
  rows.push(...next);
  $('more-list').append(...next);
  next.forEach((r) => r.sync());
  $('more-next').hidden = moreShown >= moreFound.length;
  $('more-next').textContent = `Показать ещё (${(moreFound.length - moreShown).toLocaleString('ru-RU')})`;
}

let indexPromise;
function loadIndex() {
  indexPromise ??= fetch('data/index.json')
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then((raw) => {
      const inCatalog = new Set();
      for (const a of apps.values()) for (const id of a.variants ? Object.values(a.variants) : [a.id]) inCatalog.add(id.toLowerCase());
      const list = raw.filter(([id]) => isSafeId(id)).map(([id, name]) => [id, name ?? id, fold(`${name ?? ''} ${id}`)]);
      fullIndex = { list, byId: new Map(list.map((p) => [p[0], p])), inCatalog };
    })
    .catch((e) => { indexPromise = undefined; throw e; });
  return indexPromise;
}
function customApp(id) {
  if (!apps.has(id)) {
    const p = fullIndex.byId.get(id);
    if (!p) return null;
    apps.set(id, { id, name: p[1], arch: { any: null }, custom: true, hay: p[2], source: 'winget' });
  }
  return apps.get(id);
}

/** Делит набор на программы каталога и остальные ID: их сверяют с индексом winget, прежде чем брать. */
function splitSet(text) {
  const known = new Map(), rest = [];
  for (const [key, arch] of decodeSet(text)) apps.has(key) ? known.set(key, arch) : rest.push([key, null]);
  return { known, rest };
}

/** Открывает набор: программы каталога сразу, остальные — когда загрузится индекс. */
async function openSet(known, rest) {
  unchecked = rest;
  replaceAll(known);
  if (!rest.length) return;
  try {
    await loadIndex();
  } catch {
    if (unchecked.length) toast(`${programs(unchecked.length)} не из каталога пока не показать: список winget не загрузился. Набор сохранён, обновите страницу позже.`);
    return;
  }
  const mine = unchecked;
  if (!mine.length) return; // пока грузился индекс, набор заменили или очистили
  unchecked = [];
  for (const [key] of mine) if (customApp(key) && !selected.has(key)) selected.set(key, null);
  changed();
}

/* ---------- Действия ---------- */
let toastTimer;
let fragileToast = false;   // «Вернуть мой» после других изменений стёрло бы их, поэтому сообщение прячем
function hideToast() {
  const had = $('toast').contains(document.activeElement);
  $('toast').hidden = true;
  fragileToast = false;
  if (had) focusBox();
}
function toast(text, action, run, { fragile = false } = {}) {
  const el = $('toast');
  fragileToast = fragile;
  const [span, button] = el.children;
  el.hidden = false;
  span.textContent = text;
  button.hidden = !action;
  button.textContent = action ?? '';
  button.onclick = () => { fragileToast = false; run?.(); hideToast(); };
  clearTimeout(toastTimer);
  const later = () => { toastTimer = setTimeout(() => (el.matches(':hover, :focus-within') ? later() : hideToast()), action ? 8000 : 4500); };
  later();
}

async function copyText(text, from) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const range = document.createRange();
    range.selectNodeContents(from);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    try { return document.execCommand('copy'); } catch { return false; }
  }
}
async function copyCommand(lines, from, done) {
  const ok = await copyText(joinLines(lines, shell, options.format), from);
  toast(ok ? done : 'Браузер не дал скопировать. Команда выделена: нажмите Ctrl+C.');
  if (ok) $('howto').open = true;
}

function shareUrl() {
  const url = new URL(location.href);
  url.search = '';
  url.hash = `set=${encodeSet([...selected].filter(([k]) => apps.has(k) && runnable(apps.get(k))))}`;
  return url.href;
}

/** Переход к категории или набору отменяет поиск, иначе раздел может быть скрыт. */
function leaveSearch() {
  if (!$('search').value) return;
  $('search').value = '';
  search();
}

function bind() {
  $('search').addEventListener('input', search);
  $('more-next').addEventListener('click', showMore);
  $('rail').addEventListener('click', leaveSearch);
  $('jump').addEventListener('change', () => { leaveSearch(); document.getElementById($('jump').value)?.scrollIntoView(); });
  document.addEventListener('keydown', (e) => {
    const typing = e.target.closest?.('input:not([type=checkbox]):not([type=radio]), select, textarea');
    if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey) { e.preventDefault(); $('search').focus(); }
    if (e.key === 'Escape' && $('box').classList.contains('is-open')) openBox(false);
  });
  $('system').addEventListener('change', (e) => {
    system = e.target.value;
    store.set('system', system);
    sync();
    if (sort === 'light' || sort === 'heavy') arrange();
    const note = misfits();
    if (note) toast(note);
  });
  for (const el of document.querySelectorAll('[data-opt]')) {
    el.checked = options[el.dataset.opt];
    el.addEventListener('change', () => {
      options[el.dataset.opt] = el.checked;
      store.set('options', options);
      syncBox();
    });
  }
  // Раскрытый раздел не должен остаться под закреплёнными кнопками. Каталог при этом стоит на месте.
  for (const el of document.querySelectorAll('.box details')) {
    el.addEventListener('toggle', () => {
      if (!el.open) return;
      const y = scrollY;
      el.scrollIntoView({ block: 'nearest' });
      scrollTo(scrollX, y);
    });
  }
  $('format').value = options.format;
  $('format').addEventListener('change', (e) => { options.format = e.target.value; store.set('options', options); syncBox(); });
  $('sort').value = sort;
  $('sort').addEventListener('change', (e) => { sort = e.target.value; store.set('sort', sort); arrange(); });
  for (const el of document.querySelectorAll('[name=shell]')) {
    el.checked = el.value === shell;
    el.addEventListener('change', () => { shell = el.value; store.set('shell', shell); syncBox(); });
  }
  $('clear').addEventListener('click', () => {
    unchecked = [];
    takeOut([...selected.keys()], 'Коробка пуста');
    focusBox();
  });
  $('copy').addEventListener('click', () => {
    const where = WHERE[shell], admin = plan.admin.length > 0;
    $('howto-open').textContent = admin ? where.openAdmin : where.openUser;
    copyCommand(admin ? plan.admin : plan.user, $('command'), `Команда скопирована. Вставьте её ${admin ? where.admin : where.user}.`);
  });
  $('copy-user').addEventListener('click', () => {
    $('howto-open').textContent = WHERE[shell].openUser; // инструкция откроется сама и должна говорить об этой команде
    copyCommand(plan.user, $('user-command'), `Скопировано. Вставьте ${WHERE[shell].user}.`);
  });
  $('download').addEventListener('click', () => {
    const blob = new Blob([buildCmdFile(currentItems(picked()), options)], { type: 'application/octet-stream' });
    const a = h('a', { href: URL.createObjectURL(blob), download: 'korobka-install.cmd' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    toast('Файл скачан. Откройте его двойным щелчком.');
  });
  $('share').addEventListener('click', async () => {
    const url = shareUrl();
    if (matchMedia('(pointer: coarse)').matches && navigator.share) {
      try { await navigator.share({ title: document.title, url }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const ghost = h('span', { class: 'sr' }, url);
    document.body.append(ghost);
    toast((await copyText(url, ghost)) ? 'Ссылка скопирована. По ней откроется этот же набор.' : 'Браузер не дал скопировать ссылку.');
    ghost.remove();
  });

  // С телефона команду не запустить: главной кнопкой становится отправка набора на компьютер.
  if (matchMedia('(pointer: coarse)').matches && !/Windows/.test(navigator.userAgent)) {
    const share = $('share'), copy = $('copy');
    copy.replaceWith(h('p', { class: 'away' }, 'Команда нужна на компьютере с Windows. Отправьте туда ссылку на этот набор.'), share);
    share.className = 'main-action';
    share.textContent = 'Отправить ссылку';
    copy.className = 'ghost';
    document.querySelector('.actions').prepend(copy);
  }

  new ResizeObserver(([entry]) => {
    crateSize = { w: entry.contentRect.width, h: entry.contentRect.height };
    layoutCrate(picked());
  }).observe($('crate'));
  addEventListener('hashchange', openFromLink);
}

/** То, что работает и до загрузки каталога: тема и открытие коробки на телефоне. */
function bindShell() {
  $('box-bar').addEventListener('click', () => openBox(!$('box').classList.contains('is-open')));
  // Повернули планшет или растянули окно: коробка снова сбоку, каталог должен отвечать.
  matchMedia('(max-width: 899px)').addEventListener('change', (e) => { if (!e.matches) openBox(false); });

  const theme = $('theme');
  const dark = matchMedia('(prefers-color-scheme: dark)');
  let own = false;
  try { own = ['light', 'dark'].includes(localStorage.getItem('box:theme')); } catch { /* хранилище закрыто */ }
  const show = (next) => {
    document.documentElement.dataset.theme = next;
    theme.textContent = next === 'dark' ? 'Светлая тема' : 'Тёмная тема';
    document.querySelector('meta[name=theme-color]').content = getComputedStyle(document.documentElement).getPropertyValue('--side').trim();
  };
  theme.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    show(next);
    own = true;
    try { localStorage.setItem('box:theme', next); } catch { /* не запомним */ }
  });
  // Пока человек не выбрал тему сам, следуем за системой.
  dark.addEventListener('change', () => { if (!own) show(dark.matches ? 'dark' : 'light'); });
  show(document.documentElement.dataset.theme);
}

/** Что из набора не поставить на выбранной Windows. */
function misfits() {
  const lost = [...selected.keys()].map((k) => apps.get(k)).filter((a) => a && !runnable(a));
  return lost.length ? `Для этой Windows нет версии: ${lost.map((a) => a.name).join(', ')}.` : '';
}

function openBox(on) {
  const inside = $('box-body').contains(document.activeElement);
  $('box').classList.toggle('is-open', on);
  document.body.classList.toggle('box-open', on);
  $('main').inert = on;
  $('box-bar').setAttribute('aria-expanded', String(on));
  $('bar-action').textContent = on ? 'К каталогу' : 'Открыть';
  if (!on && inside) $('box-bar').focus();
}

async function openFromLink() {
  const text = location.hash.match(/^#set=(.*)$/)?.[1];
  if (text == null) return;
  const { known: set, rest } = splitSet(text);
  if (rest.length) {
    try {
      await loadIndex();
    } catch {
      // Адрес не трогаем: после обновления страницы ссылка откроется целиком.
      toast('Список winget не загрузился, поэтому набор из ссылки не открыть. Проверьте интернет и обновите страницу.');
      return;
    }
    for (const [key] of rest) if (customApp(key)) set.set(key, null);
  }
  history.replaceState(null, '', location.pathname + location.search);
  if (!set.size) { toast('В ссылке нет программ, которые есть в winget.'); return; }
  const before = selected, beforeRest = unchecked;
  unchecked = [];
  replaceAll(set);
  const missing = splitSet(text).rest.filter(([key]) => !set.has(key)).length;
  const message = [`Открыт набор по ссылке: ${programs(picked().length)}.`, missing && `Не найдено: ${missing}.`, misfits()].filter(Boolean).join(' ');
  if (before.size || beforeRest.length) toast(message, 'Вернуть мой', () => openSet(before, beforeRest), { fragile: true });
  else toast(message);
}

const longDate = (day) => `${new Date(`${day}T00:00:00`).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }).replace(/\s?г\.$/, '')} года`;
function renderFooter(data) {
  const repo = location.hostname.match(/^([\w-]+)\.github\.io$/);
  const first = location.pathname.split('/')[1];
  $('footer').append(
    h('p', {}, `Версии и размеры взяты из манифестов winget, обновлено ${longDate(data.updated)}. Размер показан для установщика: на диске программа займёт больше.`),
    h('p', {}, 'Порядок по популярности составлен по данным каталога ', h('a', { href: 'https://winstall.app/' }, 'winstall.app'), '.'),
    h('p', {}, 'Сайт не хранит и не раздаёт программы: winget скачивает их у издателей и сверяет контрольную сумму. Названия и логотипы принадлежат их владельцам. ',
      repo && h('a', { href: `https://github.com/${repo[1]}/${first || `${repo[1]}.github.io`}` }, 'Исходный код на GitHub')));
}

/* ---------- Запуск ---------- */
async function start() {
  $('catalog').replaceChildren(h('p', { class: 'loading' }, 'Загружаю каталог…'));
  const load = (url) => fetch(url).then((r) => { if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`); return r.json(); });
  const [catalog, data] = await Promise.all([load('catalog/catalog.json'), load('data/apps.json')]);
  categories = catalog.categories.map((c) => ({
    slug: c.slug, name: c.name, group: c.group,
    apps: c.apps.filter((a) => data.apps[a.id] && !data.apps[a.id].gone).map((a) => {
      // Библиотеки (Visual C++) нужны во всех разрядностях сразу, обычным программам хватает одной.
      const app = { source: 'winget', ...a, ...data.apps[a.id], cat: c.slug, together: Boolean(a.variants) && c.slug === 'runtimes' };
      app.hay = fold([a.name, a.desc, a.search, a.id, c.name, ...Object.values(a.variants ?? {})].join(' '));
      apps.set(a.id, app);
      return app;
    }),
  })).filter((c) => c.apps.length);
  packs = catalog.packs.map((p) => ({ ...p, apps: p.apps.map((id) => apps.get(id)).filter(Boolean) })).filter((p) => p.apps.length);

  popularOn = longDate(data.popularOn);

  const savedSystem = store.get('system');
  system = SYSTEMS.includes(savedSystem) ? savedSystem : await detectSystem();
  $('system').value = system;
  shell = store.get('shell') === 'cmd' ? 'cmd' : 'powershell';
  const saved = store.get('options') ?? {};
  for (const k of ['silent', 'agree', 'noUpgrade']) if (k in saved) options[k] = Boolean(saved[k]);
  if (FORMATS.includes(saved.format)) options.format = saved.format;
  else if (saved.single === true) options.format = 'single'; // так этот выбор хранила прошлая версия сайта
  const savedSort = store.get('sort');
  if (Object.hasOwn(SORTS, savedSort ?? '')) sort = savedSort;

  $('search').placeholder = `Найти среди ${data.total.toLocaleString('ru-RU')} пакетов winget`;
  renderPacks();
  renderCatalog();
  bind();
  renderFooter(data);
  $('packs').hidden = false;
  const mine = splitSet(store.get('set') ?? '');
  const opening = [openSet(mine.known, mine.rest), openFromLink()];
  if (sort !== 'pick') arrange(); // не ждём индекс winget: список не должен переставляться под рукой
  await Promise.all(opening);
}

bindShell();
start().catch((e) => {
  console.error(e);
  $('catalog').replaceChildren(h('div', { class: 'loading', role: 'alert' }, h('p', {}, 'Каталог не загрузился. Проверьте интернет.'),
    h('button', { type: 'button', class: 'soft', onclick: () => location.reload() }, 'Повторить')));
});
