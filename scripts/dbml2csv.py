#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dbml2csv.py — экспорт структуры таблиц из DBML в CSV.

Столбцы: Схема; Таблица; Столбец; Тип данных; Обязательное; Умолчание; Описание; Дополнительно

«Дополнительно» — признаки через пробел:
  PK         — первичный ключ (в т.ч. составный, заданный в Indexes)
  FK(Dx,Uy)  — внешний ключ; x — ON DELETE, y — ON UPDATE:
               C=cascade, R=restrict, N=set null, D=set default, A=no action
  U          — уникальный индекс / настройка unique
  I          — обычный индекс
  C          — столбец упомянут в Checks

Игнорируются TableGroup, Records, DiagramView и комментарии.
TablePartial разворачивается по ссылке ~имя.
Имя результата: <project>[-<schema>[-<table>]].csv
"""

import argparse
import csv
import os
import re
import shutil
import subprocess
import sys
import tempfile

QUOTES = ('"', "'", '`')
KEYWORD_RE = re.compile(r'\b(Project|TableGroup|DiagramView|TablePartial|Table|Enum|Ref|Note)\b')
SECTION_RE = re.compile(r'^(records|indexes|checks)\b', re.I)
REF_LINE_RE = re.compile(r'^ref\b', re.I)
NOTE_LINE_RE = re.compile(r'^note\b', re.I)
COLUMN_RE = re.compile(r'([A-Za-z_][\w$]*)\s+(.+)$')
FK_LETTERS = {'cascade': 'C', 'restrict': 'R', 'set null': 'N',
              'set default': 'D', 'no action': 'A'}


class Column:
    __slots__ = ('name', 'type', 'pk', 'not_null', 'unique', 'indexed',
                 'in_check', 'default', 'note', 'fk')

    def __init__(self, name, ctype):
        self.name, self.type = name, ctype
        self.pk = self.not_null = self.unique = False
        self.indexed = self.in_check = False
        self.default = self.note = None
        self.fk = None                       # (on_delete, on_update)

    def clone(self):
        c = Column(self.name, self.type)
        for a in self.__slots__[2:]:
            setattr(c, a, getattr(self, a))
        return c


class Table:
    def __init__(self, schema, name, alias=None):
        self.schema, self.name, self.alias = schema, name, alias
        self.columns, self.colmap = [], {}
        self.raw_indexes, self.raw_checks = [], []

    def add_column(self, col):
        self.columns.append(col)
        self.colmap[col.name.lower()] = col


# ---------------------------------------------------------------- лексика

def strip_comments(src):
    """Убирает //... и /*...*/ вне строковых литералов."""
    out, i, n, state = [], 0, len(src), None
    while i < n:
        ch = src[i]
        if state:
            if ch == '\\' and i + 1 < n:
                out.append(ch); out.append(src[i + 1]); i += 2; continue
            if ch == state:
                state = None
            out.append(ch); i += 1; continue
        if ch in QUOTES:
            state = ch; out.append(ch); i += 1; continue
        if ch == '/' and i + 1 < n and src[i + 1] == '/':
            while i < n and src[i] != '\n':
                i += 1
            continue
        if ch == '/' and i + 1 < n and src[i + 1] == '*':
            i += 2
            while i + 1 < n and not (src[i] == '*' and src[i + 1] == '/'):
                i += 1
            i += 2
            continue
        out.append(ch); i += 1
    return ''.join(out)


def _skip_string(s, i):
    q, i, n = s[i], i + 1, len(s)
    while i < n:
        if s[i] == '\\' and i + 1 < n:
            i += 2; continue
        if s[i] == q:
            return i + 1
        i += 1
    return n


def find_unquoted(s, ch, start=0):
    i, n = start, len(s)
    while i < n:
        if s[i] in QUOTES:
            i = _skip_string(s, i); continue
        if s[i] == ch:
            return i
        i += 1
    return -1


