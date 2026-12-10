# Конвейерные команды схем: BPMN, формы form-js, OpenAPI -> JSON/SVG/PNG/PUML/ADOC/DRAWIO.
# Репозиторий не зависит от хозяина: все пути потребляющего проекта передаются
# переменными, без них цель останавливается с именем недостающей. Типовой вызов:
#   make -C vendor/scheme-tools drawio BPMN=<имя> BPMN_DIR=<...>/bpmn OUT_DIR=<...>/generated
# Артефакты в граф сборки хозяина не входят: хозяин сам объявляет правила с этими
# командами в рецептах, чтобы сохранить инкрементальность своей сборки.

SHELL := /bin/sh

.DEFAULT_GOAL := help
.PHONY: help export-bpmn check-bpmn style-bpmn prepare-bpmn drawio clean-chg optimize-svg export-forms openapi test-dbml2csv

BPMN ?= sur-bpmn-org

# Пути хозяина: где лежат исходники и куда класть артефакты
BPMN_DIR ?=
FORM_DIR ?=
OPENAPI_DIR ?=
OUT_DIR ?=
# Каталог JSON-графа процесса. Отдельная переменная, потому что OUT_DIR у хозяина —
# каталог ресурсов SVG/PNG, из которого style-bpmn берёт и входной, и выходной SVG.
JSON_DIR ?= $(BPMN_DIR)/../out
# Тема asciidoctor-pdf с блоками chg: и rt: — контракт скрипта раскраски
THEME ?=
# Путь !include для генерируемого puml, относительно docdir главного документа хозяина
PUML_INCLUDE ?=
# Модуль спецификации openapi/sur-<модуль>.yaml
MOD ?=

# Прямые пути для разовых прогонов style-bpmn (иначе выводятся из переменных выше).
# Экспортёр включает редакцию процесса в имя файла (sur-bpmn-incidents_rev7.json),
# поэтому GRAPH ищется шаблоном и берётся самый свежий по mtime: сортировка по имени
# дала бы _rev10 раньше _rev7. Явно переданный GRAPH= всегда побеждает.
SVG_IN ?= $(OUT_DIR)/$(BPMN).svg
GRAPH ?= $(shell ls -1t $(JSON_DIR)/$(BPMN)_rev*.json 2>/dev/null | head -n 1)
SVG_OUT ?= $(OUT_DIR)/$(BPMN)$(if $(call truthy),-biz,).svg
# Сырой SVG из bpmn-to-image — только вход для раскраски, поэтому лежит точечным
# файлом и удаляется: как артефакт он дальше никому не нужен.
RAW_SVG ?= $(OUT_DIR)/.$(BPMN).raw.svg

need = $(if $(strip $($1)),,$(error цель «$@»: не задана переменная хозяина $1))
need-graph = $(if $(strip $(GRAPH)),,$(error цель «$@»: в $(JSON_DIR) нет $(BPMN)_rev*.json — сначала соберите его целью export-bpmn))
# BUSINESS считается включённым только при 1/yes/true: $(if ...) в make истинно
# для любой непустой строки, поэтому BUSINESS=0 иначе тихонько давал бизнес-вид
truthy = $(filter 1 yes true YES TRUE Yes True,$(BUSINESS))
# DRY у clean-chg понимается так же: DRY=0 не должен включать сухой прогон
dry = $(filter 1 yes true YES TRUE Yes True,$(DRY))

export-bpmn: ## Семантический граф процесса -> $(JSON_DIR)/<имя>_rev<редакция>.json
	$(call need,BPMN_DIR)
	@mkdir -p $(JSON_DIR)
	@node scripts/export-bpmn.mjs $(BPMN_DIR)/$(BPMN).bpmn $(JSON_DIR)/

check-bpmn: ## Сверить JSON-граф с .bpmn независимым разбором XML
	$(call need,BPMN_DIR)
	$(call need-graph)
	@node scripts/check-bpmn-export.mjs $(BPMN_DIR)/$(BPMN).bpmn $(GRAPH)

