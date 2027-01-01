// Чистая логика: из выбранных программ собирает команды winget. Без DOM, проверяется тестами.

/** Ограничение cmd.exe — 8191 знак на строку; оставляем запас. */
const MAX_LINE = 7500;

/** ID попадает в командную строку, поэтому пропускаем только безопасные знаки. */
export const isSafeId = (id) => /^[\p{L}\p{N}][\p{L}\p{N}.+_-]{0,127}$/u.test(id);

/**
 * @typedef {{ id: string, arch?: string|null, type?: string|null, force?: boolean, source?: string, noAdmin?: boolean, name?: string }} Item
 * @typedef {{ silent?: boolean, agree?: boolean, noUpgrade?: boolean, format?: 'loop'|'lines'|'single' }} Options
 * @typedef {{ arch: object, variants?: object, skip?: object, auto?: object, together?: boolean }} App
 */

function flags({ arch, type, force, source }, opts) {
  const out = ['--exact', '--source', source];
  if (arch) out.push('--architecture', arch);
  if (type) out.push('--installer-type', type);
  if (force) out.push('--force');
  if (opts.silent) out.push('--silent');
  if (opts.noUpgrade) out.push('--no-upgrade');
  if (opts.agree) out.push('--accept-package-agreements', '--accept-source-agreements');
  return out.join(' ');
}

/**
 * Виды команды:
 * - loop: цикл, программы ставятся по очереди и не мешают друг другу;
 * - lines: то же самое, но отдельной строкой на программу;
 * - single: все ID в одном вызове. Если для одного нет установщика, winget не ставит ни одного.
 *   Флаг --id здесь нельзя: он берёт только одно значение, и winget отвечает «пакеты не найдены».
 */
export const FORMATS = ['loop', 'lines', 'single'];

function command(ids, tail, shell, format) {
  if (ids.length === 1) return `winget install --id ${ids[0]} ${tail}`;
  if (format === 'single') return `winget install ${ids.join(' ')} ${tail}`;
  if (shell === 'cmd') return `(for %i in (${ids.join(' ')}) do @winget install --id %i ${tail})`;
  return `foreach ($id in ${ids.map((id) => `'${id}'`).join(', ')}) { winget install --id $id ${tail} }`;
}

/** Группирует программы: в одной команде могут быть только общие источник, разрядность и тип установщика. */
export function buildLines(items, opts = {}, shell = 'powershell') {
  const groups = new Map();
  for (const it of items) {
    if (!isSafeId(it.id)) throw new Error(`Недопустимый ID: ${it.id}`);
    const g = { arch: it.arch || null, type: it.type || null, force: Boolean(it.force), source: it.source || 'winget' };
    if (g.type && !/^[a-z]+$/.test(g.type)) throw new Error(`Недопустимый тип установщика: ${g.type}`);
    const key = `${g.source}|${g.arch}|${g.type}|${g.force}`;
    if (!groups.has(key)) groups.set(key, { ...g, ids: [] });
    groups.get(key).ids.push(it.id);
  }
  const lines = [];
  for (const g of groups.values()) {
    const tail = flags(g, opts);
    let ids = [];
    const flush = () => {
      if (ids.length) lines.push(command(ids, tail, shell, opts.format));
      ids = [];
    };
    for (const id of g.ids) {
      ids.push(id);
      if (opts.format === 'lines') flush();
      else if (command(ids, tail, shell, opts.format).length > MAX_LINE) {
        ids.pop();
        flush();
        ids.push(id);
      }
    }
    flush();
  }
  return lines;
}

/** Делит набор на то, что ставится от администратора, и то, что от него отказывается (Spotify). */
export function buildPlan(items, opts = {}, shell = 'powershell') {
  return {
    admin: buildLines(items.filter((i) => !i.noAdmin), opts, shell),
    user: buildLines(items.filter((i) => i.noAdmin), opts, shell),
  };
}

/** Обычно это одна строка: так winget не «съест» следующие команды из буфера ввода. По строкам — только если попросили. */
export const joinLines = (lines, shell, format) => lines.join(format === 'lines' ? '\n' : shell === 'cmd' ? ' & ' : '; ');

/** cmd не примет строку длиннее 8191 знака; PowerShell такого предела не имеет. */
export const fitsShell = (lines, shell, format) => shell !== 'cmd' || format === 'lines' || joinLines(lines, shell).length <= 8000;

// Программа уже стоит: 0x8A150061, 0x8A15010D; обновлять нечего: 0x8A15002B.
const ALREADY = [-1978335135, -1978334963, -1978335189];
// Установлено, нужна перезагрузка: 0x8A150109, 0x8A15010B.
const REBOOT_DONE = [-1978334967, -1978334965];
// Не установлено, сначала нужна перезагрузка: 0x8A15010A.
const REBOOT_FIRST = -1978334966;

const ELEVATE = `powershell -NoProfile -Command "$q=[string][char]34; Start-Process -FilePath $env:ComSpec -ArgumentList ('/d /c '+$q+$q+$env:SELF+$q+' admin'+$q) -Verb RunAs"`;

