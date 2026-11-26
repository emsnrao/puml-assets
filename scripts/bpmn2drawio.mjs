#!/usr/bin/env node
// bpmn2drawio — .bpmn -> .drawio: редактируемая копия бизнес-процесса для drawio.
//
// Зачем: Camunda Modeler и bpmn-js есть не у всех, а SVG внутри PDF на планшете до
// читаемого размера не увеличивается и не редактируется. drawio (app.diagrams.net в
// браузере или drawio desktop) открывает .drawio без установки, даёт комментарии,
// аннотации и мелкие правки фигур и подписей.
//
// Что берётся из .bpmn: только диаграммная информация (bpmndi — координаты, размеры,
// waypoint'ы, рамки подписей), типы элементов и их подписи. Каждый bpmndi:BPMNDiagram
// становится страницей .drawio, поэтому drill-down-подпроцессы не теряются: бокс
// подпроцесса со своей плоскостью получает ссылку data:page/id на свою страницу, а на
// странице подпроцесса появляется ссылка «назад».
//
// Чего конвертер НЕ делает намеренно: не читает zeebe/camunda-расширения, не разбирает
// @-маркеры в bpmn:documentation (описание переносится как есть в атрибут documentation —
// в drawio видно в подсказке при наведении и в «Edit Data»), не переставляет элементы и
// не перерисовывает макет. Зависимость только от нотации BPMN 2.0 и от имён стилей
// библиотеки drawio «BPMN 2.0», поэтому устаревает конвертер лишь вместе с drawio,
// а не вместе с каждой правкой процесса.
//
// Словарь соответствий ниже собран по двум первоисточникам:
//   * bpmn-js/lib/draw/BpmnRenderer.js — что именно рисует bpmn-js в SVG (обработчики
//     'bpmn:*', renderTaskMarkers, renderAssociation, renderSubProcess);
//   * drawio js/diagramly/sidebar/Sidebar-BPMN.js — те же стили, которые подставляет сама
//     drawio при перетаскивании фигуры из библиотеки «BPMN 2.0» (палитры Tasks/Events/
//     Gateways/General). Совпадение стилей с палитрой означает, что фигуру можно дальше
//     править штатными средствами drawio: панель формата показывает те же свойства.
//
// Неизвестный тип не роняет конвертер: элемент рисуется запасной фигурой, а в stderr
// уходит предупреждение — так процесс из другой модели или из будущей версии bpmn-js
// всё равно переносится, пусть и с упрощёнными фигурами.
//
// Использование:
//   node scripts/bpmn2drawio.mjs <input.bpmn> [output.drawio]
//
// Типовая команда:
//   npm --prefix ./src/sur-schemes run export:drawio -- bpmn/sur-bpmn-org.bpmn
//
// Без output.drawio результат пишется рядом с входом: <имя входа>.drawio.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { BpmnModdle } from 'bpmn-moddle';

const USAGE = `
bpmn2drawio — редактируемая копия бизнес-процесса из .bpmn в .drawio.

Переносит фигуры и подписи нотации BPMN 2.0 в родные фигуры библиотеки drawio
«BPMN 2.0», линии — в родные соединения drawio с точками из bpmndi. Каждая
bpmndi:BPMNDiagram становится отдельной страницей файла; подпроцесс с собственной
плоскостью (drill-down) остаётся на общей схеме боксом со ссылкой на свою страницу,
со страницы подпроцесса работает ссылка «назад».

Семантика процесса не разбирается: zeebe/camunda-расширения игнорируются, текст
bpmn:documentation переносится дословно в атрибут documentation ячейки (подсказка
при наведении и «Edit Data» в drawio). Макет не переставляется — координаты берутся
из bpmndi как есть.

Использование:
  node scripts/bpmn2drawio.mjs <input.bpmn> [output.drawio]

Типовая команда:
  npm --prefix ./src/sur-schemes run export:drawio -- bpmn/sur-bpmn-org.bpmn

Без output.drawio результат пишется рядом с входом: <имя входа>.drawio.
`;

// ============================================================
// СЛОВАРЬ: bpmn-js -> drawio «BPMN 2.0»
// ============================================================

// Базовые стили — дословно из палитры Sidebar-BPMN.js drawio. Массив points задаёт
// точки крепления линий (perimeter), чтобы стрелки цеплялись к фигуре как в bpmn-js.
const TASK_POINTS = 'points=[[0.25,0,0],[0.5,0,0],[0.75,0,0],[1,0.25,0],[1,0.5,0],[1,0.75,0],[0.75,1,0],[0.5,1,0],[0.25,1,0],[0,0.75,0],[0,0.5,0],[0,0.25,0]];';
const EVENT_POINTS = 'points=[[0.145,0.145,0],[0.5,0,0],[0.855,0.145,0],[1,0.5,0],[0.855,0.855,0],[0.5,1,0],[0.145,0.855,0],[0,0.5,0]];';
const GATEWAY_POINTS = 'points=[[0.25,0.25,0],[0.5,0,0],[0.75,0.25,0],[1,0.5,0],[0.75,0.75,0],[0.5,1,0],[0.25,0.75,0],[0,0.5,0]];';

// Задачи и подпроцессы: taskMarker — иконка типа задачи, bpmnShapeType — вид рамки
// (task | subprocess | transaction | call), isLoop* и isAdHoc — маркеры под рамкой.
const TASK_BASE = `${TASK_POINTS}shape=mxgraph.bpmn.task2;whiteSpace=wrap;rectStyle=rounded;size=10;html=1;container=1;expand=0;collapsible=0;fillColor=#ffffff;`;
// Подпись развёрнутого подпроцесса drawio держит вверху по центру — как bpmn-js
// ('center-top'); у обычной задачи подпись остаётся по центру фигуры
const TASK_EXPANDED_LABEL = 'verticalAlign=top;align=center;spacingTop=2;';

