#!/usr/bin/env node
// Сверяет export-bpmn.mjs с сырым XML отдельным разбором: полнота, связи,
// иерархия, отсутствие координат/стилей, закрытый словарь полей, кратность потоков.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const USAGE = `
check-bpmn-export — сверка .bpmn и результата export-bpmn.mjs.

XML разбирается заново и независимо от экспортёра, поэтому расхождение означает
ошибку одного из двух разборов. Проверяются: состав узлов и переходов, иерархия
участник -> дорожка -> узел -> children, принадлежность пулу и дорожке, маркеры
и проза documentation у каждого владельца (узел, переход, пул, дорожка), аннотации,
целостность ссылок, отсутствие вёрстки и закрытый словарь имён полей.

Отдельно проверяется связность графа: больше одного входящего или исходящего потока
допускается только у шлюзов. Экспортёр на это лишь предупреждает, здесь нарушение
проваливает проверку — модель с незакрытым слиянием веток собирать нельзя.

Использование:
  node scripts/check-bpmn-export.mjs <input.bpmn> <output.json>

Типовая команда:
  make -C vendor/scheme-tools check-bpmn BPMN=sur-bpmn-incidents BPMN_DIR=<...>/bpmn

Имя JSON несёт редакцию процесса (sur-bpmn-incidents_rev7.json), поэтому Makefile
находит его шаблоном out/$(BPMN)_rev*.json; при ручном запуске путь задают целиком.
`;

const TAG_KIND = {
  serviceTask: 'service', userTask: 'user', businessRuleTask: 'rule', scriptTask: 'script',
  sendTask: 'send', receiveTask: 'receive', manualTask: 'manual', callActivity: 'call', task: 'task',
  subProcess: 'subprocess', transaction: 'subprocess', adHocSubProcess: 'subprocess',
  exclusiveGateway: 'xor', inclusiveGateway: 'or', parallelGateway: 'and',
  complexGateway: 'complexGw', eventBasedGateway: 'eventGw', startEvent: 'start', endEvent: 'end',
  intermediateCatchEvent: 'catch', intermediateThrowEvent: 'throw', boundaryEvent: 'boundary',
};
const TAG_TRIGGER = {
  messageEventDefinition: 'message', escalationEventDefinition: 'escalation', errorEventDefinition: 'error',
  timerEventDefinition: 'timer', signalEventDefinition: 'signal', compensateEventDefinition: 'compensate',
  conditionalEventDefinition: 'condition', linkEventDefinition: 'link', terminateEventDefinition: 'terminate',
  cancelEventDefinition: 'cancel',
};

// кому по нотации положено несколько входящих / исходящих потоков
const GATEWAYS = new Set(['xor', 'or', 'and', 'complexGw', 'eventGw']);
const NO_INFLOW = new Set(['start', 'boundary']);
const NO_OUTFLOW = new Set(['end', 'boundary']);

// закрытые словари имён: опечатка или забытое поле экспортёра видны сразу
const NODE_KEYS = new Set(['id', 'bpmn', 'type', 'name', 'from', 'flows', 'on', 'chg', 'sides',
  'endpoint', 'opKind', 'script', 'db', 'dbRead', 'dbWrite', 'err', 'calls', 'produces',
  'consumes', 'notes', 'docs', 'flags', 'children']);
const OWNER_KEYS = new Set(['id', 'name', 'bpmn', 'process', 'blackBox', 'chg', 'sides', 'endpoint',
  'opKind', 'script', 'db', 'dbRead', 'dbWrite', 'err', 'docs', 'notes', 'flags', 'lanes', 'nodes']);
const FLAG_NAMES = new Set(['tech', 'loop', 'multiInstance', 'drilldown', 'collapsed', 'eventSub', 'interrupting']);
const TOP_KEYS = new Set(['meta', 'glossary', 'participants', 'nodes', 'messages', 'data',
  'flowMarks', 'flowDocs', 'looseNotes']);
// @-маркер -> поле узла; tech становится флагом, а не полем
const MARK_FIELD = {
  chg: 'chg', endpoint: 'endpoint', kind: 'opKind', script: 'script',
  db: 'db', 'db-read': 'dbRead', 'db-write': 'dbWrite', err: 'err',
};

const fails = [];
const soft = [];
const ok = [];
const check = (cond, msg) => (cond ? ok : fails).push(msg);
// замечание: печатается, но проверку не проваливает — модель может быть в доработке
const note = (cond, msg) => { if (!cond) soft.push(msg); };

const attrs = (s) => Object.fromEntries([...s.matchAll(/([\w:]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
// числовые entity (&#62;) раскрыты у bpmn-moddle, поэтому и здесь они разбираются до &amp;
const decode = (s) => s.replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&amp;/g, '&');
const inline = (s) => s.replace(/\s*\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
// documentation есть у узлов, переходов, пулов и дорожек — собираем её одним способом
const docBlocks = (body) => [...body.matchAll(/<bpmn:documentation[^>]*>([\s\S]*?)<\/bpmn:documentation>/g)]
  .map((x) => decode(x[1])).join('\n').trim();
// у пула и дорожки экспортёр отсекает префикс типа, у узла и перехода оставляет полным
const bare = (s) => s.replace(/^(?:Participant|Lane|Pool)_/, '');

// --- разбор нового иерархического JSON в плоские факты ---------------------
function flattenDoc(doc) {
  const nodes = new Map();     // bpmn-ид -> {j, parent, pool, lane, path}
  const flows = [];            // {from, to, label, condition, ref} — bpmn-иды узлов
  const id2bpmn = new Map();   // короткий id -> bpmn-ид
  const pools = [];            // участники в порядке обхода
  const lanes = [];            // дорожки в порядке обхода
  const lanePool = new Map();  // id дорожки -> id пула: в JSON это вложенность, не поле
  const dupes = [];
  const laneless = [];         // узлы из группы «без дорожки»

  const walk = (items, parent, pool, lane) => {
    for (const j of items ?? []) {
      if (nodes.has(j.bpmn)) dupes.push(j.bpmn);
      nodes.set(j.bpmn, { j, parent, pool, lane });
      id2bpmn.set(j.id, j.bpmn);
      for (const row of j.flows ?? []) {
        flows.push({
          from: j.bpmn,
          to: id2bpmn.get(row[0]) ?? row[0],   // цель разрешается после обхода
          toShort: row[0],
          label: row[1] ?? '',
          condition: row[2] ?? '',
          ref: row[3] ?? '',
        });
      }
      walk(j.children, j.bpmn, pool, lane);
    }
  };

  for (const p of doc.participants ?? []) {
    pools.push(p);
    if (p.lanes) {
      for (const l of p.lanes) {
        if (l.id) lanes.push(l);
        if (l.id) lanePool.set(l.id, p.id);
        else laneless.push(l);
        walk(l.nodes, null, p.id, l.id ?? null);
      }
    } else {
      walk(p.nodes, null, p.id, null);
    }
  }
  walk(doc.nodes, null, null, null);
  // цели переходов могли указывать на узел, встреченный позже, — разрешаем повторно
  for (const f of flows) f.to = id2bpmn.get(f.toShort) ?? f.toShort;
  return { nodes, flows, id2bpmn, pools, lanes, lanePool, laneless, dupes };
}

async function main(argv) {
  const wantHelp = argv.includes('--help') || argv.includes('-h');
  if (wantHelp || argv.length !== 2) {
    process.stdout.write(USAGE);
    process.exitCode = wantHelp ? 0 : 1;
    return;
  }
  const xml = await readFile(resolve(argv[0]), 'utf8');
  const doc = JSON.parse(await readFile(resolve(argv[1]), 'utf8'));
  const F = flattenDoc(doc);

  // семантическая часть — всё до первого bpmndi:BPMNDiagram
  const cut = xml.indexOf('<bpmndi:');
  const sem = cut === -1 ? xml : xml.slice(0, cut);

  // --- ожидания из XML ------------------------------------------------------
  // диапазоны подпроцессов со стеком: вложенность бывает двойной и глубже,
  // а non-greedy поиск «до первого </subProcess>» съедал внутренний подпроцесс целиком
  const subRanges = [];
  const subStack = [];
  for (const m of sem.matchAll(/<bpmn:subProcess\b([^>]*?)(\/?)>|<\/bpmn:subProcess>/g)) {
    if (m[0].startsWith('</')) {
      const open = subStack.pop();
      if (open) subRanges.push([open.at, m.index + m[0].length, open.id]);
      continue;
    }
    const a = attrs(m[1]);
    if (m[2] === '/') subRanges.push([m.index, m.index + m[0].length, a.id]);
    else subStack.push({ at: m.index, id: a.id });
  }
  // родитель — самый внутренний из содержащих диапазонов
  const parentOf = (at) => {
    let best = '', bestAt = -1;
    for (const [s, e, id] of subRanges) if (at > s && at < e && s > bestAt) { best = id; bestAt = s; }
    return best;
  };

  // пустой процесс («чёрный ящик») бывает самозакрывающимся — диапазон считаем по обоим случаям
  const procRanges = [...sem.matchAll(/<bpmn:process\b([^>]*?)(\/?)>/g)].map((m) => {
    const start = m.index + m[0].length;
    if (m[2] === '/') return [m.index, start, attrs(m[1]).id];
    const close = sem.indexOf('</bpmn:process>', start);
    return [m.index, close === -1 ? sem.length : close, attrs(m[1]).id];
  });
  const processOf = (at) => procRanges.find(([s, e]) => at > s && at < e)?.[2] ?? '';

  const xmlNodes = [];
  const tagRe = new RegExp(`<bpmn:(${Object.keys(TAG_KIND).join('|')})\\b([^>]*?)(/?)>`, 'g');
  // вложенные элементы отсекаем, иначе в тело subprocess попали бы eventDefinition его детей
  const nestedRe = new RegExp(`<bpmn:(?:${Object.keys(TAG_KIND).join('|')}|sequenceFlow|textAnnotation|association)\\b`);
  for (const m of sem.matchAll(tagRe)) {
    const a = attrs(m[2]);
    let end = m.index + m[0].length;
    if (m[3] !== '/') {
      const close = sem.indexOf(`</bpmn:${m[1]}>`, end);
      const inner = sem.slice(end, close === -1 ? undefined : close);
      const nested = inner.search(nestedRe);
      end += nested === -1 ? inner.length : nested;
    }
    const body = sem.slice(m.index + m[0].length, end);
    const trigger = [...body.matchAll(/<bpmn:(\w+EventDefinition)\b/g)].map((x) => TAG_TRIGGER[x[1]]).join('+');
    xmlNodes.push({
      id: a.id, kind: TAG_KIND[m[1]], name: a.name ? inline(decode(a.name)) : '', parent: parentOf(m.index),
      proc: processOf(m.index),
      trigger, attachedTo: a.attachedToRef ?? '',
      interrupting: m[1] === 'boundaryEvent' ? a.cancelActivity !== 'false' : null,
      loop: /<bpmn:standardLoopCharacteristics\b/.test(body) ? 'standard'
        : /<bpmn:multiInstanceLoopCharacteristics\b/.test(body) ? 'multiInstance' : '',
      docs: docBlocks(body),
      calls: a.calledElement ?? '',
      eventSub: a.triggeredByEvent === 'true',
    });
  }
  const xmlFlows = [...sem.matchAll(/<bpmn:sequenceFlow\b([^>]*?)(\/?)>/g)].map((m) => {
    const a = attrs(m[1]);
    let condition = '';
    let docs = '';
    if (m[2] !== '/') {
      const body = sem.slice(m.index + m[0].length, sem.indexOf('</bpmn:sequenceFlow>', m.index));
      const c = /<bpmn:conditionExpression[^>]*>([\s\S]*?)<\/bpmn:conditionExpression>/.exec(body);
      if (c) condition = inline(decode(c[1]));
      docs = docBlocks(body);
    }
    return {
      id: a.id, sourceRef: a.sourceRef, targetRef: a.targetRef,
      label: a.name ? inline(decode(a.name)) : '', condition, docs,
    };
  });
  const xmlAnnotations = [...sem.matchAll(/<bpmn:text>([\s\S]*?)<\/bpmn:text>/g)].map((m) => decode(m[1]));
  const xmlAssoc = [...sem.matchAll(/<bpmn:association\b([^>]*?)\/>/g)].map((m) => attrs(m[1]));
  const xmlParticipants = [...sem.matchAll(/<bpmn:participant\b([^>]*?)(\/?)>/g)].map((m) => ({
    ...attrs(m[1]),
    docs: m[2] === '/' ? ''
      : docBlocks(sem.slice(m.index + m[0].length, sem.indexOf('</bpmn:participant>', m.index))),
  }));
  const xmlLanes = [...sem.matchAll(/<bpmn:lane\b([^>]*?)(\/?)>/g)].map((m) => {
    const a = attrs(m[1]);
    let refs = [];
    let docs = '';
    if (m[2] !== '/') {
      let body = sem.slice(m.index + m[0].length, sem.indexOf('</bpmn:lane>', m.index));
      // вложенные дорожки — самостоятельные владельцы documentation, их текст сюда не относится
      const kids = body.search(/<bpmn:childLaneSet\b/);
      if (kids !== -1) body = body.slice(0, kids);
      refs = [...body.matchAll(/<bpmn:flowNodeRef>([^<]*)<\/bpmn:flowNodeRef>/g)].map((x) => x[1].trim());
      docs = docBlocks(body);
    }
    return { id: a.id, name: a.name ? inline(decode(a.name)) : '', refs, proc: processOf(m.index), docs };
  });
  const xmlMsgFlows = [...sem.matchAll(/<bpmn:messageFlow\b([^>]*?)(\/?)>/g)].map((m) => ({
    id: attrs(m[1]).id, sourceRef: attrs(m[1]).sourceRef, targetRef: attrs(m[1]).targetRef,
    name: attrs(m[1]).name ? inline(decode(attrs(m[1]).name)) : '',
  }));
  // свойства процесса: целевой способ задать шапку, аннотация — запасной
  const procBody = (() => {
    const i = sem.indexOf('<bpmn:process');
    if (i === -1) return '';
    const close = sem.indexOf('</bpmn:process>', i);
    return sem.slice(i, close === -1 ? i + 4000 : close);
  })();
  const xmlVersionTag = /<zeebe:versionTag[^>]*\bvalue="([^"]*)"/.exec(procBody)?.[1] ?? '';
  const xmlZProps = Object.fromEntries([...procBody.matchAll(/<zeebe:property\b[^>]*\bname="([^"]*)"[^>]*\bvalue="([^"]*)"/g)]
    .map((m) => [m[1], decode(m[2])]));
  const procNameAttr = /<bpmn:process\b[^>]*\bname="([^"]*)"/.exec(sem)?.[1] ?? '';
  // свёрнутость живёт только в bpmndi — берём её оттуда отдельным срезом
  const di = cut === -1 ? '' : xml.slice(cut);
  const xmlCollapsed = new Set([...di.matchAll(/<bpmndi:BPMNShape\b([^>]*)>/g)]
    .map((m) => attrs(m[1]))
    .filter((a) => a.isExpanded === 'false')
    .map((a) => a.bpmnElement));
  // первая плоскость — основная диаграмма, остальные принадлежат подпроцессам (drill-down)
  const xmlPlanes = [...di.matchAll(/<bpmndi:BPMNPlane\b([^>]*)>/g)].map((m) => attrs(m[1]).bpmnElement);
  const xmlDrill = new Set(xmlPlanes.slice(1));

  // --- 0. иерархия: узел встречается ровно один раз, ключи из закрытого списка
  check(F.dupes.length === 0, `в иерархии нет дублей узлов (${F.dupes.slice(0, 3).join(', ') || '—'})`);
  for (const k of Object.keys(doc)) check(TOP_KEYS.has(k), `ключ верхнего уровня «${k}» известен`);
  for (const [, e] of F.nodes) {
    for (const k of Object.keys(e.j)) check(NODE_KEYS.has(k), `ключ узла «${k}» (${e.j.bpmn}) известен`);
    for (const f of e.j.flags ?? []) check(FLAG_NAMES.has(f), `флаг «${f}» (${e.j.bpmn}) известен`);
    for (const f of e.j.sides ?? []) check(['back', 'front'].includes(f), `сторона «${f}» (${e.j.bpmn}) известна`);
  }
  for (const p of F.pools) {
    for (const k of Object.keys(p)) check(OWNER_KEYS.has(k), `ключ участника «${k}» (${p.id}) известен`);
  }
  for (const l of F.lanes.concat(F.laneless)) {
    for (const k of Object.keys(l)) check(OWNER_KEYS.has(k), `ключ дорожки «${k}» (${l.id ?? 'без дорожки'}) известен`);
  }
  for (const [, e] of F.nodes) {
    for (const f of ['id', 'bpmn', 'type']) {
      check(!!e.j[f], `${e.j.bpmn}: обязательное поле ${f} присутствует`);
    }
  }

  // --- 1. состав узлов ------------------------------------------------------
  check(F.nodes.size === xmlNodes.length, `узлов: JSON ${F.nodes.size} = XML ${xmlNodes.length}`);
  const xmlById = new Map(xmlNodes.map((x) => [x.id, x]));
  for (const x of xmlNodes) {
    const e = F.nodes.get(x.id);
    if (!e) { fails.push(`нет узла ${x.id} (${x.kind}) в JSON`); continue; }
    const j = e.j;
    const [kind, trigger = ''] = j.type.split('/');
    check(kind === x.kind, `${x.id}.kind: JSON ${kind} = XML ${x.kind}`);
    check(trigger === x.trigger, `${x.id}.trigger: JSON ${trigger || '—'} = XML ${x.trigger || '—'}`);
    check(j.bpmn === x.id, `${x.id}: bpmn-ид совпадает с XML`);
    check((j.name ?? '') === x.name, `${x.id}.name: JSON ${JSON.stringify(j.name ?? '')} = XML ${JSON.stringify(x.name)}`);
    // родитель — структурная вложенность children
    check((e.parent ?? '') === x.parent, `${x.id}: родитель JSON ${e.parent || '—'} = XML ${x.parent || '—'}`);
    const flags = j.flags ?? [];
    if (x.kind === 'boundary') {
      check(F.id2bpmn.get(j.on) === x.attachedTo,
        `${x.id}.on: JSON ${F.id2bpmn.get(j.on) ?? '—'} = XML ${x.attachedTo}`);
      check(flags.includes('interrupting') === x.interrupting,
        `${x.id}.interrupting: флаг ${flags.includes('interrupting')} = XML ${x.interrupting}`);
    } else {
      check(!j.on, `${x.id}: поля on нет у элемента, который не boundary`);
    }
    if (x.loop === 'standard') check(flags.includes('loop'), `${x.id}: флаг loop передан`);
    if (x.loop === 'multiInstance') check(flags.includes('multiInstance'), `${x.id}: флаг multiInstance передан`);
    if (!x.loop) check(!flags.includes('loop') && !flags.includes('multiInstance'), `${x.id}: цикла нет — флагов цикла нет`);
    check(flags.includes('eventSub') === x.eventSub, `${x.id}: флаг eventSub ${x.eventSub} передан`);
    check(flags.includes('collapsed') === xmlCollapsed.has(x.id), `${x.id}: флаг collapsed ${xmlCollapsed.has(x.id)} передан`);
    check(flags.includes('drilldown') === xmlDrill.has(x.id), `${x.id}: флаг drilldown ${xmlDrill.has(x.id)} передан`);
  }
  for (const [b] of F.nodes) {
    if (!xmlById.has(b)) fails.push(`лишний узел ${b} в JSON`);
  }

  // --- 2. кратность потоков: слияние и ветвление делает только шлюз ---------
  const inCount = new Map();
  const outCount = new Map();
  for (const f of F.flows) {
    inCount.set(f.to, (inCount.get(f.to) ?? 0) + 1);
    outCount.set(f.from, (outCount.get(f.from) ?? 0) + 1);
  }
  for (const x of xmlNodes) {
    const e = F.nodes.get(x.id);
    if (!e) continue;
    const j = e.j;
    const nin = inCount.get(x.id) ?? 0;
    const nout = outCount.get(x.id) ?? 0;
    // from: один узел или массив; у шлюза массив законен, у прочего — провал
    const fromArr = Array.isArray(j.from) ? j.from : j.from ? [j.from] : [];
    check(fromArr.length === nin, `${x.id}.from: ${fromArr.length} вход(ов) = ${nin} потоков`);
    for (const f of fromArr) {
      check(F.id2bpmn.has(f), `${x.id}.from: ${f} — известный короткий id`);
      check(F.nodes.has(F.id2bpmn.get(f)), `${x.id}.from: ${f} (${F.id2bpmn.get(f)}) существует среди узлов`);
    }
    if (nin > 1) {
      check(GATEWAYS.has(x.kind), `${x.id} [${x.kind}] «${x.name}»: ${nin} входящих потока допустимы только у шлюза`);
    } else if (nin === 0) {
      note(NO_INFLOW.has(x.kind), `${x.id} [${x.kind}] «${x.name}»: нет входящего потока, хотя это не start и не boundary`);
    }
    if (nout > 1) {
      check(GATEWAYS.has(x.kind), `${x.id} [${x.kind}] «${x.name}»: ${nout} исходящих потока допустимы только у шлюза`);
    } else if (nout === 0) {
      note(NO_OUTFLOW.has(x.kind), `${x.id} [${x.kind}] «${x.name}»: нет исходящего потока, хотя это не end и не boundary`);
    }
  }

  // --- 3. потоки: сопоставление без привязки к порядку нумерации -----------
  check(F.flows.length === xmlFlows.length, `потоков: JSON ${F.flows.length} = XML ${xmlFlows.length}`);
  const pool = [...F.flows];
  for (const x of xmlFlows) {
    const at = pool.findIndex((f) => f.from === x.sourceRef && f.to === x.targetRef
      && f.label === x.label && f.condition === x.condition);
    check(at >= 0, `${x.id}: ${x.sourceRef}${x.label ? ` -«${x.label}»->` : ' ->'} ${x.targetRef} найден в JSON`);
    if (at >= 0) pool.splice(at, 1);
  }
  for (const f of pool) fails.push(`лишний поток ${f.from}->${f.to} в JSON`);
  // неоднозначная пара «откуда-куда» обязана нести id перехода, иначе её не различить
  const pairCount = new Map();
  for (const x of xmlFlows) {
    const k = `${x.sourceRef}>${x.targetRef}`;
    pairCount.set(k, (pairCount.get(k) ?? 0) + 1);
  }
  for (const x of xmlFlows) {
    const j = F.flows.find((f) => f.ref === x.id);
    if (pairCount.get(`${x.sourceRef}>${x.targetRef}`) > 1) {
      check(!!j, `${x.id}: пара узлов неоднозначна, поэтому id перехода присутствует в flows`);
    } else if (j) {
      check(j.from === x.sourceRef && j.to === x.targetRef, `${x.id}: id перехода указывает на тот же переход`);
    }
  }

  // --- 4. пулы, дорожки и потоки сообщений между пулами ---------------------
  const poolIds = new Map(xmlParticipants.map((p, i) => [p.id, `p${i + 1}`]));
  const poolByProc = new Map(xmlParticipants.filter((p) => p.processRef).map((p) => [p.processRef, poolIds.get(p.id)]));

  check(F.pools.length === xmlParticipants.length, `пулов: JSON ${F.pools.length} = XML ${xmlParticipants.length}`);
  xmlParticipants.forEach((p, i) => {
    const j = F.pools.find((x) => x.id === `p${i + 1}`);
    const wantName = p.name ? inline(decode(p.name)) : p.id;
    check(j?.name === wantName, `p${i + 1}.name: JSON ${JSON.stringify(j?.name)} = XML ${JSON.stringify(wantName)}`);
    check((j?.process ?? '') === (p.processRef ?? ''),
      `p${i + 1}.process: JSON ${JSON.stringify(j?.process ?? '')} = XML ${JSON.stringify(p.processRef ?? '')}`);
    check(j?.bpmn === bare(p.id), `p${i + 1}.bpmn: JSON ${JSON.stringify(j?.bpmn)} = XML ${JSON.stringify(bare(p.id))}`);
    check(!!j?.blackBox === !p.processRef, `p${i + 1}.blackBox: ${!!j?.blackBox} = ${!p.processRef}`);
  });

  // дорожек в JSON столько, сколько объявлено в XML, — пустая дорожка тоже факт
  check(F.lanes.length === xmlLanes.length, `дорожек: JSON ${F.lanes.length} = XML ${xmlLanes.length}`);
  xmlLanes.forEach((l, i) => {
    const lid = `l${i + 1}`;
    const j = F.lanes.find((x) => x.id === lid);
    check(j?.name === l.name, `${lid}.name: JSON ${JSON.stringify(j?.name)} = XML ${JSON.stringify(l.name)}`);
    check(j?.bpmn === bare(l.id), `${lid}.bpmn: JSON ${JSON.stringify(j?.bpmn)} = XML ${JSON.stringify(bare(l.id))}`);
    check(F.lanePool.get(lid) === (poolByProc.get(l.proc) ?? undefined),
      `${lid}: дорожка лежит в пуле ${F.lanePool.get(lid) ?? '—'}, а процесс ${l.proc} принадлежит ${poolByProc.get(l.proc) ?? '—'}`);
    check(Array.isArray(j?.nodes), `${lid}: узлы перечислены массивом, даже если дорожка пуста`);
  });
  // принадлежность узла дорожке: сверяется по flowNodeRef, дети подпроцесса
  // своей дорожки не имеют — они наследуют роль родителя через вложенность
  const laneOfNode = new Map();
  for (const x of xmlLanes) for (const ref of x.refs) laneOfNode.set(ref, x.id);
  let nRefs = 0;
  for (const x of xmlNodes) {
    const e = F.nodes.get(x.id);
    if (!e) continue;
    if (x.parent) continue;
    const want = laneOfNode.get(x.id);
    if (want) nRefs++;
    const gotLane = e.lane ? F.lanes.find((l) => l.id === e.lane) : null;
    check(bare(gotLane?.bpmn ?? '') === (want ? bare(want) : ''),
      `${x.id}: дорожка JSON ${gotLane?.name ?? '—'} = XML ${want ? xmlLanes.find((l) => l.id === want)?.name : '—'}`);
  }
  const inLanes = [...F.nodes.values()].filter((e) => e.lane && !e.parent).length;
  check(inLanes === nRefs, `в дорожках лежит ${inLanes} узлов верхнего уровня = ${nRefs} flowNodeRef`);
  // принадлежность пулу: узел верхнего уровня лежит в пуле своего процесса
  for (const x of xmlNodes) {
    const e = F.nodes.get(x.id);
    if (!e || x.parent) continue;
    const want = poolByProc.get(x.proc);
    if (!want) continue;
    check(e.pool === want, `${x.id} (${x.proc}) в пуле ${want}, в JSON — ${e.pool ?? '—'}`);
  }

  const docMsgs = doc.messages ?? [];
  check(docMsgs.length === xmlMsgFlows.length, `messageFlow: JSON ${docMsgs.length} = XML ${xmlMsgFlows.length}`);
  // конец messageFlow — узел или пул; приводим оба представления к bpmn-ид/p-ключу
  const xmlEnd = (ref) => poolIds.get(ref) ?? (xmlById.has(ref) ? ref : '');
  const jsonEnd = (v) => (F.pools.some((p) => p.id === v) ? v : F.id2bpmn.get(v) ?? v);
  const msgPool = [...docMsgs];
  for (const x of xmlMsgFlows) {
    const from = xmlEnd(x.sourceRef);
    const to = xmlEnd(x.targetRef);
    const at = msgPool.findIndex((m) => jsonEnd(m.from) === from && jsonEnd(m.to) === to
      && (m.name ?? '') === x.name);
    check(at >= 0, `${x.id}: ${x.sourceRef} -> ${x.targetRef} найден в messages`);
    if (at >= 0) msgPool.splice(at, 1);
  }
  for (const m of msgPool) fails.push(`лишнее сообщение ${m.id} (${m.from}->${m.to}) в JSON`);
  for (const m of docMsgs) {
    for (const e of [m.from, m.to]) {
      check(F.id2bpmn.has(e) || F.pools.some((p) => p.id === e), `messages.${m.id}: конец ${e} — узел или пул`);
    }
  }

  // --- 5. documentation: маркеры, проза, вызовы ----------------------------
  const MARK = /^@([a-z][a-z-]*)\b[ \t]*(.*)$/;
  // разбор тот же, что у экспортёра: строка с @ — маркер, прочее — проза
  const parseDocs = (docs) => {
    const prose = [];
    const marks = { chg: [], sides: [] };
    let calls = null;
    for (const line of docs.split('\n')) {
      const g = MARK.exec(line.trim());
      if (!g) { prose.push(line); continue; }
      const [, key, val] = g;
      if (key === 'tech') marks.tech = true;
      else if (key === 'front' || key === 'back') {
        if (!marks.sides.includes(key)) marks.sides.push(key);
      } else if (key === 'chg') {
        const role = val.trim();
        if (role && !marks.chg.includes(role)) marks.chg.push(role);
      } else if (key === 'db' || key === 'err' || key === 'db-read' || key === 'db-write') {
        marks[key] = val.split(/[\s,;]+/).filter(Boolean);
      } else if (key === 'endpoint' || key === 'kind' || key === 'script') marks[key] = val.trim();
      else if (key === 'calls') calls = val.trim();
      else prose.push(line);   // неизвестный маркер остаётся прозой: экспортёр предупреждает сам
    }
    return { docs: prose.join('\n').trim(), marks, calls };
  };
  // одна роль пишется строкой, две — массивом: приводим обе стороны к одному виду
  const oneOrMany = (a) => (a.length === 1 ? a[0] : a);
  // маркеры узла, пула и дорожки разложены по полям самого элемента
  const checkOwner = (label, j, docs) => {
    const w = parseDocs(docs);
    check((j.docs ?? '') === w.docs, `${label}.docs: JSON ${JSON.stringify((j.docs ?? '') || null)} = XML ${JSON.stringify(w.docs || null)}`);
    for (const [mk, field] of Object.entries(MARK_FIELD)) {
      let want = w.marks[mk];
      if (mk === 'chg') want = want.length ? oneOrMany(want) : null;
      const got = j[field];
      check(JSON.stringify(got ?? null) === JSON.stringify(want ?? null),
        `${label}.${field}: JSON ${JSON.stringify(got ?? null)} = XML ${JSON.stringify(want ?? null)}`);
    }
    const sideCmp = (x) => JSON.stringify([...(x ?? [])].sort());
    check(sideCmp(j.sides) === sideCmp(w.marks.sides),
      `${label}.sides: JSON ${sideCmp(j.sides)} = XML ${sideCmp(w.marks.sides)}`);
    check((j.flags ?? []).includes('tech') === !!w.marks.tech,
      `${label}: флаг tech ${!!w.marks.tech} передан`);
    return w;
  };

  for (const x of xmlNodes) {
    const e = F.nodes.get(x.id);
    if (!e) continue;
    const w = checkOwner(x.id, e.j, x.docs);
    const wantCalls = w.calls === null ? x.calls : w.calls;
    check((e.j.calls ?? '') === wantCalls,
      `${x.id}.calls: JSON ${JSON.stringify((e.j.calls ?? '') || null)} = XML ${JSON.stringify(wantCalls || null)}`);
  }
  // переходы: маркеры и проза живут в flowMarks/flowDocs под полным bpmn-ид
  const flowMarks = doc.flowMarks ?? {};
  const flowDocs = doc.flowDocs ?? {};
  for (const x of xmlFlows) {
    const w = parseDocs(x.docs);
    const wantMarks = {};
    for (const [k, v] of Object.entries(w.marks)) {
      if (k === 'sides') { if (v.length) wantMarks.sides = v; continue; }
      if (Array.isArray(v) ? v.length : v) {
        wantMarks[MARK_FIELD[k] ?? k] = k === 'chg' ? oneOrMany(v) : v;
      }
    }
    if (w.calls) wantMarks.calls = w.calls;
    const gotMarks = flowMarks[x.id] ?? {};
    check(JSON.stringify(Object.keys(gotMarks).sort().map((k) => [k, gotMarks[k]]))
      === JSON.stringify(Object.keys(wantMarks).sort().map((k) => [k, wantMarks[k]])),
    `${x.id}.flowMarks: JSON ${JSON.stringify(gotMarks)} = XML ${JSON.stringify(wantMarks)}`);
    check((flowDocs[x.id] ?? '') === w.docs,
      `${x.id}.flowDocs: JSON ${JSON.stringify((flowDocs[x.id] ?? '') || null)} = XML ${JSON.stringify(w.docs || null)}`);
  }
  for (const k of Object.keys(flowMarks)) check(xmlFlows.some((x) => x.id === k), `flowMarks.${k}: такой переход есть в XML`);
  for (const k of Object.keys(flowDocs)) check(xmlFlows.some((x) => x.id === k), `flowDocs.${k}: такой переход есть в XML`);

  xmlParticipants.forEach((p, i) => {
    const j = F.pools.find((x) => x.id === `p${i + 1}`);
    if (j) checkOwner(p.id, j, p.docs);
  });
  xmlLanes.forEach((l, i) => {
    const j = F.lanes.find((x) => x.id === `l${i + 1}`);
    if (j) checkOwner(l.id, j, l.docs);
  });

  // --- 6. шапка процесса: свойства модели главнее аннотации ----------------
  const header = xmlAnnotations.find((t) => /^ПРОЦЕСС:/m.test(t));
  const field = (re) => header?.match(re)?.[1]?.trim() ?? '';
  const vt = /^\s*(\S+)\s+от\s+(.+?)\s*$/.exec(xmlVersionTag);
  const procName = inline(decode(procNameAttr));
  const wantTitle = xmlZProps.title || field(/^ПРОЦЕСС:\s*(.+)$/m) || procName;
  const wantRev = vt?.[1] || field(/^РЕДАКЦИЯ:\s*(\S+)/m);
  check((doc.meta?.title ?? '') === wantTitle, `meta.title: JSON ${JSON.stringify(doc.meta?.title)} = XML ${JSON.stringify(wantTitle)}`);
  check((doc.meta?.author ?? '') === (xmlZProps.author || field(/^АВТОР:\s*(.+)$/m)), `meta.author совпадает с источником`);
  check((doc.meta?.revision ?? '') === wantRev, `meta.revision: JSON ${JSON.stringify(doc.meta?.revision)} = XML ${JSON.stringify(wantRev)}`);
  check((doc.meta?.date ?? '') === (vt?.[2] || field(/^РЕДАКЦИЯ:\s*\S+\s*от\s*(.+)$/m)), `meta.date совпадает с источником`);
  check(doc.meta?.processId === procRanges[0]?.[2], `meta.processId: JSON ${doc.meta?.processId} = XML ${procRanges[0]?.[2]}`);
  check((doc.meta?.processName ?? '') === (procName && procName !== wantTitle ? procName : ''),
    `meta.processName пишется, только когда имя процесса не совпало с заголовком`);

  // --- 7. аннотации: каждая учтена -----------------------------------------
  const LEGEND = /^ОБОЗНАЧЕНИЕ\s*\n"?(.+?)"?\s*\n\(([\s\S]*?)\)\s*$/;
  const glossText = Object.values({ ...doc.glossary?.kinds, ...doc.glossary?.triggers }).join('\n');
  // заметки живут на узлах, пулах, дорожках и в looseNotes — собираем все
  const notesAll = [
    ...[...F.nodes.values()].map((e) => e.j.notes ?? ''),
    ...F.pools.map((p) => p.notes ?? ''),
    ...F.lanes.concat(F.laneless).map((l) => l.notes ?? ''),
    ...(doc.looseNotes ?? []),
  ].join('\n');
  let nHeader = 0, nLegend = 0, nNote = 0;
  for (const t of xmlAnnotations) {
    if (/^ПРОЦЕСС:/m.test(t)) {
      nHeader++;
      check(!!doc.meta?.title, `шапка разобрана: ${doc.meta?.title} / ред. ${doc.meta?.revision} от ${doc.meta?.date}`);
      continue;
    }
    const m = LEGEND.exec(t.trim());
    if (m) {
      nLegend++;
      check(glossText.includes(m[1]) || m[1] in (doc.glossary?.notation ?? {}), `легенда «${m[1]}» раскрыта в glossary/notation`);
      continue;
    }
    nNote++;
    check(notesAll.includes(inline(t)), `заметка «${inline(t).slice(0, 40)}…» передана в notes`);
  }
  check(nHeader + nLegend + nNote === xmlAnnotations.length,
    `аннотаций ${xmlAnnotations.length} = шапка ${nHeader} + легенда ${nLegend} + заметки ${nNote}`);

  // заметка должна висеть на том узле, на который указывает association
  for (const a of xmlAssoc) {
    const block = new RegExp(`<bpmn:textAnnotation id="${a.targetRef}">\\s*<bpmn:text>([\\s\\S]*?)</bpmn:text>`).exec(sem);
    if (!block) continue;
    const t = decode(block[1]);
    if (LEGEND.test(t.trim()) || /^ПРОЦЕСС:/m.test(t)) continue;
    const e = F.nodes.get(a.sourceRef);
    check(!!e && (e.j.notes ?? '').includes(inline(t)),
      `заметка «${inline(t).slice(0, 30)}…» привязана к ${a.sourceRef} (${e?.j.id ?? '—'})`);
  }

  // --- 8. целостность ссылок ------------------------------------------------
  for (const f of F.flows) {
    check(F.nodes.has(f.from) && F.nodes.has(f.to), `поток ${f.from}->${f.to}: оба конца существуют`);
  }
  for (const [b, e] of F.nodes) {
    if (e.j.on) check(F.nodes.has(F.id2bpmn.get(e.j.on)), `${b}.on -> ${e.j.on} существует`);
    if (e.parent) check(F.nodes.has(e.parent), `${b}: родитель ${e.parent} существует`);
    for (const d of e.j.produces ?? []) check(d in (doc.data ?? {}), `${b}.produces -> ${d} есть в data`);
    for (const d of e.j.consumes ?? []) check(d in (doc.data ?? {}), `${b}.consumes -> ${d} есть в data`);
    if (e.j.calls) check(typeof e.j.calls === 'string' && e.j.calls.length > 0, `${b}.calls непустой`);
  }
  // короткие id уникальны и покрывают все узлы
  check(F.id2bpmn.size === F.nodes.size, `коротких id ${F.id2bpmn.size} = узлов ${F.nodes.size}`);

  // --- 9. никакой вёрстки ---------------------------------------------------
  const raw = JSON.stringify(doc);
  // «zeebe:» с двоеточием: свободный текст в docs может законно упоминать zeebe без namespace
  for (const bad of ['Bounds', 'waypoint', 'BPMNShape', 'BPMNEdge', 'bioc:', 'border-color', 'isMarkerVisible', 'extensionElements', 'zeebe:']) {
    check(!raw.includes(bad), `в JSON нет «${bad}»`);
  }
  check(!/#[0-9a-fA-F]{6}\b/.test(raw), 'в JSON нет HEX-цветов');
  check(!/"(x|y|width|height)":/.test(raw), 'в JSON нет координат');
  check(!raw.includes('<bpmndi'), 'в JSON нет bpmndi');
  for (const [b, e] of F.nodes) check(!/\n/.test(e.j.name ?? ''), `${b}: переносы строк в подписи схлопнуты`);

  // --- 10. глоссарий описывает только встреченное, но всё встреченное -------
  const usedKinds = new Set(xmlNodes.map((x) => x.kind));
  for (const k of Object.keys(doc.glossary?.kinds ?? {})) {
    check(usedKinds.has(k), `glossary.kinds.${k}: такой вид есть в модели`);
  }
  const usedTriggers = new Set(xmlNodes.flatMap((x) => x.trigger.split('+')).filter(Boolean));
  for (const k of Object.keys(doc.glossary?.triggers ?? {})) {
    check(usedTriggers.has(k), `glossary.triggers.${k}: такой триггер есть в модели`);
  }
  for (const k of usedKinds) check(k in (doc.glossary?.kinds ?? {}), `вид ${k} раскрыт в glossary.kinds`);
  for (const k of usedTriggers) check(k in (doc.glossary?.triggers ?? {}), `триггер ${k} раскрыт в glossary.triggers`);

  // --- 11. обратимость: по JSON видно столько же элементов, сколько в XML ---
  check(F.nodes.size + F.flows.length === xmlNodes.length + xmlFlows.length,
    `итого элементов: ${F.nodes.size + F.flows.length} = ${xmlNodes.length + xmlFlows.length}`);

  process.stdout.write(`проверок пройдено: ${ok.length}\n`);
  const seenSoft = new Set();
  for (const f of soft) {
    if (seenSoft.has(f)) continue;
    seenSoft.add(f);
    process.stderr.write(`⚠ ${f}\n`);
  }
  if (fails.length) {
    const seen = new Set();
    for (const f of fails) {
      if (seen.has(f)) continue;
      seen.add(f);
      process.stderr.write(`✘ ${f}\n`);
    }
    process.stdout.write(`ПРОВАЛЕНО: ${fails.length}\n`);
    process.exitCode = 1;
    return;
  }
  const extra = [
    xmlParticipants.length > 1 ? `${xmlParticipants.length} пулов` : '',
    xmlLanes.length ? `${xmlLanes.length} дорожек` : '',
    xmlMsgFlows.length ? `${xmlMsgFlows.length} сообщений` : '',
  ].filter(Boolean).join(', ');
  process.stdout.write(`✔ потерь нет: ${xmlNodes.length} узлов, ${xmlFlows.length} потоков, ${xmlAnnotations.length} аннотаций${extra ? `, ${extra}` : ''}\n`);
}

await main(process.argv.slice(2));
