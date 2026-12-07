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
// подпись темнее цвета роли: на пастельном фоне насыщенный цвет не читается,
// а чёрный теряет связь с маркером
const DARKEN = 0.35;
// дефолтная «тушь» bpmn-js: ей нарисованы контуры, внутренние фигуры (иконка задачи,
// крест шлюза, значок триггера события), наконечники стрелок и подписи
const INK = ['rgb(34, 36, 42)', '#22242a'];
// аннотации, которые остаются даже в бизнес-виде: шапка документа и легенда обозначений
const KEEP_ANNOTATION = /^\s*(?:ПРОЦЕСС:|ОБОЗНАЧЕНИЕ)/;

const USAGE = `
style-bpmn-svg — цвета маркеров, стрелки между одноцветными узлами и приглушение техники.

Палитра читается из блоков chg: и rt: темы asciidoctor-pdf, путь которой задаёт
переменная окружения PDF_THEME (обязательна), поэтому adoc, PlantUML и BPMN
раскрашены одинаково.
Тема — контракт скрипта с хозяином: в ней обязаны быть rt.black, rt.grey_100,
rt.grey_500 и chg.<роль> для каждой роли, встреченной в маркерах, иначе скрипт
остановится со списком недостающих ключей.
Роли @chg — как в adoc: new, edit, edit-back, edit-front, critical, delete, ask.

Что красится у узла:
  · контур главной фигуры и ВСЯ «тушь» bpmn-js внутри неё — внутренние фигуры
    (иконка задачи, крест/плюс шлюза, значок триггера события) и дополнительные
    границы (второй ободок события, пунктир подпроцесса, маркер цикла);
  · фон главной фигуры — пастель: цвет роли, осветлённый к белому на ${PASTEL * 100}%;
  · подпись — цвет роли, затемнённый на ${DARKEN * 100}%, вместе с внешней подписью
    события и шлюза (отдельный элемент <ид>_label в SVG).
Собственные цвета модели не трогаются: подменяются только дефолтная тушь
rgb(34, 36, 42) и заливка white, поэтому покрашенные в моделире пул, дорожка или
фигура остаются своего цвета в обоих видах.
Двух ролей у элемента бывает две: ПЕРВАЯ даёт контур и внутренние фигуры,
ВТОРАЯ — фон и подпись. Элемент с documentation, но без @chg, получает нейтральную
подложку rt.grey_100/rt.grey_500: значит «внутри есть дополнительная логика».

Стрелки: если у обоих концов потока одна и та же роль @chg, линия, её наконечник
и подпись потока красятся в цвет этой роли. У каждого потока в SVG свой личный
маркер, поэтому наконечник красится точечно. Поток между узлами разных ролей
остаётся чёрным — иначе схема читалась бы как продолжение одного цвета.

--business дополнительно:
  · приглушает до ${DIM * 100}% технические элементы — помеченные @tech, ${TECH_KINDS.join(' и ')},
    event-подпроцессы и всё, что лежит внутри них, а также стрелки между двумя
    такими узлами;
  · удаляет из SVG текстовые аннотации-комментарии к узлам и их пунктирные связи
    (Association). Шапка «ПРОЦЕСС/АВТОР/РЕДАКЦИЯ» и легенда «ОБОЗНАЧЕНИЕ» остаются:
    они относятся к документу, а не к шагу процесса.
Без --business (и при BUSINESS=0) получается полный вид: ничего не приглушено
и не удалено.

Топология потоков берётся из .bpmn, а не из JSON: в графе bpmn-ид перехода пишется
только когда у перехода есть маркеры, иначе документ терял бы ~10% токенов.

Граф export-bpmn.mjs иерархический (участники -> дорожки -> узлы -> children),
а раскрашиваются фигуры на общем полотне, поэтому скрипт разворачивает его
в плоский список и запоминает родителя каждого узла: наследование @tech идёт вниз
по этому родителю, а сообщение «не отрисован в этом SVG» называет подпроцесс-причину.

Использование:
  node scripts/style-bpmn-svg.mjs <in.svg> <graph.json> <process.bpmn> <out.svg> [--business]

Типовая команда:
  make -C vendor/scheme-tools style-bpmn BPMN=sur-bpmn-incidents BUSINESS=1 \\
    BPMN_DIR=<...>/src/sur-schemes/bpmn OUT_DIR=<...>/resources/generated \\
    JSON_DIR=<...>/src/sur-schemes/out THEME=<...>/resources/PDF/pdf-theme-rtk.yml

Имя graph.json несёт редакцию (sur-bpmn-incidents_rev7.json), Makefile находит его
по шаблону $(JSON_DIR)/$(BPMN)_rev*.json; при явном запуске путь нужно передать целиком.
`;

