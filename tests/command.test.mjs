import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { FORMATS, archChoices, buildCmdFile, buildLines, buildPlan, decodeSet, encodeSet, fitsShell, isSafeId, joinLines, sizeFor, toItems } from '../js/command.js';
import { treemap, withFloor } from '../js/treemap.js';

const all = { silent: true, agree: true };
const TAIL = '--exact --source winget --silent --accept-package-agreements --accept-source-agreements';

test('одна программа — обычная команда winget', () => {
  assert.deepEqual(buildLines([{ id: 'Git.Git' }], all), [`winget install --id Git.Git ${TAIL}`]);
  assert.deepEqual(buildLines([{ id: 'Git.Git' }], all, 'cmd'), [`winget install --id Git.Git ${TAIL}`]);
});

test('несколько программ ставятся по очереди и не зависят друг от друга', () => {
  const items = [{ id: '7zip.7zip' }, { id: 'Git.Git' }];
  assert.deepEqual(buildLines(items, all), [`foreach ($id in '7zip.7zip', 'Git.Git') { winget install --id $id ${TAIL} }`]);
  assert.deepEqual(buildLines(items, all, 'cmd'), [`(for %i in (7zip.7zip Git.Git) do @winget install --id %i ${TAIL})`]);
});

test('вид команды: одним вызовом и по строке на программу', () => {
  const items = [{ id: '7zip.7zip' }, { id: 'B.B', arch: 'x86' }, { id: 'Git.Git' }];
  // --id берёт одно значение: с двумя ID winget не находит ничего.
  assert.deepEqual(buildLines(items, { ...all, format: 'single' })[0], `winget install 7zip.7zip Git.Git ${TAIL}`);
  for (const shell of ['powershell', 'cmd']) {
    const lines = buildLines(items, { ...all, format: 'lines' }, shell);
    assert.equal(lines.length, 3);
    assert.ok(lines.every((l) => /^winget install --id \S+ --exact .* --silent /.test(l)));
    assert.equal(joinLines(lines, shell, 'lines').split('\n').length, 3);
  }
});

test('другая разрядность, тип установщика и магазин идут отдельными командами', () => {
  const lines = buildLines([
    { id: 'A.A' }, { id: 'B.B', arch: 'x86' }, { id: '9NKSQGP7F2NH', source: 'msstore' }, { id: 'C.C' }, { id: 'D.D', type: 'exe', force: true },
  ], { format: 'single' });
  assert.deepEqual(lines, [
    'winget install A.A C.C --exact --source winget',
    'winget install --id B.B --exact --source winget --architecture x86',
    'winget install --id 9NKSQGP7F2NH --exact --source msstore',
    'winget install --id D.D --exact --source winget --installer-type exe --force',
  ]);
  assert.equal(joinLines(lines, 'cmd').split(' & ').length, 4);
  assert.equal(joinLines(lines, 'powershell').split('; ').length, 4);
  assert.throws(() => buildLines([{ id: 'A.A', type: 'exe & calc' }]), /Недопустимый/);
});

test('длинный список делится на части и ничего не теряет', () => {
  const items = Array.from({ length: 600 }, (_, i) => ({ id: `Publisher.Application${i}` }));
  for (const shell of ['powershell', 'cmd']) for (const format of FORMATS) {
    const lines = buildLines(items, { ...all, format }, shell);
    assert.ok(lines.length > 1);
    assert.ok(lines.every((l) => l.length <= 7500));
    assert.deepEqual(lines.flatMap((l) => l.match(/Publisher\.Application\d+/g)), items.map((i) => i.id));
  }
});

test('cmd не принимает строку длиннее 8191 знака', () => {
  const lines = ['a'.repeat(5000), 'b'.repeat(5000)];
  assert.equal(fitsShell(lines, 'cmd'), false);
  assert.equal(fitsShell(lines, 'powershell'), true);
  assert.equal(fitsShell(lines, 'cmd', 'lines'), true);
  assert.equal(fitsShell(lines.slice(1), 'cmd'), true);
});

test('программы без прав администратора отделяются', () => {
  const plan = buildPlan([{ id: 'A.A' }, { id: 'Spotify.Spotify', noAdmin: true }]);
  assert.equal(plan.admin.length, 1);
  assert.match(plan.user[0], /Spotify\.Spotify/);
});

test('в команду нельзя протащить чужой код', () => {
  for (const bad of ['a;calc', 'a & calc', 'a|b', '$(calc)', '`calc`', '--override', 'a b', '', '%PATH%', 'a"b', "a'b", 'a\nb', 'a)b', 'a,b']) {
    assert.equal(isSafeId(bad), false, bad);
    assert.throws(() => buildLines([{ id: bad }]), /Недопустимый/);
  }
  for (const ok of ['Notepad++.Notepad++', 'Microsoft.VCRedist.2015+.x64', '7zip.7zip', 'XP8K0J757HHRDW']) assert.ok(isSafeId(ok), ok);
  assert.deepEqual(decodeSet('7zip.7zip,a%3Bcalc,Git.Git~x86,Git.Git~evil,%E0%A4%A'), [['7zip.7zip', null], ['Git.Git', 'x86']]);
});

test('ссылка на набор читается обратно', () => {
  const set = [['Notepad++.Notepad++', null], ['vcredist-2013', 'x86']];
  assert.deepEqual(decodeSet(encodeSet(set)), set);
});

