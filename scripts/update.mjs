// Обновляет data/apps.json (версии, размеры, разрядности, популярность), data/index.json (все ID winget)
// и докачивает недостающие иконки. Запуск: npm run update [-- --icons] [-- --only id,id]
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { loadIcon, needsPlate } from './lib/icons.mjs';
import { bestIcon, findPackage, hasArch, loadManifest, openIndex, pickInstaller, readJson, remoteSize, request } from './lib/winget.mjs';

const ARCHES = ['x64', 'x86', 'arm64'];
const RUNS = { x64: ['x64', 'x86'], x86: ['x86'], arm64: ['arm64', 'x64', 'x86'] };
const args = process.argv.slice(2);
const refreshIcons = args.includes('--icons');

const catalog = readJson('catalog/catalog.json');
const overrides = existsSync('catalog/icons.json') ? readJson('catalog/icons.json') : {};
const old = readPrevious();
const previous = old.apps;
const apps = catalog.categories.flatMap((c) => c.apps);
const only = readOnly();
const db = await openIndex();
mkdirSync('data', { recursive: true });
mkdirSync('icons', { recursive: true });

const iconFile = (id) => `icons/${id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}.webp`;
const problems = [];
class Gone extends Error {}

/** Прошлые данные. Файл мог испортиться при слиянии веток: тогда собираем всё заново. */
function readPrevious() {
  try {
    if (existsSync('data/apps.json')) return readJson('data/apps.json');
  } catch (e) {
    console.warn(`data/apps.json не читается (${e.message}), собираю данные заново`);
  }
  return { apps: {} };
}

/** ID после --only; опечатку показываем сразу, а не молча пропускаем. */
function readOnly() {
  if (!args.includes('--only')) return null;
  const names = (args[args.indexOf('--only') + 1] ?? '').split(',').filter(Boolean);
  const byName = new Map(apps.map((a) => [a.id.toLowerCase(), a.id]));
  const unknown = names.filter((n) => !byName.has(n.toLowerCase()));
  if (!names.length || unknown.length) {
    console.error(names.length ? `Нет в catalog/catalog.json: ${unknown.join(', ')}` : 'После --only укажите ID через запятую');
    process.exit(1);
  }
  return new Set(names.map((n) => byName.get(n.toLowerCase())));
}

/**
 * Разрядности и размеры того, что winget действительно скачает.
 * skip — разрядности, которые он откажется ставить на этой системе; auto — что возьмёт без --architecture, если это не первая из списка.
 */
async function installers(manifest, type) {
  const best = {}, skip = {}, auto = {};
  for (const arch of ARCHES) {
    const system = Object.keys(RUNS).find((s) => RUNS[s].includes(arch) && pickInstaller(manifest, s, { arch, type }));
    if (system) best[arch] = pickInstaller(manifest, system, { arch, type });
  }
  const list = Object.keys(best);
  const own = Object.keys(RUNS).map((s) => pickInstaller(manifest, s, { type })).find(Boolean);
  const extra = own?.noAdmin ? { noAdmin: true } : {};
  if (!list.length || (list.length > 1 && new Set(list.map((a) => best[a].url)).size === 1)) return { arch: { any: own ? await remoteSize(own.url) : null }, ...extra };
  for (const [system, arches] of Object.entries(RUNS)) {
    const here = arches.filter((a) => best[a]);
    const bad = here.filter((a) => !pickInstaller(manifest, system, { arch: a, type }));
    if (bad.length) skip[system] = bad;
    const first = here.find((a) => !bad.includes(a));
    const taken = pickInstaller(manifest, system, { type })?.arch;
    if (first && taken !== first) auto[system] = taken;
  }
  const arch = Object.fromEntries(await Promise.all(list.map(async (a) => [a, await remoteSize(best[a].url)])));
  return { arch, ...(Object.keys(skip).length ? { skip } : {}), ...(Object.keys(auto).length ? { auto } : {}), ...extra };
}

