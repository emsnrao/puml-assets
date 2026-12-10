#!/usr/bin/env node
// Снятие принятых маркеров @chg из .bpmn на месте: XML режется только внутри
// <bpmn:documentation>, а до записи результат трижды сверяется с bpmn-moddle.
import { readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { BpmnModdle } from 'bpmn-moddle';

// Принятая правка перестаёт быть изменением: роль снимается, сам элемент остаётся.
// ask (вопрос к обсуждению), delete (к удалению) и critical (важное) принятыми не
// считаются и живут до отдельного решения; edit-back и edit-front означают
// «приведено в соответствие с бэком/фронтом», поэтому снимаются вместе с new/edit.
const DROP_DEFAULT = ['new', 'edit', 'edit-back', 'edit-front'];
// роли блока chg: темы pdf-theme-rtk.yml — прочее в строке @chg похоже на опечатку
const KNOWN_ROLES = ['new', 'edit', 'edit-back', 'edit-front', 'critical', 'delete', 'ask'];

const USAGE = `
clean-bpmn-chg — снятие принятых маркеров @chg из .bpmn на месте.

Маркер «@chg <роль>» в bpmn:documentation красит элемент в цвет роли из блока chg:
темы pdf-theme-rtk.yml. Когда правка принята, цвет уже врёт, а вычищать строки
руками в моделире долго. Цель снимает роли из списка --drop (по умолчанию
${DROP_DEFAULT.join(', ')}) и оставляет ask, delete и critical.

Что именно правится:
  · строка-маркер снимается целиком, остальные строки documentation остаются
    побайтово прежними: entity (&#10;, &gt;) и проза не перекодируются;
  · проза под снятым маркером сохраняется — теряется только цвет роли;
  · пустая строка сразу за снятым маркером съедается, если иначе она стала бы
    первой в documentation или удвоилась бы с соседней пустой;
  · documentation, оставшийся пустым (в нём был только снятый маркер), удаляется
    вместе со своим тегом — и со своей строкой, если в строке больше ничего нет;
  · пустые заглушки <bpmn:documentation />, прочие @-маркеры и роли не из --drop
    не трогаются.

Файл правится на месте, поэтому запись предваряют три сверки; если не прошла хотя
бы одна, файл остаётся прежним:
  1. найденные в тексте <bpmn:documentation> сверяются с разбором bpmn-moddle —
     совпасть обязаны и количество, и содержимое каждого (мультимножество текстов),
     иначе регулярный разбор здесь неприменим и править файл нельзя;
  2. каждый вырезаемый кусок обязан лежать внутри своего тега documentation: вместе
     с окружающими пробелами и переводом строки, но без соседнего содержимого;
  3. изменённый XML разбирается bpmn-moddle заново — каноническая подпись модели
     (состав, типы, порядок детей, атрибуты, ссылки) без documentation обязана
     совпасть с исходной, а тексты documentation — с ожидаемыми после чистки.

--dry печатает тот же отчёт и ничего не записывает.

Использование:
  node scripts/clean-bpmn-chg.mjs <file.bpmn> [--drop <роли>] [--dry]

Роли в --drop разделяются пробелом или запятой: --drop "new edit" и --drop new,edit
равносильны.

Типовая команда:
  make -C vendor/scheme-tools clean-chg BPMN=sur-bpmn-incidents \\
    BPMN_DIR=<...>/src/sur-schemes/bpmn DRY=1

После чистки JSON-граф процесса устаревает: пересоберите его (make export-bpmn
BPMN=<имя>), а заодно и цветной SVG (make prepare-bpmn BPMN=<имя>).
`;

// documentation в сыром тексте: пустая самозакрытая форма и парная.
// Группы: 1 — имя самозакрытого тега, 2 — открывающий тег, 3 — его имя,
// 4 — содержимое, 5 — закрывающий тег; \3 удерживает префикс пространства имён.
const DOC_RE = /<((?:[\w.-]+:)?documentation)\b[^>]*?\/>|(<((?:[\w.-]+:)?documentation)\b[^>]*?>)([\s\S]*?)(<\/\3>)/g;
const CHG_LINE = /^@chg\b[ \t]*(.*)$/;
const MARK_LINE = /^@([a-z][a-z-]*)\b/;

// entity раскрываются только для сверки с bpmn-moddle и для распознавания строки
// маркера: обратно в файл строки пишутся непотревоженными
const decode = (s) => s.replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&amp;/g, '&');
const blank = (s) => !s.trim();
const inline = (s) => s.replace(/\s*\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
const sorted = (a) => [...a].sort();
// согласование с числительным: 1 маркер, 2 маркера, 5 маркеров
const plural = (n, one, few, many) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? one
  : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many}`;
const fail = (msg) => { process.stderr.write(`❌ ${msg}\n`); process.exit(1); };
const warn = (msg) => process.stderr.write(`⚠ ${msg}\n`);

// --- разбор модели: каноническая подпись и владельцы documentation -----------
// Ссылки (isReference) не разворачиваются, поэтому обход дерева владения конечен,
// а подпись ловит любое изменение состава, типа, порядка детей или атрибутов.
const refOf = (v) => (v && typeof v === 'object' && v.$type ? `${v.$type}#${v.id ?? '?'}` : JSON.stringify(v ?? null));
const canon = (el) => {
  if (el === undefined || el === null || typeof el !== 'object') return JSON.stringify(el ?? null);
  if (!el.$type) return JSON.stringify(el);
  const desc = el.$descriptor ?? {};
  const parts = [`${el.$type}#${el.id ?? ''}`];
  if (desc.isGeneric) {
    // элементы чужих пространств (zeebe:) moddle хранит как есть: атрибуты полями,
    // вложенность в $children, а описания свойств у них нет
    for (const k of Object.keys(el).filter((x) => !x.startsWith('$')).sort()) parts.push(`${k}=${canon(el[k])}`);
    for (const c of el.$children ?? []) parts.push(canon(c));
  } else {
    for (const p of desc.properties ?? []) {
      // documentation — единственный предмет правки, из подписи он исключён
      if (p.name === 'documentation' || p.name === 'id') continue;
      const v = el[p.name];
      if (v === undefined) continue;
      const one = p.isReference ? refOf : canon;
      parts.push(Array.isArray(v) ? `${p.name}=[${v.map(one).join(',')}]` : `${p.name}=${one(v)}`);
    }
  }
  for (const [k, v] of Object.entries(el.$attrs ?? {}).sort()) parts.push(`@${k}=${v}`);
  return `(${parts.join(' ')})`;
};