// События: outline — вид обводки (одинарная/двойная/пунктирная/толстая), symbol — значок
// определения события. Подпись внешняя, под фигурой (bpmn-js рисует её там же).
const EVENT_BASE = `${EVENT_POINTS}shape=mxgraph.bpmn.event;html=1;verticalLabelPosition=bottom;labelBackgroundColor=#ffffff;verticalAlign=top;align=center;perimeter=ellipsePerimeter;outlineConnect=0;aspect=fixed;fillColor=#ffffff;`;

// Шлюзы: gwType рисует маркер внутри ромба; inclusive и event-based в drawio собираются
// из outline/symbol (ровно как это делает палитра drawio).
const GATEWAY_BASE = `${GATEWAY_POINTS}shape=mxgraph.bpmn.gateway2;html=1;verticalLabelPosition=bottom;labelBackgroundColor=#ffffff;verticalAlign=top;align=center;perimeter=rhombusPerimeter;outlineConnect=0;fillColor=#ffffff;`;

// Объекты данных: bpmnTransferType рисует стрелку входа/выхода на «листе».
const DATA_BASE = 'shape=mxgraph.bpmn.data2;labelPosition=center;verticalLabelPosition=bottom;align=center;verticalAlign=top;size=15;html=1;whiteSpace=wrap;fillColor=#ffffff;';
const DATA_STORE = 'shape=datastore;html=1;labelPosition=center;verticalLabelPosition=bottom;align=center;verticalAlign=top;whiteSpace=wrap;fillColor=#ffffff;';

// Пулы и дорожки: в bpmn-js разделитель заголовка — 30 px, подпись повёрнута на 90°,
// в drawio это swimlane с horizontal=0 и startSize=30.
const POOL_BASE = 'swimlane;html=1;startSize=30;collapsible=0;whiteSpace=wrap;fontStyle=1;fillColor=#ffffff;swimlaneFillColor=#ffffff;';
const LANE_BASE = 'swimlane;html=1;startSize=30;collapsible=0;whiteSpace=wrap;fontStyle=0;fillColor=none;';
// Пул с participantMultiplicity (двойные скобки слева) рисует специальная фигура drawio
const POOL_COLLECTION = 'shape=mxgraph.bpmn.swimlane;html=1;startSize=30;collapsible=0;whiteSpace=wrap;fontStyle=1;fillColor=#ffffff;swimlaneFillColor=#ffffff;isCollection=1;';
// «Чёрный ящик» (пул без процесса) и свёрнутый пул: простой бокс с подписью по центру
const POOL_BLACKBOX = 'rounded=0;whiteSpace=wrap;html=1;strokeWidth=2;fillColor=#ffffff;';

// Текстовая аннотация: bpmn-js рисует скобку слева и текст справа от неё (TEXT_ANNOTATION
// path + подпись left-top). В drawio это partialRectangle с тремя сторонами из четырёх.
const ANNOTATION = 'shape=partialRectangle;top=1;left=1;bottom=1;right=0;fillColor=none;align=left;verticalAlign=top;spacingLeft=8;spacingTop=2;html=1;whiteSpace=wrap;rounded=0;';
// Группа: пунктирная рамка со скруглениями (dashPattern из палитры drawio)
const GROUP = `${TASK_POINTS}rounded=1;arcSize=10;dashed=1;dashPattern=8 3 1 3;fillColor=none;gradientColor=none;strokeWidth=2;html=1;whiteSpace=wrap;roundedPerimeter=1;verticalLabelPosition=top;verticalAlign=bottom;align=center;`;
// Запасная фигура для типа, которого нет в словаре
const FALLBACK_SHAPE = 'rounded=0;whiteSpace=wrap;html=1;fillColor=#ffffff;';

// Линии. Пунктир и наконечники — как в bpmn-js: sequenceFlow (сплошная, залитая
// стрелка), messageFlow (штрих 10/11, кружок-начало и открытая стрелка), association
// (точки 0/5, открытые стрелки по associationDirection).
const FLOW_BASE = 'html=1;rounded=0;jettySize=auto;endArrow=blockThin;endFill=1;startArrow=none;startFill=0;';
const FLOW_CONDITIONAL = 'startArrow=diamondThin;startFill=0;startSize=10;';
const FLOW_DEFAULT = 'startArrow=dash;startFill=0;startSize=6;';
const MESSAGE_FLOW = 'html=1;rounded=0;dashed=1;dashPattern=8 4;endArrow=blockThin;endFill=1;startArrow=oval;startFill=0;endSize=6;startSize=4;';
const ASSOC_BASE = 'html=1;rounded=0;dashed=1;dashPattern=1 4;endArrow=none;startArrow=none;endFill=0;startFill=0;endSize=6;startSize=6;';
const ASSOC_DIRECTED = 'endArrow=openThin;endFill=0;';
const ASSOC_BIDIRECTIONAL = 'startArrow=openThin;startFill=0;';
// Конверт сообщения в середине messageFlow (в bpmn-js — MESSAGE_FLOW_MARKER по середине)
const MESSAGE_ENVELOPE = 'shape=message;html=1;outlineConnect=0;labelPosition=left;verticalLabelPosition=middle;align=right;verticalAlign=middle;spacingRight=5;labelBackgroundColor=#ffffff;';
const FALLBACK_EDGE = 'html=1;rounded=0;endArrow=open;endFill=0;';

const EDGE_LABEL = 'edgeLabel;html=1;align=center;verticalAlign=middle;resizable=0;points=[];labelBackgroundColor=#ffffff;fontSize=11;';
// Внешние подписи (события, шлюзы, данные, группы) — отдельные текстовые ячейки ровно в
// рамках подписей из bpmndi: так текст стоит там, где его поставил автор, и не зависит от
// размера фигуры. fontSize=11 — размер внешних подписей в bpmn-js, при нём переносы строк
// совпадают с рамкой из bpmndi
const TEXT_LABEL = 'text;html=1;align=center;verticalAlign=middle;whiteSpace=wrap;rounded=0;fontSize=11;';
// Ссылка «назад» на родительскую страницу подпроцесса
const BACK_LINK = 'text;html=1;align=left;verticalAlign=middle;fontStyle=4;fontColor=#1A73E8;labelBackgroundColor=none;';

