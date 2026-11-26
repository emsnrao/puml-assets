#!/usr/bin/env node
// Раскраска SVG бизнес-процесса по маркерам из JSON export-bpmn.mjs.
// Цвета пишутся инлайновыми style прямо в элементы: их видят и браузер, и prawn-svg
// внутри asciidoctor-pdf, который таблицы стилей <style> не каскадирует (проверено).
// Палитра берётся из темы asciidoctor-pdf, чтобы adoc, PlantUML и BPMN не разъезжались.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// Тема — контракт с хозяином: у каждого проекта она своя, поэтому путь только из окружения
const THEME = process.env.PDF_THEME;
if (!THEME) {
  process.stderr.write('style-bpmn-svg: не задана переменная окружения PDF_THEME — путь к теме asciidoctor-pdf с блоками chg: и rt:\n');
  process.exit(1);
}
// по легенде процесса «выполняется на стороне приложения» — значит технический
const TECH_KINDS = ['service', 'script'];
const DIM = 0.3;
// заливка маркера осветляется к белому: маркер несёт только diff-смысл и не должен кричать;
// контур остаётся насыщенным, чтобы цвет читался и на мелких событиях
const PASTEL = 0.5;

const USAGE = `
style-bpmn-svg — цвета маркеров и приглушение техники в SVG бизнес-процесса.

Палитра читается из блоков chg: и rt: темы asciidoctor-pdf, путь которой задаёт
переменная окружения PDF_THEME (обязательна), поэтому adoc, PlantUML и BPMN
раскрашены одинаково.
Тема — контракт скрипта с хозяином: в ней обязаны быть chg.text, rt.black,
rt.grey_100, rt.grey_500 и chg.<роль> для каждой роли, встреченной в маркерах,
иначе скрипт остановится со списком недостающих ключей.
Роли @chg — как в adoc: new, edit, edit-back, edit-front, critical, delete, ask.
Заливка маркера осветляется к белому на ${PASTEL * 100}%, контур остаётся насыщенным,
а цвет подписи выбирается по контрасту WCAG: белый, если читается на заливке не хуже
4.5:1, иначе rt.black из темы. Элемент с documentation, но без @chg, получает
нейтральную подложку: значит «внутри есть дополнительная логика».

--business дополнительно приглушает до ${DIM * 100}% технические элементы: помеченные
@tech, ${TECH_KINDS.join(' и ')}, event-подпроцессы и всё, что лежит внутри них.
Содержимое свёрнутого подпроцесса в SVG не попадает и само по себе.

Использование:
  node scripts/style-bpmn-svg.mjs <in.svg> <graph.json> <out.svg> [--business]

Типовая команда:
  npm --prefix ./src/sur-schemes run style:bpmn -- \\
    resources/generated/sur-bpmn-incidents.svg src/sur-schemes/out/sur-bpmn-incidents.json \\
    resources/generated/sur-bpmn-incidents-biz.svg --business
`;

const channel = (hex, i) => parseInt(hex.slice(i, i + 2), 16);
const mixWhite = (hex, t) => `#${[1, 3, 5]
  .map((i) => Math.round(channel(hex, i) + (255 - channel(hex, i)) * t).toString(16).padStart(2, '0'))
  .join('').toUpperCase()}`;
