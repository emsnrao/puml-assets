import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, relative, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { glob } from 'glob';
import puppeteer from 'puppeteer';

const __dirname   = dirname(fileURLToPath(import.meta.url));
const ROOT        = resolve(__dirname, '..');
const SCRIPTS_DIR = __dirname;
const REPO_ROOT   = resolve(ROOT, '../..');

// Запасные пути для разовых прогонов: формы рядом с репозиторием. Проект-хозяин
// (и Makefile этого репозитория) всегда передаёт свои пути через --src/--out
const DEFAULT_SRC_GLOB     = resolve(ROOT, 'form/**/*.form');
const TEMPLATE_PATH        = resolve(SCRIPTS_DIR, 'form-render.html');
const DEFAULT_OUT_DIR      = resolve(REPO_ROOT, 'resources/generated');
const FORM_VIEWER_PATH     = resolve(ROOT, 'node_modules/@bpmn-io/form-js/dist/form-viewer.umd.js');
const FORM_STYLES_PATH     = resolve(ROOT, 'node_modules/@bpmn-io/form-js/dist/assets/form-js.css');
const HTML_TO_IMAGE_PATH   = resolve(ROOT, 'node_modules/html-to-image/dist/html-to-image.js');
const FULL_HD_VIEWPORT     = { width: 1920, height: 1080 };
const DEFAULT_OUTPUT_WIDTH = Math.round(FULL_HD_VIEWPORT.width * 0.65);
// Формы независимы, но неограниченный пул страниц съедает память Chromium
const MAX_CONCURRENT_PAGES = 4;

function parseOptions(args) {
  let outputWidth = DEFAULT_OUTPUT_WIDTH;
  let only = null;
  let src = null;
  let out = null;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];

    if (argument === '--help' || argument === '-h') {
      return { help: true, outputWidth, only, src, out };
    }

    if (argument === '--only') {
      only = args[index + 1];
      index += 1;
      continue;
    }
    if (argument.startsWith('--only=')) {
      only = argument.slice('--only='.length);
      continue;
    }

    if (argument === '--src') {
      src = resolve(args[index + 1]);
      index += 1;
      continue;
    }
    if (argument.startsWith('--src=')) {
      src = resolve(argument.slice('--src='.length));
      continue;
    }

    if (argument === '--out') {
      out = resolve(args[index + 1]);
      index += 1;
      continue;
    }
    if (argument.startsWith('--out=')) {
      out = resolve(argument.slice('--out='.length));
      continue;
    }

    let rawWidth;
    if (argument === '--width') {
      rawWidth = args[index + 1];
      index += 1;
    } else if (argument.startsWith('--width=')) {
      rawWidth = argument.slice('--width='.length);
    } else {
      throw new Error(`Неизвестный аргумент: ${argument}`);
    }

    outputWidth = Number(rawWidth);
    if (!Number.isInteger(outputWidth) || outputWidth < 320 || outputWidth > 7680) {
      throw new Error('--width должен быть целым числом от 320 до 7680');
    }
  }

  if (only !== null && only.trim() === '') {
    throw new Error('--only требует непустого имени формы');
  }

  return { help: false, outputWidth, only, src, out };
}

function printHelp() {
  console.log(`
Экспорт form-js форм в PNG

Использование:
  npm run export:forms -- [--width <px>] [--only <имя>]

Параметры:
  --width <px>  ширина области захвата в CSS-px; по умолчанию ${DEFAULT_OUTPUT_WIDTH}px (65% от Full HD)
  --only <имя>  экспортировать только форму с этим именем (basename без .form);
                если совпадений нет — ошибка с кодом 1
  --src <маска> glob исходников .form; по умолчанию ${DEFAULT_SRC_GLOB}
  --out <кат>   каталог PNG; по умолчанию ${DEFAULT_OUT_DIR}
  --help        показать эту справку

PNG пишется в двойном разрешении (pixelRatio 2), высота — по содержимому формы.
Формы рендерятся пулом из ${MAX_CONCURRENT_PAGES} страниц одного браузера.
`);
}

function startLocalServer(routes) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const pathname = new URL(req.url || '/', 'http://localhost').pathname;
      const route = routes.get(pathname);

      if (!route) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }

      res.writeHead(200, {
        'Content-Type': route.contentType,
        'Cache-Control': 'no-store'
      });
      res.end(route.body);
    });

    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve({ server, port: server.address().port });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}

function decodePngDataUrl(dataUrl) {
  const commaIndex = dataUrl.indexOf(',');
  const metadata = dataUrl.slice(0, commaIndex);

  if (commaIndex === -1 || !metadata.startsWith('data:image/png')) {
    throw new Error('html-to-image вернул некорректный PNG data URL');
  }

  return Buffer.from(dataUrl.slice(commaIndex + 1), 'base64');
}