// Тип задачи -> taskMarker drawio (в bpmn-js этому соответствует иконка из PathMap:
// TASK_TYPE_SERVICE, TASK_TYPE_USER, ...). Порядок важен: проверяется сверху вниз
// через $instanceOf, поэтому частные типы стоят раньше общих.
const TASK_MARKERS = [
  ['bpmn:ServiceTask', 'service'],
  ['bpmn:UserTask', 'user'],
  ['bpmn:ScriptTask', 'script'],
  ['bpmn:ManualTask', 'manual'],
  ['bpmn:SendTask', 'send'],
  ['bpmn:ReceiveTask', 'receive'],
  ['bpmn:BusinessRuleTask', 'businessRule'],
];

// Вид шлюза -> gwType/outline/symbol drawio. Пустой ромб bpmn:Gateway — последняя строка.
const GATEWAYS = [
  ['bpmn:ExclusiveGateway', 'gwType=exclusive;outline=none;symbol=none;'],
  ['bpmn:ParallelGateway', 'gwType=parallel;outline=none;symbol=none;'],
  ['bpmn:ComplexGateway', 'gwType=complex;outline=none;symbol=none;'],
  // «или»-кольцо drawio рисует через outline=end, а круг event-based — через standard
  ['bpmn:InclusiveGateway', 'outline=end;symbol=general;'],
  ['bpmn:EventBasedGateway', 'outline=standard;symbol=general;'],
  ['bpmn:Gateway', 'outline=none;symbol=none;'],
];

// Определение события -> symbol drawio (в bpmn-js — обработчики 'bpmn:*EventDefinition'
// в renderEventIcon). Неизвестное определение -> 'general' (значка нет) + предупреждение.
const EVENT_SYMBOLS = {
  'bpmn:MessageEventDefinition': 'message',
  'bpmn:TimerEventDefinition': 'timer',
  'bpmn:EscalationEventDefinition': 'escalation',
  'bpmn:ConditionalEventDefinition': 'conditional',
  'bpmn:LinkEventDefinition': 'link',
  'bpmn:ErrorEventDefinition': 'error',
  'bpmn:CancelEventDefinition': 'cancel',
  'bpmn:CompensateEventDefinition': 'compensation',
  'bpmn:SignalEventDefinition': 'signal',
  'bpmn:MultipleEventDefinition': 'multiple',
  'bpmn:ParallelMultipleEventDefinition': 'parallelMultiple',
  'bpmn:TerminateEventDefinition': 'terminate',
};

// Вид обводки события: у bpmn-js это strokeWidth/strokeDasharray и второй круг
// (renderEvent, renderIntermediateEvent, 'bpmn:BoundaryEvent', 'bpmn:StartEvent').
const EVENT_OUTLINES = [
  ['bpmn:StartEvent', (el) => (el.isInterrupting === false ? 'eventNonint' : 'standard')],
  ['bpmn:EndEvent', () => 'end'],
  ['bpmn:IntermediateThrowEvent', () => 'throwing'],
  ['bpmn:IntermediateCatchEvent', () => 'catching'],
  ['bpmn:BoundaryEvent', (el) => (el.cancelActivity === false ? 'boundNonint' : 'boundInt')],
  ['bpmn:IntermediateEvent', () => 'catching'],
  ['bpmn:Event', () => 'standard'],
];

// ============================================================
// Мелкие помощники
// ============================================================

// XML-экранирование значения атрибута
const xml = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

// Подпись: drawio хранит её в value при html=1, поэтому перевод строки — это <br>,
// а сам value экранируется как атрибут (&lt;br&gt; в файле — норма для drawio)
const labelOf = (s) => xml(String(s ?? '').replace(/\r\n|\r|\n/g, '<br>'));

// Многострочный текст в атрибут: переводы строк только числовыми ссылками, иначе
// XML-парсер заменит их пробелами
const attrText = (s) => xml(String(s ?? '')).replace(/\r\n|\r|\n/g, '&#10;');

const n = (v) => {
  const x = Number(v);
  if (!Number.isFinite(x)) return '0';
  return String(Math.round(x * 100) / 100);
};

// сторона фигуры не может быть нулевой: drawio такую ячейку не рисует
const size = (v) => Math.max(1, Number(v) || 1);

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// id ячейки: bpmn-id удобен для отладки и стабилен между пересборками, но «0» и «1»
// заняты корнем и слоем drawio
const cellId = (id) => (id === '0' || id === '1' ? `x-${id}` : id);

const is = (el, type) => !!el && typeof el.$instanceOf === 'function' && el.$instanceOf(type);

// первое правило словаря, подходящее элементу по иерархии типов
const firstRule = (el, rules) => rules.find(([type]) => is(el, type))?.[1];

// bpmn-moddle кладёт атрибуты чужих пространств имён (color:, bioc:) в $attrs
const diAttr = (obj, ...names) => {
  if (!obj) return '';
  for (const name of names) {
    const v = obj[name] ?? obj.$attrs?.[name];
    if (v) return String(v);
  }
  return '';
};