const luminance = (hex) => {
  const c = [1, 3, 5].map((i) => channel(hex, i) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const readPalette = async (file) => {
  const pal = {};
  let block = '';
  for (const line of (await readFile(file, 'utf8')).split('\n')) {
    const top = /^([a-z_]+):\s*$/.exec(line);
    if (top) { block = top[1]; continue; }
    if (block !== 'rt' && block !== 'chg') continue;
    const kv = /^\s+([a-z0-9_]+):\s*'#([0-9A-Fa-f]{6})'/.exec(line);
    if (kv) pal[`${block}.${kv[1]}`] = `#${kv[2].toUpperCase()}`;
  }
  for (const k of ['chg.text', 'rt.black', 'rt.grey_100', 'rt.grey_500']) {
    if (!pal[k]) throw new Error(`в теме ${file} нет ${k}`);
  }
  return pal;
};

// слияние объявлений в инлайновый style тега; если style нет — добавляется
const patchStyle = (tag, patch) => {
  const m = / style="([^"]*)"/.exec(tag);
  const pairs = (m ? m[1] : '').split(';').map((kv) => {
    const i = kv.indexOf(':');
    return i === -1 ? null : [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
  }).filter(Boolean);
  const map = new Map(pairs);
  for (const [k, v] of Object.entries(patch)) map.set(k, v);
  const style = ` style="${[...map].map(([k, v]) => `${k}: ${v}`).join('; ')}"`;
  if (m) return tag.replace(m[0], style);
  const at = tag.endsWith('/>') ? tag.length - 2 : tag.length - 1;
  return `${tag.slice(0, at)}${style}${tag.slice(at)}`;
};

// правка одного элемента: chunk — кусок SVG от <g class="djs-group"> до следующего
const paintChunk = (chunk, spec) => {
  const vis = chunk.indexOf('<g class="djs-visual">');
  if (vis === -1) return chunk;
  const visEnd = chunk.indexOf('</g>', vis);
  let body = chunk.slice(vis, visEnd);

  const shapeEnd = body.indexOf('>', body.indexOf('<', 1));
  const shapePatch = {};
  if (spec.fill) Object.assign(shapePatch, { fill: spec.fill, stroke: spec.stroke });
  if (spec.opacity) shapePatch.opacity = String(spec.opacity);
  if (Object.keys(shapePatch).length) {
    body = body.slice(0, shapeEnd + 1).replace(/<[^>]+>$/, (t) => patchStyle(t, shapePatch)) + body.slice(shapeEnd + 1);
  }
  // подпись внутри visual; внешние подписи событий лежат в отдельном элементе *_label
  if (spec.label) {
    body = body.replace(/<text\b[^>]*>/, (t) => patchStyle(t, { fill: spec.label }));
  }
  if (spec.opacity) {
    body = body.replace(/<(?:rect|path|circle|ellipse|polygon|text)\b[^>]*>/g, (t) => patchStyle(t, { opacity: String(spec.opacity) }));
  }
  return chunk.slice(0, vis) + body + chunk.slice(visEnd);
};

async function main(argv) {
  const business = argv.includes('--business');
  const pos = argv.filter((a) => !a.startsWith('--'));
  if (argv.includes('--help') || argv.includes('-h') || pos.length !== 3) {
    process.stdout.write(USAGE);
    process.exitCode = pos.length === 3 ? 0 : 1;
    return;
  }
  const [svgIn, jsonIn, svgOut] = pos.map((p) => resolve(p));
  const svg = await readFile(svgIn, 'utf8');
  const doc = JSON.parse(await readFile(jsonIn, 'utf8'));
  const pal = await readPalette(THEME);

  // роль маркера -> цвет темы: в adoc роль пишется через дефис, в теме через «_»
  const roleColor = (role) => pal[`chg.${role.replace(/-/g, '_')}`];
  const marks = doc.marks ?? {};
  const tech = doc.tech ?? {};
  const collapsed = new Set(doc.collapsed ?? []);
  const eventSub = new Set(doc.eventSub ?? []);
  const specs = new Map();   // id элемента в SVG -> {fill, stroke, label, opacity}
  const missing = new Set();

  const isTech = (n) => marks[n.id]?.tech === true || TECH_KINDS.includes(n.kind) || eventSub.has(n.id);
  // техническое наследуется вниз: содержимое технического подпроцесса тоже техническое
  const techAll = new Set(doc.nodes.filter(isTech).map((n) => n.id));
  for (let grew = true; grew;) {
    grew = false;
    for (const [child, parent] of Object.entries(doc.subprocessOf ?? {})) {
      if (techAll.has(parent) && !techAll.has(child)) { techAll.add(child); grew = true; }
    }
  }

  for (const n of doc.nodes) {
    const mark = marks[n.id] ?? {};
    const spec = {};
    if (mark.chg) {
      const role = roleColor(mark.chg);
      if (!role) { missing.add(mark.chg); continue; }
      const fill = mixWhite(role, PASTEL);
      // на пастельной заливке белый текст не читается: цвет подписи выбирается по контрасту
      spec.fill = fill;
      spec.stroke = role;
      spec.label = contrast('#FFFFFF', fill) >= 4.5 ? pal['chg.text'] : pal['rt.black'];
    } else if (tech[n.id] || Object.keys(mark).length || collapsed.has(n.id)) {
      spec.fill = pal['rt.grey_100'];
      spec.stroke = pal['rt.grey_500'];
    }
    if (business && techAll.has(n.id)) spec.opacity = DIM;
    if (Object.keys(spec).length) specs.set(n.bpmn, spec);
  }
  if (missing.size) throw new Error(`в теме ${THEME} нет ролей @chg: ${[...missing].join(', ')}`);

  const head = svg.split('<g class="djs-group">');
  const painted = new Set();
  const out = head.map((chunk, i) => {
    if (i === 0) return chunk;
    const id = /data-element-id="([^"]+)"/.exec(chunk)?.[1];
    const spec = id && specs.get(id);
    if (!spec) return `<g class="djs-group">${chunk}`;
    painted.add(id);
    return `<g class="djs-group">${paintChunk(chunk, spec)}`;
  }).join('');
  await writeFile(svgOut, out);

  // bpmn-to-image рисует только первую плоскость: содержимое drill-down-подпроцессов
  // и свёрнутых подпроцессов в SVG не попадает, поэтому править там нечего
  const nodeOf = new Map(doc.nodes.map((n) => [n.bpmn, n]));
  const nameOf = new Map(doc.nodes.map((n) => [n.id, n.name || n.bpmn]));
  const absent = [...specs.keys()].filter((id) => !painted.has(id));
  for (const id of absent) {
    const parent = doc.subprocessOf?.[nodeOf.get(id)?.id];
    process.stderr.write(`⚠ ${id} «${nodeOf.get(id)?.name}» не отрисован в этом SVG${parent ? ` — он внутри «${nameOf.get(parent)}»` : ''}\n`);
  }
  const dimmed = [...specs.values()].filter((s) => s.opacity).length;
  process.stdout.write(`✔ раскрашено ${painted.size}, приглушено ${dimmed}, вне SVG ${absent.length} → ${svgOut} (${(Buffer.byteLength(out) / 1024).toFixed(1)} КБ)\n`);
}

await main(process.argv.slice(2));