test('разрядность: значения по умолчанию', () => {
  const arch = { x64: 10, x86: 7, arm64: 9 };
  assert.deepEqual(archChoices({ arch }, 'x64'), { choices: ['x64', 'x86'], byDefault: 'x64' });
  assert.equal(archChoices({ arch }, 'arm64').byDefault, 'arm64');
  assert.equal(archChoices({ arch, together: true }, 'x64').byDefault, 'all');
  assert.equal(archChoices({ arch: { x64: 1 } }, 'x86'), null);
  assert.equal(sizeFor({ arch }, 'all', 'x64'), 17);
  assert.equal(sizeFor({ arch: { any: 5 } }, 'any', 'x86'), 5);
  assert.equal(sizeFor({ arch: { x64: null, x86: 1 } }, 'all', 'x64'), null);
});

test('разрядности, от которых winget откажется, не предлагаются', () => {
  const app = { id: 'A.A', arch: { x64: 1, x86: 2 }, skip: { x64: ['x86'] } };
  assert.deepEqual(archChoices(app, 'x64').choices, ['x64']);
  assert.deepEqual(archChoices(app, 'x86').choices, ['x86']);
  const vc = { id: 'vc', variants: { x64: 'M.x64', x86: 'M.x86' }, arch: { x64: 1, x86: 2 }, together: true, skip: { arm64: ['x64'] } };
  assert.deepEqual(toItems(vc, 'all', 'x64').map((i) => i.id), ['M.x64', 'M.x86']);
  assert.equal(archChoices(vc, 'arm64').byDefault, 'x86');
});

test('Visual C++ превращается в отдельные пакеты, обычная программа — в флаг', () => {
  const vc = { id: 'vcredist-2013', name: 'VC++ 2013', variants: { x64: 'M.x64', x86: 'M.x86' }, arch: { x64: 1, x86: 1 }, together: true };
  assert.deepEqual(toItems(vc, 'all', 'x64').map((i) => i.id), ['M.x64', 'M.x86']);
  assert.deepEqual(toItems(vc, 'x86', 'x64').map((i) => [i.id, i.arch]), [['M.x86', undefined]]);
  const app = { id: 'A.A', name: 'A', arch: { x64: 1, x86: 1 } };
  assert.equal(toItems(app, 'x64', 'x64')[0].arch, null);
  assert.equal(toItems(app, 'x86', 'x64')[0].arch, 'x86');
});

test('если winget сам взял бы другую разрядность, она указана явно', () => {
  const app = { id: 'A.A', name: 'A', arch: { x64: 1, x86: 1 }, auto: { x64: 'x86' } };
  assert.equal(toItems(app, 'x64', 'x64')[0].arch, 'x64');
  assert.equal(toItems(app, 'x86', 'x64')[0].arch, null);
  assert.equal(toItems({ ...app, wingetId: 'a.A' }, 'x64', 'x64')[0].id, 'a.A');
});

test('каталог: одна галочка — один пакет, кроме системных библиотек', () => {
  const { categories } = JSON.parse(readFileSync('catalog/catalog.json', 'utf8'));
  const data = JSON.parse(readFileSync('data/apps.json', 'utf8')).apps;
  for (const cat of categories) for (const a of cat.apps) {
    const app = { ...a, ...data[a.id], together: Boolean(a.variants) && cat.slug === 'runtimes' };
    if (!app.arch) continue;
    for (const system of ['x64', 'x86', 'arm64']) {
      const c = archChoices(app, system);
      if (!c) continue;
      const items = toItems(app, c.byDefault, system);
      if (cat.slug !== 'runtimes') assert.equal(items.length, 1, `${app.id} на ${system}`);
      assert.doesNotThrow(() => buildLines(items, all));
    }
  }
});

test('.cmd: каждая программа отдельно, CRLF, спецсимволы в названиях убраны', () => {
  const text = buildCmdFile([{ id: 'A.A', name: 'A & B <%PATH%>' }, { id: 'C.C', name: 'C' }, { id: 'Spotify.Spotify', name: 'Spotify', noAdmin: true }], all);
  assert.equal((text.match(/^winget install /gm) ?? []).length, 3);
  assert.ok(!/foreach|for %i/.test(text));
  assert.ok(!/[^\r]\n/.test(text));
  assert.match(text, /\[2 из 3\] A B PATH/);
  assert.ok(text.indexOf('Spotify.Spotify') < text.indexOf('\n:admin'), 'Spotify ставится до запроса прав');
});

test('.cmd с правами не запрашивает их снова', () => {
  for (const items of [[{ id: 'A.A' }], [{ id: 'A.A' }, { id: 'S.S', noAdmin: true }]]) {
    const text = buildCmdFile(items, all);
    const check = text.indexOf('if /i "%~1"=="admin" goto admin');
    assert.ok(check > 0 && check < text.indexOf('fltmc') && check < text.indexOf('winget install'));
  }
  assert.ok(!/RunAs|goto admin/.test(buildCmdFile([{ id: 'S.S', noAdmin: true }], all)));
});

test('карта весов заполняет поле и сохраняет пропорции', () => {
  const values = [400, 200, 100, 50, 25, 25];
  const tiles = treemap(values, 300, 200);
  const area = tiles.reduce((s, t) => s + t.w * t.h, 0);
  assert.ok(Math.abs(area - 60000) < 1);
  tiles.forEach((t, i) => assert.ok(Math.abs(t.w * t.h - (values[i] / 800) * 60000) < 1));
  assert.ok(tiles.every((t) => t.x >= -0.01 && t.y >= -0.01 && t.x + t.w <= 300.01 && t.y + t.h <= 200.01));
  assert.ok(withFloor([1000, 1, null], 0.02).every((v) => v >= 20));
});