async function fromWinget(app) {
  if (app.variants) {
    const out = { arch: {} };
    let icons = [];
    for (const [arch, id] of Object.entries(app.variants)) {
      const pkg = findPackage(db, id);
      if (!pkg) throw new Gone(`нет в индексе: ${id}`);
      const manifest = await loadManifest(pkg);
      const flag = hasArch(manifest, arch) ? { arch } : {};
      const systems = Object.keys(RUNS).filter((s) => RUNS[s].includes(arch));
      const works = systems.filter((s) => pickInstaller(manifest, s, flag));
      for (const s of systems) if (!works.includes(s)) ((out.skip ??= {})[s] ??= []).push(arch);
      out.arch[arch] = await remoteSize((pickInstaller(manifest, works[0] ?? arch, flag) ?? { url: manifest.Installers[0].InstallerUrl }).url);
      out.version ??= pkg.latest_version;
      out.publisher ??= manifest.Publisher;
      if (!icons.length) icons = bestIcon(manifest);
    }
    return { out, icons };
  }
  const pkg = findPackage(db, app.id);
  if (!pkg) throw new Gone(`нет в индексе: ${app.id}`);
  const manifest = await loadManifest(pkg);
  const out = { version: pkg.latest_version, publisher: manifest.Publisher, ...(await installers(manifest, app.installerType)) };
  // winget сравнивает ID с учётом регистра, поэтому команде нужен ID из индекса.
  if (pkg.id !== app.id) {
    problems.push(`${app.id}: в индексе пишется ${pkg.id}`);
    out.wingetId = pkg.id;
  }
  return { out, icons: bestIcon(manifest), homepage: manifest.PackageUrl };
}

/** Обычные программы в Store (коды XP…): у них манифест с прямой ссылкой, как в winget. */
async function fromStoreManifest(app) {
  const base = 'https://storeedgefd.dsx.mp.microsoft.com/v9.0';
  const [manifest, page] = await Promise.all([
    request(`${base}/packageManifests/${app.id}`),
    request(`${base}/products/${app.id}?market=US&locale=en-us&deviceFamily=Windows.Desktop`),
  ]);
  if (manifest.status === 404) throw new Gone('убрана из Microsoft Store');
  if (!manifest.ok) throw new Error(`Microsoft Store: HTTP ${manifest.status}`);
  const version = (await manifest.json()).Data.Versions[0];
  const images = page.ok ? (await page.json()).Payload?.Images ?? [] : [];
  return {
    out: { version: version.PackageVersion, publisher: version.DefaultLocale.Publisher, ...(await installers({ Installers: version.Installers })) },
    icons: images.filter((i) => /^(logo|tile)$/i.test(i.ImageType)).sort((a, b) => b.Width - a.Width).map((i) => i.Url),
  };
}

async function fromStore(app) {
  if (app.id.startsWith('XP')) return fromStoreManifest(app);
  // Каталог Store помнит и снятые с публикации программы, а winget спрашивает этот адрес.
  const listed = await request(`https://storeedgefd.dsx.mp.microsoft.com/v9.0/packageManifests/${app.id}`);
  await listed.body?.cancel();
  if (listed.status === 404) throw new Gone('убрана из Microsoft Store');
  const url = `https://displaycatalog.mp.microsoft.com/v7.0/products/${app.id}?market=US&languages=en-us&MS-CV=DGU1mcuYo0WMMp.1`;
  const res = await request(url);
  if (res.status === 404) throw new Gone('убрана из Microsoft Store');
  if (!res.ok) throw new Error(`Microsoft Store: HTTP ${res.status}`);
  const { Product } = await res.json();
  const packages = Product.DisplaySkuAvailabilities.flatMap((s) => s.Sku.Properties.Packages ?? []);
  const props = Product.LocalizedProperties[0];
  const newest = packages.sort((a, b) => Number(b.Version ?? 0) - Number(a.Version ?? 0))[0];
  const logos = props.Images.filter((i) => ['Logo', 'Tile', 'BoxArt'].includes(i.ImagePurpose)).sort((a, b) => b.Width - a.Width);
  return {
    out: {
      version: newest?.PackageFullName?.split('_')[1] ?? null,
      publisher: props.PublisherName,
      arch: { any: newest?.MaxDownloadSizeInBytes ?? null },
    },
    icons: logos.map((i) => new URL(i.Uri, 'https://store-images.s-microsoft.com').href),
  };
}