def match_pair(s, open_idx, open_ch='{', close_ch='}'):
    depth, i, n = 0, open_idx, len(s)
    while i < n:
        c = s[i]
        if c in QUOTES:
            i = _skip_string(s, i); continue
        if c == open_ch:
            depth += 1
        elif c == close_ch:
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def find_settings_bracket(s):
    """Первая '[' вне кавычек, пропуская '[]' (например, тип integer[])."""
    i, n = 0, len(s)
    while i < n:
        c = s[i]
        if c in QUOTES:
            i = _skip_string(s, i); continue
        if c == '[':
            if i + 1 < n and s[i + 1] == ']':
                i += 2; continue
            return i
        i += 1
    return -1


def split_top(s, sep):
    """Разбиение по sep вне кавычек и скобок."""
    parts, cur, depth, i, n = [], [], 0, 0, len(s)
    while i < n:
        c = s[i]
        if c in QUOTES:
            j = _skip_string(s, i)
            cur.append(s[i:j]); i = j; continue
        if c in '([{':
            depth += 1
        elif c in ')]}':
            depth -= 1
        if c == sep and depth == 0:
            parts.append(''.join(cur)); cur = []
        else:
            cur.append(c)
        i += 1
    parts.append(''.join(cur))
    return parts


def unquote(tok):
    tok = tok.strip()
    if len(tok) >= 2 and tok[0] == tok[-1] and tok[0] in QUOTES:
        return tok[1:-1]
    return tok


def parse_chain(s):
    return [unquote(p) for p in split_top(s, '.') if unquote(p)]


def parse_settings(s):
    d = {}
    for part in split_top(s, ','):
        part = part.strip()
        if not part:
            continue
        if ':' in part:
            k, v = part.split(':', 1)
            d[k.strip().lower()] = unquote(v)
        else:
            d[part.lower()] = True
    return d


# ------------------------------------------------------ структура файла

def read_block(text, start):
    brace = find_unquoted(text, '{', start)
    nl = text.find('\n', start)
    if brace == -1 or (nl != -1 and nl < brace):
        return None, None, (nl + 1 if nl != -1 else len(text))
    close = match_pair(text, brace, '{', '}')
    if close == -1:
        close = len(text) - 1
    return text[start:brace], text[brace + 1:close], close + 1


def scan_top(text):
    """Верхний уровень: Project/Table/TablePartial/Enum/TableGroup/DiagramView/Ref."""
    items, refs, pos, n = [], [], 0, len(text)
    while pos < n:
        m = KEYWORD_RE.search(text, pos)
        if not m:
            break
        kw, after = m.group(1), m.end()
        if kw == 'Ref':
            eol = text.find('\n', after)
            seg = text[after:eol if eol != -1 else n]
            c = seg.find(':')
            seg = (seg[c + 1:] if c != -1 else seg).strip()
            if seg:
                refs.append(seg)
            pos = eol + 1 if eol != -1 else n
            continue
        if kw == 'Note':
            eol = text.find('\n', after)
            pos = eol + 1 if eol != -1 else n
            continue
        header, body, nxt = read_block(text, after)
        if header is None:
            pos = nxt
            continue
        items.append((kw, header.strip(), body))
        pos = nxt
    return items, refs


def split_header(header):
    """'geography.region as region [headercolor: ...]' -> (schema, name, alias)."""
    h = header.strip()
    br = find_settings_bracket(h)
    if br != -1:
        h = h[:br]
    h = h.strip()
    m = re.match(r"(?is)^(.*?)\s+as\s+([\"']?[\w$]+[\"']?)\s*$", h)
    alias = None
    if m:
        h, alias = m.group(1).strip(), unquote(m.group(2))
    parts = parse_chain(h)
    if not parts:
        raise ValueError('не удалось разобрать имя из заголовка: %r' % header)
    if len(parts) == 1:
        return 'public', parts[0], alias
    return parts[-2], parts[-1], alias