// цвет в стиле drawio принимает #RGB/#RRGGBB и rgb(...); прочее отбрасываем,
// чтобы не сломать стиль фигурой речи из модели
const color = (v) => {
  if (!v) return '';
  const s = v.trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  const m = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(s);
  if (m) return `#${[1, 2, 3].map((i) => clamp(+m[i], 0, 255).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  return '';
};

// ============================================================
// Разбор .bpmn
// ============================================================

// Подпись элемента по правилам bpmn-js (LabelUtil.getLabelAttr): у потоков и дорожек —
// name, у аннотации — text, у группы — значение категории
function elementLabel(el) {
  if (!el) return '';
  if (is(el, 'bpmn:TextAnnotation')) return el.text ?? '';
  if (is(el, 'bpmn:Group')) return el.categoryValueRef?.value ?? '';
  return el.name ?? '';
}

// bpmn:documentation переносится дословно: это единственное, что конвертер берёт
// из семантики, и только чтобы не потерять пояснения автора
function documentation(el) {
  const docs = el?.documentation;
  if (!Array.isArray(docs)) return '';
  return docs.map((d) => d.text ?? '').join('\n').trim();
}

// раскрыт ли элемент на диаграмме — правила bpmn-js DiUtil.isExpanded
function isExpanded(el, di, hasPlane) {
  if (is(el, 'bpmn:CallActivity')) return false;
  if (is(el, 'bpmn:SubProcess')) return hasPlane || di?.isExpanded === true;
  if (is(el, 'bpmn:Participant')) return !!el.processRef;
  return true;
}

const isHorizontal = (el, di) => {
  if (!is(el, 'bpmn:Participant') && !is(el, 'bpmn:Lane')) return true;
  return di?.isHorizontal !== false;
};

// значок определения события; несколько определений bpmn-js рисует как multiple
function eventSymbol(el, warn) {
  const defs = el.eventDefinitions ?? [];
  if (!defs.length) return 'general';
  if (defs.length > 1) {
    return defs.some((d) => d.$type === 'bpmn:ParallelMultipleEventDefinition') ? 'parallelMultiple' : 'multiple';
  }
  const symbol = EVENT_SYMBOLS[defs[0].$type];
  if (!symbol) {
    warn(`${el.id}: неизвестное определение события ${defs[0].$type} — рисуется без значка`);
    return 'general';
  }
  return symbol;
}

// маркеры под задачей — правила bpmn-js renderTaskMarkers
function activityMarkers(el, expanded, warn) {
  const parts = [];
  const marker = firstRule(el, TASK_MARKERS);
  if (!marker && el.$type !== 'bpmn:Task' && !is(el, 'bpmn:SubProcess') && !is(el, 'bpmn:CallActivity')) {
    warn(`${el.id}: неизвестный вид задачи ${el.$type} — рисуется как обычная задача`);
  }
  parts.push(`taskMarker=${marker ?? 'abstract'};`);

  if (is(el, 'bpmn:CallActivity')) parts.push('bpmnShapeType=call;');
  else if (is(el, 'bpmn:Transaction')) parts.push('bpmnShapeType=transaction;');
  // bpmnShapeType=subprocess у drawio рисует рамку пунктиром, а bpmn-js — сплошной,
  // поэтому подпроцесс остаётся задачей-контейнером: рамка совпадает с исходной, а смысл
  // читаем по вложенным фигурам и ссылке на страницу drill-down

  const loop = el.loopCharacteristics;
  if (loop) {
    // isSequential отсутствует у StandardLoopCharacteristics — это маркер обычного цикла
    if (loop.isSequential === undefined) parts.push('isLoopStandard=1;');
    else if (loop.isSequential === false) parts.push('isLoopMultiParallel=1;');
    else parts.push('isLoopMultiSeq=1;');
  }
  if (el.isForCompensation) parts.push('isLoopComp=1;');
  if (is(el, 'bpmn:AdHocSubProcess')) parts.push('isAdHoc=1;');
  // [+] свёрнутого подпроцесса и callActivity (bpmn-js добавляет SubProcessMarker)
  if (!expanded && (is(el, 'bpmn:SubProcess') || is(el, 'bpmn:CallActivity'))) parts.push('isLoopSub=1;');

  // event-подпроцесс: bpmn-js рисует пунктирную рамку, а у свёрнутого — значок
  // единственного стартового события внутри
  if (el.triggeredByEvent === true) {
    if (expanded) parts.push('dashed=1;dashPattern=1 4;strokeWidth=2;');
    else {
      const start = (el.flowElements ?? []).find((e) => is(e, 'bpmn:StartEvent'));
      if (start) {
        parts.push(`outline=${start.isInterrupting === false ? 'eventNonint' : 'eventInt'};symbol=${eventSymbol(start, warn)};`);
      }
    }
  }
  return parts.join('');
}

// стиль вершины по типу элемента; container — может ли фигура быть родителем других
function vertexStyle(el, di, expanded, warn) {
  const parts = [];
  let container = false;

  if (is(el, 'bpmn:Activity')) {
    parts.push(TASK_BASE, activityMarkers(el, expanded, warn));
    container = expanded && is(el, 'bpmn:SubProcess');
    if (container) parts.push(TASK_EXPANDED_LABEL);
  } else if (is(el, 'bpmn:Event')) {
    const outline = firstRule(el, EVENT_OUTLINES.map(([t, f]) => [t, f(el)])) ?? 'standard';
    parts.push(EVENT_BASE, `outline=${outline};symbol=${eventSymbol(el, warn)};`);
  } else if (is(el, 'bpmn:Gateway')) {
    const gw = firstRule(el, GATEWAYS);
    if (!gw) warn(`${el.id}: неизвестный вид шлюза ${el.$type} — рисуется пустой ромб`);
    parts.push(GATEWAY_BASE, gw ?? 'outline=none;symbol=none;');
    if (is(el, 'bpmn:EventBasedGateway') && el.eventGatewayType === 'Parallel') {
      warn(`${el.id}: параллельный event-based шлюз в drawio рисуется как обычный event-based`);
    }
  } else if (is(el, 'bpmn:Participant')) {
    container = expanded;
    if (!expanded) parts.push(POOL_BLACKBOX);
    else if (el.participantMultiplicity) parts.push(POOL_COLLECTION, `${isHorizontal(el, di) ? 'horizontal=0;' : 'horizontal=1;'}`);
    else parts.push(POOL_BASE, `${isHorizontal(el, di) ? 'horizontal=0;' : 'horizontal=1;'}`);
  } else if (is(el, 'bpmn:Lane')) {
    container = true;
    parts.push(LANE_BASE, `${isHorizontal(el, di) ? 'horizontal=0;' : 'horizontal=1;'}`);
  } else if (is(el, 'bpmn:DataStoreReference')) {
    parts.push(DATA_STORE);
  } else if (is(el, 'bpmn:DataObjectReference') || is(el, 'bpmn:DataObject')
    || is(el, 'bpmn:DataInput') || is(el, 'bpmn:DataOutput')) {
    const transfer = is(el, 'bpmn:DataInput') ? 'input' : is(el, 'bpmn:DataOutput') ? 'output' : 'none';
    parts.push(DATA_BASE, `bpmnTransferType=${transfer};`);
    // isCollection живёт либо на ссылке, либо на объекте данных за ней
    if (el.isCollection || el.dataObjectRef?.isCollection) parts.push('isCollection=1;');
  } else if (is(el, 'bpmn:TextAnnotation')) {
    parts.push(ANNOTATION);
  } else if (is(el, 'bpmn:Group')) {
    parts.push(GROUP);
  } else {
    warn(`${el.id}: нет соответствия в drawio для ${el.$type} — нарисован прямоугольником`);
    parts.push(FALLBACK_SHAPE);
  }

  // цвета bpmn-js: color:background-color/color:border-color имеют приоритет над bioc:
  const fill = color(diAttr(di, 'color:background-color', 'bioc:fill'));
  const stroke = color(diAttr(di, 'color:border-color', 'bioc:stroke'));
  const font = color(diAttr(di?.label, 'color:color'));
  if (fill) parts.push(`fillColor=${fill};`);
  if (stroke) parts.push(`strokeColor=${stroke};`);
  if (font) parts.push(`fontColor=${font};`);

  return { style: parts.join(''), container };
}

// стиль соединения по типу; startMarker зависит от условия и потока по умолчанию
// (правила bpmn-js 'bpmn:SequenceFlow')
function edgeStyle(el, warn) {
  if (is(el, 'bpmn:SequenceFlow')) {
    const parts = [FLOW_BASE];
    const src = el.sourceRef;
    if (el.conditionExpression && is(src, 'bpmn:Activity')) parts.push(FLOW_CONDITIONAL);
    else if (src && (is(src, 'bpmn:Gateway') || is(src, 'bpmn:Activity')) && src.default?.id === el.id) parts.push(FLOW_DEFAULT);
    return { style: parts.join(''), envelope: false };
  }
  if (is(el, 'bpmn:MessageFlow')) {
    // конверт bpmn-js рисует только при непустом messageRef
    return { style: MESSAGE_FLOW, envelope: !!el.messageRef };
  }
  if (is(el, 'bpmn:DataInputAssociation') || is(el, 'bpmn:DataOutputAssociation')) {
    return { style: ASSOC_BASE + ASSOC_DIRECTED, envelope: false };
  }
  if (is(el, 'bpmn:Association')) {
    const dir = el.associationDirection;
    let style = ASSOC_BASE;
    if (dir === 'One' || dir === 'Both') style += ASSOC_DIRECTED;
    if (dir === 'Both') style += ASSOC_BIDIRECTIONAL;
    return { style, envelope: false };
  }
  warn(`${el.id ?? '—'}: нет соответствия в drawio для ${el.$type} — нарисован обычной линией`);
  return { style: FALLBACK_EDGE, envelope: false };
}

// подпись потока: name, а у messageFlow без name bpmn-js берёт имя сообщения
const edgeLabel = (el) => elementLabel(el) || (is(el, 'bpmn:MessageFlow') ? el.messageRef?.name ?? '' : '');

// Типы с внешней подписью в bpmn-js (LabelUtil.isLabelExternal); потоки разобраны
// отдельно как линии, задачи и подпроцессы держат подпись внутри фигуры
const isExternalLabel = (el) => is(el, 'bpmn:Event') || is(el, 'bpmn:Gateway')
  || is(el, 'bpmn:DataStoreReference') || is(el, 'bpmn:DataObjectReference')
  || is(el, 'bpmn:DataInput') || is(el, 'bpmn:DataOutput') || is(el, 'bpmn:Group');

// ============================================================
// Сборка mxGraphModel одной страницы
// ============================================================

// положение подписи вдоль линии: drawio хранит его как x ∈ [-1, 1] (0 — середина)
// плюс offset в пикселях. Ищем ближайшую точку ломаной к центру рамки подписи из bpmndi.
function labelPlacement(points, bounds) {
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  const segs = [];
  let total = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const dx = points[i + 1].x - points[i].x;
    const dy = points[i + 1].y - points[i].y;
    const len = Math.hypot(dx, dy);
    segs.push({ at: total, len, dx, dy, i });
    total += len;
  }
  if (!total) return { x: 0, dx: cx - points[0].x, dy: cy - points[0].y };

  let best = { dist: 0, d: Infinity, x: points[0].x, y: points[0].y };
  for (const s of segs) {
    if (!s.len) continue;
    const t = clamp(((cx - points[s.i].x) * s.dx + (cy - points[s.i].y) * s.dy) / (s.len * s.len), 0, 1);
    const px = points[s.i].x + s.dx * t;
    const py = points[s.i].y + s.dy * t;
    const d = Math.hypot(cx - px, cy - py);
    if (d < best.d) best = { dist: s.at + s.len * t, d, x: px, y: py };
  }
  return { x: clamp((best.dist / total) * 2 - 1, -1, 1), dx: cx - best.x, dy: cy - best.y };
}

// направление крепления линии к фигуре по первому/последнему сегменту waypoint'ов:
// выход — сторона, куда направлен первый сегмент; вход — сторона, ОТКУДА приходит
// последний (то есть противоположная его направлению)
function anchors(points) {
  const dirSide = (dx, dy) => (Math.abs(dx) >= Math.abs(dy)
    ? (dx >= 0 ? [1, 0.5] : [0, 0.5])
    : (dy >= 0 ? [0.5, 1] : [0.5, 0]));
  const a = points[0];
  const b = points[points.length - 1];
  const prev = points[points.length - 2] ?? a;
  const [ex, ey] = points.length > 1 ? dirSide(points[1].x - a.x, points[1].y - a.y) : [null, null];
  const [nx, ny] = points.length > 1 ? dirSide(b.x - prev.x, b.y - prev.y) : [null, null];
  return {
    exit: ex === null ? null : [ex, ey],
    entry: nx === null ? null : [1 - nx, 1 - ny],
  };
}

// Ячейка drawio. Ссылка и описание требуют формы UserObject (drawio хранит их
// атрибутами узла значения ячейки, а не атрибутами mxCell).
function vertex({ id, label, style, x, y, w, h, parent, link, doc }) {
  const geometry = `<mxGeometry x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" as="geometry"/>`;
  const attrs = `style="${style}" vertex="1" parent="${parent}"`;
  if (!link && !doc) return `<mxCell id="${xml(cellId(id))}" value="${label}" ${attrs}>${geometry}</mxCell>`;
  const extra = `${link ? ` link="${xml(link)}"` : ''}${doc ? ` documentation="${attrText(doc)}"` : ''}`;
  return `<UserObject label="${label}"${extra} id="${xml(cellId(id))}"><mxCell ${attrs}>${geometry}</mxCell></UserObject>`;
}