# BUSINESS=1 — бизнес-вид: техника приглушается, комментарии к узлам убираются
style-bpmn: ## Раскрасить SVG по маркерам documentation [BUSINESS=1] [SVG_IN= GRAPH= SVG_OUT=]
	$(call need,OUT_DIR)
	$(call need,THEME)
	$(call need-graph)
	@test "$(abspath $(SVG_IN))" != "$(abspath $(SVG_OUT))" || { echo "style-bpmn: SVG_OUT совпадает с SVG_IN — исходный SVG был бы перезаписан; задайте SVG_OUT= или соберите всё целью prepare-bpmn"; exit 1; }
	@mkdir -p $(OUT_DIR)
	@PDF_THEME=$(THEME) node scripts/style-bpmn-svg.mjs $(SVG_IN) $(GRAPH) $(BPMN_DIR)/$(BPMN).bpmn $(SVG_OUT) $(if $(call truthy),--business,)

# Порядок шагов обязателен: раскраска ищет фигуры по class="djs-*", а оптимизатор
# их снимает, поэтому optimize — последний шаг перед растром.
# export-bpmn вынесен в зависимости, а не в первую строку рецепта: make раскрывает
# ВЕСЬ рецепт до выполнения первой команды, поэтому $(GRAPH) внутри рецепта остался бы
# пустым — JSON к моменту раскрытия ещё не существовал бы.
prepare-bpmn: export-bpmn ## Весь набор по процессу: -full/-biz SVG+PNG, JSON-граф, drawio
	$(call need,BPMN_DIR)
	$(call need,OUT_DIR)
	$(call need,THEME)
	$(call need-graph)
	@mkdir -p $(OUT_DIR)
	@bpmn-to-image --no-footer --no-title $(BPMN_DIR)/$(BPMN).bpmn:$(RAW_SVG)
	@sed -i 's/Arial, sans-serif/IBM Plex Sans, Open Sans/g' $(RAW_SVG)
	@PDF_THEME=$(THEME) node scripts/style-bpmn-svg.mjs $(RAW_SVG) $(GRAPH) $(BPMN_DIR)/$(BPMN).bpmn $(OUT_DIR)/$(BPMN)-full.svg
	@PDF_THEME=$(THEME) node scripts/style-bpmn-svg.mjs $(RAW_SVG) $(GRAPH) $(BPMN_DIR)/$(BPMN).bpmn $(OUT_DIR)/$(BPMN)-biz.svg --business
	@rm -f $(RAW_SVG)
	@node scripts/optimize-bpmn-svg.mjs $(OUT_DIR)/$(BPMN)-full.svg $(RAW_SVG) && mv $(RAW_SVG) $(OUT_DIR)/$(BPMN)-full.svg
	@node scripts/optimize-bpmn-svg.mjs $(OUT_DIR)/$(BPMN)-biz.svg $(RAW_SVG) && mv $(RAW_SVG) $(OUT_DIR)/$(BPMN)-biz.svg
	@rsvg-convert --width=$$(sed -n 's/.*<svg[^>]* width="\([0-9]*\)".*/\1/p' $(OUT_DIR)/$(BPMN)-full.svg | head -1) --background-color=white --format=png --output=$(OUT_DIR)/$(BPMN)-full.png $(OUT_DIR)/$(BPMN)-full.svg
	@rsvg-convert --width=$$(sed -n 's/.*<svg[^>]* width="\([0-9]*\)".*/\1/p' $(OUT_DIR)/$(BPMN)-biz.svg | head -1) --background-color=white --format=png --output=$(OUT_DIR)/$(BPMN)-biz.png $(OUT_DIR)/$(BPMN)-biz.svg
	@node scripts/bpmn2drawio.mjs $(BPMN_DIR)/$(BPMN).bpmn $(OUT_DIR)/$(BPMN).drawio
	@echo "✔ prepare-bpmn $(BPMN): $(OUT_DIR)/$(BPMN){-full,-biz}.{svg,png}, $(BPMN).drawio, $$(basename $(GRAPH))"

drawio: ## Редактируемая копия процесса -> $(OUT_DIR)/$(BPMN).drawio
	$(call need,BPMN_DIR)
	$(call need,OUT_DIR)
	@mkdir -p $(OUT_DIR)
	@node scripts/bpmn2drawio.mjs $(BPMN_DIR)/$(BPMN).bpmn $(OUT_DIR)/$(BPMN).drawio