const channel = (hex, i) => parseInt(hex.slice(i, i + 2), 16);
const hex = (list) => `#${list.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
const mixWhite = (c, t) => hex([1, 3, 5].map((i) => channel(c, i) + (255 - channel(c, i)) * t));
const darken = (c, t) => hex([1, 3, 5].map((i) => channel(c, i) * (1 - t)));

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
  for (const k of ['rt.black', 'rt.grey_100', 'rt.grey_500']) {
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

const isInk = (v) => !!v && INK.includes(v.trim().toLowerCase());

// разбор инлайнового style в карту: регуляркой по «prop: value» брать нельзя —
// первое объявление идёт сразу за кавычкой, и оно же чаще всего fill
const styleMap = (tag) => {
  const m = / style="([^"]*)"/.exec(tag);
  const map = new Map();
  for (const kv of (m ? m[1] : '').split(';')) {
    const i = kv.indexOf(':');
    if (i !== -1) map.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
  }
  return map;
};

// Правка одного элемента: chunk — кусок SVG от <g class="djs-group"> до следующего.
// spec: {ink — цвет всей туши, fill — фон главной фигуры, label — цвет подписи, opacity}.
const paintChunk = (chunk, spec) => {
  const vis = chunk.indexOf('<g class="djs-visual">');
  if (vis === -1) return chunk;
  const visEnd = chunk.indexOf('</g>', vis);
  let body = chunk.slice(vis, visEnd);

  // первая фигура внутри visual — главная (бокс задачи, ромб шлюза, ободок события);
  // у неё единственной фон white меняется на пастель. Остальные — внутренние фигуры
  // и дополнительные границы: у них перекрашивается только тушь, а fill: white и
  // fill: none остаются, иначе иконка задачи залилась бы сплошным пятном.
  let first = true;
  body = body.replace(/<(?:rect|path|circle|ellipse|polygon|polyline)\b[^>]*>/g, (tag) => {
    const css = styleMap(tag);
    const patch = {};
    if (spec.ink && isInk(css.get('stroke'))) patch.stroke = spec.ink;
    if (spec.ink && isInk(css.get('fill'))) patch.fill = spec.ink;
    if (first) {
      first = false;
      if (spec.fill && css.get('fill') === 'white') patch.fill = spec.fill;
    }
    if (spec.opacity) patch.opacity = String(spec.opacity);
    return Object.keys(patch).length ? patchStyle(tag, patch) : tag;
  });

  // подписи: у задачи текст внутри visual, у события и шлюза — в отдельном <ид>_label
  if (spec.label) {
    body = body.replace(/<text\b[^>]*>/g, (t) => patchStyle(t, { fill: spec.label }));
  }
  return chunk.slice(0, vis) + body + chunk.slice(visEnd);
};

// топология и аннотации из .bpmn: нужны только id и концы, поэтому полный парсер не нужен.
// В SVG у связи не записано, куда она ведёт, поэтому «свою» аннотацию ищем здесь.
const parseTopology = (xml) => {
  const cut = xml.indexOf('<bpmndi:');
  const sem = cut === -1 ? xml : xml.slice(0, cut);
  const flows = [];
  const assocTarget = new Map();
  const annText = new Map();
  for (const m of sem.matchAll(/<[\w-]+:(sequenceFlow|messageFlow|association|textAnnotation)\b([^>]*?)(\/?)>/g)) {
    const a = Object.fromEntries([...m[2].matchAll(/([\w:]+)="([^"]*)"/g)].map((x) => [x[1], x[2]]));
    if (!a.id) continue;
    if (m[1] === 'association') {
      assocTarget.set(a.id, a.targetRef ?? '');
      continue;
    }
    if (m[1] === 'textAnnotation') {
      const t = m[3] === '/' ? '' : /<[\w-]+:text>([\s\S]*?)<\/[\w-]+:text>/.exec(
        sem.slice(m.index + m[0].length, sem.indexOf('</bpmn:textAnnotation>', m.index)))?.[1] ?? '';
      annText.set(a.id, t);
      continue;
    }
    if (a.sourceRef && a.targetRef) flows.push(a);
  }
  return { flows, assocTarget, annText };
};

// Конец группы <g class="djs-element"> внутри чанка: чанк тянется до следующей
// группы, а у последней группы хвостом идёт закрытие всего SVG, поэтому удалять
// чанк целиком нельзя — хвост нужно сохранить.
const groupEnd = (s) => {
  let depth = 0;
  const re = /<g\b|<\/g>/g;
  for (let m; (m = re.exec(s));) {
    depth += m[0] === '</g>' ? -1 : 1;
    if (depth === 0) return re.lastIndex;
  }
  return s.length;
};

async function main(argv) {
  const business = argv.includes('--business');
  const pos = argv.filter((a) => !a.startsWith('--'));
  if (argv.includes('--help') || argv.includes('-h') || pos.length !== 4) {
    process.stdout.write(USAGE);
    process.exitCode = pos.length === 4 ? 0 : 1;
    return;
  }
  const [svgIn, jsonIn, bpmnIn, svgOut] = pos.map((p) => resolve(p));
  const svg = await readFile(svgIn, 'utf8');
  const doc = JSON.parse(await readFile(jsonIn, 'utf8'));
  const pal = await readPalette(THEME);
  const topo = parseTopology(await readFile(bpmnIn, 'utf8'));

  // роль маркера -> цвет темы: в adoc роль пишется через дефис, в теме через «_»
  const roleColor = (role) => pal[`chg.${role.replace(/-/g, '_')}`];

  // граф иерархический: участники -> дорожки -> узлы -> children. Раскраске нужен
  // плоский список и родитель каждого узла, поэтому разворачиваем обходом вниз.
  const nodes = [];
  const parentOf = new Map();
  const flatten = (items, parent) => {
    for (const n of items ?? []) {
      nodes.push(n);
      if (parent) parentOf.set(n.id, parent);
      flatten(n.children, n.id);
    }
  };
  for (const p of doc.participants ?? []) {
    for (const l of p.lanes ?? []) flatten(l.nodes, null);
    flatten(p.nodes, null);
  }
  flatten(doc.nodes, null);

  // type у события несёт и триггер («catch/signal»), а TECH_KINDS — про чистый вид
  const kindOf = (n) => n.type.split('/')[0];
  const flag = (n, name) => (n.flags ?? []).includes(name);
  // chg — строка при одной роли и массив при двух
  const rolesOf = (n) => (n.chg ? (Array.isArray(n.chg) ? n.chg : [n.chg]) : []);
  // маркеры, дающие нейтральную подложку: «внутри есть дополнительная логика».
  // tech здесь же: @tech — тоже documentation, просто в графе он стал флагом.
  const MARK_KEYS = ['chg', 'sides', 'endpoint', 'opKind', 'script', 'db', 'dbRead', 'dbWrite', 'err'];
  const hasMark = (n) => MARK_KEYS.some((k) => n[k] !== undefined) || flag(n, 'tech');

  const specs = new Map();   // id элемента в SVG -> {ink, fill, label, opacity}
  const missing = new Set();

  const isTech = (n) => flag(n, 'tech') || TECH_KINDS.includes(kindOf(n)) || flag(n, 'eventSub');
  // техническое наследуется вниз: содержимое технического подпроцесса тоже техническое
  const techAll = new Set(nodes.filter(isTech).map((n) => n.id));
  for (let grew = true; grew;) {
    grew = false;
    for (const [child, parent] of parentOf) {
      if (techAll.has(parent) && !techAll.has(child)) { techAll.add(child); grew = true; }
    }
  }

  // цвет элемента: первая роль красит тушь, последняя — фон и подпись
  const specOfRoles = (roles) => {
    const first = roleColor(roles[0]);
    const last = roleColor(roles[roles.length - 1]);
    if (!first) missing.add(roles[0]);
    if (!last) missing.add(roles[roles.length - 1]);
    if (!first || !last) return null;
    return { ink: first, fill: mixWhite(last, PASTEL), label: darken(last, DARKEN) };
  };

  const roleOf = new Map();  // id узла -> первая роль: по ней стрелка совпадает с узлами
  for (const n of nodes) {
    const roles = rolesOf(n);
    let spec = null;
    if (roles.length) {
      spec = specOfRoles(roles);
      if (!spec) continue;
      roleOf.set(n.id, roles[0]);
    } else if (n.docs || hasMark(n) || flag(n, 'collapsed')) {
      spec = { ink: pal['rt.grey_500'], fill: pal['rt.grey_100'], label: null };
    }
    if (!spec) continue;
    if (business && techAll.has(n.id)) spec.opacity = DIM;
    specs.set(n.bpmn, spec);
  }
  if (missing.size) throw new Error(`в теме ${THEME} нет ролей @chg: ${[...missing].join(', ')}`);

  // стрелка красится, только когда оба конца помечены одной и той же ролью
  const nodeByBpmn = new Map(nodes.map((n) => [n.bpmn, n]));
  const idByBpmn = new Map(nodes.map((n) => [n.bpmn, n.id]));
  let coloredFlows = 0;
  for (const f of topo.flows) {
    const a = idByBpmn.get(f.sourceRef);
    const b = idByBpmn.get(f.targetRef);
    const role = a && b && roleOf.get(a) && roleOf.get(a) === roleOf.get(b) ? roleOf.get(a) : '';
    const bothTech = business && a && b && techAll.has(a) && techAll.has(b);
    if (!role && !bothTech) continue;
    const spec = role
      ? { ink: roleColor(role), fill: null, label: darken(roleColor(role), DARKEN) }
      : { ink: null, fill: null, label: null };
    if (bothTech) spec.opacity = DIM;
    specs.set(f.id, spec);
    if (role) coloredFlows++;
  }

  const head = svg.split('<g class="djs-group">');
  const painted = new Set();
  const dropped = { annotations: 0, links: 0 };
  // в бизнес-виде остаются шапка документа и легенда обозначений — вместе со своими
  // связями; комментарии к узлам удаляются вместе со своими пунктирными линиями
  const keepAnn = new Set([...topo.annText]
    .filter(([, text]) => KEEP_ANNOTATION.test(text))
    .map(([id]) => id));
  const out = head.map((chunk, i) => {
    if (i === 0) return chunk;
    const id = /data-element-id="([^"]+)"/.exec(chunk)?.[1] ?? '';

    if (business) {
      const isLink = id.startsWith('Association_');
      const isNote = id.startsWith('TextAnnotation_');
      if (isLink || isNote) {
        const keep = isLink ? keepAnn.has(topo.assocTarget.get(id)) : keepAnn.has(id);
        if (keep) return `<g class="djs-group">${chunk}`;
        if (isLink) dropped.links++;
        else dropped.annotations++;
        // убираем саму группу вместе с её закрывающим </g>: открывающий
        // <g class="djs-group"> был отрезан ещё при разбиении на чанки.
        // Хвост чанка сохраняем: у последней группы в документе он содержит </svg>.
        const tail = chunk.slice(groupEnd(chunk));
        return tail.startsWith('</g>') ? tail.slice('</g>'.length) : tail;
      }
    }

    // внешняя подпись события, шлюза и потока — отдельный элемент <ид>_label
    const owner = id.endsWith('_label') ? id.slice(0, -'_label'.length) : id;
    const spec = specs.get(owner);
    if (!spec) return `<g class="djs-group">${chunk}`;
    painted.add(owner);
    // в чанке подписи фигур нет, поэтому ink/fill просто не сработают
    return `<g class="djs-group">${paintChunk(chunk, spec)}`;
  }).join('');
  await writeFile(svgOut, out);

  // bpmn-to-image рисует только первую плоскость: содержимое drill-down-подпроцессов
  // и свёрнутых подпроцессов в SVG не попадает, поэтому править там нечего
  const nameOf = new Map(nodes.map((n) => [n.id, n.name || n.bpmn]));
  const absent = [...specs.keys()].filter((id) => !painted.has(id) && nodeByBpmn.has(id));
  for (const bpmnId of absent) {
    const n = nodeByBpmn.get(bpmnId);
    const parent = parentOf.get(n?.id);
    process.stderr.write(`⚠ ${bpmnId} «${n?.name}» не отрисован в этом SVG${parent ? ` — он внутри «${nameOf.get(parent)}»` : ''}\n`);
  }
  const dimmed = [...specs.values()].filter((s) => s.opacity).length;
  const removed = business ? `, убрано ${dropped.annotations} аннотаций и ${dropped.links} связей` : '';
  process.stdout.write(`✔ раскрашено ${painted.size}, стрелок в цвет ${coloredFlows}, приглушено ${dimmed}, вне SVG ${absent.length}${removed} → ${svgOut} (${(Buffer.byteLength(out) / 1024).toFixed(1)} КБ)\n`);
}

await main(process.argv.slice(2));