def parse_project_name(header):
    h = header.strip()
    br = find_settings_bracket(h)
    if br != -1:
        h = h[:br]
    h = re.split(r'(?is)\s+as\s+', h.strip())[0]
    parts = parse_chain(h)
    return parts[-1] if parts else None


# ------------------------------------------------------- тело таблицы

def parse_column_line(s, table, refs_out, warnings):
    m = COLUMN_RE.match(s)
    if not m:
        warnings.append('%s.%s: не удалось разобрать строку: %r' % (table.schema, table.name, s))
        return
    name, rest = m.group(1), m.group(2).strip()
    br = find_settings_bracket(rest)
    if br != -1:
        close = match_pair(rest, br, '[', ']')
        type_str = rest[:br].strip()
        settings_str = rest[br + 1:(close if close != -1 else len(rest))]
    else:
        type_str, settings_str = rest, None
    col = Column(name, type_str)
    if settings_str is not None:
        d = parse_settings(settings_str)
        col.pk = d.get('pk') is True
        col.not_null = d.get('not null') is True
        col.unique = d.get('unique') is True
        if isinstance(d.get('default'), str):
            col.default = d['default']
        if isinstance(d.get('note'), str):
            col.note = d['note']
        refv = d.get('ref')
        if isinstance(refv, str) and refv.strip():
            v = refv.strip()
            om = re.match(r'(<>|<|>|-)\s*(.+)$', v)
            op, target = (om.group(1), om.group(2).strip()) if om else ('>', v)
            refs_out.append('%s.%s.%s %s %s' % (table.schema, table.name, name, op, target))
    table.add_column(col)


def parse_indexes(content, table):
    for line in content.split('\n'):
        s = line.strip()
        if not s:
            continue
        br = find_settings_bracket(s)
        subject = (s[:br] if br != -1 else s).strip()
        settings = {}
        if br != -1:
            close = match_pair(s, br, '[', ']')
            settings = parse_settings(s[br + 1:(close if close != -1 else len(s))])
        table.raw_indexes.append((subject, settings.get('pk') is True,
                                  settings.get('unique') is True))


def parse_checks(content, table):
    spans = re.findall(r'`([^`]*)`', content, flags=re.S)
    if spans:
        table.raw_checks.extend(spans)
        return
    for line in content.split('\n'):
        s = line.strip()
        if not s:
            continue
        br = find_settings_bracket(s)
        expr = (s[:br] if br != -1 else s).strip()
        if expr:
            table.raw_checks.append(expr)


def parse_table_body(body, table, partials, refs_out, warnings):
    i, n = 0, len(body)
    while i < n:
        nl = body.find('\n', i)
        line_end = nl if nl != -1 else n
        s = body[i:line_end].strip()
        nxt = line_end + 1 if nl != -1 else n
        if not s:
            i = nxt; continue
        if SECTION_RE.match(s):
            brace = find_unquoted(body, '{', i)
            if brace == -1:
                i = nxt; continue
            close = match_pair(body, brace, '{', '}')
            if close == -1:
                close = n - 1
            content = body[brace + 1:close]
            if s.lower().startswith('indexes'):
                parse_indexes(content, table)
            elif s.lower().startswith('checks'):
                parse_checks(content, table)
            # Records — просто пропускаем
            i = close + 1
            continue
        if REF_LINE_RE.match(s):
            c = s.find(':')
            if c != -1 and s[c + 1:].strip():
                refs_out.append(s[c + 1:].strip())
            i = nxt; continue
        if NOTE_LINE_RE.match(s):
            i = nxt; continue
        if s.startswith('~'):                                # TablePartial
            pname = s[1:].strip().rstrip(';').strip()
            cols = partials.get(pname.lower())
            if cols is None:
                warnings.append('TablePartial "%s" не найден (используется в %s.%s)'
                                % (pname, table.schema, table.name))
            else:
                for c in cols:
                    table.add_column(c.clone())
            i = nxt; continue
        parse_column_line(s, table, refs_out, warnings)
        i = nxt