const readModel = async (xml, what) => {
  try {
    const { rootElement, warnings } = await new BpmnModdle().fromXML(xml);
    return { root: rootElement, warnings, signature: canon(rootElement) };
  } catch (e) {
    return fail(`${what}: bpmn-moddle не разобрал XML — ${e.message}`);
  }
};

// владельцы documentation в порядке документа: id, тип и имя нужны отчёту,
// текст — сверке с регулярным разбором
const docOwners = (root) => {
  const out = [];
  const seen = new Set();
  const visit = (el) => {
    if (!el || typeof el !== 'object' || !el.$type || seen.has(el)) return;
    seen.add(el);
    for (const d of el.documentation ?? []) {
      out.push({ id: el.id ?? '?', type: el.$type.replace(/^bpmn:/, ''), name: el.name ?? '', text: d.text ?? '' });
    }
    const desc = el.$descriptor ?? {};
    if (desc.isGeneric) { for (const c of el.$children ?? []) visit(c); return; }
    for (const p of desc.properties ?? []) {
      if (p.name === 'documentation' || p.isReference) continue;
      const v = el[p.name];
      if (Array.isArray(v)) v.forEach(visit); else visit(v);
    }
  };
  visit(root);
  return out;
};

const label = (o) => (o ? `${o.id} ${o.type}${o.name ? ` «${inline(o.name).slice(0, 52)}»` : ''}` : 'элемент без id');

// --- правка одного documentation --------------------------------------------
// Строки снимаемых ролей удаляются, прочие остаются побайтово. Пустая строка сразу
// за снятым маркером съедается, только если иначе она стала бы ведущей или удвоила
// бы соседнюю пустую: разделитель между оставшимся маркером и прозой нужен.
const cleanDoc = (raw, drop) => {
  const kept = [];
  const removed = [];
  const notes = [];
  let afterMark = false;
  for (const line of raw.split('\n')) {
    const g = CHG_LINE.exec(decode(line).trim());
    if (!g) {
      if (afterMark && blank(line) && (kept.length === 0 || blank(kept[kept.length - 1]))) continue;
      afterMark = false;
      kept.push(line);
      continue;
    }
    const role = g[1].trim();
    if (!drop.has(role)) {
      if (!role) notes.push('строка «@chg» без роли оставлена');
      else if (/[\s,]/.test(role)) notes.push(`«@chg ${role}» — ролей в строке несколько, строка оставлена`);
      else if (!KNOWN_ROLES.includes(role)) notes.push(`«@chg ${role}» — роль не из блока chg: темы, строка оставлена`);
      afterMark = false;
      kept.push(line);
      continue;
    }
    removed.push(role);
    afterMark = true;
  }
  // снятие маркера не должно оставлять провисов по краям documentation
  if (removed.length) {
    while (kept.length && blank(kept[0])) kept.shift();
    while (kept.length && blank(kept[kept.length - 1])) kept.pop();
  }
  return { text: kept.join('\n'), removed, notes };
};

