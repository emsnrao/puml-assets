#!/usr/bin/env python3
"""Конвертер минимального профиля OpenAPI в диаграмму-«пародию классов» и adoc-дамп.

Использование:
    python src/sur-schemes/scripts/openapi2puml.py src/sur-schemes/openapi/sur-org.yaml -o resources/generated

Из sur-<модуль>.yaml создаёт пару sur-endpoints-<модуль>.puml и
sur-endpoints-<модуль>.adoc. puml — единственный вид эндпоинтов в документе:
entity на ресурс с отсеками READ/WRITE/FRONT-DB и методами. adoc — текстовый дамп
того же содержимого для ревью и diff'ов, в документ не включается.

Пометки относительно предыдущей редакции пишутся прямо в значениях YAML функциями
new(...), edit(...), edit-back(...), edit-front(...), critical(...), delete(...),
ask(...) — как в PlantUML-схемах; генератор превращает их в роль adoc или цветной
текст puml. Ключ mark у строки помечает её основную ячейку целиком.

Ограничения рендера, учтённые здесь: prawn-svg игнорирует SVG-<filter>, поэтому
плашки «белый на цвете» (<back:>) в PDF невидимы — пометки рисуются цветным
жирным текстом; иконки {field}/{method} в PDF не доезжают и не используются.
"""

import argparse
import re
import sys
from pathlib import Path

import yaml

METHODS = ("get", "post", "put", "patch", "delete")
# роль adoc -> HEX палитры chg PDF-темы; те же цвета, что у функций env.forms.web.puml
PUML_HEX = {
    "new": "228B22", "edit": "FF8C00", "edit-back": "696969",
    "edit-front": "4B0082", "critical": "DC143C",
    "delete": "FF4500", "ask": "1E90FF",
}
MARK_RX = re.compile(r"\b(new|edit|edit-back|edit-front|critical|delete|ask)\(([^()]*)\)")
# помеченный фрагмент не разбивается переносом строк
TOKEN_RX = re.compile(r"\[\.[a-z-]+\]#.*?#|<color:#\w+>\*\*.*?\*\*</color>|\S+")
LINK_ARROW = {"solid": "-->", "dashed": "..>"}
# Путь !include темы PlantUML задаёт хозяин-проект: include резолвится относительно
# docdir главного документа, а тема в каждом проекте лежит по-своему
DEFAULT_INCLUDE = "vendor/scheme-tools/themes/astra/astra-main.puml"
WRAP_WIDTH = 68
WRAP_INDENT = "   "


def fail(msg):
    sys.exit(f"openapi2puml: {msg}")


def puml_text(text):
    # PlantUML не экранирует кавычки внутри строк — заменяем на типографские, чередуя
    out = []
    opening = True
    for ch in str(text):
        if ch == '"':
            out.append("«" if opening else "»")
            opening = not opening
        else:
            out.append(ch)
    return "".join(out)


def inline_marks(text, target):
    def sub(m):
        mark, inner = m.group(1), m.group(2)
        if target == "adoc":
            return f"[.{mark}]#{inner}#"
        return f"<color:#{PUML_HEX[mark]}>**{inner}**</color>"
    return MARK_RX.sub(sub, str(text))


def wrap(text, width=WRAP_WIDTH):
    # перенос длинных строк: ширина entity растёт по самой длинной строке,
    # поэтому всё длиннее width раскладываем на строки с висячим отступом;
    # помеченные фрагменты считаются одним неделимым токеном
    tokens = TOKEN_RX.findall(str(text))
    if not tokens:
        return ""
    lines, line = [], tokens[0]
    for token in tokens[1:]:
        glued = token[:1] in ",.;:)"
        if not glued and len(line) + 1 + len(token) > width:
            lines.append(line)
            line = token
        else:
            line += "" if glued else " "
            line += token
    lines.append(line)
    return ("\\n" + WRAP_INDENT).join(lines)


def puml_value(text, mark=None):
    text = inline_marks(puml_text(text), "puml")
    if mark in PUML_HEX:
        return f"<color:#{PUML_HEX[mark]}>**{wrap(text)}**</color>"
    return wrap(text)


def adoc_value(text, mark=None):
    text = inline_marks(text, "adoc")
    return f"[.{mark}]#{text}#" if mark in PUML_HEX else text


def resource_of(path):
    return re.sub(r"//+", "/", re.sub(r"\{[^}]+\}", "", path)) or "/"


def params_of(path):
    params = re.findall(r"\{([^}]+)\}", path)
    return "(" + ", ".join("{" + p + "}" for p in params) + ")" if params else "()"