def finalize_table(table):
    """Индексы и проверки применяются после того, как все столбцы прочитаны."""
    for subject, is_pk, is_uniq in table.raw_indexes:
        for col in table.columns:
            if re.search(r'\b' + re.escape(col.name) + r'\b', subject):
                if is_pk:
                    col.pk = True
                elif is_uniq:
                    col.unique = True
                else:
                    col.indexed = True
    for expr in table.raw_checks:
        for col in table.columns:
            if re.search(r'\b' + re.escape(col.name) + r'\b', expr):
                col.in_check = True


# ------------------------------------------------------------------- Ref

def find_ref_op(s):
    i, n = 0, len(s)
    while i < n:
        c = s[i]
        if c in QUOTES:
            i = _skip_string(s, i); continue
        if c == '(':
            depth, i = 1, i + 1
            while i < n and depth:
                if s[i] == '(':
                    depth += 1
                elif s[i] == ')':
                    depth -= 1
                i += 1
            continue
        if s.startswith('<>', i):
            return i, '<>'
        if c in '<>':
            return i, c
        if c == '-':
            return i, '-'
        i += 1
    return -1, None


def parse_endpoint(ep):
    parts = [p.strip() for p in split_top(ep, '.')]
    last = parts[-1]
    table_parts = [unquote(p) for p in parts[:-1] if p.strip()]
    if last.startswith('(') and last.endswith(')'):
        cols = [unquote(c) for c in split_top(last[1:-1], ',') if unquote(c)]
    else:
        cols = [unquote(last)]
    return table_parts, cols


def resolve_refs(refs_raw, tables, warnings):
    alias_map, by_name, by_full = {}, {}, {}
    for t in tables:
        if t.alias:
            alias_map[t.alias.lower()] = t
        by_full[(t.schema.lower(), t.name.lower())] = t
        by_name.setdefault(t.name.lower(), []).append(t)

    def resolve_parts(parts):
        if not parts:
            return None
        if len(parts) == 1:
            k = parts[0].lower()
            if k in alias_map:
                return alias_map[k]
            cands = by_name.get(k, [])
            return cands[0] if len(cands) == 1 else None
        return by_full.get((parts[-2].lower(), parts[-1].lower()))

    for line in refs_raw:
        pos_op, op = find_ref_op(line)
        if pos_op < 0:
            warnings.append('Ref без операции, пропущен: %r' % line)
            continue
        left = line[:pos_op].strip()
        rest = line[pos_op + len(op):].strip()
        br = find_settings_bracket(rest)
        right = (rest[:br] if br != -1 else rest).strip()
        settings = {}
        if br != -1:
            close = match_pair(rest, br, '[', ']')
            settings = parse_settings(rest[br + 1:(close if close != -1 else len(rest))])
        d_act = settings.get('delete'); u_act = settings.get('update')
        actions = (d_act if isinstance(d_act, str) else None,
                   u_act if isinstance(u_act, str) else None)
        l_parts, l_cols = parse_endpoint(left)
        r_parts, r_cols = parse_endpoint(right)
        l_tab, r_tab = resolve_parts(l_parts), resolve_parts(r_parts)
        if l_tab is None:
            warnings.append('Ref: таблица "%s" не найдена' % '.'.join(l_parts))
        if r_tab is None:
            warnings.append('Ref: таблица "%s" не найдена' % '.'.join(r_parts))
        if op == '>':
            sides = [(l_tab, l_cols)]
        elif op == '<':
            sides = [(r_tab, r_cols)]
        else:                                        # '<>' или '-' — обе стороны
            sides = [(l_tab, l_cols), (r_tab, r_cols)]
        for tab, cols in sides:
            if tab is None:
                continue
            for cname in cols:
                col = tab.colmap.get(cname.lower())
                if col is None:
                    warnings.append('Ref: столбец %s.%s.%s не найден' % (tab.schema, tab.name, cname))
                else:
                    col.fk = actions


