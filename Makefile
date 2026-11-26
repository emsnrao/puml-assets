# Конвейерные команды схем: BPMN, формы form-js, OpenAPI -> JSON/SVG/PNG/PUML/ADOC/DRAWIO.
# Репозиторий не зависит от хозяина: все пути потребляющего проекта передаются
# переменными, без них цель останавливается с именем недостающей. Типовой вызов:
#   make -C vendor/scheme-tools drawio BPMN=<имя> BPMN_DIR=<...>/bpmn OUT_DIR=<...>/generated
# Артефакты в граф сборки хозяина не входят: хозяин сам объявляет правила с этими
# командами в рецептах, чтобы сохранить инкрементальность своей сборки.

SHELL := /bin/sh

.DEFAULT_GOAL := help
.PHONY: help export-bpmn check-bpmn style-bpmn drawio export-forms openapi test-dbml2csv

BPMN ?= sur-bpmn-org

# Пути хозяина: где лежат исходники и куда класть артефакты
BPMN_DIR ?=
FORM_DIR ?=
OPENAPI_DIR ?=
OUT_DIR ?=
# Тема asciidoctor-pdf с блоками chg: и rt: — контракт скрипта раскраски
THEME ?=
# Путь !include для генерируемого puml, относительно docdir главного документа хозяина
PUML_INCLUDE ?=
# Модуль спецификации openapi/sur-<модуль>.yaml
MOD ?=

# Прямые пути для разовых прогонов style-bpmn (иначе выводятся из переменных выше)
SVG_IN ?= $(OUT_DIR)/$(BPMN).svg
GRAPH ?= $(BPMN_DIR)/../out/$(BPMN).json
SVG_OUT ?= $(OUT_DIR)/$(BPMN)$(if $(BUSINESS),-biz,).svg

need = $(if $(strip $($1)),,$(error цель «$@»: не задана переменная хозяина $1))

export-bpmn: ## Семантический граф процесса -> JSON в out/ рядом с BPMN_DIR
	$(call need,BPMN_DIR)
	@mkdir -p $(BPMN_DIR)/../out
	@node scripts/export-bpmn.mjs $(BPMN_DIR)/$(BPMN).bpmn $(BPMN_DIR)/../out/$(BPMN).json

check-bpmn: ## Сверить JSON-граф с .bpmn независимым разбором XML
	$(call need,BPMN_DIR)
	@node scripts/check-bpmn-export.mjs $(BPMN_DIR)/$(BPMN).bpmn $(BPMN_DIR)/../out/$(BPMN).json

# BUSINESS=1 — бизнес-вид: технические элементы приглушаются до 30%
style-bpmn: ## Раскрасить SVG по маркерам documentation [BUSINESS=1] [SVG_IN= GRAPH= SVG_OUT=]
	$(call need,OUT_DIR)
	$(call need,THEME)
	@PDF_THEME=$(THEME) node scripts/style-bpmn-svg.mjs $(SVG_IN) $(GRAPH) $(SVG_OUT) $(if $(BUSINESS),--business,)

drawio: ## Редактируемая копия процесса -> $(OUT_DIR)/$(BPMN).drawio
	$(call need,BPMN_DIR)
	$(call need,OUT_DIR)
	@mkdir -p $(OUT_DIR)
	@node scripts/bpmn2drawio.mjs $(BPMN_DIR)/$(BPMN).bpmn $(OUT_DIR)/$(BPMN).drawio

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
	@echo "  OUT_DIR=<кат>       - каталог артефактов хозяина"
	@echo "  THEME=<файл>        - тема asciidoctor-pdf для style-bpmn"
	@echo "  PUML_INCLUDE=<путь> - !include темы PlantUML относительно docdir хозяина"
	@echo "  MOD=<модуль>        - спецификация openapi для цели openapi"
	@echo "  BUSINESS=1, ONLY=<имя>, SVG_IN/GRAPH/SVG_OUT - модификаторы отдельных целей"
