#!/usr/bin/env node
// Сверяет export-bpmn.mjs с сырым XML отдельным разбором: полнота, связи,
// отсутствие координат/стилей, однозначность состава полей.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const USAGE = `
check-bpmn-export — сверка .bpmn и результата export-bpmn.mjs.

Использование:
  node scripts/check-bpmn-export.mjs <input.bpmn> <output.json>

Типовая команда:
  npm --prefix ./src/sur-schemes run check:bpmn -- bpmn/sur-bpmn-org.bpmn out/sur-bpmn-org.json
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

const fails = [];
const ok = [];
const check = (cond, msg) => (cond ? ok : fails).push(msg);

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

async function main(argv) {
  const wantHelp = argv.includes('--help') || argv.includes('-h');
  if (wantHelp || argv.length !== 2) {
    process.stdout.write(USAGE);
    process.exitCode = wantHelp ? 0 : 1;
    return;
  }
  const xml = await readFile(resolve(argv[0]), 'utf8');
  const doc = JSON.parse(await readFile(resolve(argv[1]), 'utf8'));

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
  // свёрнутость живёт только в bpmndi — берём её оттуда отдельным срезом
  const di = cut === -1 ? '' : xml.slice(cut);
  const xmlCollapsed = new Set([...di.matchAll(/<bpmndi:BPMNShape\b([^>]*)>/g)]
    .map((m) => attrs(m[1]))
    .filter((a) => a.isExpanded === 'false')
    .map((a) => a.bpmnElement));
  // первая плоскость — основная диаграмма, остальные принадлежат подпроцессам (drill-down)
  const xmlPlanes = [...di.matchAll(/<bpmndi:BPMNPlane\b([^>]*)>/g)].map((m) => attrs(m[1]).bpmnElement);
  const xmlDrill = new Set(xmlPlanes.slice(1));

  // --- 1. состав узлов ------------------------------------------------------
  const byId = new Map(doc.nodes.map((n) => [n.bpmn, n]));
  check(byId.size === doc.nodes.length, `bpmn-ид уникальны (${doc.nodes.length} узлов)`);
  check(doc.nodes.length === xmlNodes.length, `узлов: JSON ${doc.nodes.length} = XML ${xmlNodes.length}`);
  for (const x of xmlNodes) {
    const j = byId.get(x.id);
    if (!j) { fails.push(`нет узла ${x.id} (${x.kind}) в JSON`); continue; }
    for (const f of ['kind', 'name', 'trigger']) {
      const jv = f === 'trigger' ? (doc.events?.[j.id] ?? '') : j[f];
      check(jv === x[f], `${x.id}.${f}: JSON ${JSON.stringify(jv)} = XML ${JSON.stringify(x[f])}`);
    }
    if (x.kind === 'boundary') {
      const b = doc.boundary?.[j.id];
      check(!!b, `${x.id}: boundary-блок присутствует`);
      check(b?.on === byId.get(x.attachedTo)?.id, `${x.id}.attachedTo ${x.attachedTo} -> ${b?.on}`);
      check(b?.interrupting === x.interrupting, `${x.id}.interrupting: ${b?.interrupting} = ${x.interrupting}`);
    }
    if (x.loop) check((doc.loops ?? []).includes(j.id), `${x.id} (${x.loop}) есть в loops`);
    if (x.parent) check(doc.subprocessOf?.[j.id] === byId.get(x.parent)?.id, `${x.id} вложен в ${x.parent}`);
  }
  for (const j of doc.nodes) {
    if (!xmlNodes.some((x) => x.id === j.bpmn)) fails.push(`лишний узел ${j.id}/${j.bpmn} в JSON`);
  }

  // --- 2. потоки: сопоставление без привязки к порядку нумерации -----------
  check(doc.flows.length === xmlFlows.length, `потоков: JSON ${doc.flows.length} = XML ${xmlFlows.length}`);
  // bpmn-ид перехода нужен, чтобы документацию потока сверять с его собственным ключом f*
  const flowById = new Map(doc.flows.map((f) => [f.bpmn, f]));
  const pool = [...doc.flows];
  for (const x of xmlFlows) {
    const from = byId.get(x.sourceRef)?.id;
    const to = byId.get(x.targetRef)?.id;
    const at = pool.findIndex((f) => f.from === from && f.to === to
      && (f.label ?? '') === x.label && (f.condition ?? '') === x.condition);
    check(at >= 0, `${x.id}: ${x.sourceRef}${x.label ? ` -«${x.label}»->` : ' ->'} ${x.targetRef} найден в JSON`);
    if (at >= 0) pool.splice(at, 1);
    const j = flowById.get(x.id);
    check(j?.from === from && j?.to === to,
      `${x.id}: bpmn-ид указывает на тот же переход (${j?.from ?? '—'}->${j?.to ?? '—'})`);
  }
  for (const f of pool) fails.push(`лишний поток ${f.id} (${f.from}->${f.to}) в JSON`);

  // --- 3. пулы, дорожки и потоки сообщений между пулами ---------------------
  const ids = new Set(doc.nodes.map((n) => n.id));
  const poolIds = new Map(xmlParticipants.map((p, i) => [p.id, `p${i + 1}`]));
  const poolByProc = new Map(xmlParticipants.filter((p) => p.processRef).map((p) => [p.processRef, poolIds.get(p.id)]));
  const docPools = doc.pools ?? {};
  const docPoolOf = doc.poolOf ?? {};

  check(Object.keys(docPools).length === xmlParticipants.length,
    `пулов: JSON ${Object.keys(docPools).length} = XML ${xmlParticipants.length}`);
  xmlParticipants.forEach((p, i) => {
    const j = docPools[`p${i + 1}`];
    const wantName = p.name ? inline(decode(p.name)) : p.id;
    check(j?.name === wantName, `p${i + 1}.name: JSON ${JSON.stringify(j?.name)} = XML ${JSON.stringify(wantName)}`);
    check(j?.process === (p.processRef ?? ''),
      `p${i + 1}.process: JSON ${JSON.stringify(j?.process)} = XML ${JSON.stringify(p.processRef ?? '')}`);
    check(j?.bpmn === p.id, `p${i + 1}.bpmn: JSON ${JSON.stringify(j?.bpmn)} = XML ${JSON.stringify(p.id)}`);
  });

  if (xmlParticipants.length > 1) {
    check(!!doc.poolOf, 'poolOf присутствует при нескольких пулах');
    for (const x of xmlNodes) {
      const want = poolByProc.get(x.proc);
      if (!want) continue;
      const j = byId.get(x.id)?.id;
      check(docPoolOf[j] === want, `${x.id} (${x.proc}) в пуле ${want}, poolOf=${docPoolOf[j] ?? '—'}`);
    }
    for (const [k, v] of Object.entries(docPoolOf)) {
      check(ids.has(k), `poolOf.${k} существует`);
      check(v in docPools, `poolOf.${k} -> ${v} есть в pools`);
    }
  } else {
    check(!doc.poolOf, 'poolOf отсутствует при одном пуле');
  }

  const docLanes = doc.lanes ?? {};
  const docLaneOf = doc.laneOf ?? {};
  check(Object.keys(docLanes).length === xmlLanes.length,
    `дорожек: JSON ${Object.keys(docLanes).length} = XML ${xmlLanes.length}`);
  xmlLanes.forEach((l, i) => {
    const lid = `l${i + 1}`;
    const j = docLanes[lid];
    check(j?.name === l.name, `${lid}.name: JSON ${JSON.stringify(j?.name)} = XML ${JSON.stringify(l.name)}`);
    check(j?.pool === (poolByProc.get(l.proc) ?? ''),
      `${lid}.pool: JSON ${JSON.stringify(j?.pool)} = XML ${JSON.stringify(poolByProc.get(l.proc) ?? '')}`);
    check(j?.bpmn === l.id, `${lid}.bpmn: JSON ${JSON.stringify(j?.bpmn)} = XML ${JSON.stringify(l.id)}`);
    for (const ref of l.refs) {
      const n = byId.get(ref)?.id;
      check(!!n, `${lid}: flowNodeRef ${ref} есть среди узлов`);
      check(docLaneOf[n] === lid, `${ref} закреплён за «${l.name}» (${lid}), laneOf=${docLaneOf[n] ?? '—'}`);
    }
  });
  const nRefs = xmlLanes.reduce((s, l) => s + l.refs.length, 0);
  check(Object.keys(docLaneOf).length === nRefs, `laneOf: JSON ${Object.keys(docLaneOf).length} = XML ${nRefs} flowNodeRef`);
  for (const [k, v] of Object.entries(docLaneOf)) {
    check(ids.has(k), `laneOf.${k} существует`);
    check(v in docLanes, `laneOf.${k} -> ${v} есть в lanes`);
  }

  const docMsgs = doc.messages ?? [];
  check(docMsgs.length === xmlMsgFlows.length,
    `messageFlow: JSON ${docMsgs.length} = XML ${xmlMsgFlows.length}`);
  // конец потока — узел (n*) или пул (p*); неразрешимая ссылка даёт пустую строку и провал
  const wantEnd = (ref) => poolIds.get(ref) ?? byId.get(ref)?.id ?? '';
  const msgPool = [...docMsgs];
  for (const x of xmlMsgFlows) {
    const from = wantEnd(x.sourceRef);
    const to = wantEnd(x.targetRef);
    const at = msgPool.findIndex((m) => m.from === from && m.to === to && (m.name ?? '') === x.name);
    check(at >= 0, `${x.id}: ${x.sourceRef} -> ${x.targetRef} как ${from || '—'}->${to || '—'} найден в messages`);
    if (at >= 0) msgPool.splice(at, 1);
  }
  for (const m of msgPool) fails.push(`лишнее сообщение ${m.id} (${m.from}->${m.to}) в JSON`);
  for (const m of docMsgs) {
    for (const e of [m.from, m.to]) {
      check(ids.has(e) || e in docPools, `messages.${m.id}: конец ${e} — узел или пул`);
    }
  }

  // --- 4. documentation: маркеры, проза, вызовы, event-подпроцессы, свёрнутость
  const MARK = /^@([a-z][a-z-]*)\b[ \t]*(.*)$/;
  const canon = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));
  // разбор тот же, что у экспортёра: строка с @ — маркер, прочее — проза
  const parseDocs = (docs) => {
    const prose = [];
    const marks = {};
    let calls = null;
    for (const line of docs.split('\n')) {
      const g = MARK.exec(line.trim());
      if (!g) { prose.push(line); continue; }
      const [, key, val] = g;
      if (key === 'tech') marks.tech = true;
      else if (key === 'front' || key === 'back') marks.side = key;
      else if (key === 'db' || key === 'err' || key === 'db-read' || key === 'db-write') {
        marks[key] = val.split(/[\s,;]+/).filter(Boolean);
      } else if (key === 'chg' || key === 'endpoint' || key === 'kind' || key === 'script') marks[key] = val.trim();
      else if (key === 'calls') calls = val.trim();
      else prose.push(line);   // неизвестный маркер остаётся прозой: экспортёр предупреждает сам
    }
    return { tech: prose.join('\n').trim(), marks, calls };
  };
  // documentation несут узлы, переходы, пулы и дорожки — сверяется каждый владелец,
  // иначе маркер на переходе теряется молча и не виден ни в раскраске, ни в отчётах
  const checkDoc = (label, key, docs) => {
    const w = parseDocs(docs);
    const gotTech = (doc.tech ?? {})[key] ?? '';
    check(gotTech === w.tech,
      `${label}.tech: JSON ${JSON.stringify(gotTech || null)} = XML ${JSON.stringify(w.tech || null)}`);
    const gotMarks = (doc.marks ?? {})[key] ?? {};
    check(canon(gotMarks) === canon(w.marks) && (key in (doc.marks ?? {})) === (canon(w.marks) !== '[]'),
      `${label}.marks: JSON ${canon(gotMarks)} = XML ${canon(w.marks)}`);
    return w;
  };

  for (const x of xmlNodes) {
    const j = byId.get(x.id);
    if (!j) continue;
    const w = checkDoc(x.id, j.id, x.docs);
    const wantCalls = w.calls === null ? x.calls : w.calls;
    const gotCalls = (doc.calls ?? {})[j.id] ?? '';
    check(gotCalls === wantCalls,
      `${x.id}.calls: JSON ${JSON.stringify(gotCalls || null)} = XML ${JSON.stringify(wantCalls || null)}`);
    check((doc.eventSub ?? []).includes(j.id) === x.eventSub, `${x.id}: eventSub ${x.eventSub} передан`);
    check((doc.collapsed ?? []).includes(j.id) === xmlCollapsed.has(x.id),
      `${x.id}: collapsed ${xmlCollapsed.has(x.id)} передан`);
    check((doc.drilldown ?? []).includes(j.id) === xmlDrill.has(x.id),
      `${x.id}: drilldown ${xmlDrill.has(x.id)} передан`);
  }
  for (const x of xmlFlows) {
    const j = flowById.get(x.id);
    if (j) checkDoc(x.id, j.id, x.docs);
  }
  xmlParticipants.forEach((p, i) => {
    if (docPools[`p${i + 1}`]) checkDoc(p.id, `p${i + 1}`, p.docs);
  });
  xmlLanes.forEach((l, i) => {
    if (docLanes[`l${i + 1}`]) checkDoc(l.id, `l${i + 1}`, l.docs);
  });
  const nCollapsed = xmlNodes.filter((x) => xmlCollapsed.has(x.id)).length;
  check((doc.collapsed ?? []).length === nCollapsed,
    `свёрнутых: JSON ${(doc.collapsed ?? []).length} = XML ${nCollapsed}`);
  const nDrill = xmlNodes.filter((x) => xmlDrill.has(x.id)).length;
  check((doc.drilldown ?? []).length === nDrill,
    `подпроцессов со своей диаграммой: JSON ${(doc.drilldown ?? []).length} = XML ${nDrill}`);

  // --- 5. аннотации: каждая учтена -----------------------------------------
  const LEGEND = /^ОБОЗНАЧЕНИЕ\s*\n"?(.+?)"?\s*\n\(([\s\S]*?)\)\s*$/;
  const glossText = Object.values({ ...doc.glossary?.kinds, ...doc.glossary?.triggers }).join('\n');
  const notesText = Object.values(doc.notes ?? {}).join('\n');
  let nHeader = 0, nLegend = 0, nNote = 0;
  for (const t of xmlAnnotations) {
    if (/^ПРОЦЕСС:/m.test(t)) {
      nHeader++;
      check(!!doc.meta.title && !!doc.meta.author && !!doc.meta.revision && !!doc.meta.date,
        `шапка разобрана: ${doc.meta.title} / ${doc.meta.author} / ред. ${doc.meta.revision} от ${doc.meta.date}`);
      continue;
    }
    const m = LEGEND.exec(t.trim());
    if (m) {
      nLegend++;
      check(glossText.includes(m[1]) || m[1] in (doc.notation ?? {}), `легенда «${m[1]}» раскрыта в glossary/notation`);
      continue;
    }
    nNote++;
    check(notesText.includes(inline(t)), `заметка «${inline(t).slice(0, 40)}…» передана в notes`);
  }
  check(nHeader + nLegend + nNote === xmlAnnotations.length,
    `аннотаций ${xmlAnnotations.length} = шапка ${nHeader} + легенда ${nLegend} + заметки ${nNote}`);

  // заметка должна висеть на том узле, на который указывает association
  for (const a of xmlAssoc) {
    const block = new RegExp(`<bpmn:textAnnotation id="${a.targetRef}">\\s*<bpmn:text>([\\s\\S]*?)</bpmn:text>`).exec(sem);
    if (!block) continue;
    const t = decode(block[1]);
    if (LEGEND.test(t.trim()) || /^ПРОЦЕСС:/m.test(t)) continue;
    const node = byId.get(a.sourceRef);
    check(!!node && (doc.notes?.[node.id] ?? '').includes(inline(t)),
      `заметка «${inline(t).slice(0, 30)}…» привязана к ${a.sourceRef} (${node?.id ?? '—'})`);
  }

  // --- 6. целостность ссылок ------------------------------------------------
  for (const f of doc.flows) {
    check(ids.has(f.from) && ids.has(f.to), `${f.id}: from/to (${f.from}->${f.to}) существуют`);
  }
  for (const k of Object.keys(doc.events ?? {})) check(ids.has(k), `events.${k} существует`);
  for (const [k, v] of Object.entries(doc.boundary ?? {})) {
    check(ids.has(k) && ids.has(v.on), `boundary.${k} -> ${v.on} существует`);
  }
  for (const [k, v] of Object.entries(doc.subprocessOf ?? {})) check(ids.has(k) && ids.has(v), `subprocessOf.${k} -> ${v} существует`);
  for (const id of doc.loops ?? []) check(ids.has(id), `loops: ${id} существует`);
  for (const k of Object.keys(doc.notes ?? {})) check(ids.has(k), `notes.${k} существует`);
  for (const [k, v] of Object.entries(doc.dataProduced ?? {})) {
    check(ids.has(k), `dataProduced.${k} существует`);
    for (const d of v) check(d in (doc.data ?? {}), `dataProduced.${k} -> ${d} есть в data`);
  }
  // ключи tech/marks/calls — это узлы n*, переходы f*, пулы p* и дорожки l*
  const allIds = new Set([...ids, ...doc.flows.map((f) => f.id),
    ...Object.keys(docPools), ...Object.keys(docLanes)]);
  for (const block of ['tech', 'marks', 'calls']) {
    for (const k of Object.keys(doc[block] ?? {})) check(allIds.has(k), `${block}.${k} существует`);
  }
  for (const block of ['eventSub', 'collapsed', 'drilldown']) {
    for (const id of doc[block] ?? []) check(ids.has(id), `${block}: ${id} существует`);
  }

  // --- 7. никакой вёрстки ---------------------------------------------------
  const raw = JSON.stringify(doc);
  // «zeebe:» с двоеточием: свободный текст в tech может законно упоминать zeebe без namespace
  for (const bad of ['Bounds', 'waypoint', 'BPMNShape', 'BPMNEdge', 'bioc:', 'border-color', 'isMarkerVisible', 'extensionElements', 'zeebe:']) {
    check(!raw.includes(bad), `в JSON нет «${bad}»`);
  }
  check(!/#[0-9a-fA-F]{6}\b/.test(raw), 'в JSON нет HEX-цветов');
  check(!/"(x|y|width|height)":/.test(raw), 'в JSON нет координат');
  check(!raw.includes('<bpmndi'), 'в JSON нет bpmndi');
  check(!doc.nodes.some((n) => /\n/.test(n.name)), 'переносы строк в подписях узлов схлопнуты');

  // --- 8. однозначность состава полей (признак табличной формы) -------------
  const keysets = (arr) => new Set(arr.map((o) => Object.keys(o).sort().join(',')));
  // пустой массив однороден: каркас процесса без узлов и переходов — законный вход
  const uniform = (arr) => keysets(arr).size <= 1;
  check(uniform(doc.nodes), `nodes: один состав полей у всех (${[...keysets(doc.nodes)]})`);
  check(uniform(doc.flows), `flows: один состав полей у всех (${[...keysets(doc.flows)]})`);
  if (doc.messages) {
    check(uniform(doc.messages), `messages: один состав полей у всех (${[...keysets(doc.messages)]})`);
  }

  // --- 9. обратимость: по JSON видно столько же элементов, сколько в XML ----
  check(doc.nodes.length + doc.flows.length === xmlNodes.length + xmlFlows.length,
    `итого элементов: ${doc.nodes.length + doc.flows.length} = ${xmlNodes.length + xmlFlows.length}`);

  process.stdout.write(`проверок пройдено: ${ok.length}\n`);
  if (fails.length) {
    for (const f of fails) process.stderr.write(`✘ ${f}\n`);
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