# ----------------------------------------------------------------- сборка

def build(items, refs, warnings):
    project, partials, tables = None, {}, []
    for kw, header, body in items:                   # сначала все TablePartial
        if kw == 'Project' and project is None:
            project = parse_project_name(header)
        elif kw == 'TablePartial':
            h = header.strip()
            br = find_settings_bracket(h)
            if br != -1:
                h = h[:br]
            parts = parse_chain(h)
            if parts:
                holder = Table('public', parts[-1])
                parse_table_body(body, holder, {}, [], warnings)
                partials[parts[-1].lower()] = holder.columns
    for kw, header, body in items:                   # затем таблицы
        if kw != 'Table':
            continue
        try:
            schema, name, alias = split_header(header)
        except ValueError as e:
            warnings.append(str(e)); continue
        t = Table(schema, name, alias)
        parse_table_body(body, t, partials, refs, warnings)
        tables.append(t)
    for t in tables:
        finalize_table(t)
    resolve_refs(refs, tables, warnings)
    return project, tables


def build_extra(col):
    tags = []
    if col.pk:
        tags.append('PK')
    if col.fk is not None:
        ps = []
        if col.fk[0]:
            ps.append('D' + FK_LETTERS.get(col.fk[0].strip().lower(), '?'))
        if col.fk[1]:
            ps.append('U' + FK_LETTERS.get(col.fk[1].strip().lower(), '?'))
        tags.append('FK' + ('(' + ';'.join(ps) + ')' if ps else ''))
    if col.unique:
        tags.append('U')
    if col.indexed:
        tags.append('I')
    if col.in_check:
        tags.append('C')
    return ' '.join(tags)


def sanitize(name):
    return re.sub(r'[^\w.\-]+', '_', name, flags=re.UNICODE) or '_'

def _remove_quiet(path):
    """Удалить файл, если он существует; не падать, если его нет."""
    try:
        os.remove(path)
    except OSError:
        pass

# --------------------------------------------------------------- валидация

def validate_dbml(path, force):
    """Проверка официального dbml2sql; при успехе временный .sql удаляется."""
    exe = shutil.which('dbml2sql')
    if exe is None:
        print('ПРЕДУПРЕЖДЕНИЕ: dbml2sql не найден в PATH — проверка синтаксиса пропущена.',
              file=sys.stderr)
        return True
    fd, tmp_sql = tempfile.mkstemp(prefix='dbml_validate_', suffix='.sql')
    os.close(fd)
    with open(tmp_sql, 'wb') as out:
        proc = subprocess.run([exe, path], stdout=out, stderr=subprocess.PIPE,
                              universal_newlines=True)
    if proc.returncode == 0:
        _remove_quiet(tmp_sql)
        _remove_quiet('dbml-error.log')
        return True
    sys.stderr.write(proc.stderr or 'dbml2sql: ошибка без вывода\n')
    if force:
        print('\nПРЕДУПРЕЖДЕНИЕ: --force — продолжаю несмотря на ошибки dbml2sql.', file=sys.stderr)
        return True
    print('\nОШИБКА: файл не прошёл проверку dbml2sql — работа прервана.\n'
          'Продолжить принудительно: --force; отключить проверку: --no-validate.', file=sys.stderr)
    return False


# -------------------------------------------------------------------- main

EPILOG = """
Признаки в «Дополнительно» (через пробел):
  PK         — первичный ключ (в т.ч. составный из Indexes)
  FK(Dx,Uy)  — внешний ключ; x=ON DELETE, y=ON UPDATE:
               C=cascade R=restrict N=set null D=set default A=no action
  U — уникальный индекс, I — обычный индекс, C — участие в Checks

Имя результата: <project>[-<schema>[-<table>]].csv

Примеры:
  python dbml2csv.py ERD_new-sur.dbml
  python dbml2csv.py ERD_new-sur.dbml -s geography
  python dbml2csv.py ERD_new-sur.dbml -t geography.location
  python dbml2csv.py ERD_new-sur.dbml -s organization -t employee -o out
"""