def alias_of(resource):
    return re.sub(r"[^0-9a-zA-Z]+", "_", resource.strip("/")) or "root"


def operations(spec):
    for path, item in (spec.get("paths") or {}).items():
        item = item or {}
        for method in METHODS:
            op = item.get(method)
            if isinstance(op, dict):
                yield path, method, op


def emit_puml(spec, module, src, include):
    info = spec.get("info") or {}
    header = puml_text(str(info.get("version", "")))
    if info.get("x-revdate"):
        header += "\\nот " + puml_text(str(info["x-revdate"]))

    lines = [
        "@startuml",
        "",
        f"' сгенерировано openapi2puml.py; источник: openapi/{Path(src).name}; не править вручную",
        f"!include {include}",
        "",
        "right footer ivanov_vladimir",
        f"right header {header}",
        "",
        f"title МЕТОДЫ ДЛЯ УЗЛА: {module}",
        "",
        "skinparam DefaultTextAlignment left",
        "skinparam DefaultFontName Fira Code",
        "",
        f'package "{puml_text(str(info.get("title", module)).upper())}" {{',
        "",
    ]

    groups = {}
    for path, method, op in operations(spec):
        groups.setdefault(resource_of(path), []).append((path, method, op))

    for resource, ops in groups.items():
        alias = alias_of(resource)
        procedure = any((op.get("x-kind") or "").upper() == "PROCEDURE" for _, _, op in ops)
        lines.append(f'  entity "{puml_text(resource)}" as {alias} '
                     f'<<{"procedure" if procedure else "resource"}>> {{')
        for _, _, op in ops:
            if op.get("x-script"):
                lines.append(f"    script : {puml_value(op['x-script'])}")
        reads = [row for _, _, op in ops for row in (op.get("x-db-read") or [])]
        if reads:
            lines.append("    .. READ ..")
            for i, row in enumerate(reads):
                lines.append(f"    {row.get('order', i + 1)} "
                             f"{row.get('schema', '')}.{puml_value(row.get('table', ''), row.get('mark'))} : "
                             f"{puml_value(row.get('values', ''))}")
        writes = [row for _, _, op in ops for row in (op.get("x-db-write") or [])]
        if writes:
            lines.append("    .. WRITE ..")
            for i, row in enumerate(writes):
                tables = " + ".join(str(t) for t in (row.get("tables") or []))
                lines.append(f"    {row.get('order', i + 1)} "
                             f"{puml_value(tables, row.get('mark'))} : "
                             f"{puml_value(row.get('form', ''))}")
        front = [row for _, _, op in ops for row in (op.get("x-front-db") or [])]
        if front:
            lines.append("    .. FRONT-DB ..")
            for row in front:
                lines.append(f"    {puml_value(row.get('front', ''), row.get('mark'))}")
                lines.append(f"    {WRAP_INDENT}-> {puml_value(row.get('db', ''))}")
                if row.get("algorithm"):
                    lines.append(f"    {WRAP_INDENT}алг: {puml_value(row['algorithm'])}")
                if row.get("ret"):
                    lines.append(f"    {WRAP_INDENT}ret: {puml_value(row['ret'])}")
        lines.append("    --")
        for path, method, op in ops:
            label = op.get("x-kind") or op.get("summary") or ""
            lines.append(f"    {method.upper()}{params_of(path)} : {puml_value(label)}")
        for _, _, op in ops:
            for note in op.get("x-notes") or []:
                lines.append(f"    {puml_value(note.get('text', ''), note.get('mark', 'ask'))}")
        lines += ["  }", ""]

    lines.append("}")
    lines.append("")
    for link in spec.get("x-links") or []:
        arrow = LINK_ARROW.get(link.get("kind", "solid"), "-->")
        label = f" : {puml_text(link['label'])}" if link.get("label") else ""
        lines.append(f"  {alias_of(resource_of(link['from']))} {arrow} "
                     f"{alias_of(resource_of(link['to']))}{label}")
    lines += ["", "@enduml", ""]
    return "\n".join(lines)


def table(title, opts_cols, header, rows):
    out = [f".{title}", f"[{{table-opts-form}},{{{opts_cols}}}]", "|===", header, ""]
    out += rows
    out += ["|===", ""]
    return out