const batchText = (s) => s.replace(/[%^&|<>"!()]/g, ' ').replace(/\s+/g, ' ').trim();

/** Файл .cmd: каждая программа отдельной командой, поэтому сбой одной не остановит остальные. */
export function buildCmdFile(items, opts = {}) {
  const user = items.filter((i) => i.noAdmin);
  const admin = items.filter((i) => !i.noAdmin);
  let n = 0;
  const steps = (list) =>
    list.flatMap((it) => {
      const [line] = buildLines([it], opts);
      const name = batchText(it.name || it.id);
      return ['echo.', `echo [${++n} из ${items.length}] ${name}`, line, `call :result "${name}"`];
    });
  const out = [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal',
    'title Коробка: установка программ',
    'set "SELF=%~f0"',
    'set "BAD="',
    'set "REBOOT="',
    'where winget >nul 2>nul',
    'if errorlevel 1 goto nowinget',
  ];
  // Второе окно, уже с правами, начинает отсюда. Без этой строки сбой проверки прав запрашивал бы их по кругу.
  if (admin.length) out.push('if /i "%~1"=="admin" goto admin');
  if (user.length) {
    out.push(...steps(user));
    if (!admin.length) out.push('goto done');
  }
  if (admin.length) {
    out.push(
      'fltmc >nul 2>nul',
      'if not errorlevel 1 goto admin',
      'echo.',
      'echo Сейчас Windows спросит разрешение на установку. Нажмите "Да".',
      // Лишняя пара кавычек вокруг команды нужна cmd /c: без неё путь с & или ^ развалится.
      ELEVATE,
      // Окно закрывается само, если в нём не о чем сообщить: дальше работает окно с правами.
      'if not errorlevel 1 if not defined BAD exit /b',
      'if not errorlevel 1 goto done',
      'echo Без разрешения программы не установить. Запустите файл ещё раз.',
      'pause',
      'exit /b 1',
      '',
      ':admin',
      ...steps(admin),
    );
  }
  out.push(
    '',
    ':done',
    'echo.',
    'if defined BAD (echo Готово, но не установились: %BAD:~2%.) else (echo Готово, ошибок нет.)',
    'if defined REBOOT (echo Чтобы закончить установку, перезагрузите компьютер.) else (echo Если winget просил перезагрузку, перезагрузите компьютер.)',
    'pause',
    'exit /b',
    '',
    ':nowinget',
    'echo На этом компьютере нет winget. Сейчас откроется Microsoft Store:',
    'echo установите или обновите "Установщик приложения" и запустите файл ещё раз.',
    'start "" "ms-windows-store://pdp/?ProductId=9NBLGGH4NNS1"',
    'pause',
    'exit /b 1',
    '',
    // Коды winget отрицательные, поэтому «if errorlevel 1» их не ловит.
    ':result',
    ...[0, ...ALREADY].map((code) => `if %errorlevel%==${code} exit /b`),
    ...REBOOT_DONE.map((code) => `if %errorlevel%==${code} (set "REBOOT=1" & exit /b)`),
    `if %errorlevel%==${REBOOT_FIRST} set "REBOOT=1"`,
    'set "BAD=%BAD%, %~1"',
    'exit /b',
    '',
  );
  return out.join('\r\n');
}

/** Набор для ссылки: «id» или «id~x86» через запятую. */
export const encodeSet = (entries) =>
  entries.map(([key, arch]) => encodeURIComponent(arch ? `${key}~${arch}` : key).replace(/%2B/g, '+')).join(',');

export function decodeSet(text) {
  const out = [];
  for (const part of String(text).split(',')) {
    let raw;
    try { raw = decodeURIComponent(part); } catch { continue; }
    const [key, arch = null] = raw.split('~');
    if (isSafeId(key) && (arch === null || /^(x64|x86|arm64)$/.test(arch))) out.push([key, arch]);
  }
  return out;
}

/** Разрядности, которые запустятся на компьютере, в порядке предпочтения winget. */
const RUNS = { x64: ['x64', 'x86'], x86: ['x86'], arm64: ['arm64', 'x64', 'x86'] };

/** Из них — те, что есть у программы и которые winget не откажется ставить на этой системе. */
const runs = (app, system) => RUNS[system].filter((a) => a in app.arch && !app.skip?.[system]?.includes(a));

/**
 * Что можно выбрать для программы на этой системе. `together` у программы — это библиотека
 * вроде Visual C++: её ставят во всех разрядностях сразу.
 * @param {App} app
 * @returns {{ choices: string[], byDefault: string } | null} null — не запустится
 */
export function archChoices(app, system) {
  if ('any' in app.arch) return { choices: ['any'], byDefault: 'any' };
  const choices = runs(app, system);
  if (!choices.length) return null;
  if (app.together && choices.length > 1) return { choices: ['all', ...choices], byDefault: 'all' };
  return { choices, byDefault: choices[0] };
}

export function sizeFor(app, choice, system) {
  if ('any' in app.arch) return app.arch.any;
  if (choice !== 'all') return app.arch[choice] ?? null;
  const list = runs(app, system).map((a) => app.arch[a]);
  return list.some((s) => s == null) ? null : list.reduce((a, b) => a + b, 0);
}

/** Превращает выбор на сайте в пакеты winget. */
export function toItems(app, choice, system) {
  const base = { source: app.source, noAdmin: app.noAdmin, type: app.installerType, force: app.force, name: app.name };
  if (app.variants) {
    const list = choice === 'all' ? runs(app, system) : [choice];
    return list.map((a) => ({ ...base, id: app.variants[a], name: `${app.name} ${a}` }));
  }
  // Флаг нужен, только когда winget сам выбрал бы другую разрядность.
  const taken = app.auto?.[system] ?? archChoices(app, system)?.byDefault;
  // wingetId: в индексе ID записан другими буквами, а --exact различает регистр.
  return [{ ...base, id: app.wingetId ?? app.id, arch: choice === taken || choice === 'any' ? null : choice }];
}
