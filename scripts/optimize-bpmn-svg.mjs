#!/usr/bin/env node
// Оптимизация статичного SVG бизнес-процесса после раскраски.
// Убирается то, что нужно только интерактивному редактору bpmn-js, и сокращается
// геометрия: меньше элементов и меньше знаков в координатах — меньше работы рендеру.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// знаков после запятой в координатах; bpmn-js выдаёт до 13 (0.23193359375),
// а на глаз разница неотличима уже на втором знаке
const PRECISION = 3;

const USAGE = `
optimize-bpmn-svg — облегчение статичного SVG бизнес-процесса.

Запускается ПОСЛЕ style-bpmn-svg.mjs: оптимизатор убирает class="djs-*", по которым
раскраска находит фигуры, поэтому перекрасить его результат уже нельзя.

Что делается (растеризации нет, SVG остаётся векторным):
  · удаляются невидимые области клика djs-hit — по одной на каждый элемент, это ~14%
    объёма и лишние элементы для рендера;
  · одинаковые наконечники стрелок схлопываются в один <defs>: bpmn-js кладёт личную
    копию маркера в каждый поток, а различаются они только цветом;
  · убираются class="djs-*", style="display:block", data-corner-radius, lineHeight —
    атрибуты редактора, рендеру они не нужны;
  · transform="matrix(1 0 0 1 X Y)" заменяется на translate(X,Y) — та же геометрия,
    но рендеру не нужно умножать матрицу;
  · rgb(34, 36, 42) -> #22242A, из style убираются пробелы после «:» и «;»;
  · координаты округляются до ${PRECISION} знаков после запятой;
  · убирается DOCTYPE со ссылкой на внешний DTD — рендеру он не нужен, а резолвер
    может попытаться его скачать.
data-element-id сохраняется: это связь фигуры с полем bpmn в JSON-графе, рендер он не грузит.

Использование:
  node scripts/optimize-bpmn-svg.mjs <in.svg> <out.svg>

Типовая команда:
  make -C vendor/scheme-tools prepare-bpmn BPMN=sur-bpmn-incidents \\
    BPMN_DIR=<...>/src/sur-schemes/bpmn OUT_DIR=<...>/resources/generated \\
    JSON_DIR=<...>/src/sur-schemes/out THEME=<...>/resources/PDF/pdf-theme-rtk.yml
`;

const roundDecimals = (svg) => svg.replace(/\d+\.\d{4,}/g, (m) => String(Number(Number(m).toFixed(PRECISION))));

const rgbToHex = (svg) => svg.replace(/rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/g,
  (_, r, g, b) => `#${[r, g, b].map((v) => Number(v).toString(16).padStart(2, '0')).join('').toUpperCase()}`);

// стиль компактнее: без пробелов после «:» и «;», display:block редактора выбрасываем
const compactStyles = (svg) => svg.replace(/ style="([^"]*)"/g, (all, body) => {
  const decls = body.split(';')
    .map((d) => d.trim())
    .filter((d) => d && !/^display\s*:\s*block$/i.test(d))
    .map((d) => d.replace(/\s*:\s*/, ':'));
  return decls.length ? ` style="${decls.join(';')}"` : '';
});

const optimize = (svg) => {
  const stat = {};
  let out = svg;

  // 1. DOCTYPE со ссылкой на внешний DTD
  out = out.replace(/<!DOCTYPE[^>]*>\s*/, '');

  // 2. невидимые области клика: только самозакрывающиеся теги, чтобы не задеть фигуры
  stat.hit = (out.match(/<(?:rect|path)\b[^>]*class="djs-hit[^"]*"[^>]*\/>/g) ?? []).length;
  out = out.replace(/<(?:rect|path)\b[^>]*class="djs-hit[^"]*"[^>]*\/>/g, '');

  // 3. наконечники стрелок: одинаковые тела — один маркер на всех.
  // В одном <defs> бывает и два маркера: так bpmn-js рисует концы ассоциации.
  const canonical = new Map();   // тело маркера -> новый id
  const rename = new Map();      // старый id -> новый
  const defs = [];
  out = out.replace(/<defs>((?:\s*<marker\b[\s\S]*?<\/marker>)+)\s*<\/defs>/g, (_, inner) => {
    for (const m of inner.matchAll(/<marker id="([^"]+)"([^>]*)>([\s\S]*?)<\/marker>/g)) {
      const [, id, attrs, body] = m;
      const key = `${attrs}>${body}`;
      let canon = canonical.get(key);
      if (!canon) {
        canon = `m${canonical.size + 1}`;
        canonical.set(key, canon);
        defs.push(`<marker id="${canon}"${attrs}>${body}</marker>`);
      }
      rename.set(id, canon);
    }
    return '';
  });
  stat.markers = rename.size;
  stat.markersKept = defs.length;
  // bpmn-to-image выдаёт ссылку и с кавычками url('#x'), и без них: один проход
  // переписывает обе формы и заодно приводит их к url(#x)
  out = out.replace(/url\((['"]?)#([^)'"]+)\1\)/g,
    (all, _q, id) => (rename.has(id) ? `url(#${rename.get(id)})` : all));
  // единый defs — сразу за открывающим <svg>, до первой фигуры
  if (defs.length) {
    const at = out.indexOf('>', out.indexOf('<svg')) + 1;
    out = `${out.slice(0, at)}<defs>${defs.join('')}</defs>${out.slice(at)}`;
  }

  // 4. атрибуты редактора
  out = out.replace(/ class="djs-[^"]*"/g, '');
  out = out.replace(/ (?:data-corner-radius|lineHeight)="[^"]*"/g, '');

  // 5. единичная матрица — это просто перенос
  out = out.replace(/ transform="matrix\(1 0 0 1 ([^"]+?)\)"/g,
    (_, args) => ` transform="translate(${args.trim().replace(/\s+/, ',')})"`);

  // 6. цвет и пробелы, затем округление координат
  out = rgbToHex(out);
  out = compactStyles(out);
  out = roundDecimals(out);

  stat.elements = (svg.match(/<(?:rect|path|circle|ellipse|polygon|polyline|text)\b/g) ?? []).length
    - (out.match(/<(?:rect|path|circle|ellipse|polygon|polyline|text)\b/g) ?? []).length;
  return { svg: out, stat };
};

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h') || argv.length !== 2) {
    process.stdout.write(USAGE);
    process.exitCode = argv.length === 2 ? 0 : 1;
    return;
  }
  const [src, dst] = argv.map((p) => resolve(p));
  const svg = await readFile(src, 'utf8');
  const { svg: out, stat } = optimize(svg);
  await writeFile(dst, out);
  const kb = (n) => `${(n / 1024).toFixed(1)} КБ`;
  process.stdout.write(`✔ ${kb(Buffer.byteLength(svg))} → ${kb(Buffer.byteLength(out))} `
    + `(${Math.round(100 - 100 * Buffer.byteLength(out) / Buffer.byteLength(svg))}% меньше): `
    + `−${stat.hit} областей клика, −${stat.elements} элементов всего, `
    + `маркеров ${stat.markers} → ${stat.markersKept} → ${dst}\n`);
}

await main(process.argv.slice(2));