def emit_adoc(spec, module, src):
    out = [
        "////",
        f"СГЕНЕРИРОВАНО openapi2puml.py ИЗ openapi/{Path(src).name}",
        "ТЕКСТОВЫЙ ДАМП ДЛЯ РЕВЬЮ: в документ не включается, правки вносятся в YAML.",
        "////",
        "",
    ]
    for path, method, op in operations(spec):
        out.append(f"====== {method.upper()} `{path}`")
        out.append("")
        if op.get("summary"):
            out += [adoc_value(op["summary"]), ""]
        if op.get("x-kind"):
            out += [f"*ВИД ОПЕРАЦИИ:* `{op['x-kind']}`", ""]
        if op.get("x-script"):
            out += [f"*СКРИПТ:* `{op['x-script']}`", ""]

        reads = op.get("x-db-read") or []
        if reads:
            rows = []
            for i, row in enumerate(reads):
                rows += [
                    f"| {row.get('order', i + 1)}",
                    f"| `{row.get('schema', '')}`",
                    f"| `{adoc_value(row.get('table', ''))}`",
                    f"| {adoc_value(row.get('values', ''))}",
                    "",
                ]
            out += table("Запрашиваемые данные БД", "table-cols-endpoint-read",
                         "^|ORDER ^|SCHEMA ^|TABLE ^|VALUES", rows)

        writes = op.get("x-db-write") or []
        if writes:
            rows = []
            for i, row in enumerate(writes):
                tables = " +\n".join(f"`{adoc_value(t)}`" for t in (row.get("tables") or []))
                rows += [f"| {row.get('order', i + 1)}",
                         f"| {adoc_value(row.get('form', ''), row.get('mark'))}",
                         f"| {tables}", ""]
            out += table("Порядок записи в БД", "table-cols-endpoint-write",
                         "^|ПОРЯДОК ^|ФОРМА ^|ТАБЛИЦЫ", rows)

        front = op.get("x-front-db") or []
        if front:
            rows = []
            for row in front:
                rows += [f"| `{row.get('rest', '')}`",
                         f"| {adoc_value(row.get('front', ''), row.get('mark'))}",
                         f"| {adoc_value(row.get('db', ''))}",
                         f"| {adoc_value(row.get('algorithm', ''))}",
                         f"| {adoc_value(row.get('ret', ''))}", ""]
            out += table("Связка фронт-БД", "table-cols-endpoint-frontdb",
                         "^|REST ^|FRONT ^|DB ^|АЛГОРИТМ ^|RET", rows)

        for note in op.get("x-notes") or []:
            out += [adoc_value(note.get("text", ""), note.get("mark", "ask")), ""]

        known = {"summary", "x-kind", "x-script", "x-db-read", "x-db-write", "x-front-db", "x-notes"}
        extra = {k: v for k, v in op.items() if k not in known}
        if extra:
            out += [
                ".Дополнительно (вне минимального профиля)",
                "[source,yaml]",
                "----",
                yaml.safe_dump(extra, allow_unicode=True, sort_keys=False).rstrip(),
                "----",
                "",
            ]
    return "\n".join(out)


def main():
    ap = argparse.ArgumentParser(
        description="OpenAPI (минимальный профиль) -> sur-endpoints-<модуль>.puml + .adoc",
        epilog="пример: python src/sur-schemes/scripts/openapi2puml.py "
               "src/sur-schemes/openapi/sur-org.yaml -o resources/generated",
    )
    ap.add_argument("src", help="YAML-спецификация, имя вида sur-<модуль>.yaml")
    ap.add_argument("-o", "--outdir", default=".", help="каталог результатов (по умолчанию текущий)")
    ap.add_argument("--include", default=DEFAULT_INCLUDE,
                    help="путь !include темы PlantUML относительно docdir главного документа "
                         f"(по умолчанию {DEFAULT_INCLUDE})")
    args = ap.parse_args()

    src = Path(args.src)
    spec = yaml.safe_load(src.read_text(encoding="utf-8")) or {}
    for key in ("openapi", "info", "paths"):
        if key not in spec:
            fail(f"в {src} нет обязательного ключа '{key}'")
    module = src.stem[4:] if src.stem.startswith("sur-") else src.stem
    outdir = Path(args.outdir)
    outdir.mkdir(parents=True, exist_ok=True)

    (outdir / f"sur-endpoints-{module}.puml").write_text(emit_puml(spec, module, src, args.include), encoding="utf-8")
    (outdir / f"sur-endpoints-{module}.adoc").write_text(
        emit_adoc(spec, module, src), encoding="utf-8")
    print(f"sur-endpoints-{module}.puml, sur-endpoints-{module}.adoc")


if __name__ == "__main__":
    main()
