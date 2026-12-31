/**
 * Раскладывает значения по прямоугольнику так, чтобы площадь была пропорциональна значению,
 * а плитки — ближе к квадратам (squarified treemap).
 * @param {number[]} values по убыванию
 * @returns {{x:number,y:number,w:number,h:number}[]}
 */
export function treemap(values, width, height) {
  const total = values.reduce((a, b) => a + b, 0);
  if (!total || width <= 0 || height <= 0) return values.map(() => ({ x: 0, y: 0, w: 0, h: 0 }));
  const areas = values.map((v) => (v / total) * width * height);
  const out = [];
  let x = 0, y = 0, w = width, h = height, i = 0;

  const worst = (sum, min, max, side) => Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min));

  while (i < areas.length) {
    const side = Math.min(w, h);
    let sum = areas[i], end = i + 1;
    while (end < areas.length) {
      const next = sum + areas[end];
      if (worst(next, areas[end], areas[i], side) > worst(sum, areas[end - 1], areas[i], side)) break;
      sum = next;
      end++;
    }
    const thick = Math.min(sum / side, w >= h ? w : h);
    let offset = 0;
    for (; i < end; i++) {
      const len = areas[i] / thick;
      out.push(w >= h ? { x, y: y + offset, w: thick, h: len } : { x: x + offset, y, w: len, h: thick });
      offset += len;
    }
    if (w >= h) { x += thick; w -= thick; } else { y += thick; h -= thick; }
  }
  return out;
}

/** Поднимает мелочь до заметного размера: иначе драйвер на 300 КБ рядом с IDE на 1 ГБ не увидеть. */
export function withFloor(sizes, minShare) {
  const known = sizes.filter((s) => s > 0);
  const total = known.reduce((a, b) => a + b, 0) || sizes.length || 1;
  return sizes.map((s) => Math.max(s || 0, total * minShare));
}