// Концы линии. У data-ассоциаций Camunda Modeler часто не пишет тот конец, которым
// владеет элемент (sourceRef у dataOutputAssociation), — его заменяет $parent.
// sourceRef у dataInputAssociation по спецификации список, поэтому берётся первым.
function edgeEnds(el, drawn, warn) {
  const src = Array.isArray(el.sourceRef) ? el.sourceRef[0] : el.sourceRef;
  let source = src?.id ?? '';
  let target = el.targetRef?.id ?? '';
  if (!source && is(el, 'bpmn:DataOutputAssociation')) source = el.$parent?.id ?? '';
  if (!target && is(el, 'bpmn:DataInputAssociation')) target = el.$parent?.id ?? '';
  // конец мог не попасть на эту страницу (нет координат или лежит в другой плоскости):
  // линию всё равно рисуем, просто её конец «плавает» в точке из bpmndi
  if (source && !drawn.has(source)) { warn(`${el.id}: начало ${source} не нарисовано на этой странице — конец закреплён точкой`); source = ''; }
  if (target && !drawn.has(target)) { warn(`${el.id}: конец ${target} не нарисован на этой странице — конец закреплён точкой`); target = ''; }
  return { source, target };
}

function edge({ id, label, style, source, target, points, link, doc }) {
  const middle = points.slice(1, -1);
  const fixed = [
    source ? '' : `<mxPoint x="${n(points[0].x)}" y="${n(points[0].y)}" as="sourcePoint"/>`,
    target ? '' : `<mxPoint x="${n(points.at(-1).x)}" y="${n(points.at(-1).y)}" as="targetPoint"/>`,
  ].join('');
  const inner = fixed + (middle.length
    ? `<Array as="points">${middle.map((p) => `<mxPoint x="${n(p.x)}" y="${n(p.y)}"/>`).join('')}</Array>`
    : '');
  const { exit, entry } = anchors(points);
  const anchorStyle = [
    exit && source ? `exitX=${exit[0]};exitY=${exit[1]};exitDx=0;exitDy=0;` : '',
    entry && target ? `entryX=${entry[0]};entryY=${entry[1]};entryDx=0;entryDy=0;` : '',
  ].join('');
  const ends = `${source ? ` source="${xml(cellId(source))}"` : ''}${target ? ` target="${xml(cellId(target))}"` : ''}`;
  const attrs = `style="${style}${anchorStyle}" edge="1" parent="1"${ends}`;
  const geometry = `<mxGeometry relative="1" as="geometry">${inner}</mxGeometry>`;
  if (!link && !doc) return `<mxCell id="${xml(cellId(id))}" value="${label}" ${attrs}>${geometry}</mxCell>`;
  const extra = `${link ? ` link="${xml(link)}"` : ''}${doc ? ` documentation="${attrText(doc)}"` : ''}`;
  return `<UserObject label="${label}"${extra} id="${xml(cellId(id))}"><mxCell ${attrs}>${geometry}</mxCell></UserObject>`;
}