const result = only ? { ...previous } : {};
const wanted = apps.filter((a) => !only || only.has(a.id));
const queue = [...wanted];
const failed = [], gone = [];
let done = 0;

/** Сбой иконки не должен отменять свежую версию. */
async function icon(app, file, icons, homepage) {
  if (!refreshIcons && existsSync(file)) return;
  try {
    const from = await loadIcon({ app, file, manifestIcons: icons, override: overrides[app.id], homepage });
    if (from) console.log(`  иконка ${app.id} <- ${from}`);
    else problems.push(`${app.id}: нет иконки`);
  } catch (e) {
    problems.push(`${app.id}: иконка не скачалась (${e.message})`);
  }
}

async function worker() {
  for (let app; (app = queue.shift()); ) {
    const before = previous[app.id];
    try {
      const { out, icons, homepage } = await (app.source === 'msstore' ? fromStore(app) : fromWinget(app));
      // Сервер мог временно не ответить: оставляем прошлый размер той же версии.
      for (const a of Object.keys(out.arch)) if (out.arch[a] == null && before?.version === out.version) out.arch[a] = before.arch[a] ?? null;
      if (Object.values(out.arch).some((s) => s == null)) problems.push(`${app.id}: неизвестен размер`);
      const file = iconFile(app.id);
      await icon(app, file, icons, homepage);
      if (existsSync(file)) {
        out.icon = file;
        if (await needsPlate(file).catch(() => false)) out.plate = true;
      }
      result[app.id] = out;
    } catch (e) {
      problems.push(`${app.id}: ${e.message}`);
      // Программу убрали — сайт её спрячет. Сбой сети — оставляем прошлые данные.
      if (e instanceof Gone) {
        if (!before?.gone) gone.push(app.id);
        result[app.id] = { ...before, gone: true };
      } else {
        failed.push(app.id);
        if (before) result[app.id] = before;
      }
    }
    if (++done % 25 === 0) console.log(`${done} / ${wanted.length}`);
  }
}
await Promise.all(Array.from({ length: 24 }, worker));
// Популярность не скачиваем: это снимок, который правят вручную (почему так, написано в самом файле).
const popularity = readJson('catalog/popularity.json');
for (const a of apps) {
  if (!result[a.id]) continue;
  const n = popularity.downloads[popularity.near[a.id] ?? a.id];
  if (n == null) delete result[a.id].popular;
  else result[a.id].popular = n;
}

const all = db.prepare('select id, name from packages order by id collate nocase').all();
const sorted = Object.fromEntries(apps.filter((a) => result[a.id]).map((a) => [a.id, result[a.id]]));
// Массовый сбой — это поломка источника, а не каталога. Падаем до записи: сайт останется прежним, владельцу придёт письмо.
const limit = Math.max(only ? 0 : 20, wanted.length * 0.2);
if (failed.length > limit || gone.length > limit) {
  console.error(`Не обновилось: ${failed.length}, пропало: ${gone.length} из ${wanted.length}. Данные не тронуты.\n- ${problems.slice(0, 30).join('\n- ')}`);
  process.exit(1);
}
const today = new Date().toISOString().slice(0, 10);
writeFileSync('data/apps.json', JSON.stringify({ updated: only ? old.updated ?? today : today, popularOn: popularity.date, total: all.length, apps: sorted }, null, 1) + '\n');
writeFileSync('data/index.json', '[\n' + all.map((r) => JSON.stringify(r.name === r.id ? [r.id] : [r.id, r.name])).join(',\n') + '\n]\n');

console.log(`Обновлено программ: ${wanted.length - failed.length - gone.length} из ${wanted.length}, в индексе winget ${all.length}`);
if (problems.length) console.log('Обратить внимание:\n- ' + problems.sort().join('\n- '));
