#!/usr/bin/env node
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { BpmnModdle } from 'bpmn-moddle';

const USAGE = `
bpmn-to-json — семантический граф бизнес-процесса из .bpmn в компактный JSON.

Отбрасывает bpmndi (координаты, waypoint, цвета), дубли incoming/outgoing и
zeebe-расширения; оставляет узлы, потоки, события, вложенность, пулы с дорожками,
потоки сообщений между пулами и авторские заметки.

Граф собирается иерархией, а не параллельными массивами принадлежности:
  participants (пулы) -> lanes (роли) -> nodes -> children (содержимое подпроцесса)
Потоки живут в самом узле (поле flows), поэтому отдельных блоков flows, poolOf, laneOf,
subprocessOf, events, boundary, loops, marks, tech, notes, calls, eventSub, collapsed
и drilldown в документе нет. Пустое поле не пишется вовсе.

Технические детали пишутся в bpmn:documentation элемента (вкладка «Documentation»
в панели свойств, на диаграмме не видны) и разбираются построчно: строка, начинающаяся
с @, — маркер, остальные строки попадают в поле docs как есть. Documentation несут узел,
переход, пул и дорожка. У узла, пула и дорожки маркеры раскладываются по полям самого
элемента; у перехода они остаются в блоках flowMarks/flowDocs под его bpmn-ид, а сам
этот id появляется в соответствующем элементе массива flows.

Маркеры:
  @tech                  элемент технический — в бизнес-виде приглушается (флаг tech)
  @front | @back         на чьей стороне реализация (массив sides; учитываются оба)
  @chg <роль>            маркер изменения; роли из chg: темы pdf-theme-rtk.yml
                         (new, edit, edit-back, edit-front, critical, delete, ask)
  @endpoint <МЕТОД путь> операция из src/sur-schemes/openapi/sur-<модуль>.yaml; это ключ
                         связи с YAML: подробности x-front-db живут там, а не здесь
  @kind <метка>          вид операции из x-kind спецификации (поле opKind)
  @script <файл>         внешний скрипт операции (x-script спецификации)
  @db <таблицы>          таблицы без разделения на чтение и запись
  @db-read <таблицы>     читаемые таблицы (x-db-read, поле dbRead); обёртка вида
                         mark(таблица) сохраняется как есть, чтобы не терять пометку редакции
  @db-write <таблицы>    изменяемые таблицы (x-db-write, поле dbWrite)
  @err <коды>            коды ошибок через пробел или запятую
  @calls <id процесса>   ссылка на процесс, в том числе из другого файла .bpmn;
                         цель сверяется со всеми *.bpmn рядом, о промахе — предупреждение

Шапка процесса (meta) берётся из двух источников, свойства модели имеют приоритет:
  1. <bpmn:process name> + <zeebe:versionTag value="N от ДАТА"> + <zeebe:properties>
     в extensionElements процесса — штатные свойства BPMN
  2. текстовая аннотация «ПРОЦЕСС: … / АВТОР: … / РЕДАКЦИЯ: N от ДАТА» — запасной путь

Редакция входит в имя выходного файла: sur-bpmn-incidents.bpmn редакции 7 даёт
out/sur-bpmn-incidents_rev7.json, снимки редакций не перетирают друг друга. Если
редакции нет ни в одном источнике, суффикс не добавляется и печатается предупреждение.

Связность графа проверяется: больше одного входящего потока допускается только у шлюзов,
больше одного исходящего — тоже. Нарушение не останавливает экспорт (модель может быть
в доработке), но печатается предупреждением и проваливает check-bpmn-export.mjs.

Использование:
  node scripts/export-bpmn.mjs <input.bpmn> [каталог | путь-к-файлу.json]

Типовая команда:
  make -C vendor/scheme-tools export-bpmn BPMN=sur-bpmn-incidents \\
    BPMN_DIR=<...>/bpmn JSON_DIR=<...>/src/sur-schemes/out

Второй аргумент — каталог назначения (тогда имя файла строится из редакции:
<имя входа>_rev<N>.json) либо готовый путь к файлу. Каталог распознаётся по хвостовому
разделителю или по тому, что он уже существует. Без аргумента результатом считается
out/ рядом с bpmn/. В Makefile каталог задаёт JSON_DIR: переменная OUT_DIR там занята
ресурсами SVG/PNG хозяина, которые нужны целям style-bpmn и export-forms.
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
  manual: ['Ручная задача', 'выполняется ВНЕ программных систем [звонок, выезд, действие руками]; программа только фиксирует факт'],
  task: ['Задача', 'работа неясного характера исполнения: способ и сторона реализации ещё не определены'],
  send: ['Отправка сообщения', 'сообщение адресату в любом доступном виде [уведомление в программе, голос, письмо вне системы]; фиксируется комментарием в программе'],
  receive: ['Получение сообщения', 'приём сообщения или ответа в любом доступном виде [уведомление, голос, письмо вне системы]; фиксируется комментарием в программе'],
  call: ['Вызов процесса', 'вложенный процесс, описанный отдельной моделью; id цели — в поле calls'],
  script: ['Сценарная задача', 'выполняется внешним скриптом; файл — в поле script'],
  xor: ['Исключающее ИЛИ', 'ВСЕГДА имеется вопрос, потоки только ВЫХОДЯЩИЕ, выбор только ОДИН'],
  or: ['Неисключающее ИЛИ', 'ВСЕГДА есть вопрос, одновременный выбор из нескольких вариантов при необходимости'],
  and: ['Синхронизация потоков', 'НЕТ вопросов, потоки только ВХОДЯЩИЕ'],
  eventGw: ['Событийный шлюз', 'НЕТ вопроса: сразу за шлюзом стоят события-ловушки, и по какой ветке пойдёт поток, решает то, какое из этих событий сработает первым'],
  complexGw: ['Сложный шлюз', 'условия слияния и разветвления заданы явно, а не типом шлюза'],
  subprocess: ['Подпроцесс', 'имеется вложенный процесс, при успехе которого продолжается основной процесс'],
  start: [null, 'начало процесса'],
  end: [null, 'завершение процесса'],
  catch: ['Ожидание события', 'поток останавливается и ждёт наступления события [signal — этап или свершившийся факт, message — уведомление или запрос, timer — выход за срок]'],
  throw: ['Порождение события', 'промежуточное событие, которое само выдаёт что-то наружу; без триггера используется как метка места перехода в интерфейсе [ссылка, вкладка, раздел]'],
  boundary: [null, 'событие на границе задачи; см. поле on — к чему привязано, и флаг interrupting — прерывает ли задачу'],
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

// кому по нотации положено несколько входящих / исходящих потоков
const GATEWAYS = new Set(['xor', 'or', 'and', 'complexGw', 'eventGw']);
// у start входящего нет по нотации, у boundary его заменяет привязка к задаче (поле on)
const NO_INFLOW = new Set(['start', 'boundary']);
// у end исходящего нет, boundary выходит из задачи, на границе которой сидит
const NO_OUTFLOW = new Set(['end', 'boundary']);
const SIDES = ['back', 'front'];

// Camunda Modeler переносит подписи вручную (&#10;) — это вёрстка, а не смысл.
const inline = (s) => s.replace(/\s*\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();

// documentation несут не только узлы: переход, пул и дорожка — такие же владельцы маркеров
const docText = (el) => (el.documentation ?? []).map((d) => d.text ?? '').join('\n').trim();

const gloss = (table) => Object.fromEntries(
  Object.entries(table).map(([k, [term, text]]) => [k, term ? `${term} — ${text}` : text]),
);

// у пула и дорожки префикс типа однозначен и заказан к отсечению:
// Participant_1lgsc67 -> 1lgsc67, Lane_1x3eoq5 -> 1x3eoq5. У узлов и переходов id
// остаётся полным: по нему фигуру ищет style-bpmn-svg.mjs и по нему же модель грепается.
const bare = (s) => s.replace(/^(?:Participant|Lane|Pool)_/, '');

// редакция попадает в имя файла, поэтому из неё убирают всё, что не переживёт путь в ФС
const fileSafe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '');

// путь-аргумент считается каталогом, если он так написан (хвостовой разделитель) или
// уже существует каталогом; иначе это готовый путь к файлу
const isDir = (p) => {
  if (p.endsWith(sep) || p.endsWith('/')) return true;
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

// маркер без значения не должен превращаться в пустой объект в документе
function cleanMark(mark) {
  const m = {};
  for (const [k, v] of Object.entries(mark)) {
    if (Array.isArray(v) ? v.length : v) m[k] = v;
  }
  return m;
}

// одно значение пишем строкой, несколько — массивом: так же, как поле from
const oneOrMany = (a) => (a.length === 1 ? a[0] : a);

async function convert(file) {
  const moddle = new BpmnModdle();
  const xml = await readFile(file, 'utf8');
  const { rootElement, warnings } = await moddle.fromXML(xml, 'bpmn:Definitions');

  const collaboration = rootElement.rootElements.find((e) => e.$type === 'bpmn:Collaboration');
  const processes = rootElement.rootElements.filter((e) => e.$type === 'bpmn:Process');
  if (!processes.length) throw new Error(`${file}: не найден <bpmn:process>`);

  const participants = collaboration?.participants ?? [];
  const pid = new Map(participants.map((p, i) => [p.id, `p${i + 1}`]));

  // свёрнутость живёт в bpmndi: это вид диаграммы, а не координаты, поэтому её берём
  const planeElements = (rootElement.diagrams ?? []).flatMap((d) => d.plane?.planeElement ?? []);
  const collapsedIds = new Set(planeElements
    .filter((s) => s.isExpanded === false && s.bpmnElement)
    .map((s) => s.bpmnElement.id ?? s.bpmnElement));

  // у подпроцесса бывает собственная плоскость диаграммы (drill-down в моделире):
  // на общем полотне он показан одним боксом, а bpmn-to-image рисует только первую диаграмму
  const mainPlane = rootElement.diagrams?.[0]?.plane?.bpmnElement?.id;
  const drill = new Map();
  for (const d of rootElement.diagrams ?? []) {
    const el = d.plane?.bpmnElement?.id;
    if (el && el !== mainPlane) drill.set(el, (d.plane.planeElement ?? []).length);
  }

  // --- обход: узлы деревом, переходы и данные отдельно ---------------------
  const recs = [];
  const recByEl = new Map();
  const flowsRaw = [];
  const annotations = [];
  const assocs = [];
  const dataRaw = [];
  const procTop = new Map();

  const harvestAnnotations = (container) => {
    for (const a of container.artifacts ?? []) {
      if (a.$type === 'bpmn:TextAnnotation') annotations.push({ id: a.id, text: a.text ?? '', target: null });
      else if (a.$type === 'bpmn:Association') assocs.push(a);
    }
  };

  const walk = (container, parent, proc) => {
    harvestAnnotations(container);
    const top = [];
    for (const el of container.flowElements ?? []) {
      switch (el.$type) {
        case 'bpmn:SequenceFlow':
          flowsRaw.push({ el, sourceRef: el.sourceRef, targetRef: el.targetRef, doc: docText(el) });
          continue;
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
      const rec = { el, kind, parent, children: [], proc };
      recByEl.set(el, rec);
      recs.push(rec);
      top.push(rec);
      if (el.flowElements) rec.children = walk(el, rec, proc);
    }
    return top;
  };

  for (const p of processes) procTop.set(p.id, walk(p, null, p));
  if (collaboration) harvestAnnotations(collaboration);

  // --- аннотации: легенда обозначений и авторские заметки к узлам -----------
  const LEGEND = /^ОБОЗНАЧЕНИЕ\s*\n"?(.+?)"?\s*\n\(([\s\S]*?)\)\s*$/;
  const legend = [];
  const legendIds = new Set();
  for (const a of annotations) {
    const m = LEGEND.exec(a.text.trim());
    if (!m) continue;
    legendIds.add(a.id);
    legend.push({ term: m[1], text: inline(m[2]) });
  }
  // заметка привязывается ассоциацией к узлу, пулу или дорожке. Шапка «ПРОЦЕСС:»
  // разобрана в meta, легенда «ОБОЗНАЧЕНИЕ» — в glossary; всё прочее терять нельзя,
  // поэтому аннотация без привязки уходит в looseNotes, а не исчезает молча.
  const notesByEl = new Map();
  const looseNotes = [];
  const pushNote = (owner, text) => notesByEl.set(owner, [...(notesByEl.get(owner) ?? []), text]);
  for (const a of assocs) {
    const ann = annotations.find((x) => x.id === a.targetRef?.id);
    if (!ann || ann.target || legendIds.has(ann.id)) continue;
    ann.target = a.sourceRef?.id ?? null;
    const src = a.sourceRef;
    const text = inline(ann.text);
    if (!src) { looseNotes.push(text); continue; }
    if (['bpmn:Process', 'bpmn:Collaboration'].includes(src.$type)) {
      // на процессе висит шапка; прочая проза процесса — тоже заметка, а не потеря
      if (!/^ПРОЦЕСС:/m.test(text)) looseNotes.push(text);
      continue;
    }
    if (recByEl.has(src)) pushNote(src, text);
    else if (src.$type === 'bpmn:Participant' || src.$type === 'bpmn:Lane') pushNote(src, text);
    else {
      looseNotes.push(text);
      warnings.push(new Error(`аннотация «${text.slice(0, 40)}» привязана к ${src.id} (${src.$type}) — текст сохранён в looseNotes`));
    }
  }
  // ассоциации может не быть вовсе — такая аннотация тоже часть модели
  const linked = new Set(assocs.map((a) => a.targetRef?.id).filter(Boolean));
  for (const a of annotations) {
    if (legendIds.has(a.id) || linked.has(a.id) || /^ПРОЦЕСС:/m.test(a.text)) continue;
    looseNotes.push(inline(a.text));
  }

  // --- documentation: @-маркеры отдельно, проза отдельно -------------------
  const MARK = /^@([a-z][a-z-]*)\b[ \t]*(.*)$/;
  const parseDoc = (owner, raw) => {
    const prose = [];
    const mark = { chg: [], sides: [] };
    let calls = null;
    for (const line of raw.split('\n')) {
      const g = MARK.exec(line.trim());
      if (!g) {
        prose.push(line);
        continue;
      }
      const [, key, val] = g;
      if (key === 'tech') mark.tech = true;
      else if (key === 'front' || key === 'back') {
        if (!mark.sides.includes(key)) mark.sides.push(key);
      } else if (key === 'chg') {
        // ролей может быть две: первая красит контур и внутренние фигуры, вторая — фон и подпись
        const role = val.trim();
        if (role && !mark.chg.includes(role)) mark.chg.push(role);
      } else if (key === 'db' || key === 'err' || key === 'db-read' || key === 'db-write') {
        mark[key] = val.split(/[\s,;]+/).filter(Boolean);
      } else if (key === 'endpoint' || key === 'kind' || key === 'script') {
        mark[key] = val.trim();
      } else if (key === 'calls') {
        calls = val.trim();
      } else {
        warnings.push(new Error(`${owner}: неизвестный маркер @${key} в documentation`));
        prose.push(line);
        continue;
      }
      const v = key === 'calls' ? calls : mark[key] ?? val.trim();
      if (['chg', 'endpoint', 'calls', 'kind', 'script'].includes(key)
        && !(Array.isArray(v) ? v.length : v)) {
        warnings.push(new Error(`${owner}: маркер @${key} без значения`));
      }
    }
    mark.sides.sort((a, b) => SIDES.indexOf(a) - SIDES.indexOf(b));
    return { docs: prose.join('\n').trim(), mark, calls };
  };

  for (const r of recs) r.parsed = parseDoc(r.el.id, docText(r.el));
  for (const f of flowsRaw) f.parsed = parseDoc(f.el.id, f.doc);

  // дорожка принадлежит процессу, в котором объявлен её laneSet; id дорожек
  // нумеруются сквозным порядком по всем процессам, включая пустые
  const allLanes = processes.flatMap((p) => (p.laneSets ?? []).flatMap((s) => s.lanes ?? []));
  const laneId = new Map(allLanes.map((l, i) => [l.id, `l${i + 1}`]));
  const laneParsed = new Map(allLanes.map((l) => [l.id, parseDoc(l.id, docText(l))]));
  const partParsed = new Map(participants.map((p) => [p.id, parseDoc(p.id, docText(p))]));

  // --- кросс-файловые ссылки: цель @calls/calledElement должна существовать --
  const calls = new Map();
  for (const r of recs) {
    const target = r.parsed.calls || r.el.calledElement || '';
    if (target) calls.set(r, target);
  }
  if (calls.size) {
    const dir = dirname(resolve(file));
    const self = basename(file);
    const known = new Map();
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.bpmn'))) {
      const text = f === self ? xml : await readFile(join(dir, f), 'utf8');
      for (const m of text.matchAll(/<[\w-]+:process\b[^>]*\bid="([^"]+)"/g)) known.set(m[1], f);
    }
    for (const [r, target] of calls) {
      if (!known.has(target)) {
        warnings.push(new Error(`${r.el.id}: ссылка на процесс «${target}» не найдена среди ${dir}/*.bpmn`));
      }
    }
  }

  // --- иерархия вывода: участник -> дорожка -> узел -> children -------------
  // порядок участников — как в collaboration; процессы без участника идут следом
  const groups = [];
  const claimed = new Set();
  for (const part of participants) {
    const proc = part.processRef;
    if (proc) claimed.add(proc.id);
    groups.push({ part, proc, top: proc ? procTop.get(proc.id) ?? [] : [] });
  }
  for (const p of processes) {
    if (!claimed.has(p.id)) groups.push({ part: null, proc: p, top: procTop.get(p.id) ?? [] });
  }

  for (const g of groups) {
    const buckets = (g.proc?.laneSets ?? []).flatMap((s) => s.lanes ?? [])
      .map((lane) => ({ lane, recs: [] }));
    const bucketOf = new Map(buckets.map((b) => [b.lane.id, b]));
    const laned = new Set();
    for (const b of buckets) {
      for (const ref of b.lane.flowNodeRef ?? []) {
        const rec = recByEl.get(ref);
        if (!rec) {
          warnings.push(new Error(`дорожка «${b.lane.name ?? b.lane.id}»: flowNodeRef ${ref?.id ?? ref} не найден среди узлов`));
          continue;
        }
        bucketOf.get(b.lane.id).recs.push(rec);
        laned.add(rec);
      }
    }
    // пустая дорожка остаётся в документе: роль объявлена, шагов в ней пока нет
    g.lanes = buckets;
    g.rest = g.top.filter((r) => !laned.has(r));
  }

  // в XML элементы лежат в порядке создания, а не в порядке потока, поэтому
  // start-событие группы поднимаем в начало: дорожку и подпроцесс читают с него
  const startFirst = (list) => [
    ...list.filter((r) => r.kind === 'start'),
    ...list.filter((r) => r.kind !== 'start'),
  ];
  for (const g of groups) {
    for (const b of g.lanes) b.recs = startFirst(b.recs);
    g.rest = startFirst(g.rest);
  }
  for (const r of recs) r.children = startFirst(r.children);

  // короткие id узлов назначаются в порядке чтения документа, а не в порядке XML:
  // тогда при просмотре сверху вниз номера растут и не приходится бегать глазами
  let seq = 0;
  const assign = (list) => {
    for (const r of list) {
      r.id = `n${++seq}`;
      assign(r.children);
    }
  };
  for (const g of groups) {
    for (const b of g.lanes) assign(b.recs);
    assign(g.rest);
  }

  // --- переходы: короткие id, концы, проверки кратности ---------------------
  flowsRaw.forEach((f, i) => {
    f.id = `f${i + 1}`;
    f.fromRec = recByEl.get(f.sourceRef);
    f.toRec = recByEl.get(f.targetRef);
    if (!f.fromRec || !f.toRec) {
      warnings.push(new Error(`переход ${f.el.id}: неразрешимый конец ${f.sourceRef?.id ?? '—'} → ${f.targetRef?.id ?? '—'}`));
    }
  });
  const inFlows = new Map();
  const outFlows = new Map();
  const pairCount = new Map();
  for (const f of flowsRaw) {
    if (f.toRec) inFlows.set(f.toRec, [...(inFlows.get(f.toRec) ?? []), f]);
    if (f.fromRec) outFlows.set(f.fromRec, [...(outFlows.get(f.fromRec) ?? []), f]);
    if (f.fromRec && f.toRec) {
      const k = `${f.fromRec.id}>${f.toRec.id}`;
      pairCount.set(k, (pairCount.get(k) ?? 0) + 1);
    }
  }

  for (const r of recs) {
    const nm = `«${r.el.name ? inline(r.el.name) : r.kind}»`;
    const nin = (inFlows.get(r) ?? []).length;
    const nout = (outFlows.get(r) ?? []).length;
    if (nin > 1 && !GATEWAYS.has(r.kind)) {
      warnings.push(new Error(`${r.el.id} ${nm}: ${nin} входящих потока, но элемент не шлюз — по нотации слияние делает шлюз`));
    }
    if (nout > 1 && !GATEWAYS.has(r.kind)) {
      warnings.push(new Error(`${r.el.id} ${nm}: ${nout} исходящих потока, но элемент не шлюз — по нотации ветвление делает шлюз`));
    }
    if (nin === 0 && !NO_INFLOW.has(r.kind)) {
      warnings.push(new Error(`${r.el.id} ${nm}: нет входящего потока, хотя элемент не start и не boundary — в него нельзя попасть`));
    }
    if (nout === 0 && !NO_OUTFLOW.has(r.kind)) {
      warnings.push(new Error(`${r.el.id} ${nm}: нет исходящего потока, хотя элемент не end и не boundary — из него нельзя выйти`));
    }
    if (drill.has(r.el.id) && !drill.get(r.el.id) && r.children.length) {
      warnings.push(new Error(`${r.el.id}: собственная диаграмма пуста, хотя внутри ${r.children.length} элемент(ов) — они не отрисуются`));
    }
  }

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
  const produces = (r) => toData((r.el.dataOutputAssociations ?? []).map((a) => a.targetRef?.id).filter(Boolean));
  const consumes = (r) => toData((r.el.dataInputAssociations ?? [])
    .flatMap((a) => (Array.isArray(a.sourceRef) ? a.sourceRef : [a.sourceRef]).map((s) => s?.id))
    .filter(Boolean));

  // --- шапка: свойства модели имеют приоритет над аннотацией ---------------
  const header = annotations.map((a) => a.text).find((t) => /^ПРОЦЕСС:/m.test(t));
  const field = (re) => header?.match(re)?.[1]?.trim() ?? '';
  const proc0 = processes[0];
  const ext = proc0?.extensionElements?.values ?? [];
  const versionTag = ext.find((e) => e.$type === 'zeebe:versionTag')?.value ?? '';
  // bpmn-moddle 10.x отдаёт детей zeebe:properties только через $children
  const zprops = Object.fromEntries((ext.find((e) => e.$type === 'zeebe:properties')?.$children ?? [])
    .filter((c) => c.name)
    .map((c) => [c.name, c.value ?? '']));
  const REV = /^\s*(\S+)\s+от\s+(.+?)\s*$/;
  const vt = REV.exec(versionTag);
  // свойства модели — целевой способ задания шапки, поэтому они главнее аннотации;
  // аннотация — запасной путь для процессов, которые ещё не перенесены
  const procName = inline(proc0?.name ?? '');
  const title = zprops.title || field(/^ПРОЦЕСС:\s*(.+)$/m) || procName;
  const meta = {
    source: basename(file),
    ...(zprops.progName ? { progName: zprops.progName } : {}),
    title,
    author: zprops.author || field(/^АВТОР:\s*(.+)$/m),
    revision: vt?.[1] || field(/^РЕДАКЦИЯ:\s*(\S+)/m),
    date: vt?.[2] || field(/^РЕДАКЦИЯ:\s*\S+\s*от\s*(.+)$/m),
    processId: proc0?.id ?? '',
    // имя процесса в моделире пишется отдельно, только когда оно не совпало с заголовком
    ...(procName && procName !== title ? { processName: procName } : {}),
  };
  for (const [k, v] of Object.entries(zprops)) {
    if (!['author', 'progName', 'title'].includes(k) && v) meta[k] = v;
  }
  if (!meta.revision) {
    warnings.push(new Error('редакция не задана ни в zeebe:versionTag процесса, ни в аннотации «РЕДАКЦИЯ:» — имя файла будет без суффикса _rev'));
  }

  // --- узел и его потоки ----------------------------------------------------
  const flowMarks = {};
  const flowDocs = {};
  const usedFlags = new Set();
  const flowRow = (f) => {
    const mark = cleanMark(f.parsed.mark);
    if (mark.chg) mark.chg = oneOrMany(mark.chg);
    if (f.parsed.calls) mark.calls = f.parsed.calls;
    const marked = Object.keys(mark).length > 0;
    const ambiguous = pairCount.get(`${f.fromRec?.id}>${f.toRec?.id}`) > 1;
    if (f.parsed.docs) flowDocs[f.el.id] = f.parsed.docs;
    if (marked) flowMarks[f.el.id] = mark;
    const row = [f.toRec?.id ?? ''];
    const label = f.el.name ? inline(f.el.name) : '';
    const cond = f.el.conditionExpression?.body ? inline(f.el.conditionExpression.body) : '';
    // id перехода нужен, только чтобы найти его в flowMarks/flowDocs или чтобы
    // различить два потока между одной и той же парой узлов
    const ref = marked || f.parsed.docs || ambiguous ? f.el.id : '';
    if (label || cond || ref) {
      row.push(label);
      if (cond || ref) row.push(cond);
      if (ref) row.push(ref);
    }
    return row;
  };

  const emitMarks = (target, parsed) => {
    const m = cleanMark(parsed.mark);
    if (m.chg) target.chg = oneOrMany(m.chg);
    if (m.sides) target.sides = m.sides;
    if (m.endpoint) target.endpoint = m.endpoint;
    if (m.kind) target.opKind = m.kind;
    if (m.script) target.script = m.script;
    if (m.db) target.db = m.db;
    if (m['db-read']) target.dbRead = m['db-read'];
    if (m['db-write']) target.dbWrite = m['db-write'];
    if (m.err) target.err = m.err;
    if (m.tech) {
      (target.flags ??= []).unshift('tech');
      usedFlags.add('tech');
    }
    if (parsed.docs) target.docs = parsed.docs;
  };

  const emitNode = (r) => {
    const el = r.el;
    const trigger = (el.eventDefinitions ?? []).map((d) => TRIGGER[d.$type] ?? d.$type).join('+');
    const o = { id: r.id, bpmn: el.id, type: trigger ? `${r.kind}/${trigger}` : r.kind };
    const name = el.name ? inline(el.name) : '';
    if (name) o.name = name;

    const ins = inFlows.get(r) ?? [];
    if (ins.length) o.from = ins.length === 1 ? ins[0].fromRec.id : ins.map((f) => f.fromRec.id);
    const outs = outFlows.get(r) ?? [];
    if (outs.length) o.flows = outs.map(flowRow);
    if (el.attachedToRef) o.on = recByEl.get(el.attachedToRef)?.id ?? '';

    emitMarks(o, r.parsed);
    if (calls.has(r)) o.calls = calls.get(r);
    const pr = produces(r);
    const cn = consumes(r);
    if (pr.length) o.produces = pr;
    if (cn.length) o.consumes = cn;
    const notes = notesByEl.get(el);
    if (notes?.length) o.notes = notes.join('\n');

    const flags = o.flags ?? [];
    if (el.loopCharacteristics) {
      flags.push(el.loopCharacteristics.$type === 'bpmn:StandardLoopCharacteristics' ? 'loop' : 'multiInstance');
    }
    if (drill.has(el.id)) flags.push('drilldown');
    if (collapsedIds.has(el.id)) flags.push('collapsed');
    if (el.triggeredByEvent === true) flags.push('eventSub');
    if (r.kind === 'boundary' && el.cancelActivity !== false) flags.push('interrupting');
    if (flags.length) {
      o.flags = flags;
      for (const f of flags) usedFlags.add(f);
    }

    if (r.children.length) o.children = r.children.map(emitNode);
    return o;
  };

  // --- сборка документа -----------------------------------------------------
  const doc = {};
  doc.meta = meta;

  const covered = new Set([
    ...Object.values(KIND_GLOSS).map(([term]) => term),
    ...Object.values(TRIGGER_GLOSS).map(([term]) => term),
  ].filter(Boolean));
  const notation = Object.fromEntries(
    legend.filter((l) => !covered.has(l.term)).map((l) => [l.term, l.text]),
  );
  const usedKinds = new Set(recs.map((r) => r.kind));
  const usedTriggers = new Set(recs.flatMap((r) => (r.el.eventDefinitions ?? [])
    .map((d) => TRIGGER[d.$type] ?? d.$type)));
  doc.glossary = {
    kinds: Object.fromEntries(Object.entries(gloss(KIND_GLOSS)).filter(([k]) => usedKinds.has(k))),
    triggers: Object.fromEntries(Object.entries(gloss(TRIGGER_GLOSS)).filter(([k]) => usedTriggers.has(k))),
    ...(Object.keys(notation).length ? { notation } : {}),
  };

  const outParticipants = [];
  const loose = [];
  for (const g of groups) {
    if (!g.part) {
      // процесс без участника: пула нет, узлы лежат прямо в корне документа
      loose.push(...g.lanes.flatMap((b) => b.recs), ...g.rest);
      continue;
    }
    const pe = {
      id: pid.get(g.part.id),
      name: g.part.name ? inline(g.part.name) : g.part.id,
      bpmn: bare(g.part.id),
    };
    if (g.proc) pe.process = g.proc.id;
    else pe.blackBox = true;
    emitMarks(pe, partParsed.get(g.part.id));
    const pNotes = notesByEl.get(g.part);
    if (pNotes?.length) pe.notes = pNotes.join('\n');
    if (g.lanes.length) {
      pe.lanes = g.lanes.map((b) => {
        const le = { id: laneId.get(b.lane.id), name: b.lane.name ? inline(b.lane.name) : b.lane.id };
        le.bpmn = bare(b.lane.id);
        emitMarks(le, laneParsed.get(b.lane.id));
        const lNotes = notesByEl.get(b.lane);
        if (lNotes?.length) le.notes = lNotes.join('\n');
        le.nodes = b.recs.map(emitNode);   // пустой массив — в дорожке пока нет шагов
        return le;
      });
      if (g.rest.length) pe.lanes.push({ nodes: g.rest.map(emitNode) });
    } else if (g.top.length) {
      pe.nodes = g.rest.map(emitNode);
    }
    outParticipants.push(pe);
  }

  if (outParticipants.length) doc.participants = outParticipants;
  if (loose.length) doc.nodes = loose.map(emitNode);

  // --- потоки сообщений между пулами ---------------------------------------
  // конец messageFlow — либо узел (n*), либо пул-«чёрный ящик» (p*)
  const endOf = (ref) => (!ref ? '' : pid.get(ref.id) ?? recByEl.get(ref)?.id ?? '');
  const messages = [];
  for (const f of collaboration?.messageFlows ?? []) {
    const from = endOf(f.sourceRef);
    const to = endOf(f.targetRef);
    if (!from || !to) {
      warnings.push(new Error(`messageFlow ${f.id}: неразрешимый конец ${f.sourceRef?.id ?? '—'} → ${f.targetRef?.id ?? '—'}`));
      continue;
    }
    const m = { id: `m${messages.length + 1}`, from, to };
    if (f.name) m.name = inline(f.name);
    messages.push(m);
  }
  if (messages.length) doc.messages = messages;
  if (Object.keys(data).length) doc.data = data;
  if (looseNotes.length) doc.looseNotes = looseNotes;
  if (Object.keys(flowMarks).length) doc.flowMarks = flowMarks;
  if (Object.keys(flowDocs).length) doc.flowDocs = flowDocs;

  // справка только о тех полях и флагах, что в документе действительно есть
  const used = collectKeys(doc, new Set());
  const fields = {};
  for (const f of FIELD_DOC) {
    if (f.any.some((k) => used.has(k))) fields[f.id] = f.text;
  }
  if (usedFlags.size) {
    fields.flags = `флаг присутствует — значит истина, отсутствует — ложь. ${FLAG_ORDER
      .filter((f) => usedFlags.has(f))
      .map((f) => `${f} — ${FLAG_DOC[f]}`).join('; ')}`;
  }
  // flags идёт последним: так справка читается сверху вниз по структуре узла
  doc.glossary.fields = fields;

  return {
    doc,
    warnings,
    stats: {
      nodes: recs.length,
      flows: flowsRaw.length,
      annotations: annotations.length,
      pools: participants.length,
      lanes: allLanes.length,
      messages: messages.length,
    },
  };
}

// Описание поля попадает в glossary.fields, только если поле реально встретилось
// в документе: у процесса без данных и эндпоинтов справка вдвое короче.
const FIELD_DOC = [
  { id: 'participants', any: ['participants', 'blackBox'], text: 'пул (участник collaboration): id — ключ p*, name — система или роль, bpmn — id без префикса Participant_, process — id процесса внутри пула, blackBox — пул без процесса («чёрный ящик»)' },
  { id: 'lanes', any: ['lanes'], text: 'дорожка пула: id — ключ l*, name — роль исполнителя, bpmn — id без префикса Lane_. Группа без id и name держит узлы, которым дорожка не назначена. У детей подпроцесса своей дорожки нет — роль наследуется от родителя' },
  { id: 'nodes', any: ['nodes'], text: 'узел процесса: id — ключ n*, bpmn — полный id элемента в .bpmn (по нему фигуру ищет style-bpmn-svg и по нему модель грепается), type — вид из glossary.kinds, после «/» триггер события из glossary.triggers, name — подпись, children — содержимое подпроцесса с тем же набором полей' },
  { id: 'from', any: ['from'], text: 'откуда входит поток: узел или массив узлов. Отсутствует у start (входа нет по нотации) и у boundary (привязка в on). Массив бывает только у шлюзов — слияние веток их работа; у прочего элемента это нарушение нотации: экспортёр предупреждает, check-bpmn проваливается' },
  { id: 'flows', any: ['flows'], text: 'исходящие потоки, массив массивов: [куда, подпись?, условие?, id перехода?]. Хвостовые слоты пишутся, только когда непустые. id перехода появляется, если у перехода есть маркеры или пояснения либо между этой парой узлов проведено несколько потоков, — по нему переход находится в flowMarks и flowDocs' },
  { id: 'on', any: ['on'], text: 'у boundary-события: узел, к границе которого оно привязано' },
  { id: 'chg', any: ['chg'], text: 'роль или роли маркера изменения из @chg; цвета ролей — в блоке chg: темы pdf-theme-rtk.yml. Двух ролей бывает две: одна строка при одной роли и массив при двух, где первая красит контур и внутренние фигуры, а вторая — фон и подпись' },
  { id: 'sides', any: ['sides'], text: 'на чьей стороне реализация: back и/или front, оба значения возможны одновременно' },
  { id: 'endpoint', any: ['endpoint'], text: 'операция из openapi/sur-<модуль>.yaml — ключ связи модели и спецификации; подробности x-front-db живут в YAML, а не здесь' },
  { id: 'opKind', any: ['opKind'], text: 'вид операции из @kind: INSERT | UPDATE, PROCEDURE и подобное' },
  { id: 'script', any: ['script'], text: 'внешний скрипт операции из @script' },
  { id: 'db', any: ['db', 'dbRead', 'dbWrite'], text: 'таблицы: db — без разделения, dbRead — читаемые (@db-read), dbWrite — изменяемые (@db-write). Обёртка редакции сохраняется как есть: edit-back(organization.employee)' },
  { id: 'err', any: ['err'], text: 'коды ошибок из @err' },
  { id: 'calls', any: ['calls'], text: 'id процесса, вызываемого callActivity или маркером @calls, в том числе из другого файла .bpmn' },
  { id: 'produces / consumes', any: ['produces', 'consumes'], text: 'объекты данных d*, которые узел создаёт (produces) или читает (consumes); имена — в блоке data' },
  { id: 'notes', any: ['notes'], text: 'авторские пояснения из текстовых аннотаций .bpmn, привязанные ассоциацией к этому узлу, пулу или дорожке' },
  { id: 'looseNotes', any: ['looseNotes'], text: 'авторские пояснения из текстовых аннотаций, которые не привязаны ассоциацией ни к узлу, ни к пулу, ни к дорожке' },
  { id: 'docs', any: ['docs'], text: 'пояснения архитектора из bpmn:documentation без @-маркеров; на диаграмме их не видно' },
  { id: 'messages', any: ['messages'], text: 'потоки сообщений между пулами: from/to — узел n* или пул p*, name — подпись' },
  { id: 'data', any: ['data'], text: 'd* -> имя объекта данных' },
  { id: 'flowMarks', any: ['flowMarks'], text: '@-маркеры переходов под их bpmn-ид; у узлов, пулов и дорожек маркеры разложены по полям самого элемента' },
  { id: 'flowDocs', any: ['flowDocs'], text: 'проза из bpmn:documentation переходов под их bpmn-ид' },
];

const FLAG_DOC = {
  tech: 'элемент технический, в бизнес-виде приглушается',
  loop: 'стандартный цикл',
  multiInstance: 'мультиэкземплярный цикл',
  drilldown: 'есть своя плоскость диаграммы, поэтому на общем полотне один бокс и bpmn-to-image детали не рисует',
  collapsed: 'свёрнут на диаграмме, но содержимое здесь есть',
  eventSub: 'подпроцесс запускается событием — обработка ошибок, а не шаг процесса',
  interrupting: 'у boundary: прерывает задачу, а не идёт параллельно с ней',
};
const FLAG_ORDER = ['tech', 'loop', 'multiInstance', 'drilldown', 'collapsed', 'eventSub', 'interrupting'];

// какие ключи реально встретились в документе — по ним фильтруется справка о полях
const collectKeys = (v, acc) => {
  if (Array.isArray(v)) {
    for (const x of v) collectKeys(x, acc);
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      acc.add(k);
      collectKeys(x, acc);
    }
  }
  return acc;
};

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h') || argv.length === 0) {
    process.stdout.write(USAGE);
    process.exitCode = argv.length === 0 ? 1 : 0;
    return;
  }
  const [input, output] = argv;
  const { doc, warnings, stats } = await convert(resolve(input));
  for (const w of warnings) process.stderr.write(`⚠ ${w.message ?? w}\n`);

  // редакция входит в имя файла, поэтому снимки редакций не перетирают друг друга
  const rev = fileSafe(doc.meta.revision ?? '');
  const stem = `${basename(input, '.bpmn')}${rev ? `_rev${rev}` : ''}`;
  // второй аргумент — каталог (тогда имя строится из редакции) или готовый путь к файлу;
  // без аргумента каталог по умолчанию — out/ рядом с bpmn/. Хвостовой разделитель
  // смотрим ДО resolve: тот его съедает, и несуществующий каталог иначе стал бы файлом.
  const asDir = !!output && (output.endsWith('/') || output.endsWith(sep)
    || isDir(resolve(output)));
  const target = output ? resolve(output) : join(dirname(resolve(input)), '..', 'out');
  const out = asDir ? join(target, `${stem}.json`) : target;

  await mkdir(dirname(out), { recursive: true });
  const json = JSON.stringify(doc);
  await writeFile(out, `${json}\n`);

  const kb = (Buffer.byteLength(json) / 1024).toFixed(1);
  const extra = [
    stats.pools > 1 ? `${stats.pools} пулов` : '',
    stats.lanes ? `${stats.lanes} дорожек` : '',
    stats.messages ? `${stats.messages} сообщений` : '',
  ].filter(Boolean).join(', ');
  process.stdout.write(`✔ ${stats.nodes} узлов, ${stats.flows} потоков, ${stats.annotations} аннотаций${extra ? `, ${extra}` : ''}${doc.meta.revision ? `, ред. ${doc.meta.revision}` : ''} → ${out} (${kb} КБ)\n`);
}

await main(process.argv.slice(2));
