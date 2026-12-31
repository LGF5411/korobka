// Доступ к публичному индексу winget (тому же, которым пользуется сам клиент).
// source2.msix -> index.db -> versionData.mszyml -> объединённый манифест.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import YAML from 'yaml';

export const CDN = 'https://cdn.winget.microsoft.com/cache';
const UA = 'winget-catalog-updater/1.0'; // SourceForge и TechPowerUp отдают файл утилитам, а браузерам — страницу
const CACHE = resolve('.cache');

export async function request(url, opts = {}, { tries = 3, timeout = 30_000 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        ...opts,
        headers: { 'user-agent': UA, ...opts.headers },
        signal: AbortSignal.timeout(timeout),
      });
      if (res.status < 500 && res.status !== 429) return res;
      last = new Error(`HTTP ${res.status} ${url}`);
      await res.body?.cancel();
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 700 * (i + 1)));
  }
  throw last;
}

/** Читает один файл из zip-архива (msix — это обычный zip). */
export function readZipEntry(buf, wanted) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('Это не zip-архив');
  let p = buf.readUInt32LE(eocd + 16);
  let count = buf.readUInt16LE(eocd + 10);
  // zip64: смещение каталога лежит в отдельной записи
  if (p === 0xffffffff || count === 0xffff) {
    const loc = eocd - 20;
    if (buf.readUInt32LE(loc) !== 0x07064b50) throw new Error('Повреждённый zip64');
    const rec = Number(buf.readBigUInt64LE(loc + 8));
    count = Number(buf.readBigUInt64LE(rec + 32));
    p = Number(buf.readBigUInt64LE(rec + 48));
  }
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Повреждённый каталог zip');
    const method = buf.readUInt16LE(p + 10);
    let size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    let offset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (name === wanted) {
      const full = buf.readUInt32LE(p + 24);
      let q = p + 46 + nameLen;
      const end = q + extraLen;
      while (q < end) {
        const tag = buf.readUInt16LE(q);
        const len = buf.readUInt16LE(q + 2);
        if (tag === 1) {
          let r = q + 4;
          if (full === 0xffffffff) r += 8;
          if (size === 0xffffffff) { size = Number(buf.readBigUInt64LE(r)); r += 8; }
          if (offset === 0xffffffff) offset = Number(buf.readBigUInt64LE(r));
        }
        q += 4 + len;
      }
      const start = offset + 30 + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
      const data = buf.subarray(start, start + size);
      return method === 0 ? data : zlib.inflateRawSync(data);
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`В архиве нет ${wanted}`);
}

/** Распаковывает MSZIP: блоки по 32 КБ, каждый со своим размером и меткой CK. */
export function inflateMszip(buf) {
  const total = Number(buf.readBigUInt64LE(8));
  const out = [];
  let done = 0;
  let pos = 24;
  let dictionary;
  while (done < total) {
    const size = buf.readUInt32LE(pos);
    pos += 4;
    if (buf.toString('latin1', pos, pos + 2) !== 'CK') throw new Error('Неожиданный формат MSZIP');
    const block = zlib.inflateRawSync(buf.subarray(pos + 2, pos + size), dictionary ? { dictionary } : {});
    out.push(block);
    done += block.length;
    dictionary = block.subarray(-32768);
    pos += size;
  }
  return Buffer.concat(out).toString('utf8');
}

/** Скачивает индекс (не чаще раза в `maxAgeMs`) и открывает его. */
export async function openIndex({ maxAgeMs = 3_600_000 } = {}) {
  mkdirSync(CACHE, { recursive: true });
  const file = join(CACHE, 'index.db');
  if (!existsSync(file) || Date.now() - statSync(file).mtimeMs > maxAgeMs) {
    const res = await request(`${CDN}/source2.msix`, {}, { timeout: 180_000 });
    if (!res.ok) throw new Error(`Индекс winget не скачался: HTTP ${res.status}`);
    const db = readZipEntry(Buffer.from(await res.arrayBuffer()), 'Public/index.db');
    writeFileSync(file, db);
  }
  return new DatabaseSync(file, { readOnly: true });
}

export function findPackage(db, id) {
  const row = db.prepare('select id, name, moniker, latest_version, hash from packages where id = ? collate nocase').get(id);
  return row && { ...row, hash: Buffer.from(row.hash).toString('hex') };
}

/** Возвращает объединённый манифест последней версии пакета. */
export async function loadManifest(pkg) {
  const vd = await request(`${CDN}/packages/${encodeURIComponent(pkg.id)}/${pkg.hash.slice(0, 8)}/versionData.mszyml`);
  if (!vd.ok) throw new Error(`versionData ${pkg.id}: HTTP ${vd.status}`);
  const doc = YAML.parse(inflateMszip(Buffer.from(await vd.arrayBuffer())), { schema: 'failsafe' });
  const entry = doc.vD.find((v) => v.v === pkg.latest_version) ?? doc.vD[0];
  const res = await request(`${CDN}/${entry.rP.split('/').map(encodeURIComponent).join('/')}`);
  if (!res.ok) throw new Error(`Манифест ${pkg.id}: HTTP ${res.status}`);
  return YAML.parse(await res.text(), { schema: 'failsafe' });
}