def main(argv=None):
    ap = argparse.ArgumentParser(description='Экспорт структуры таблиц из DBML в CSV.',
                                 epilog=EPILOG,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('dbml_file', help='входной DBML-файл')
    ap.add_argument('-s', '--schema', help='экспортировать только таблицы указанной схемы')
    ap.add_argument('-t', '--table', help='таблица по полному имени schema.table (или просто table)')
    ap.add_argument('-o', '--output-dir', default='.', help='каталог результата (по умолчанию текущий)')
    ap.add_argument('--encoding', default='utf-8-sig', help='кодировка CSV (utf-8-sig для Excel)')
    ap.add_argument('--delimiter', default=',', help='разделитель CSV')
    ap.add_argument('--no-validate', action='store_true', help='не запускать dbml2sql')
    ap.add_argument('--force', action='store_true', help='продолжать при ошибках dbml2sql')
    args = ap.parse_args(argv)

    if not os.path.isfile(args.dbml_file):
        print('ОШИБКА: файл не найден: %s' % args.dbml_file, file=sys.stderr)
        return 1
    if not args.no_validate and not validate_dbml(args.dbml_file, args.force):
        return 2

    try:
        with open(args.dbml_file, encoding='utf-8-sig') as f:
            src = f.read()
    except UnicodeDecodeError:
        with open(args.dbml_file, encoding='cp1251') as f:
            src = f.read()

    warnings = []
    items, refs = scan_top(strip_comments(src))
    project, tables = build(items, refs, warnings)
    if not tables:
        print('ОШИБКА: в файле не найдено ни одной таблицы Table.', file=sys.stderr)
        return 1

    schema_f = args.schema.lower() if args.schema else None
    table_f = None
    if args.table:
        if '.' in args.table:
            ts, tn = args.table.split('.', 1)
            table_f = (ts.lower(), tn.lower())
        else:
            table_f = (None, args.table.lower())

    selected = []
    for t in tables:
        if schema_f and t.schema.lower() != schema_f:
            continue
        if table_f:
            ts, tn = table_f
            if t.name.lower() != tn or (ts and t.schema.lower() != ts):
                continue
        selected.append(t)
    if not selected:
        print('ОШИБКА: по заданным условиям таблицы не найдены. Доступны:', file=sys.stderr)
        for t in tables:
            print('  %s.%s' % (t.schema, t.name), file=sys.stderr)
        return 1

    comps = [project or os.path.splitext(os.path.basename(args.dbml_file))[0]]
    if args.schema:
        comps.append(args.schema)
    if args.table:
        if '.' in args.table:
            s, tn = args.table.split('.', 1)
            if not args.schema:
                comps.append(s)
            comps.append(tn)
        else:
            comps.append(args.table)
    os.makedirs(args.output_dir, exist_ok=True)
    out_path = os.path.join(args.output_dir, '-'.join(sanitize(c) for c in comps) + '.csv')

    rows = 0
    with open(out_path, 'w', newline='', encoding=args.encoding) as f:
        w = csv.writer(f, delimiter=args.delimiter)
        w.writerow(['Схема', 'Таблица', 'Столбец', 'Тип данных', 'NOT NULL',
                    'Умолчание', 'Описание', 'Признаки'])
        for t in selected:
            for c in t.columns:
                w.writerow([t.schema, t.name, c.name, c.type,
                            'ДА' if (c.not_null or c.pk) else 'НЕТ',
                            '' if c.default is None else c.default,
                            c.note or '', build_extra(c)])
                rows += 1

    for msg in warnings:
        print('ПРЕДУПРЕЖДЕНИЕ: ' + msg, file=sys.stderr)
    print('Готово: %s (таблиц: %d, столбцов: %d)' % (out_path, len(selected), rows))
    return 0


if __name__ == '__main__':
    sys.exit(main())