// конверт сообщения на середине messageFlow — дочерняя ячейка линии (приём из палитры drawio)
const envelopeCell = (edgeId) => `<mxCell id="${xml(cellId(edgeId))}_msg" value="" style="${MESSAGE_ENVELOPE}" vertex="1" connectable="0" parent="${xml(cellId(edgeId))}"><mxGeometry x="0" y="0" width="24" height="16" relative="1" as="geometry"><mxPoint x="0" y="0" as="offset"/></mxGeometry></mxCell>`;

const labelCell = (edgeId, label, place, bounds) => `<mxCell id="${xml(cellId(edgeId))}_label" value="${label}" style="${EDGE_LABEL}" vertex="1" connectable="0" parent="${xml(cellId(edgeId))}">`
  + `<mxGeometry x="${n(place.x)}" y="0" width="${n(size(bounds.width))}" height="${n(size(bounds.height))}" relative="1" as="geometry">`
  + `<mxPoint x="${n(place.dx)}" y="${n(place.dy)}" as="offset"/></mxGeometry></mxCell>`;

// Отдельный текст внешней подписи: дочерняя ячейка фигуры, поэтому едет вместе с ней,
// но редактируется и переставляется как самостоятельный текст — как принято делать в drawio
// вручную. Координаты рамки подписи из bpmndi переводятся в систему координат фигуры
const textLabelCell = (shapeId, label, bounds, sx, sy) => `<mxCell id="${xml(cellId(shapeId))}_label" value="${label}" style="${TEXT_LABEL}" vertex="1" parent="${xml(cellId(shapeId))}">`
  + `<mxGeometry x="${n(bounds.x - sx)}" y="${n(bounds.y - sy)}" width="${n(size(bounds.width))}" height="${n(size(bounds.height))}" as="geometry"/></mxCell>`;

