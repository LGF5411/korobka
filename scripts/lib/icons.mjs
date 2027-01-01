// Находит иконку программы и приводит её к webp 96×96.
import { readFileSync, writeFileSync } from 'node:fs';
import decodeIco from 'decode-ico';
import sharp from 'sharp';
import { request } from './winget.mjs';

const SIZE = 96;
const DB_URL = 'https://raw.githubusercontent.com/Devolutions/UniGetUI/main/WebBasedData/screenshot-database-v2.json';
// Стандартная картинка установщика MSI: у программы своей иконки в манифесте нет.
const PLACEHOLDERS = ['91cf20db246b2cbadb4b628f0dde138c5670be68479987b84b86f2d2023d7fae'];
// На общих хостингах лежит иконка хостинга, а не программы.
const SHARED_HOSTS = /(^|\.)(github\.com|github\.io|gitlab\.com|microsoft\.com|sourceforge\.net|sourceforge\.io|google\.com|apache\.org)$/;
let database;

async function loadDatabase() {
  const res = await request(DB_URL, {}, { timeout: 60_000 });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()).icons_and_screenshots;
}

/** База иконок UniGetUI: ключ — ID без издателя, в нижнем регистре. Без неё обходимся остальными источниками. */
async function communityIcon(id) {
  database ??= loadDatabase().catch((e) => {
    console.warn(`База иконок UniGetUI недоступна: ${e.message}`);
    return {};
  });
  const community = await database;
  const short = id.split('.').slice(1).join('.');
  const keys = [`Winget.${id}`, id, short.toLowerCase().replace(/[ ._]/g, '-'), short.toLowerCase().replace(/[^a-z0-9]/g, '')];
  for (const k of keys) if (community[k]?.icon) return community[k].icon;
}

async function toImage(buf) {
  const isIco = buf.length > 4 && buf.readUInt32LE(0) === 0x00010000;
  if (!isIco) return sharp(buf, { density: 300 });
  const best = decodeIco(buf).sort((a, b) => b.width - a.width || (b.bpp ?? 0) - (a.bpp ?? 0))[0];
  return best.type === 'png'
    ? sharp(Buffer.from(best.data))
    : sharp(Buffer.from(best.data.buffer, best.data.byteOffset, best.data.byteLength), { raw: { width: best.width, height: best.height, channels: 4 } });
}

export async function normalize(buf) {
  let img = (await toImage(buf)).ensureAlpha();
  const png = await img.png().toBuffer();
  const meta = await sharp(png).metadata();
  if (Math.max(meta.width, meta.height) < 32) throw new Error(`мелкая: ${meta.width}px`);
  // Обрезаем пустые поля, чтобы иконки выглядели одного размера.
  const trimmed = await sharp(png).trim({ background: '#00000000', threshold: 8 }).png().toBuffer().catch(() => png);
  return sharp(trimmed)
    .resize(SIZE, SIZE, { fit: 'contain', background: '#00000000' })
    .webp({ quality: 88, alphaQuality: 90, effort: 6 })
    .toBuffer();
}

const linear = (c) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const luminance = (r, g, b) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
const DARK_CARD = luminance(0x2c, 0x30, 0x35); // --card тёмной темы

/** Тёмный значок на прозрачном фоне пропадёт в тёмной теме: таким сайт подкладывает светлую плашку. */
export async function needsPlate(file) {
  const px = await sharp(file).resize(48, 48).ensureAlpha().raw().toBuffer();
  let solid = 0, visible = 0;
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] < 128) continue;
    solid++;
    const l = luminance(px[i], px[i + 1], px[i + 2]);
    if ((Math.max(l, DARK_CARD) + 0.05) / (Math.min(l, DARK_CARD) + 0.05) >= 1.7) visible++;
  }
  const area = px.length / 4;
  // Третье условие бережёт тонкие яркие рисунки: площади у них мало, но видно их и без плашки.
  return solid / area < 0.75 && visible / area < 0.14 && visible / solid < 0.6;
}

export async function loadIcon({ app, file, manifestIcons, override, homepage }) {
  const id = app.variants ? Object.values(app.variants)[0] : app.id;
  const own = manifestIcons.filter((u) => !PLACEHOLDERS.some((p) => u.includes(p)));
  const sources = [override, ...own, app.source === 'msstore' ? null : await communityIcon(id)];
  if (homepage && URL.canParse(homepage)) {
    const { hostname, origin } = new URL(homepage);
    if (!SHARED_HOSTS.test(hostname)) sources.push(`${origin}/apple-touch-icon.png`, `${origin}/favicon.ico`);
  }
  for (const url of sources.filter(Boolean)) {
    try {
      const buf = /^https?:/.test(url)
        ? await request(url, {}, { tries: 2 }).then(async (r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return Buffer.from(await r.arrayBuffer());
          })
        : readFileSync(url);
      writeFileSync(file, await normalize(buf));
      return url;
    } catch { /* пробуем следующий источник */ }
  }
  return null;
}
