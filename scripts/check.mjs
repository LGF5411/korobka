// Проверяет каталог перед публикацией: ID, дубли, наборы, описания. Ошибка — код возврата 1.
import { existsSync } from 'node:fs';
import { isSafeId } from '../js/command.js';
import { readJson } from './lib/winget.mjs';

const { categories, packs } = readJson('catalog/catalog.json');
const { apps: data } = readJson('data/apps.json');
const index = readJson('data/index.json');
const known = new Set(index.map(([id]) => id));
const nightly = process.env.GITHUB_EVENT_NAME === 'schedule';
const errors = [];
const warnings = [];
const seen = new Map();
const wingetIds = new Map();

for (const cat of categories) {
  if (!/^[a-z-]+$/.test(cat.slug)) errors.push(`Категория «${cat.name}»: плохой slug ${cat.slug}`);
  for (const app of cat.apps) {
    if (seen.has(app.id)) errors.push(`${app.id}: дважды, в «${seen.get(app.id)}» и «${cat.name}»`);
    seen.set(app.id, cat.name);
    if (!isSafeId(app.id)) errors.push(`${app.id}: ID с недопустимыми знаками`);
    if (!app.name || !app.desc) errors.push(`${app.id}: нет имени или описания`);
    if (app.desc?.length > 64) warnings.push(`${app.id}: описание длиннее 64 знаков`);
    if (/[.!]$/.test(app.desc ?? '')) warnings.push(`${app.id}: точка в конце описания`);
    if (data[app.id]?.gone) {
      warnings.push(`${app.id}: убран из winget, на сайте скрыт`);
      continue;
    }
    for (const id of app.variants ? Object.values(app.variants) : [app.id]) {
      if (wingetIds.has(id)) errors.push(`${id}: один пакет в двух программах`);
      wingetIds.set(id, app.id);
      const real = app.variants ? id : data[app.id]?.wingetId ?? id;
      if (real !== id) warnings.push(`${id}: в индексе winget пишется ${real}`);
      if (app.source !== 'msstore' && !known.has(real)) errors.push(`${id}: нет в индексе winget`);
      if (app.installerType && !/^[a-z]+$/.test(app.installerType)) errors.push(`${id}: непонятный installerType`);
    }
    const d = data[app.id];
    if (!d) errors.push(`${app.id}: нет данных, запустите npm run update`);
    else {
      if (!d.icon) warnings.push(`${app.id}: нет иконки`);
      else if (!existsSync(d.icon)) errors.push(`${app.id}: нет файла ${d.icon}`);
      if (Object.values(d.arch).every((s) => s == null)) warnings.push(`${app.id}: размер неизвестен`);
    }
  }
}
for (const p of packs) {
  if (new Set(p.apps).size !== p.apps.length) errors.push(`Набор «${p.name}»: повторы`);
  for (const id of p.apps) if (!seen.has(id)) errors.push(`Набор «${p.name}»: нет программы ${id}`);
}
const { near, downloads } = readJson('catalog/popularity.json');
for (const id of [...Object.keys(near), ...Object.keys(downloads)]) if (!seen.has(id)) warnings.push(`popularity.json: в каталоге нет программы ${id}, строку можно удалить`);
for (const [id, other] of Object.entries(near)) if (!(other in downloads)) errors.push(`popularity.json: ${id} стоит рядом с ${other}, а у той нет числа`);
const unranked = [...seen.keys()].filter((id) => !(id in near) && !(id in downloads));
if (unranked.length) warnings.push(`нет в popularity.json, при сортировке будут в конце: ${unranked.join(', ')}`);
// В команде одним вызовом ID идут без --id, и winget сравнивает их ещё с именами и псевдонимами чужих пакетов.
const byName = new Map();
for (const [id, name] of index) if (name) byName.set(name.toLowerCase(), id);
for (const id of wingetIds.keys()) {
  const other = byName.get(id.toLowerCase());
  // Ночью это чужое изменение в winget: из-за одной программы не останавливаем обновление остальных.
  if (other && other !== id) (nightly ? warnings : errors).push(`${id}: так же называется пакет ${other}, команда будет неоднозначной`);
}

console.log(`Категорий ${categories.length}, программ ${seen.size}, наборов ${packs.length}`);
if (warnings.length) console.log('Предупреждения:\n- ' + warnings.join('\n- '));
if (errors.length) {
  console.error('Ошибки:\n- ' + errors.join('\n- '));
  process.exit(1);
}
console.log('Ошибок нет');
