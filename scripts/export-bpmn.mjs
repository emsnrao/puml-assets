#!/usr/bin/env node
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { BpmnModdle } from 'bpmn-moddle';

const USAGE = `
bpmn-to-json — семантический граф бизнес-процесса из .bpmn в компактный JSON.

Отбрасывает bpmndi (координаты, waypoint, цвета), дубли incoming/outgoing и
zeebe-расширения; оставляет узлы, потоки, события, вложенность, пулы с дорожками,
потоки сообщений между пулами и авторские заметки.

Технические детали пишутся в bpmn:documentation элемента (вкладка «Documentation»
в панели свойств, на диаграмме не видны) и разбираются построчно: строка, начинающаяся
с @, — маркер, остальные строки попадают в блок tech как есть. Documentation несут узел,
переход, пул и дорожка — ключи в tech и marks различают владельцев префиксом n*/f*/p*/l*.

Маркеры:
  @tech                  элемент технический — в бизнес-виде приглушается
  @front | @back         на чьей стороне реализация
  @chg <роль>            маркер изменения; роли из chg: темы pdf-theme-rtk.yml
                         (new, edit, edit-back, edit-front, critical, delete, ask)
  @endpoint <МЕТОД путь> операция из src/sur-schemes/openapi/sur-<модуль>.yaml; это ключ
                         связи с YAML: подробности x-front-db живут там, а не здесь
  @kind <метка>          вид операции из x-kind спецификации (INSERT | UPDATE, PROCEDURE…)
  @script <файл>         внешний скрипт операции (x-script спецификации)
  @db <таблицы>          таблицы без разделения на чтение и запись
  @db-read <таблицы>     читаемые таблицы (x-db-read); обёртка вида mark(таблица)
                         сохраняется как есть, чтобы не терять пометку редакции
  @db-write <таблицы>    изменяемые таблицы (x-db-write)
  @err <коды>            коды ошибок через пробел или запятую
  @calls <id процесса>   ссылка на процесс, в том числе из другого файла .bpmn;
                         цель сверяется со всеми *.bpmn рядом, о промахе — предупреждение

Использование:
  node scripts/export-bpmn.mjs <input.bpmn> [output.json]

Типовая команда:
  npm --prefix ./src/sur-schemes run export:bpmn -- bpmn/sur-bpmn-org.bpmn

Без output.json результат пишется в out/<имя входа>.json.
`;

const KIND = {
  'bpmn:ServiceTask': 'service',
  'bpmn:UserTask': 'user',
  'bpmn:BusinessRuleTask': 'rule',
  'bpmn:ScriptTask': 'script',
  'bpmn:SendTask': 'send',
  'bpmn:ReceiveTask': 'receive',
  'bpmn:ManualTask': 'manual',
  'bpmn:CallActivity': 'call',
  'bpmn:Task': 'task',
  'bpmn:SubProcess': 'subprocess',
  'bpmn:Transaction': 'subprocess',
  'bpmn:AdHocSubProcess': 'subprocess',
  'bpmn:ExclusiveGateway': 'xor',
  'bpmn:InclusiveGateway': 'or',
  'bpmn:ParallelGateway': 'and',
  'bpmn:ComplexGateway': 'complexGw',
  'bpmn:EventBasedGateway': 'eventGw',
  'bpmn:StartEvent': 'start',
  'bpmn:EndEvent': 'end',
  'bpmn:IntermediateCatchEvent': 'catch',
  'bpmn:IntermediateThrowEvent': 'throw',
  'bpmn:BoundaryEvent': 'boundary',
};

const TRIGGER = {
  'bpmn:MessageEventDefinition': 'message',
  'bpmn:EscalationEventDefinition': 'escalation',
  'bpmn:ErrorEventDefinition': 'error',
  'bpmn:TimerEventDefinition': 'timer',
  'bpmn:SignalEventDefinition': 'signal',
  'bpmn:CompensateEventDefinition': 'compensate',
  'bpmn:ConditionalEventDefinition': 'condition',
  'bpmn:LinkEventDefinition': 'link',
  'bpmn:TerminateEventDefinition': 'terminate',
  'bpmn:CancelEventDefinition': 'cancel',
};