// что осталось в documentation — для отчёта; у @chg печатается и роль
const rest = (text) => {
  const lines = text.split('\n').map((l) => decode(l).trim()).filter((l) => l);
  const marks = lines.filter((l) => MARK_LINE.test(l))
    .map((l) => { const g = CHG_LINE.exec(l); return (g ? `@chg ${g[1].trim()}` : `@${MARK_LINE.exec(l)[1]}`).trim(); });
  const prose = lines.length - marks.length;
  return [...marks, ...(prose ? [`проза ${prose} стр.`] : [])].join(', ') || 'пусто';
};

// тег можно унести вместе со строкой, только если кроме него в строке ничего нет;
// иначе вырезается один тег, а соседи по строке остаются на месте
const lineSpan = (xml, start, end) => {
  const lineStart = xml.lastIndexOf('\n', start - 1) + 1;
  const lineEnd = xml.indexOf('\n', end);
  if (xml.slice(lineStart, start).trim() || lineEnd === -1 || xml.slice(end, lineEnd).trim()) {
    return { from: start, to: end };
  }
  return { from: lineStart, to: lineEnd + 1 };
};

const parseArgs = (argv) => {
  const opt = { drop: DROP_DEFAULT, dry: false, file: null };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { process.stdout.write(USAGE); process.exit(0); }
    else if (a === '--dry' || a === '-n') opt.dry = true;
    else if (a === '--drop') opt.drop = String(argv[++i] ?? '').split(/[\s,]+/).filter(Boolean);
    else if (a.startsWith('--drop=')) opt.drop = a.slice('--drop='.length).split(/[\s,]+/).filter(Boolean);
    else pos.push(a);
  }
  if (pos.length !== 1 || !opt.drop.length) {
    process.stdout.write(USAGE);
    process.exitCode = 1;
    if (!opt.drop.length) process.stderr.write('❌ --drop без ролей: чистить нечего, снимите флаг или перечислите роли\n');
    return null;
  }
  opt.file = pos[0];
  return opt;
};