/** Размер файла без скачивания: HEAD, а если сервер его не отдаёт — первый байт через Range. */
export async function remoteSize(url) {
  const good = (res) => !/text\/html/i.test(res.headers.get('content-type') ?? '');
  try {
    const res = await request(url, { method: 'HEAD' }, { tries: 1, timeout: 12_000 });
    const len = Number(res.headers.get('content-length'));
    if (res.ok && len > 1024 && good(res)) return len;
  } catch { /* пробуем Range */ }
  try {
    const res = await request(url, { headers: { range: 'bytes=0-0' } }, { tries: 2, timeout: 12_000 });
    const range = res.headers.get('content-range')?.match(/\/(\d+)$/);
    const len = range ? Number(range[1]) : Number(res.headers.get('content-length'));
    await res.body?.cancel();
    if (res.ok && len > 1024 && good(res)) return len;
  } catch { /* размер останется неизвестным */ }
  return null;
}

/* Какой установщик возьмёт winget. Повторяет ManifestComparator.cpp из winget-cli:
   язык, область, архитектура, тип; сильное совпадение решает сразу, слабое — только если сильных нет. */
const SYSTEM_ARCHES = { x64: ['x64', 'x86', 'neutral'], x86: ['x86', 'neutral'], arm64: ['arm64', 'x64', 'arm', 'x86', 'neutral'] };
const TYPE_ORDER = ['msstore', 'msix', 'msi', 'wix', 'burn', 'nullsoft', 'inno', 'exe', 'portable'];
const LANGUAGES = ['ru', 'en'];
const WINDOWS_BUILD = 19045; // Windows 10 22H2
const STRONG = 2, WEAK = 1;

function normalizeInstallers(manifest) {
  return (manifest.Installers ?? []).map((raw) => {
    const get = (key) => raw[key] ?? manifest[key];
    const base = String(get('InstallerType') ?? '').toLowerCase().replace('appx', 'msix');
    const nested = String(get('NestedInstallerType') ?? '').toLowerCase().replace('appx', 'msix');
    return {
      url: raw.InstallerUrl,
      arch: String(raw.Architecture).toLowerCase(),
      types: base === 'zip' && nested ? [nested, base] : [base],
      language: String(get('InstallerLocale') ?? '').toLowerCase().split('-')[0],
      scope: String(get('Scope') ?? '').toLowerCase(),
      notOn: (get('UnsupportedOSArchitectures') ?? []).map((a) => String(a).toLowerCase()),
      build: Number(String(get('MinimumOSVersion') ?? '').split('.')[2] ?? 0) || 0,
      noAdmin: get('ElevationRequirement') === 'elevationProhibited',
    };
  });
}

/** Насколько a лучше b по каждому признаку: 0, WEAK или STRONG. */
const COMPARE = [
  function language(a, b) {
    for (const lang of LANGUAGES) if (a.language === lang || b.language === lang) return a.language === lang && b.language !== lang ? STRONG : 0;
    return !a.language && b.language ? WEAK : 0;
  },
  function scope(a, b) {
    return a.scope === 'user' && b.scope !== 'user' ? (b.scope ? STRONG : WEAK) : 0;
  },
  function architecture(a, b, arches) {
    return arches.indexOf(a.arch) < arches.indexOf(b.arch) ? (a.arch === arches[0] ? STRONG : WEAK) : 0;
  },
  function type(a, b) {
    for (const t of TYPE_ORDER) if (a.types.includes(t) || b.types.includes(t)) return a.types.includes(t) && !b.types.includes(t) ? WEAK : 0;
    return 0;
  },
];
function isBetter(a, b, arches) {
  let weak = null;
  for (const compare of COMPARE) {
    const forward = compare(a, b, arches), back = compare(b, a, arches);
    if (forward === STRONG) return true;
    if (back === STRONG) return false;
    if (weak === null && forward !== back) weak = forward === WEAK;
  }
  return weak === true;
}

/** Установщик, который winget возьмёт на этой системе; `arch` и `type` — как одноимённые флаги команды. */
export function pickInstaller(manifest, system, { arch, type } = {}) {
  const arches = arch ? [arch] : SYSTEM_ARCHES[system];
  const fits = normalizeInstallers(manifest).filter((i) => arches.includes(i.arch) && !i.notOn.includes(system) && (!type || i.types.includes(type)));
  let best = null;
  for (const i of fits.filter((f) => f.build <= WINDOWS_BUILD)) if (!best || isBetter(i, best, arches)) best = i;
  return best ?? fits[0] ?? null;
}

/** Есть ли в манифесте такая архитектура вообще. */
export const hasArch = (manifest, arch) => normalizeInstallers(manifest).some((i) => i.arch === arch);

export function bestIcon(manifest) {
  const score = (i) => {
    const px = Number(String(i.IconResolution).split('x')[0]) || (i.IconResolution === 'custom' ? 200 : 0);
    return (px > 256 ? 256 : px) + (i.IconTheme === 'default' || !i.IconTheme ? 1000 : i.IconTheme === 'light' ? 500 : 0);
  };
  return [...(manifest.Icons ?? [])].sort((a, b) => score(b) - score(a)).map((i) => i.IconUrl);
}

export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
export const removeCache = () => rmSync(CACHE, { recursive: true, force: true });