// [термин из легенды «ОБОЗНАЧЕНИЕ» в .bpmn, пояснение]. Термин, попавший сюда,
// считается раскрытым и в блок notation дословно не дублируется.
const KIND_GLOSS = {
  service: ['Системная задача', 'выполняется на стороне приложения [расчёт, рендеринг, запрос...]'],
  user: ['Пользовательская задача', 'выполняет пользователь [переход, нажатие, заполнение...]'],
  rule: ['Принятие бизнес-решения', 'массив условных выражений, вычислений и проверок перед следующим действием'],
  xor: ['Исключающее ИЛИ', 'ВСЕГДА имеется вопрос, потоки только ВЫХОДЯЩИЕ, выбор только ОДИН'],
  or: ['Неисключающее ИЛИ', 'ВСЕГДА есть вопрос, одновременный выбор из нескольких вариантов при необходимости'],
  and: ['Синхронизация потоков', 'НЕТ вопросов, потоки только ВХОДЯЩИЕ'],
  subprocess: ['Подпроцесс', 'имеется вложенный процесс, при успехе которого продолжается основной процесс'],
  start: [null, 'начало процесса'],
  end: [null, 'завершение процесса'],
  boundary: [null, 'событие на границе задачи; см. boundary: on — к чему привязано, interrupting — прерывает ли задачу'],
};

const TRIGGER_GLOSS = {
  message: ['сообщение оператору', 'всплывающее уведомление, текст ошибки, модального окна или страницы ошибок'],
  error: ['Ошибка', 'необходимость назначения кода ошибки, логирования; событие ИБ необязательно'],
  escalation: [null, 'эскалация: требуется код ошибки и логирование, событие ИБ'],
  timer: [null, 'таймер'],
  signal: [null, 'сигнал'],
  compensate: [null, 'компенсация'],
  condition: [null, 'условие'],
  link: [null, 'ссылка'],
  terminate: [null, 'прерывание процесса'],
  cancel: [null, 'отмена транзакции'],
};