async function renderForm(browser, baseUrl, file, outputWidth, outDir) {
  console.log(`\n🔄 Обработка: ${basename(file)}`);
  let page;

  try {
    const json = JSON.parse(await readFile(file, 'utf8'));
    const outName = basename(file, '.form') + '.png';
    const outPath = resolve(outDir, outName);

    page = await browser.newPage();
    page.on('console', msg => console.log(`   [Browser ${msg.type()}] ${msg.text()}`));
    page.on('pageerror', err => console.error(`   [Browser Page Error]`, err.message));
    page.on('response', response => {
      if (response.status() >= 400) {
        console.warn(`   [Browser HTTP ${response.status()}] ${response.url()}`);
      }
    });

    await page.setViewport({
      ...FULL_HD_VIEWPORT,
      deviceScaleFactor: 1
    });
    await page.goto(`${baseUrl}/form-render.html`, { waitUntil: 'domcontentloaded' });

    const result = await page.evaluate(async ({ data, outputWidth }) => {
      try {
        if (typeof window.renderFormToPng !== 'function') {
          throw new Error('Функция renderFormToPng не загрузилась');
        }

        document.documentElement.style.setProperty('--capture-width', `${outputWidth}px`);
        return { pngDataUrl: await window.renderFormToPng(data) };
      } catch (error) {
        return {
          error: `${error?.message || String(error)}\n${error.stack || ''}`
        };
      }
    }, { data: json, outputWidth });

    if (result.error) {
      console.error(`❌ Ошибка рендера ${basename(file)}:\n${result.error}`);
      return false;
    }

    const png = decodePngDataUrl(result.pngDataUrl);
    await writeFile(outPath, png);

    console.log(`✅ Успешно: ${relative(REPO_ROOT, outPath)}`);
    return true;
  } catch (error) {
    console.error(`❌ Ошибка обработки ${basename(file)}:\n${error.stack || error.message}`);
    return false;
  } finally {
    if (page) {
      await page.close();
    }
  }
}

async function main() {
  const { help, outputWidth, only, src, out } = parseOptions(process.argv.slice(2));
  if (help) {
    printHelp();
    return;
  }
  const srcGlob = src ?? DEFAULT_SRC_GLOB;
  const outDir = out ?? DEFAULT_OUT_DIR;

  await mkdir(outDir, { recursive: true });

  let files = await glob(srcGlob);
  if (only !== null) {
    files = files.filter(f => basename(f, '.form') === only);
    if (files.length === 0) {
      console.error(`❌ Форма «${only}» не найдена по маске: ${srcGlob}`);
      process.exitCode = 1;
      return;
    }
  } else if (files.length === 0) {
    console.log('⚠️  Формы не найдены по маске:', srcGlob);
    return;
  }

  console.log(`🔍 Найдено форм: ${files.length}`);
  console.log(`📐 Ширина захвата: ${outputWidth}px; PNG в 2x, высота — по содержимому`);

  const [templateHtml, formViewer, formStyles, htmlToImage] = await Promise.all([
    readFile(TEMPLATE_PATH),
    readFile(FORM_VIEWER_PATH),
    readFile(FORM_STYLES_PATH),
    readFile(HTML_TO_IMAGE_PATH)
  ]);

  const htmlRoute = { body: templateHtml, contentType: 'text/html; charset=utf-8' };
  const routes = new Map([
    ['/', htmlRoute],
    ['/form-render.html', htmlRoute],
    ['/vendor/form-viewer.umd.js', { body: formViewer, contentType: 'text/javascript; charset=utf-8' }],
    ['/vendor/form-js.css', { body: formStyles, contentType: 'text/css; charset=utf-8' }],
    ['/vendor/html-to-image.js', { body: htmlToImage, contentType: 'text/javascript; charset=utf-8' }]
  ]);

  const { server, port } = await startLocalServer(routes);
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`🌐 Локальный сервер запущен на ${baseUrl}`);

  let browser;
  let failures = 0;

  try {
    browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-gpu']
    });

    const queue = [...files];
    const workers = Array.from(
      { length: Math.min(MAX_CONCURRENT_PAGES, queue.length) },
      () => (async () => {
        while (queue.length > 0) {
          const ok = await renderForm(browser, baseUrl, queue.shift(), outputWidth, outDir);
          if (!ok) {
            failures += 1;
          }
        }
      })()
    );
    await Promise.all(workers);
  } finally {
    if (browser) {
      await browser.close();
    }
    await closeServer(server);
    console.log('\n🏁 Сервер остановлен, готово!');
  }

  if (failures > 0) {
    console.error(`❌ Форм, которые не удалось экспортировать: ${failures}`);
    process.exitCode = 1;
  }
}

main().catch(err => { console.error('Критическая ошибка скрипта:', err); process.exit(1); });