// одна bpmndi:BPMNDiagram -> одна страница .drawio
function buildPage(planeElements, ctx) {
  const shapes = [];
  const edges = [];
  const seen = new Set();

  for (const pe of planeElements) {
    const el = pe.bpmnElement;
    if (!el || typeof el !== 'object') {
      ctx.warn(`${pe.id ?? pe.$type}: элемент без bpmnElement — пропущен`);
      continue;
    }
    if (seen.has(el.id)) {
      ctx.warn(`${el.id}: встречается в плоскости дважды — взят первый`);
      continue;
    }
    seen.add(el.id);

    if (pe.$type === 'bpmndi:BPMNShape') {
      const b = pe.bounds;
      if (!b) { ctx.warn(`${el.id}: у BPMNShape нет dc:Bounds — фигура пропущена`); continue; }
      shapes.push({
        id: el.id, el, di: pe,
        x: +b.x || 0, y: +b.y || 0, w: size(b.width), h: size(b.height),
        expanded: isExpanded(el, pe, ctx.planeOf.has(el.id)),
      });
    } else if (pe.$type === 'bpmndi:BPMNEdge') {
      const points = (pe.waypoint ?? []).map((p) => ({ x: +p.x || 0, y: +p.y || 0 }));
      if (points.length < 2) { ctx.warn(`${el.id}: у BPMNEdge меньше двух waypoint — линия пропущена`); continue; }
      edges.push({ id: el.id, el, di: pe, points });
    } else {
      ctx.warn(`${el.id}: неизвестный элемент bpmndi (${pe.$type}) — пропущен`);
    }
  }

  // контейнеры: пулы, дорожки и развёрнутые подпроцессы. Родитель фигуры — наименьший
  // по площади контейнер, который содержит её центр и сам крупнее неё. Условие «крупнее»
  // обязательно: центр пула попадает в одну из его дорожек, и без него пул вложился бы
  // в собственную дорожку. Правило чисто геометрическое, поэтому не зависит от того,
  // как модель разложена по process/laneSet.
  const area = (s) => s.w * s.h;
  const containers = shapes
    .map((s) => ({ s, ...vertexStyle(s.el, s.di, s.expanded, ctx.warn) }))
    .filter((c) => c.container)
    .sort((a, b) => area(a.s) - area(b.s));

  const parentOf = (s) => {
    const cx = s.x + s.w / 2;
    const cy = s.y + s.h / 2;
    for (const c of containers) {
      if (c.s.id === s.id || area(c.s) <= area(s)) continue;
      if (cx > c.s.x && cx < c.s.x + c.s.w && cy > c.s.y && cy < c.s.y + c.s.h) return c.s;
    }
    return null;
  };

  const out = [];
  const drawn = new Map();   // id -> ячейка (для статистики и ссылок)
  let linked = 0;

  // 1. контейнеры: родитель раньше детей (площадь родителя всегда больше), потому что
  // декодер drawio разбирает ячейки по порядку и parent должен быть объявлен первым
  for (const c of [...containers].reverse()) {
    const parent = parentOf(c.s);
    const link = ctx.pageLink(c.s.el.id);
    if (link) linked++;
    out.push(vertex({
      id: c.s.id, label: labelOf(elementLabel(c.s.el)), style: c.style,
      x: parent ? c.s.x - parent.x : c.s.x, y: parent ? c.s.y - parent.y : c.s.y,
      w: c.s.w, h: c.s.h, parent: parent ? cellId(parent.id) : '1',
      link, doc: documentation(c.s.el),
    }));
    drawn.set(c.s.id, true);
  }

  // 2. группы и аннотации — под фигурами, чтобы не перекрывать их
  const rest = shapes.filter((s) => !drawn.has(s.id));
  const behind = rest.filter((s) => is(s.el, 'bpmn:Group'));
  const others = rest.filter((s) => !is(s.el, 'bpmn:Group'));
  for (const s of [...behind, ...others]) {
    const { style } = vertexStyle(s.el, s.di, s.expanded, ctx.warn);
    const parent = parentOf(s);
    const link = ctx.pageLink(s.el.id);
    if (link) linked++;
    const name = elementLabel(s.el);
    const lb = s.di.label?.bounds;
    // внешняя подпись — отдельным текстом в координатах bpmndi; если рамки подписи в
    // модели нет (моделер не сохранил), подпись остаётся на фигуре, чтобы не потерять текст
    const external = isExternalLabel(s.el) && name && lb && +lb.width > 0;
    out.push(vertex({
      id: s.id, label: external ? '' : labelOf(name), style,
      x: parent ? s.x - parent.x : s.x, y: parent ? s.y - parent.y : s.y,
      w: s.w, h: s.h, parent: parent ? cellId(parent.id) : '1',
      link, doc: documentation(s.el),
    }));
    if (external) out.push(textLabelCell(s.id, labelOf(name), lb, s.x, s.y));
    drawn.set(s.id, true);
  }

  // 3. линии: родитель — корневой слой, координаты абсолютные (drawio сам разрешает
  //    концы в любых контейнерах). Подпись линии — её дочерняя ячейка и рисуется сразу
  //    за своей линией, поэтому подпись короткого ответвления ляжет поверх длинной
  //    «магистрали» только если магистраль объявлена раньше: сортировка по убыванию
  //    длины линии даёт ровно такой порядок и убирает линии из чужих подписей
  const lengthOf = (e) => e.points.slice(1)
    .reduce((acc, p, i) => acc + Math.hypot(p.x - e.points[i].x, p.y - e.points[i].y), 0);
  for (const e of [...edges].sort((a, b) => lengthOf(b) - lengthOf(a))) {
    const { style, envelope } = edgeStyle(e.el, ctx.warn);
    const { source, target } = edgeEnds(e.el, drawn, ctx.warn);
    const name = edgeLabel(e.el);
    const lb = e.di.label?.bounds;
    const hasLabelCell = !!name && lb && +lb.width > 0;
    // подпись линии — отдельная ячейка в координатах bpmndi; собственное value линии
    // оставляем пустым, иначе drawio нарисует текст дважды: по центру линии и в рамке
    const label = hasLabelCell ? '' : labelOf(name);
    const link = ctx.pageLink(e.el.id);
    if (link) linked++;
    out.push(edge({ id: e.id, label, style, source, target, points: e.points, link, doc: documentation(e.el) }));
    if (envelope) out.push(envelopeCell(e.id));
    if (hasLabelCell) out.push(labelCell(e.id, labelOf(name), labelPlacement(e.points, lb), lb));
  }

  return { cells: out, shapes: shapes.length, edges: edges.length, linked, bounds: boundsOf(shapes, edges) };
}