// Camunda Modeler переносит подписи вручную (&#10;) — это вёрстка, а не смысл.
const inline = (s) => s.replace(/\s*\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();

// documentation несут не только узлы: переход, пул и дорожка — такие же владельцы маркеров
const docText = (el) => (el.documentation ?? []).map((d) => d.text ?? '').join('\n').trim();

const gloss = (table) => Object.fromEntries(
  Object.entries(table).map(([k, [term, text]]) => [k, term ? `${term} — ${text}` : text]),
);

async function convert(file) {
  const moddle = new BpmnModdle();
  const xml = await readFile(file, 'utf8');
  const { rootElement, warnings } = await moddle.fromXML(xml, 'bpmn:Definitions');

  const collaboration = rootElement.rootElements.find((e) => e.$type === 'bpmn:Collaboration');
  const processes = rootElement.rootElements.filter((e) => e.$type === 'bpmn:Process');
  const process = processes[0];
  if (!process) throw new Error(`${file}: не найден <bpmn:process>`);

  // пулы collaboration, включая «чёрные ящики» без процесса: на них ссылаются messageFlow
  const participants = collaboration?.participants ?? [];
  const pid = new Map(participants.map((p, i) => [p.id, `p${i + 1}`]));
  const pools = Object.fromEntries(participants.map((p) => [pid.get(p.id), {
    name: p.name ? inline(p.name) : p.id,
    process: p.processRef?.id ?? '',
    bpmn: p.id,
  }]));
  const poolByProcess = new Map(participants.filter((p) => p.processRef).map((p) => [p.processRef.id, pid.get(p.id)]));
  const msgFlows = collaboration?.messageFlows ?? [];
  // дорожка принадлежит процессу, в котором объявлен её laneSet
  const laneList = processes.flatMap((p) => (p.laneSets ?? []).flatMap((s) => (s.lanes ?? []).map((l) => [l, p])));

  // свёрнутость живёт в bpmndi: это вид диаграммы, а не координаты, поэтому её берём
  const planeElements = (rootElement.diagrams ?? []).flatMap((d) => d.plane?.planeElement ?? []);
  const collapsedIds = new Set(planeElements
    .filter((s) => s.isExpanded === false && s.bpmnElement)
    .map((s) => s.bpmnElement.id ?? s.bpmnElement));

  // у подпроцесса бывает собственная плоскость диаграммы (drill-down в моделиере):
  // на общем полотне он показан одним боксом, а bpmn-to-image рисует только первую диаграмму
  const mainPlane = rootElement.diagrams?.[0]?.plane?.bpmnElement?.id;
  const drill = new Map();
  for (const d of rootElement.diagrams ?? []) {
    const el = d.plane?.bpmnElement?.id;
    if (el && el !== mainPlane) drill.set(el, (d.plane.planeElement ?? []).length);
  }

  const nodes = [];
  const flows = [];
  const annotations = [];
  const assocs = [];
  const dataRaw = [];
  const short = new Map();
  const procOf = new Map();
  // документация пулов и дорожек: в их блоки JSON служебное поле не пишется, поэтому отдельно
  const docHolders = participants.map((p) => [pid.get(p.id), p.id, docText(p)]);
  const nid = (el) => (short.has(el.id) ? short.get(el.id) : short.set(el.id, `n${short.size + 1}`).get(el.id));

  const harvestAnnotations = (container) => {
    for (const a of container.artifacts ?? []) {
      if (a.$type === 'bpmn:TextAnnotation') annotations.push({ id: a.id, text: a.text ?? '', target: null });
      else if (a.$type === 'bpmn:Association') assocs.push(a);
    }
  };

  const walk = (container, parent, procId) => {
    harvestAnnotations(container);
    for (const el of container.flowElements ?? []) {
      switch (el.$type) {
        case 'bpmn:SequenceFlow': {
          flows.push({
            id: `f${flows.length + 1}`,
            bpmn: el.id,
            from: nid(el.sourceRef),
            to: nid(el.targetRef),
            label: el.name ? inline(el.name) : '',
            condition: el.conditionExpression?.body ? inline(el.conditionExpression.body) : '',
            doc: docText(el),
          });
          continue;
        }
        case 'bpmn:DataObject':
        case 'bpmn:DataObjectReference':
          dataRaw.push(el);
          continue;
        default: break;
      }

      const kind = KIND[el.$type];
      if (!kind) {
        warnings.push(new Error(`${el.id}: пропущен неподдерживаемый элемент ${el.$type}`));
        continue;
      }

      const node = {
        id: nid(el),
        bpmn: el.id,
        kind,
        name: el.name ? inline(el.name) : '',
        parent,
        trigger: (el.eventDefinitions ?? []).map((d) => TRIGGER[d.$type] ?? d.$type).join('+') || '',
        attachedTo: el.attachedToRef ? nid(el.attachedToRef) : '',
        interrupting: el.$type === 'bpmn:BoundaryEvent' ? el.cancelActivity !== false : null,
        loop: el.loopCharacteristics
          ? (el.loopCharacteristics.$type === 'bpmn:StandardLoopCharacteristics' ? 'standard' : 'multiInstance')
          : '',
        notes: [],
        produces: (el.dataOutputAssociations ?? []).map((a) => a.targetRef?.id).filter(Boolean),
        consumes: (el.dataInputAssociations ?? [])
          .flatMap((a) => (Array.isArray(a.sourceRef) ? a.sourceRef : [a.sourceRef]).map((s) => s?.id))
          .filter(Boolean),
        // служебные поля: в doc.nodes не попадают, разбираются в блоки ниже
        doc: docText(el),
        calls: el.calledElement ?? '',
        eventSub: el.triggeredByEvent === true,
        collapsed: collapsedIds.has(el.id),
      };
      nodes.push(node);
      procOf.set(node.id, procId);
      if (el.flowElements) walk(el, node.id, procId);
    }
  };

  for (const p of processes) walk(p, '', p.id);
  if (collaboration) harvestAnnotations(collaboration);

  // ассоциации могут указывать на элемент другого контейнера — связываем после обхода
  for (const a of assocs) {
    const ann = annotations.find((x) => x.id === a.targetRef?.id);
    if (ann && !ann.target) ann.target = a.sourceRef?.id ?? null;
  }

  // --- шапка процесса и легенда обозначений из текстовых аннотаций ----------
  const LEGEND = /^ОБОЗНАЧЕНИЕ\s*\n"?(.+?)"?\s*\n\(([\s\S]*?)\)\s*$/;
  const legend = [];
  const legendIds = new Set();
  for (const a of annotations) {
    const m = LEGEND.exec(a.text.trim());
    if (!m) continue;
    legendIds.add(a.id);
    legend.push({ term: m[1], text: inline(m[2]) });
  }

  // легенда описывает нотацию и уже раскрыта в glossary — к узлам её не клеим
  const byBpmn = new Map(nodes.map((n) => [n.bpmn, n]));
  for (const a of annotations) {
    if (legendIds.has(a.id) || !a.target) continue;
    byBpmn.get(a.target)?.notes.push(a.text);
  }

  // --- пулы, дорожки (роли) и потоки сообщений между пулами ----------------
  const poolOf = {};
  if (participants.length > 1) {
    for (const n of nodes) {
      const p = poolByProcess.get(procOf.get(n.id));
      if (p) poolOf[n.id] = p;
    }
  }

  const lanes = {};
  const laneOf = {};
  laneList.forEach(([l, proc], i) => {
    const lid = `l${i + 1}`;
    lanes[lid] = { name: l.name ? inline(l.name) : l.id, pool: poolByProcess.get(proc.id) ?? '', bpmn: l.id };
    docHolders.push([lid, l.id, docText(l)]);
    for (const ref of l.flowNodeRef ?? []) {
      const n = byBpmn.get(ref?.id ?? ref);
      if (n) laneOf[n.id] = lid;
      else warnings.push(new Error(`дорожка «${l.name ?? l.id}»: flowNodeRef ${ref?.id ?? ref} не найден среди узлов`));
    }
  });

  // конец messageFlow — либо узел (n*), либо пул-«чёрный ящик» (p*)
  const endOf = (ref) => (!ref ? '' : pid.get(ref.id) ?? byBpmn.get(ref.id)?.id ?? '');
  const messages = [];
  for (const f of msgFlows) {
    const from = endOf(f.sourceRef);
    const to = endOf(f.targetRef);
    if (!from || !to) {
      warnings.push(new Error(`messageFlow ${f.id}: неразрешимый конец ${f.sourceRef?.id ?? '—'} → ${f.targetRef?.id ?? '—'}`));
      continue;
    }
    messages.push({ id: `m${messages.length + 1}`, from, to, name: f.name ? inline(f.name) : '' });
  }

  // --- documentation элемента: @-маркеры отдельно, проза отдельно -----------
  const MARK = /^@([a-z][a-z-]*)\b[ \t]*(.*)$/;
  const tech = {};
  const marks = {};
  const calls = {};
  const eventSub = [];
  const collapsed = [];
  const drilldown = [];
  const childCount = new Map();
  for (const n of nodes) childCount.set(n.parent, (childCount.get(n.parent) ?? 0) + 1);

  // маркеры разбираются одним проходом у всех владельцев documentation — узла, перехода,
  // пула и дорожки: помеченный переход иначе теряется молча, без предупреждения
  const parseDoc = (id, bpmn, raw) => {
    const prose = [];
    let mark = null;
    for (const line of raw.split('\n')) {
      const g = MARK.exec(line.trim());
      if (!g) {
        prose.push(line);
        continue;
      }
      const [, key, val] = g;
      mark ??= {};
      if (key === 'tech') mark.tech = true;
      else if (key === 'front' || key === 'back') mark.side = key;
      else if (key === 'db' || key === 'err' || key === 'db-read' || key === 'db-write') {
        mark[key] = val.split(/[\s,;]+/).filter(Boolean);
      } else if (key === 'chg' || key === 'endpoint' || key === 'kind' || key === 'script') mark[key] = val.trim();
      else if (key === 'calls') calls[id] = val.trim();
      else {
        warnings.push(new Error(`${bpmn}: неизвестный маркер @${key} в documentation`));
        prose.push(line);
        continue;
      }
      const v = key === 'calls' ? calls[id] : mark[key];
      if ((key === 'chg' || key === 'endpoint' || key === 'calls' || key === 'kind' || key === 'script') && !v) {
        warnings.push(new Error(`${bpmn}: маркер @${key} без значения`));
      }
    }
    const text = prose.join('\n').trim();
    if (text) tech[id] = text;
    if (mark && Object.keys(mark).length) marks[id] = mark;
  };

  for (const n of nodes) {
    if (n.eventSub) eventSub.push(n.id);
    if (n.collapsed) collapsed.push(n.id);
    if (n.calls) calls[n.id] = n.calls;
    if (drill.has(n.bpmn)) {
      drilldown.push(n.id);
      if (!drill.get(n.bpmn) && childCount.get(n.id)) {
        warnings.push(new Error(`${n.bpmn}: собственная диаграмма пуста, хотя внутри ${childCount.get(n.id)} элемент(ов) — они не отрисуются`));
      }
    }
    parseDoc(n.id, n.bpmn, n.doc);
  }
  for (const f of flows) parseDoc(f.id, f.bpmn, f.doc);
  for (const [id, bpmn, raw] of docHolders) parseDoc(id, bpmn, raw);

  // --- кросс-файловые ссылки: цель @calls/calledElement должна существовать --
  const callRefs = nodes.filter((n) => calls[n.id]).map((n) => [n.bpmn, calls[n.id]]);
  if (callRefs.length) {
    const dir = dirname(resolve(file));
    const self = basename(file);
    const known = new Map();
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.bpmn'))) {
      const text = f === self ? xml : await readFile(join(dir, f), 'utf8');
      for (const m of text.matchAll(/<[\w-]+:process\b[^>]*\bid="([^"]+)"/g)) known.set(m[1], f);
    }
    for (const [src, target] of callRefs) {
      if (!known.has(target)) {
        warnings.push(new Error(`${src}: ссылка на процесс «${target}» не найдена среди ${dir}/*.bpmn`));
      }
    }
  }

  const header = annotations.map((a) => a.text).find((t) => /^ПРОЦЕСС:/m.test(t));
  const field = (re) => header?.match(re)?.[1]?.trim() ?? '';

  const meta = {
    source: basename(file),
    process: process.name ? inline(process.name) : '',
    processId: process.id,
    title: field(/^ПРОЦЕСС:\s*(.+)$/m),
    author: field(/^АВТОР:\s*(.+)$/m),
    revision: field(/^РЕДАКЦИЯ:\s*(\S+)/m),
    date: field(/^РЕДАКЦИЯ:\s*\S+\s*от\s*(.+)$/m),
  };

  const covered = new Set([
    ...Object.values(KIND_GLOSS).map(([term]) => term),
    ...Object.values(TRIGGER_GLOSS).map(([term]) => term),
  ].filter(Boolean));
  const notation = Object.fromEntries(
    legend.filter((l) => !covered.has(l.term)).map((l) => [l.term, l.text]),
  );

  // --- данные: короткие id d*, имя берём у ссылки или у объекта за ней ------
  const dataShort = new Map();
  for (const el of dataRaw) dataShort.set(el.id, `d${dataShort.size + 1}`);
  const data = {};
  for (const el of dataRaw) {
    const name = el.name
      ? inline(el.name)
      : inline(dataRaw.find((x) => x.id === el.dataObjectRef?.id)?.name ?? '');
    if (name) data[dataShort.get(el.id)] = name;
  }
  const toData = (ids) => ids.map((i) => dataShort.get(i)).filter((i) => i && data[i]);
  for (const n of nodes) {
    n.produces = toData(n.produces);
    n.consumes = toData(n.consumes);
  }

  // --- сборка документа: однородные таблицы, редкие поля отдельными блоками --
  const usedKinds = new Set(nodes.map((n) => n.kind));
  const usedTriggers = new Set(nodes.flatMap((n) => n.trigger.split('+')).filter(Boolean));
  const withNotes = nodes.filter((n) => n.notes.length);
  const boundary = nodes.filter((n) => n.kind === 'boundary');
  const nested = nodes.filter((n) => n.parent);
  const looped = nodes.filter((n) => n.loop);
  const producers = nodes.filter((n) => n.produces.length);
  const consumers = nodes.filter((n) => n.consumes.length);
  const anyCondition = flows.some((f) => f.condition);

  const doc = {
    meta,
    glossary: {
      kinds: Object.fromEntries(Object.entries(gloss(KIND_GLOSS)).filter(([k]) => usedKinds.has(k))),
      triggers: Object.fromEntries(Object.entries(gloss(TRIGGER_GLOSS)).filter(([k]) => usedTriggers.has(k))),
      fields: {
        nodes: 'id — короткий ключ; bpmn — id элемента в .bpmn; kind — тип; name — подпись',
        flows: 'id — короткий ключ; bpmn — id перехода в .bpmn; from/to — id узлов; label — условие перехода, подписанное автором',
        pools: 'p* -> участник collaboration: name — пул (система или роль), process — id процесса внутри него, пусто у «чёрного ящика», bpmn — id участника',
        poolOf: 'узел -> пул p*; отсутствует при одном пуле',
        lanes: 'l* -> дорожка: name — роль исполнителя, pool — пул, которому она принадлежит, bpmn — id дорожки',
        laneOf: 'узел -> дорожка l*, то есть роль, которая этот узел выполняет; у детей подпроцесса своей дорожки нет — они наследуют роль через subprocessOf',
        messages: 'потоки сообщений между пулами: from/to — узел n* или пул p*, name — подпись',
        events: 'узел -> тип события (см. glossary.triggers)',
        boundary: 'узел -> {on: к какой задаче привязано, interrupting: true — прерывает задачу, false — идёт параллельно с ней}',
        subprocessOf: 'узел -> родительский subprocess, в котором он лежит',
        loops: 'узлы, выполняющиеся в цикле',
        notes: 'авторские пояснения к узлу из текстовых аннотаций .bpmn',
        tech: 'пояснения архитектора из bpmn:documentation без @-маркеров; на диаграмме их не видно; ключи — узлы n*, переходы f*, пулы p*, дорожки l*',
        marks: '@-маркеры из documentation узлов n*, переходов f*, пулов p* и дорожек l*: tech — элемент технический, side — front|back, chg — роль маркера изменения, endpoint — операция OpenAPI (ключ связи с YAML), kind — вид операции, script — внешний скрипт, db/db-read/db-write — таблицы, err — коды ошибок',
        calls: 'узел -> id процесса, вызываемого callActivity или маркером @calls (в т.ч. из другого файла .bpmn)',
        eventSub: 'подпроцессы, запускаемые событием (triggeredByEvent) — обработка ошибок, а не шаг процесса',
        collapsed: 'подпроцессы, свёрнутые на диаграмме: их содержимое видно только в моделиере и в этом JSON',
        drilldown: 'подпроцессы с собственной плоскостью диаграммы: на общем полотне показаны одним боксом, детали открываются в моделиере; bpmn-to-image их не рисует',
        data: 'd* -> объект данных; dataProduced/dataConsumed — какой узел его создаёт или читает',
      },
    },
    nodes: nodes.map(({ id, bpmn, kind, name }) => ({ id, bpmn, kind, name })),
    flows: flows.map((f) => (anyCondition
      ? { id: f.id, bpmn: f.bpmn, from: f.from, to: f.to, label: f.label, condition: f.condition }
      : { id: f.id, bpmn: f.bpmn, from: f.from, to: f.to, label: f.label })),
  };

  const optional = {
    notation,
    pools,
    poolOf,
    lanes,
    laneOf,
    messages,
    events: Object.fromEntries(nodes.filter((n) => n.trigger).map((n) => [n.id, n.trigger])),
    boundary: Object.fromEntries(boundary.map((n) => [n.id, { on: n.attachedTo, interrupting: n.interrupting }])),
    subprocessOf: Object.fromEntries(nested.map((n) => [n.id, n.parent])),
    loops: looped.map((n) => n.id),
    eventSub,
    collapsed,
    drilldown,
    calls,
    notes: Object.fromEntries(withNotes.map((n) => [n.id, n.notes.map(inline).join('\n')])),
    tech,
    marks,
    data,
    dataProduced: Object.fromEntries(producers.map((n) => [n.id, n.produces])),
    dataConsumed: Object.fromEntries(consumers.map((n) => [n.id, n.consumes])),
  };
  for (const [k, v] of Object.entries(optional)) {
    if (Array.isArray(v) ? v.length : Object.keys(v).length) doc[k] = v;
  }

  return {
    doc,
    warnings,
    stats: {
      nodes: nodes.length,
      flows: flows.length,
      annotations: annotations.length,
      pools: participants.length,
      lanes: laneList.length,
      messages: messages.length,
    },
  };
}

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h') || argv.length === 0) {
    process.stdout.write(USAGE);
    process.exitCode = argv.length === 0 ? 1 : 0;
    return;
  }
  const [input, output] = argv;
  const out = resolve(output ?? join(dirname(resolve(input)), '..', 'out', `${basename(input, '.bpmn')}.json`));

  const { doc, warnings, stats } = await convert(resolve(input));
  for (const w of warnings) process.stderr.write(`⚠ ${w.message ?? w}\n`);

  await mkdir(dirname(out), { recursive: true });
  const json = JSON.stringify(doc);
  await writeFile(out, `${json}\n`);

  const kb = (Buffer.byteLength(json) / 1024).toFixed(1);
  const extra = [
    stats.pools > 1 ? `${stats.pools} пулов` : '',
    stats.lanes ? `${stats.lanes} дорожек` : '',
    stats.messages ? `${stats.messages} сообщений` : '',
  ].filter(Boolean).join(', ');
  process.stdout.write(`✔ ${stats.nodes} узлов, ${stats.flows} потоков, ${stats.annotations} аннотаций${extra ? `, ${extra}` : ''} → ${out} (${kb} КБ)\n`);
}

await main(process.argv.slice(2));