async function main(argv) {
  const opt = parseArgs(argv);
  if (!opt) return;
  const file = resolve(opt.file);
  const name = basename(file);
  const xml = await readFile(file, 'utf8');
  const drop = new Set(opt.drop);
  for (const r of drop) {
    if (!KNOWN_ROLES.includes(r)) warn(`${name}: роль «${r}» в --drop не из блока chg: темы (${KNOWN_ROLES.join(', ')})`);
  }

  const model = await readModel(xml, name);
  const regions = [...xml.matchAll(DOC_RE)].map((m) => ({
    start: m.index, end: m.index + m[0].length, open: m[2], close: m[5], inner: m[4],
  }));

  // сверка 1: регулярный разбор обязан видеть ровно то же, что официальный
  const byRegex = sorted(regions.map((r) => decode(r.inner ?? '').trim()));
  const owners = docOwners(model.root);
  const byModdle = sorted(owners.map((o) => o.text.trim()));
  if (byRegex.length !== byModdle.length || byRegex.some((t, i) => t !== byModdle[i])) {
    fail(`${name}: в тексте найдено ${byRegex.length} <bpmn:documentation>, bpmn-moddle видит ${byModdle.length} — файл не записан`);
  }

  // владелец региона ищется по тексту: одинаковый текст у двух элементов делает выбор
  // произвольным, но правка в обоих случаях одна и та же, а отчёт остаётся читаемым
  const pool = new Map();
  for (const o of owners) pool.set(o.text.trim(), [...(pool.get(o.text.trim()) ?? []), o]);

  const spans = [];
  const changes = [];
  const notes = [];
  for (const r of regions) {
    const owner = pool.get(decode(r.inner ?? '').trim())?.shift() ?? null;
    if (r.inner === undefined) continue;      // пустая заглушка <bpmn:documentation />
    const cleaned = cleanDoc(r.inner, drop);
    for (const n of cleaned.notes) notes.push(`${label(owner)}: ${n}`);
    if (!cleaned.removed.length) continue;
    if (cleaned.text.trim()) {
      spans.push({ region: r, from: r.start, to: r.end, replacement: `${r.open}${cleaned.text}${r.close}` });
      r.result = cleaned.text;
      changes.push({ owner, removed: cleaned.removed, tag: false, rest: rest(cleaned.text) });
    } else {
      const { from, to } = lineSpan(xml, r.start, r.end);
      spans.push({ region: r, from, to, replacement: '' });
      r.result = null;                        // documentation удалён целиком
      changes.push({ owner, removed: cleaned.removed, tag: true });
    }
  }

  // @chg вне documentation (текст аннотации, имя элемента) чистка не достаёт — но молчать нельзя
  for (const m of xml.replace(DOC_RE, ' ').matchAll(/@chg\b[^\n<]*/g)) {
    notes.push(`«${inline(m[0]).slice(0, 60)}» вне <bpmn:documentation> — не тронуто`);
  }

  if (!changes.length) {
    for (const n of notes) warn(`${name}: ${n}`);
    process.stdout.write(`✔ ${name}: маркеров @chg ролей ${[...drop].join(', ')} нет — файл не изменён\n`);
    return;
  }

  // сверка 2: правка не выходит за свой тег documentation и не пересекается с соседней
  spans.sort((a, b) => a.from - b.from);
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i];
    if (xml.slice(s.from, s.region.start).trim() || xml.slice(s.region.end, s.to).trim()) {
      fail(`${name}: правка задела содержимое вне <bpmn:documentation> — файл не записан`);
    }
    if (i && s.from < spans[i - 1].to) fail(`${name}: области правки пересеклись — файл не записан`);
  }

  let out = xml;
  for (const s of spans.slice().reverse()) out = out.slice(0, s.from) + s.replacement + out.slice(s.to);

  // сверка 3: модель без documentation прежняя, а тексты documentation — ожидаемые
  const after = await readModel(out, `${name} после правки`);
  if (after.signature !== model.signature) fail(`${name}: модель без documentation изменилась — файл не записан`);
  if (after.warnings.length > model.warnings.length) {
    fail(`${name}: bpmn-moddle дал ${after.warnings.length} предупреждений вместо ${model.warnings.length} — файл не записан`);
  }
  const expected = sorted(regions.flatMap((r) => (r.result === undefined ? [decode(r.inner ?? '').trim()] : r.result === null ? [] : [decode(r.result).trim()])));
  const actual = sorted(docOwners(after.root).map((o) => o.text.trim()));
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    fail(`${name}: documentation после правки не совпал с ожидаемым (${actual.length} вместо ${expected.length}) — файл не записан`);
  }

  for (const n of notes) warn(`${name}: ${n}`);
  const marks = changes.map((c) => c.removed.map((r) => `−@chg ${r}`).join(' + '));
  const width = Math.max(...marks.map((m) => m.length));
  changes.forEach((c, i) => {
    const tail = c.tag ? 'тег documentation удалён' : `осталось: ${c.rest}`;
    process.stdout.write(`  ${marks[i].padEnd(width)}  ${label(c.owner)} → ${tail}\n`);
  });
  if (!opt.dry) await writeFile(file, out);

  const byRole = {};
  for (const c of changes) for (const r of c.removed) byRole[r] = (byRole[r] ?? 0) + 1;
  const total = changes.reduce((n, c) => n + c.removed.length, 0);
  const tags = changes.filter((c) => c.tag).length;
  // сколько documentation несёт @chg после чистки — считаем по разобранной модели,
  // а не вычитанием: в одном documentation ролей бывает две
  const hasChg = (text) => text.split('\n').some((l) => CHG_LINE.test(decode(l).trim()));
  const kept = docOwners(after.root).filter((o) => hasChg(o.text)).length;
  process.stdout.write(`${opt.dry ? '⚠ сухой прогон' : '✔'} ${name}: снято ${plural(total, 'маркер', 'маркера', 'маркеров')} `
    + `(${Object.entries(byRole).map(([r, n]) => `${r} ${n}`).join(', ')}) в ${changes.length} documentation; `
    + `тегов удалено ${tags}, с @chg осталось ${kept} — `
    + `${opt.dry ? 'файл не изменён' : `записано ${(Buffer.byteLength(out) / 1024).toFixed(1)} КБ`}\n`);
  if (!opt.dry) process.stdout.write(`  → JSON-граф устарел: make export-bpmn BPMN=${name.replace(/\.bpmn$/, '')}\n`);
}

await main(process.argv.slice(2));