// габариты страницы по фигурам и линиям — для ссылки «назад» и pageWidth/pageHeight
function boundsOf(shapes, edges) {
  const xs = [];
  const ys = [];
  for (const s of shapes) { xs.push(s.x, s.x + s.w); ys.push(s.y, s.y + s.h); }
  for (const e of edges) for (const p of e.points) { xs.push(p.x); ys.push(p.y); }
  if (!xs.length) return { x: 0, y: 0, w: 800, h: 600 };
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

// ============================================================
// Файл .drawio
// ============================================================

const PAGE_LINK = (id) => `data:page/id,${id}`;
const safeId = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, '_');

function pageShell(pageId, name, bounds, cells) {
  // page=0: у процесса нет «листов», полотно бесконечное — как в bpmn-js
  const back = pageId.backTo
    ? vertex({
      id: `${pageId.id}-back`, label: labelOf(`↩ ${pageId.backName}`), style: BACK_LINK,
      x: bounds.x, y: bounds.y - 40, w: Math.min(360, Math.max(120, bounds.w / 4)), h: 26,
      parent: '1', link: PAGE_LINK(pageId.backTo),
    })
    : '';
  return `  <diagram id="${xml(pageId.id)}" name="${xml(name)}">
    <mxGraphModel dx="1422" dy="800" grid="0" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="0" pageScale="1" pageWidth="${n(Math.max(1, Math.round(bounds.w + 200)))}" pageHeight="${n(Math.max(1, Math.round(bounds.h + 200)))}" math="0" shadow="0">
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        ${back}
        ${cells.join('\n        ')}
      </root>
    </mxGraphModel>
  </diagram>`;
}

async function convert(file) {
  const moddle = new BpmnModdle();
  const xmlText = await readFile(file, 'utf8');
  const { rootElement, warnings } = await moddle.fromXML(xmlText, 'bpmn:Definitions');
  const diagrams = rootElement.diagrams ?? [];
  if (!diagrams.length) {
    throw new Error(`${file}: нет ни одного bpmndi:BPMNDiagram — координат нет, рисовать нечего`);
  }

  // страница подпроцесса: плоскость drill-down ссылается на свой подпроцесс
  const planeOf = new Map();   // id подпроцесса -> id страницы
  const pageOfPlane = new Map();
  diagrams.forEach((d, i) => {
    const el = d.plane?.bpmnElement;
    const id = safeId(el?.id ?? `page-${i + 1}`);
    pageOfPlane.set(i, id);
    if (el && i > 0) planeOf.set(el.id, id);
  });
  // родительская страница подпроцесса — та, на которой нарисован его бокс
  const backTo = new Map();
  for (const [i, d] of diagrams.entries()) {
    if (i === 0) continue;
    const sub = d.plane?.bpmnElement;
    if (!sub) continue;
    for (const [j, other] of diagrams.entries()) {
      if (j === i) continue;
      const found = (other.plane?.planeElement ?? []).some((pe) => pe.bpmnElement?.id === sub.id);
      if (found) { backTo.set(i, { page: pageOfPlane.get(j), name: pageName(other, j, file) }); break; }
    }
  }

  const pages = [];
  const stats = { shapes: 0, edges: 0, links: 0 };
  for (const [i, d] of diagrams.entries()) {
    const ctx = {
      planeOf,
      warn: (m) => warnings.push(new Error(m)),
      // ссылка на страницу подпроцесса — только для элемента с собственной плоскостью
      pageLink: (id) => (planeOf.has(id) ? PAGE_LINK(planeOf.get(id)) : null),
    };
    const { cells, shapes, edges, linked, bounds } = buildPage(d.plane?.planeElement ?? [], ctx);
    stats.shapes += shapes;
    stats.edges += edges;
    stats.links += linked;
    const name = pageName(d, i, file);
    pages.push(pageShell({ id: pageOfPlane.get(i), backTo: backTo.get(i)?.page, backName: backTo.get(i)?.name }, name, bounds, cells));
  }

  return {
    xml: `<mxfile host="sur-analytics/bpmn2drawio" type="device">\n${pages.join('\n')}\n</mxfile>\n`,
    warnings,
    pages: pages.length,
    stats,
  };
}

// имя страницы: подпись элемента плоскости, иначе имя процесса, иначе имя файла
function pageName(diagram, index, file) {
  const el = diagram.plane?.bpmnElement;
  const own = elementLabel(el);
  if (own) return own.replace(/\s*\n\s*/g, ' ').slice(0, 60);
  if (index === 0) {
    const process = is(el, 'bpmn:Collaboration')
      ? el.participants?.find((p) => p.processRef)?.processRef
      : el;
    const name = elementLabel(process);
    if (name) return name.replace(/\s*\n\s*/g, ' ').slice(0, 60);
    return basename(file, '.bpmn');
  }
  return el?.id ?? `Страница ${index + 1}`;
}

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h') || argv.length === 0) {
    process.stdout.write(USAGE);
    process.exitCode = argv.length === 0 ? 1 : 0;
    return;
  }
  const [input, output] = argv.filter((a) => !a.startsWith('--'));
  const src = resolve(input);
  const out = resolve(output ?? `${dirname(src)}/${basename(src, '.bpmn')}.drawio`);

  const { xml: text, warnings, pages, stats } = await convert(src);
  for (const w of warnings) process.stderr.write(`⚠ ${w.message ?? w}\n`);

  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, text);
  process.stdout.write(`✔ ${pages} стр., ${stats.shapes} фигур, ${stats.edges} линий, ${stats.links} ссылок на подпроцессы, предупреждений: ${warnings.length} → ${out} (${(Buffer.byteLength(text) / 1024).toFixed(1)} КБ)\n`);
}

await main(process.argv.slice(2));
