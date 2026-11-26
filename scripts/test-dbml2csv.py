#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Функциональные тесты для dbml2csv.py.

Запуск:
    pytest -v test_dbml2csv.py
    pytest -v test_dbml2csv.py -k real      # только тесты на реальном файле

Покрытие:
  * полный экспорт: имя файла от Project, заголовок, порядок строк, содержимое ячеек;
  * фильтры -s/--schema, -t/--table (полное и короткое имя) и их комбинации;
  * Обязательное (not null / pk), Умолчание, Описание;
  * Дополнительно: PK (в т.ч. составной из Indexes), FK с направлениями >, <, <>
    и кодами действий (C/R/N/D/A), составные Ref, inline ref, U, I, C;
  * разворачивание TablePartial (~name);
  * игнорирование TableGroup, Records, DiagramView, Enum, комментариев;
  * опции -o/--output-dir, --encoding, --delimiter;
  * валидация dbml2sql: ошибка -> выход 2, успех -> удаление .sql, --force,
    --no-validate, отсутствие утилиты;
  * регрессии на реальном файле ERD_new-sur.dbml (если лежит рядом).
"""

import csv
import os
import pathlib
import sys
from collections import Counter

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import dbml2csv  # noqa: E402

HEADER = ['Схема', 'Таблица', 'Столбец', 'Тип данных',
          'Обязательное', 'Умолчание', 'Описание', 'Дополнительно']

REAL_FILENAMES = ('ERD_new-sur.dbml.txt', 'ERD_new-sur.dbml')

# ---------------------------------------------------------------------------
# Синтетический документ, покрывающий все возможности парсера
# ---------------------------------------------------------------------------

SYNTH_DBML = r'''
Project testproj {
database_type: 'PostgreSQL'
Note: 'Тестовая база'
// строковый комментарий вне блоков
}

/* блочный
   комментарий */

Enum colors {
"red"  [note: 'Красный']
"blue"
}

Table users [headercolor: #108b71] {
id         serial      [pk, not null, increment, note: 'Идентификатор']
login      varchar(50) [not null, unique, note: 'Логин'] // комментарий к столбцу
email      text        [null, note: 'Электронная почта, служебная // не проверять']
status     colors      [not null, default: `blue`]
created_at timestamp   [not null, default: `now()`]
score      integer     [default: 0]
Indexes {
email [unique]
score
}
Records {
1, 'u1', 'a@b.c', 'red', '2024-01-01', 5
}
Note: 'Пользователи'
}

Table shop.orders as orders {
id      serial        [pk, not null]
user_id integer       [not null]
total   numeric(10,2) [null]
comment text          [null]
Records {
1, 1, 10.5, 'первый заказ'
}
}

Table shop.payments as payments {
id       serial        [pk, not null]
order_id integer       [not null]
amount   numeric(10,2) [not null]
}

Table shop.invoices as invoices {
id      serial  [pk, not null]
order_a integer [not null]
order_b integer [not null]
}

Table shop.bundles as bundles {
id   serial  [pk, not null]
part integer [not null]
}

Table profiles {
id      serial  [pk, not null]
user_id integer [not null]
}

Table parent_t {
id       serial  [pk, not null]
child_id integer [null]
}

Table child_t {
id serial [pk, not null]
}

Table accounts {
id      serial  [pk, not null]
balance integer [not null]
owner   text    [null]
Checks {
`balance >= 0` [name: 'chk_balance_non_negative']
`owner IS NULL OR length(owner) > 2`
}
}

TablePartial audit {
created_by text      [null, note: 'Кто создал']
created_at timestamp [not null, default: `now()`]
}

Table documents {
id    serial [pk, not null]
title text   [not null]
~audit
}

Table inline_ref_t {
id        serial  [pk, not null]
parent_id integer [null, ref: > parent_t.id]
}

Table pk_only {
id  serial [pk]
val text   [null]
}

Ref: orders.user_id > users.id [delete: cascade, update: restrict]
Ref: payments.order_id > orders.id [delete: set null, update: no action]
Ref: invoices.(order_a, order_b) > bundles.(id, part) [delete: restrict, update: cascade]
Ref: profiles.user_id <> users.id [delete: restrict, update: restrict]
Ref: parent_t.child_id < child_t.id [delete: set default, update: cascade]

TableGroup ВСЁ {
users
shop.orders
}

DiagramView Default {
Schemas {
public
shop
}
Notes { * }
}
'''

# Ожидаемые строки реального файла:
# (схема, таблица, столбец, тип, обязательное, умолчание, описание, дополнительно)
REAL_SPOT_CHECKS = [
    ('geography', 'region', 'id', 'serial', 'ДА', '', 'Идентификатор региона', 'PK'),
    ('geography', 'region', 'two_sign_code', 'char(2)', 'ДА', '', 'Внутренний двузначный код региона', 'U'),
    ('geography', 'area', 'name', 'text', 'ДА', '', 'Наименование макрорегионального филиала (МРФ)', 'PK'),
    ('geography', 'branch', 'area_name', 'text', 'ДА', '', 'Наименование МРФ', 'FK(DR,UC) U'),
    ('geography', 'branch', 'region_id', 'integer', 'ДА', '', 'Идентификатор региона', 'FK(DR,UC)'),
    ('geography', 'location', 'mno_code', 'varchar(9)', 'ДА', '', 'Номер пункта сети (ВСН)', 'U C'),
    ('geography', 'location', 'branch_id', 'integer', 'НЕТ', '', 'Идентификатор регионального филиала (РФ)', 'FK(DR,UC) I'),
    ('geography', 'location', 'is_management', 'boolean', 'ДА', 'false', 'Признак центра управления', ''),
    ('geography', 'location', 'adm_parent_id', 'integer', 'НЕТ', '', 'Идентификатор административного родителя ПС по уровню управления', 'FK(DR,UC) I'),
    ('role_model', 'business_process_step_role', 'business_process_step_id', 'integer', 'ДА', '', 'Идентификатор этапа бизнес-процесса', 'PK FK(DC,UC) I'),
    ('role_model', 'business_process_step_role', 'permissions', 'organization.perm', 'НЕТ', '', 'Права на доступ к таблице', ''),
    ('organization', 'ipa_user', 'email', 'text', 'ДА', '', 'Адрес электронной почты', 'I C'),
    ('organization', 'ipa_user', 'patronymic', 'text', 'НЕТ', '', 'Отчество', 'I'),
    ('organization', 'employee', 'activate_date', 'timestamp', 'ДА', 'CURRENT_TIMESTAMP', 'Дата активации УЗ', 'C'),
    ('organization', 'employee', 'deactivate_date', 'timestamp', 'НЕТ', '', 'Дата деактивации УЗ', 'C'),
    ('organization', 'group_site', 'head_id', 'integer', 'НЕТ', '', 'Руководитель РГ в конкретном ПС', 'FK(DN,UC) I'),
    ('organization', 'group_site', 'location_id', 'integer', 'ДА', '', 'Идентификатор ПС', 'FK(DR,UC) U I'),
    ('organization', 'geo_closure', 'depth', 'integer', 'ДА', '', 'Глубина связи', 'I C'),
    ('organization', 'geo_closure', 'ancestor_type', 'organization.geo_node_type', 'ДА', '', 'Тип узла-предка', 'PK I C'),
    ('organization', 'acting_assignment', 'employee_id', 'integer', 'ДА', '', 'Кого замещают', 'FK(DC,UC) I C'),
    ('organization', 'acting_assignment', 'acting_employee_id', 'integer', 'ДА', '', 'Кто замещает (ВрИО)', 'FK(DC,UC) C'),
    ('organization', 'employee_role', 'role_id', 'integer', 'ДА', '', 'Идентификатор роли', 'PK FK(DC,UC) I'),
    ('organization', 'employee_position', 'employee_id', 'integer', 'ДА', '', 'Идентификатор элемента оргструктуры', 'PK FK(DC,UC)'),
    ('history', 'branch_log', 'id', 'integer', 'ДА', '', 'Идентификатор регионального филиала (РФ)', 'PK'),
    ('history', 'branch_log', 'action_type', 'history.action_types', 'ДА', '', 'INSERT, UPDATE, DELETE', ''),
    ('history', 'branch_log', 'delta', 'jsonb', 'НЕТ', '', 'Дельта изменений (только для UPDATE)', ''),
]


# ---------------------------------------------------------------------------
# Хелперы
# ---------------------------------------------------------------------------

def run(tmp_path, dbml_path, *extra, out=None):
    """Запуск main() с выводом во временный каталог и без dbml2sql."""
    argv = [str(dbml_path), '-o', str(out or tmp_path), '--no-validate', *extra]
    return dbml2csv.main(argv)


def load_rows(path, delimiter=','):
    with open(path, newline='', encoding='utf-8-sig') as f:
        reader = csv.DictReader(f, delimiter=delimiter)
        assert reader.fieldnames == HEADER, 'заголовок CSV не совпадает с ожидаемым'
        return list(reader)


def one(rows, schema, table, column):
    found = [r for r in rows
             if r['Схема'] == schema and r['Таблица'] == table and r['Столбец'] == column]
    assert len(found) == 1, 'ожидалась одна строка %s.%s.%s, найдено %d' % (
        schema, table, column, len(found))
    return found[0]


def patch_mkstemp(tmp_path, monkeypatch):
    """mkstemp внутри tmp_path, чтобы временные .sql не оседали в системном temp."""
    store = {}

    def fake_mkstemp(prefix=None, suffix=None):
        p = tmp_path / (str(prefix or 'tmp') + '0001' + str(suffix or ''))
        p.write_bytes(b'')
        fd = os.open(str(p), os.O_RDWR)
        store['path'] = str(p)
        return fd, str(p)

    monkeypatch.setattr(dbml2csv.tempfile, 'mkstemp', fake_mkstemp)
    return store


class FakeRun:
    def __init__(self, returncode, stderr=''):
        self.returncode = returncode
        self.stderr = stderr


# ---------------------------------------------------------------------------
# Фикстуры
# ---------------------------------------------------------------------------

@pytest.fixture()
def synth_path(tmp_path):
    p = tmp_path / 'synth.dbml'
    p.write_text(SYNTH_DBML, encoding='utf-8')
    return p


@pytest.fixture()
def real_path():
    here = pathlib.Path(__file__).resolve().parent
    for base in (here, pathlib.Path.cwd()):
        for name in REAL_FILENAMES:
            p = base / name
            if p.is_file():
                return p
    pytest.skip('рядом не найден ERD_new-sur.dbml(.txt) — тесты на реальном файле пропущены')


# ---------------------------------------------------------------------------
# Полный экспорт синтетического документа
# ---------------------------------------------------------------------------

class TestFullExportSynthetic:
    @pytest.fixture(autouse=True)
    def _export(self, tmp_path, synth_path, capsys):
        self.rc = run(tmp_path, synth_path)
        self.err = capsys.readouterr().err
        self.rows = load_rows(tmp_path / 'testproj.csv')

    def test_exit_code_and_no_warnings(self):
        assert self.rc == 0
        assert 'ПРЕДУПРЕЖДЕНИЕ' not in self.err

    def test_totals(self):
        assert len(self.rows) == 34
        assert len({(r['Схема'], r['Таблица']) for r in self.rows}) == 12

    def test_document_order(self):
        seq = list(dict.fromkeys((r['Схема'], r['Таблица']) for r in self.rows))
        assert seq == [
            ('public', 'users'), ('shop', 'orders'), ('shop', 'payments'),
            ('shop', 'invoices'), ('shop', 'bundles'), ('public', 'profiles'),
            ('public', 'parent_t'), ('public', 'child_t'), ('public', 'accounts'),
            ('public', 'documents'), ('public', 'inline_ref_t'), ('public', 'pk_only')]

    def test_default_schema_is_public(self):
        assert one(self.rows, 'public', 'users', 'id')['Схема'] == 'public'
        assert one(self.rows, 'public', 'documents', 'id')['Схема'] == 'public'

    def test_types_preserved(self):
        assert one(self.rows, 'public', 'users', 'login')['Тип данных'] == 'varchar(50)'
        assert one(self.rows, 'shop', 'orders', 'total')['Тип данных'] == 'numeric(10,2)'
        assert one(self.rows, 'public', 'users', 'status')['Тип данных'] == 'colors'

    def test_required(self):
        assert one(self.rows, 'public', 'users', 'login')['Обязательное'] == 'ДА'   # not null
        assert one(self.rows, 'public', 'users', 'email')['Обязательное'] == 'НЕТ'  # null
        assert one(self.rows, 'public', 'pk_only', 'id')['Обязательное'] == 'ДА'    # только pk

    def test_defaults(self):
        assert one(self.rows, 'public', 'users', 'status')['Умолчание'] == 'blue'
        assert one(self.rows, 'public', 'users', 'created_at')['Умолчание'] == 'now()'
        assert one(self.rows, 'public', 'users', 'score')['Умолчание'] == '0'
        assert one(self.rows, 'public', 'users', 'login')['Умолчание'] == ''

    def test_note_with_comma_and_slashes(self):
        # запятая корректно экранируется csv-модулем, // внутри строки не срезается
        assert one(self.rows, 'public', 'users', 'email')['Описание'] == \
            'Электронная почта, служебная // не проверять'

    def test_pk_and_one_to_one_fk(self):
        r = one(self.rows, 'public', 'users', 'id')
        assert r['Дополнительно'] == 'PK FK(DR,UR)'

    def test_inline_unique(self):
        assert one(self.rows, 'public', 'users', 'login')['Дополнительно'] == 'U'

    def test_unique_index(self):
        assert one(self.rows, 'public', 'users', 'email')['Дополнительно'] == 'U'

    def test_plain_index(self):
        assert one(self.rows, 'public', 'users', 'score')['Дополнительно'] == 'I'

    def test_fk_actions(self):
        assert one(self.rows, 'shop', 'orders', 'user_id')['Дополнительно'] == 'FK(DC,UR)'
        assert one(self.rows, 'shop', 'payments', 'order_id')['Дополнительно'] == 'FK(DN,UA)'

    def test_fk_direction_left_means_right_is_fk(self):
        # операция '<' — FK на правой стороне
        assert one(self.rows, 'public', 'parent_t', 'child_id')['Дополнительно'] == ''
        assert one(self.rows, 'public', 'child_t', 'id')['Дополнительно'] == 'PK FK(DD,UC)'

    def test_fk_one_to_one_marks_both_sides(self):
        assert one(self.rows, 'public', 'profiles', 'user_id')['Дополнительно'] == 'FK(DR,UR)'

    def test_composite_ref_marks_all_columns(self):
        # операция '>' — FK только на ссылающейся (левой) стороне
        assert one(self.rows, 'shop', 'invoices', 'order_a')['Дополнительно'] == 'FK(DR,UC)'
        assert one(self.rows, 'shop', 'invoices', 'order_b')['Дополнительно'] == 'FK(DR,UC)'
        # bundles — принимающая сторона: FK ей не ставится
        assert one(self.rows, 'shop', 'bundles', 'part')['Дополнительно'] == ''
        assert one(self.rows, 'shop', 'bundles', 'id')['Дополнительно'] == 'PK'

    def test_fk_without_actions_is_plain(self):
        assert one(self.rows, 'public', 'inline_ref_t', 'parent_id')['Дополнительно'] == 'FK'

    def test_checks_mark_columns(self):
        assert one(self.rows, 'public', 'accounts', 'balance')['Дополнительно'] == 'C'
        assert one(self.rows, 'public', 'accounts', 'owner')['Дополнительно'] == 'C'
        assert one(self.rows, 'public', 'accounts', 'id')['Дополнительно'] == 'PK'

    def test_partial_expansion(self):
        docs = [r for r in self.rows if r['Таблица'] == 'documents']
        assert [r['Столбец'] for r in docs] == ['id', 'title', 'created_by', 'created_at']
        assert one(self.rows, 'public', 'documents', 'created_by')['Обязательное'] == 'НЕТ'
        assert one(self.rows, 'public', 'documents', 'created_by')['Описание'] == 'Кто создал'
        assert one(self.rows, 'public', 'documents', 'created_at')['Умолчание'] == 'now()'

    def test_records_ignored(self):
        users = [r for r in self.rows if r['Таблица'] == 'users']
        assert len(users) == 6
        assert not any('a@b.c' in (v or '') for r in self.rows for v in r.values())

    def test_enums_groups_diagram_ignored(self):
        names = {r['Таблица'] for r in self.rows}
        assert 'colors' not in names      # Enum
        assert 'ВСЁ' not in names         # TableGroup
        assert 'Default' not in names     # DiagramView


# ---------------------------------------------------------------------------
# Фильтры
# ---------------------------------------------------------------------------

class TestFilters:
    def test_schema_filter(self, tmp_path, synth_path):
        rc = run(tmp_path, synth_path, '-s', 'shop')
        assert rc == 0
        rows = load_rows(tmp_path / 'testproj-shop.csv')
        assert len(rows) == 12
        assert {r['Таблица'] for r in rows} == {'orders', 'payments', 'invoices', 'bundles'}
        assert all(r['Схема'] == 'shop' for r in rows)

    def test_table_full_name(self, tmp_path, synth_path):
        rc = run(tmp_path, synth_path, '-t', 'shop.orders')
        assert rc == 0
        rows = load_rows(tmp_path / 'testproj-shop-orders.csv')
        assert len(rows) == 4

    def test_table_bare_name(self, tmp_path, synth_path):
        rc = run(tmp_path, synth_path, '-t', 'payments')
        assert rc == 0
        rows = load_rows(tmp_path / 'testproj-payments.csv')
        assert len(rows) == 3

    def test_schema_and_table_combined(self, tmp_path, synth_path):
        rc = run(tmp_path, synth_path, '-s', 'shop', '-t', 'invoices')
        assert rc == 0
        rows = load_rows(tmp_path / 'testproj-shop-invoices.csv')
        assert len(rows) == 3

    def test_no_match_returns_error(self, tmp_path, synth_path, capsys):
        rc = run(tmp_path, synth_path, '-s', 'ghost')
        assert rc == 1
        assert 'Доступны' in capsys.readouterr().err
        assert not (tmp_path / 'testproj.csv').exists()

    def test_missing_file(self, tmp_path):
        rc = dbml2csv.main([str(tmp_path / 'nope.dbml'), '--no-validate'])
        assert rc == 1


# ---------------------------------------------------------------------------
# Особые случаи
# ---------------------------------------------------------------------------

class TestCornerCases:
    def test_missing_partial_warns_but_works(self, tmp_path, capsys):
        p = tmp_path / 'mp.dbml'
        p.write_text('Project mp {\n}\nTable t1 {\nid serial [pk, not null]\n~ghost\n}\n',
                     encoding='utf-8')
        rc = dbml2csv.main([str(p), '-o', str(tmp_path), '--no-validate'])
        assert rc == 0
        assert 'TablePartial "ghost" не найден' in capsys.readouterr().err
        rows = load_rows(tmp_path / 'mp.csv')
        assert len(rows) == 1

    def test_no_project_block_uses_file_stem(self, tmp_path):
        p = tmp_path / 'nameless.dbml'
        p.write_text('Table alpha {\nid serial [pk, not null]\n}\n', encoding='utf-8')
        rc = dbml2csv.main([str(p), '-o', str(tmp_path), '--no-validate'])
        assert rc == 0
        assert (tmp_path / 'nameless.csv').is_file()


# ---------------------------------------------------------------------------
# Опции вывода
# ---------------------------------------------------------------------------

class TestOptions:
    def test_output_dir_created(self, tmp_path, synth_path):
        out = tmp_path / 'nested' / 'dir'
        rc = dbml2csv.main([str(synth_path), '-o', str(out), '--no-validate'])
        assert rc == 0
        assert (out / 'testproj.csv').is_file()

    def test_delimiter(self, tmp_path, synth_path):
        run(tmp_path, synth_path, '--delimiter', ';')
        rows = load_rows(tmp_path / 'testproj.csv', delimiter=';')
        assert len(rows) == 34

    def test_encoding_without_bom(self, tmp_path, synth_path):
        run(tmp_path, synth_path, '--encoding', 'utf-8')
        assert not (tmp_path / 'testproj.csv').read_bytes().startswith(b'\xef\xbb\xbf')

    def test_default_encoding_has_bom(self, tmp_path, synth_path):
        run(tmp_path, synth_path)
        assert (tmp_path / 'testproj.csv').read_bytes().startswith(b'\xef\xbb\xbf')


# ---------------------------------------------------------------------------
# Валидация dbml2sql (утилита подменяется заглушками)
# ---------------------------------------------------------------------------

class TestDbml2SqlValidation:
    def test_invalid_file_aborts(self, tmp_path, monkeypatch, capsys):
        bad = tmp_path / 'bad.dbml'
        bad.write_text('Table broken {', encoding='utf-8')
        store = patch_mkstemp(tmp_path, monkeypatch)
        monkeypatch.setattr(dbml2csv.shutil, 'which', lambda name: '/fake/bin/dbml2sql')
        monkeypatch.setattr(dbml2csv.subprocess, 'run',
                            lambda *a, **k: FakeRun(1, 'Syntax error at line 1'))
        rc = dbml2csv.main([str(bad), '-o', str(tmp_path)])
        assert rc == 2
        assert 'Syntax error at line 1' in capsys.readouterr().err
        assert not (tmp_path / 'bad.csv').exists()
        assert os.path.exists(store['path'])      # при ошибке временный .sql остаётся

    def test_force_continues_after_failure(self, tmp_path, monkeypatch):
        bad = tmp_path / 'bad.dbml'
        bad.write_text('Table broken {\nid serial [pk]\n}', encoding='utf-8')
        patch_mkstemp(tmp_path, monkeypatch)
        monkeypatch.setattr(dbml2csv.shutil, 'which', lambda name: '/fake/bin/dbml2sql')
        monkeypatch.setattr(dbml2csv.subprocess, 'run',
                            lambda *a, **k: FakeRun(1, 'Syntax error'))
        rc = dbml2csv.main([str(bad), '-o', str(tmp_path), '--force'])
        assert rc == 0
        assert (tmp_path / 'bad.csv').exists()

    def test_success_removes_sql_file(self, tmp_path, monkeypatch):
        src = tmp_path / 'good.dbml'
        src.write_text(SYNTH_DBML, encoding='utf-8')
        store = patch_mkstemp(tmp_path, monkeypatch)

        def fake_run(cmd, stdout=None, **kwargs):
            stdout.write(b'-- converted SQL\n')
            return FakeRun(0)

        monkeypatch.setattr(dbml2csv.shutil, 'which', lambda name: '/fake/bin/dbml2sql')
        monkeypatch.setattr(dbml2csv.subprocess, 'run', fake_run)
        rc = dbml2csv.main([str(src), '-o', str(tmp_path)])
        assert rc == 0
        assert 'path' in store
        assert not os.path.exists(store['path'])  # успешная конвертация — sql удалён
        assert (tmp_path / 'testproj.csv').exists()

    def test_tool_absent_continues_with_warning(self, tmp_path, synth_path, monkeypatch, capsys):
        def boom(*a, **k):
            raise AssertionError('subprocess.run не должен вызываться')
        monkeypatch.setattr(dbml2csv.shutil, 'which', lambda name: None)
        monkeypatch.setattr(dbml2csv.subprocess, 'run', boom)
        rc = dbml2csv.main([str(synth_path), '-o', str(tmp_path)])
        assert rc == 0
        assert 'dbml2sql не найден' in capsys.readouterr().err

    def test_no_validate_flag(self, tmp_path, synth_path, monkeypatch):
        def boom(*a, **k):
            raise AssertionError('при --no-validate внешние вызовы не ожидаются')
        monkeypatch.setattr(dbml2csv.shutil, 'which', boom)
        monkeypatch.setattr(dbml2csv.subprocess, 'run', boom)
        rc = dbml2csv.main([str(synth_path), '-o', str(tmp_path), '--no-validate'])
        assert rc == 0


# ---------------------------------------------------------------------------
# Регрессии на реальном файле ERD_new-sur.dbml
# ---------------------------------------------------------------------------

class TestRealFile:
    def test_full_export(self, tmp_path, real_path, capsys):
        rc = run(tmp_path, real_path)
        assert rc == 0
        assert 'ПРЕДУПРЕЖДЕНИЕ' not in capsys.readouterr().err
        rows = load_rows(tmp_path / 'sur.csv')
        assert len(rows) == 80
        assert len({(r['Схема'], r['Таблица']) for r in rows}) == 20

    def test_schema_distribution(self, tmp_path, real_path):
        run(tmp_path, real_path)
        rows = load_rows(tmp_path / 'sur.csv')
        assert Counter(r['Схема'] for r in rows) == {
            'geography': 21, 'role_model': 14, 'organization': 36, 'history': 9}

    def test_spot_checks(self, tmp_path, real_path):
        run(tmp_path, real_path)
        rows = load_rows(tmp_path / 'sur.csv')
        for schema, table, column, ctype, req, default, note, extra in REAL_SPOT_CHECKS:
            r = one(rows, schema, table, column)
            assert r['Тип данных'] == ctype, '%s.%s.%s: тип' % (schema, table, column)
            assert r['Обязательное'] == req, '%s.%s.%s: обязательное' % (schema, table, column)
            assert r['Умолчание'] == default, '%s.%s.%s: умолчание' % (schema, table, column)
            assert r['Описание'] == note, '%s.%s.%s: описание' % (schema, table, column)
            assert r['Дополнительно'] == extra, '%s.%s.%s: дополнительно' % (schema, table, column)

    def test_location_columns_order(self, tmp_path, real_path):
        run(tmp_path, real_path, '-t', 'geography.location')
        rows = load_rows(tmp_path / 'sur-geography-location.csv')
        assert [r['Столбец'] for r in rows] == [
            'id', 'name', 'mno_code', 'vsn_code', 'branch_id', 'type_id',
            'adm_ownership_level', 'is_management', 'adm_parent_id']

    def test_partial_expansion_order(self, tmp_path, real_path):
        rc = run(tmp_path, real_path, '-s', 'history')
        assert rc == 0
        rows = load_rows(tmp_path / 'sur-history.csv')
        assert len(rows) == 9
        assert [r['Столбец'] for r in rows] == [
            'id', 'name', 'area_name', 'region_id', 'action_type',
            'action_timestamp', 'user_name', 'user_ip', 'delta']

    def test_records_ignored(self, tmp_path, real_path):
        run(tmp_path, real_path)
        rows = load_rows(tmp_path / 'sur.csv')
        assert not any('Алтайский край' in (v or '') for r in rows for v in r.values())
        region = [r for r in rows if r['Схема'] == 'geography' and r['Таблица'] == 'region']
        assert len(region) == 4

    def test_enums_groups_views_ignored(self, tmp_path, real_path):
        run(tmp_path, real_path)
        rows = load_rows(tmp_path / 'sur.csv')
        tables = {(r['Схема'], r['Таблица']) for r in rows}
        assert ('geography', 'adm_ownership_levels') not in tables
        assert ('history', 'action_types') not in tables
        forbidden = {'ИСТОРИЯ_ИЗМЕНЕНИЙ', 'ГЕОГРАФИЯ', 'РОЛЕВАЯ_МОДЕЛЬ',
                     'ОРГСТРУКТУРА', 'ТЕХНИЧЕСКИЕ_ТАБЛИЦЫ', 'Default'}
        assert not (forbidden & {t for _, t in tables})

    def test_schema_filter(self, tmp_path, real_path):
        rc = run(tmp_path, real_path, '-s', 'geography')
        assert rc == 0
        rows = load_rows(tmp_path / 'sur-geography.csv')
        assert len(rows) == 21
        assert {r['Таблица'] for r in rows} == {'region', 'location_type', 'area', 'branch', 'location'}

    def test_table_filter_bare_name(self, tmp_path, real_path):
        rc = run(tmp_path, real_path, '-t', 'region')
        assert rc == 0
        rows = load_rows(tmp_path / 'sur-region.csv')
        assert len(rows) == 4
        assert all(r['Схема'] == 'geography' for r in rows)


if __name__ == '__main__':
    sys.exit(pytest.main([__file__, '-v']))