# Чистка маркеров @chg правит ИСХОДНЫЙ .bpmn на месте, поэтому она вне графа сборки
# и требует явного BPMN: общий дефолт sur-bpmn-org почистил бы не тот процесс молча.
# От порчи XML цель страхует скрипт: три сверки с bpmn-moddle до записи файла.
clean-chg: BPMN :=
clean-chg: ## Снять принятые маркеры @chg из .bpmn (BPMN= обязателен) [DROP="new edit" DRY=1]
	$(call need,BPMN_DIR)
	@test -n '$(BPMN)' || { echo "цель «clean-chg»: задайте BPMN=<имя процесса> — чистка правит файл на месте"; exit 1; }
	@node scripts/clean-bpmn-chg.mjs $(BPMN_DIR)/$(BPMN).bpmn $(if $(DROP),--drop '$(DROP)',) $(if $(call dry),--dry,)

optimize-svg: ## Облегчить готовый SVG [SVG_IN= SVG_OUT=]; запускать ПОСЛЕ style-bpmn
	$(call need,OUT_DIR)
	@node scripts/optimize-bpmn-svg.mjs $(SVG_IN) $(or $(OPT_OUT),$(SVG_OUT))

export-forms: ## PNG форм из FORM_DIR [ONLY=<имя формы>]
	$(call need,FORM_DIR)
	$(call need,OUT_DIR)
	@npm run export:forms --silent -- $(if $(ONLY),--only $(ONLY),) --src '$(FORM_DIR)/**/*.form' --out $(OUT_DIR)

openapi: ## puml+adoc эндпоинтов из OPENAPI_DIR/sur-$(MOD).yaml
	$(call need,MOD)
	$(call need,OPENAPI_DIR)
	$(call need,OUT_DIR)
	$(call need,PUML_INCLUDE)
	@mkdir -p $(OUT_DIR)
	@python scripts/openapi2puml.py $(OPENAPI_DIR)/sur-$(MOD).yaml -o $(OUT_DIR) --include $(PUML_INCLUDE)

test-dbml2csv: ## pytest-тесты экспортёра DBML->CSV (регрессии на реальном файле — если лежит рядом)
	@python -m pytest scripts/test-dbml2csv.py -q

# Справка собирается из пометок `## ` у целей, поэтому не может разойтись с реальностью
help: ## Показать эту справку
	@echo "Команды scheme-tools (вызываются из проекта-хозяина с переменными путей):"
	@echo ""
	@awk '/^[a-z][a-z-]*: *## /{ t=$$1; sub(/:.*/,"",t); d=$$0; sub(/^.*## /,"",d); printf "  make %-16s %s\n", t, d }' $(MAKEFILE_LIST)
	@echo ""
	@echo "Переменные хозяина:"
	@echo "  BPMN=<имя>          - файл процесса без .bpmn (по умолчанию: $(BPMN))"
	@echo "  BPMN_DIR=<кат>      - каталог .bpmn хозяина"
	@echo "  FORM_DIR=<кат>      - каталог .form хозяина"
	@echo "  OPENAPI_DIR=<кат>   - каталог sur-<модуль>.yaml хозяина"
	@echo "  OUT_DIR=<кат>       - каталог артефактов хозяина (SVG/PNG)"
	@echo "  JSON_DIR=<кат>      - каталог JSON-графа процесса (по умолчанию: \$$BPMN_DIR/../out)"
	@echo "  THEME=<файл>        - тема asciidoctor-pdf для style-bpmn"
	@echo "  PUML_INCLUDE=<путь> - !include темы PlantUML относительно docdir хозяина"
	@echo "  MOD=<модуль>        - спецификация openapi для цели openapi"
	@echo "  BUSINESS=1          - бизнес-вид (только 1/yes/true; BUSINESS=0 даёт полный вид)"
	@echo "  ONLY=<имя>, SVG_IN/GRAPH/SVG_OUT/OPT_OUT - модификаторы отдельных целей"
	@echo "  DROP=\"<роли>\"       - роли @chg, которые снимает clean-chg (по умолчанию: new edit edit-back edit-front)"
	@echo "  DRY=1                 - clean-chg печатает отчёт и не записывает файл (истинно только 1/yes/true)"
