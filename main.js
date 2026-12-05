'use strict';

/**
 * Electron-обёртка для «Курилки».
 *
 * Приложение — обычное статическое PWA (index.html + vendor/firebase/*),
 * поэтому вместо file:// поднимаем крошечный HTTP-сервер на 127.0.0.1.
 * Это нужно, чтобы:
 *  - работали ES-модули (<script type="module">) и Service Worker;
 *  - localStorage / IndexedDB жили на стабильном origin'е (порт фиксирован).
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { URL } = require('node:url');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, shell, screen, Notification } = require('electron');

// Windows 10/11 показывает toast-уведомления только приложению с AppUserModelID.
// Значение совпадает с appId сборки (package.json -> build.appId).
app.setAppUserModelId('ru.kurilka.app');

// --- конфигурация ---------------------------------------------------------

const ROOT = __dirname;
const HOST = '127.0.0.1';
const WINDOW_BG = '#0f172a';

// Геометрия окна по умолчанию и границы, ниже которых приложение не сворачиваем
const DEFAULT_WIDTH = 440;
const DEFAULT_HEIGHT = 820;
const MIN_WIDTH = 380;
const MIN_HEIGHT = 680;

// Файл с последней позицией/размером окна лежит в userData (рядом с данными приложения)
const WINDOW_STATE_FILE = 'window-state.json';
const WINDOW_STATE_DEBOUNCE_MS = 300;

/** Date -> 'DD.MM.YYYY' */
const formatDate = (date) => {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}`;
};

/**
 * Версия и дата сборки для заголовка окна.
 * buildDate пишет release-apk.js; если поля нет — берём дату модификации package.json.
 */
const readAppMeta = () => {
  const packageFile = path.join(ROOT, 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
    const version = String(pkg.version || '0.0.0').trim();
    const declared = String(pkg.buildDate || '').trim();
    const buildDate = declared || formatDate(fs.statSync(packageFile).mtime);
    return { version, buildDate };
  } catch (err) {
    console.warn('[app] Не удалось прочитать package.json:', err.message);
    return { version: '0.0.0', buildDate: formatDate(new Date()) };
  }
};

const APP_META = readAppMeta();

// Заголовок окна: версия и дата сборки видны сразу, без открытия настроек
const WINDOW_TITLE = `Курилка • v${APP_META.version} (${APP_META.buildDate})`;

// Основной порт фиксирован: origin = протокол + хост + порт, и если он меняется,
// браузер считает это другим сайтом и localStorage/IndexedDB «пропадают».
// Остальные порты — подстраховка на случай, если 45821 уже занят.
const PORT_CANDIDATES = [45821, 45822, 45823, 45824, 0];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8'
};

const mimeFor = (filePath) => MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';

// --- автообновление Windows (локальные API-маршруты) ----------------------
//
// Рендерер работает в sandbox + contextIsolation и Node не видит, поэтому
// скачивание установщика и его запуск делает главный процесс. Страница лишь
// дергает локальные маршруты 127.0.0.1 — contextIsolation/preload не трогаем.

const WIN_UPDATE_FILE = path.join(os.tmpdir(), 'Kurilka-Setup.exe');
// Пауза перед app.quit(): установщику нужно время стартовать и получить слово
const WIN_UPDATE_QUIT_DELAY_MS = 500;

// Состояние загрузки: index.html опрашивает его через GET /api/win-update-status
const winUpdate = {
  state: 'idle', // idle | downloading | ready | launching | error
  percent: 0,
  received: 0,
  total: 0,
  error: null
};

// --- лог обновления -------------------------------------------------------
//
// Обновление идёт в отдельном процессе (NSIS-установщик), поэтому свои шаги
// приложение пишет в два файла с таймстампами:
//   %APPDATA%\kurilka\update.log — userData, рядом с install.log установщика;
//   %TEMP%\kurilka-update.log    — копия, если userData позднее почистят.

const updateLogFiles = () => [
  path.join(app.getPath('userData'), 'update.log'),
  path.join(os.tmpdir(), 'kurilka-update.log')
];

const pad2 = (value) => String(value).padStart(2, '0');

/** Таймстамп в том же виде, что и в логе установщика: [05.12.2026 10:32:07]. */
const logStamp = () => {
  const now = new Date();
  return `${pad2(now.getDate())}.${pad2(now.getMonth() + 1)}.${now.getFullYear()} `
    + `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
};

/**
 * Дописывает строку в лог обновления (оба файла) и в консоль.
 * Ошибки записи глушим: недоступный лог не должен ломать обновление.
 */
const logUpdate = (message) => {
  const line = `[${logStamp()}] ${message}\n`;
  console.log('[update]', message);

  for (const file of updateLogFiles()) {
    try {
      fs.appendFileSync(file, line, 'utf8');
    } catch {
      // каталог userData/TEMP недоступен — просто пропускаем
    }
  }
};

const sendJson = (req, res, status, data) => {
  const payload = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store'
  });
  res.end(req.method === 'HEAD' ? undefined : payload);
};

/** Тело POST-запроса как JSON ({ url } для /api/win-update, { title, body } для /api/notify). */
const readJsonBody = (req) => new Promise((resolve, reject) => {
  let raw = '';

  req.setEncoding('utf8');
  req.on('data', (chunk) => {
    raw += chunk;
    if (raw.length > 64 * 1024) {
      req.destroy();
      reject(new Error('Слишком большое тело запроса'));
    }
  });
  req.on('end', () => {
    try {
      resolve(raw.trim() ? JSON.parse(raw) : {});
    } catch {
      reject(new Error('Некорректный JSON'));
    }
  });
  req.on('error', reject);
});

/** Запуск скачанного установщика и выход из текущего экземпляра приложения. */
const launchWinInstaller = () => {
  winUpdate.state = 'launching';
  logUpdate(`запускаю установщик ${path.basename(WIN_UPDATE_FILE)} из ${WIN_UPDATE_FILE}`);

  try {
    // detached + unref: одноразовый nsis-установщик должен пережить закрытие приложения
    const child = spawn(WIN_UPDATE_FILE, [], { detached: true, stdio: 'ignore' });
    child.on('error', (err) => logUpdate(`не удалось запустить установщик: ${err.message}`));
    child.unref();
  } catch (err) {
    winUpdate.state = 'error';
    winUpdate.error = `Не удалось запустить установщик: ${err.message}`;
    logUpdate(winUpdate.error);
    return;
  }

  logUpdate('установщик запущен, закрываю приложение для замены файлов');

  setTimeout(() => {
    logUpdate('останавливаю сервер и выхожу — обновление продолжает установщик');
    stopServer();
    app.quit();
  }, WIN_UPDATE_QUIT_DELAY_MS);
};

/**
 * Скачивает новый установщик Kurilka-Setup.exe в os.tmpdir() и запускает его.
 * url — browser_download_url ассета релиза; redirect: 'follow' нужен, потому
 * что GitHub Releases отдаёт файл редиректом на objects.githubusercontent.com.
 */
const runWinUpdate = async (url) => {
  winUpdate.state = 'downloading';
  winUpdate.percent = 0;
  winUpdate.received = 0;
  winUpdate.total = 0;
  winUpdate.error = null;

  logUpdate(`качаю обновление: ${url}`);

  try {
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok || !response.body) throw new Error(`GitHub вернул ${response.status}`);

    const total = Number(response.headers.get('content-length')) || 0;
    winUpdate.total = total;
    logUpdate(`ответ получен, размер: ${total ? `${(total / (1024 * 1024)).toFixed(1)} МБ` : 'неизвестен'}`);

    const file = fs.createWriteStream(WIN_UPDATE_FILE);
    const written = new Promise((resolve, reject) => {
      file.on('finish', resolve);
      file.on('error', reject);
    });

    for await (const chunk of response.body) {
      winUpdate.received += chunk.length;
      // 100% показываем только после записи файла на диск
      winUpdate.percent = total > 0 ? Math.min(99, Math.floor((winUpdate.received / total) * 100)) : 0;
      if (!file.write(chunk)) await new Promise((resolve) => file.once('drain', resolve));
    }

    file.end();
    await written;

    winUpdate.percent = 100;
    winUpdate.state = 'ready';
    logUpdate(`установщик скачан: ${WIN_UPDATE_FILE} (${(winUpdate.received / (1024 * 1024)).toFixed(1)} МБ)`);

    launchWinInstaller();
  } catch (err) {
    winUpdate.state = 'error';
    winUpdate.error = `Не удалось скачать обновление: ${err.message}`;
    logUpdate(winUpdate.error);
    try {
      fs.rmSync(WIN_UPDATE_FILE, { force: true });
    } catch {
      // файл мог не создаться — чистить нечего
    }
  }
};

/**
 * Служебные маршруты автообновления и системных уведомлений.
 * Возвращает true, если запрос обработан.
 * GET  /api/is-electron       — маркер платформы для index.html
 * GET  /api/win-update-status — { state, percent, received, total, error }
 * POST /api/win-update        — { url } -> скачивание в фоне, прогресс в статусе
 * POST /api/notify            — { title, body } -> системное уведомление Windows
 */
const handleApiRoute = async (req, res, pathname) => {
  if (pathname === '/api/is-electron') {
    sendJson(req, res, 200, {
      isElectron: true,
      platform: process.platform,
      version: APP_META.version
    });
    return true;
  }

  if (pathname === '/api/win-update-status') {
    sendJson(req, res, 200, { isElectron: true, ...winUpdate });
    return true;
  }

  // Системное уведомление Windows. Звук notification.mp3 играет в рендерере,
  // поэтому silent: true — иначе пользователь услышит двойной сигнал.
  if (pathname === '/api/notify') {
    if (req.method !== 'POST') {
      sendJson(req, res, 405, { error: 'Method Not Allowed' });
      return true;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(req, res, 400, { error: err.message });
      return true;
    }

    const title = String((body && body.title) || '').trim() || 'Курилка';
    const text = String((body && body.body) || '').trim();

    if (!Notification.isSupported()) {
      sendJson(req, res, 501, { error: 'Системные уведомления не поддерживаются' });
      return true;
    }

    try {
      new Notification({
        title,
        body: text,
        icon: path.join(ROOT, 'icon.ico'),
        silent: true
      }).show();
      sendJson(req, res, 200, { ok: true });
    } catch (err) {
      console.error('[notify] Не удалось показать уведомление:', err);
      sendJson(req, res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === '/api/win-update') {
    if (req.method !== 'POST') {
      sendJson(req, res, 405, { error: 'Method Not Allowed' });
      return true;
    }

    if (winUpdate.state === 'downloading' || winUpdate.state === 'launching') {
      sendJson(req, res, 409, { error: 'Загрузка уже идёт', ...winUpdate });
      return true;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(req, res, 400, { error: err.message });
      return true;
    }

    const url = String((body && body.url) || '').trim();
    // Только https и только на установщик: маршрут локальный, но лишнего не разрешаем
    if (!/^https:\/\/[^\s]+\.exe(\?[^\s]*)?$/i.test(url)) {
      sendJson(req, res, 400, { error: 'Нужна https-ссылка на файл .exe' });
      return true;
    }

    // Скачивание идёт в фоне: клиент следит за прогрессом через /api/win-update-status
    runWinUpdate(url).catch((err) => console.error('[update] Неожиданная ошибка:', err));
    sendJson(req, res, 202, { ok: true, state: winUpdate.state, percent: winUpdate.percent });
    return true;
  }

  return false;
};

// --- встроенный статический сервер ---------------------------------------

const sendPlain = (req, res, status, body, extraHeaders = {}) => {
  const payload = Buffer.from(body, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(req.method === 'HEAD' ? undefined : payload);
};

/**
 * Превращает URL-путь в абсолютный путь внутри ROOT.
 * Возвращает null, если файла нет, путь некорректен или выходит за корень.
 */
const resolveFile = async (urlPath) => {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null; // битая процентная последовательность
  }

  const relative = decoded.replace(/^[/\\]+/, '');
  const candidate = path.resolve(ROOT, relative || 'index.html');

  // Защита от выхода за пределы папки приложения (../../secret)
  if (candidate !== ROOT && !candidate.startsWith(ROOT + path.sep)) return null;

  try {
    let stat = await fsp.stat(candidate);
    let filePath = candidate;

    if (stat.isDirectory()) {
      filePath = path.join(candidate, 'index.html');
      stat = await fsp.stat(filePath);
    }
    if (!stat.isFile()) return null;

    return { filePath, size: stat.size, mtime: stat.mtime };
  } catch {
    return null;
  }
};

const serve404 = async (req, res) => {
  const fallback = await resolveFile('/404.html');
  if (!fallback) {
    sendPlain(req, res, 404, 'Not Found');
    return;
  }
  res.writeHead(404, {
    'Content-Type': mimeFor(fallback.filePath),
    'Content-Length': fallback.size,
    'Cache-Control': 'no-store'
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(fallback.filePath).pipe(res);
};

const handleRequest = async (req, res) => {
  let pathname;
  try {
    pathname = new URL(req.url, `http://${HOST}`).pathname;
  } catch {
    sendPlain(req, res, 400, 'Bad Request');
    return;
  }

  // Служебные маршруты автообновления (GET/POST) — до статики и проверки метода
  if (pathname.startsWith('/api/')) {
    if (await handleApiRoute(req, res, pathname)) return;
    sendJson(req, res, 404, { error: 'Not Found' });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendPlain(req, res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
    return;
  }

  const found = await resolveFile(pathname);
  if (!found) {
    await serve404(req, res);
    return;
  }

  res.writeHead(200, {
    'Content-Type': mimeFor(found.filePath),
    'Content-Length': found.size,
    // Всегда ревалидируем: приложение локальное, а Service Worker кэширует сам.
    'Cache-Control': 'no-cache',
    'Last-Modified': found.mtime.toUTCString()
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(found.filePath);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
};

const createStaticServer = () => http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error('[server] Ошибка обработки запроса:', err);
    if (!res.headersSent) sendPlain(req, res, 500, 'Internal Server Error');
    else res.destroy();
  });
});

/** Пробует занять порт; резолвит реальный номер порта. */
const listen = (server, port) => new Promise((resolve, reject) => {
  const onError = (err) => {
    server.removeListener('listening', onListening);
    reject(err);
  };
  const onListening = () => {
    server.removeListener('error', onError);
    resolve(server.address().port);
  };
  server.once('error', onError);
  server.once('listening', onListening);
  server.listen(port, HOST);
});

/** Запускает сервер на первом свободном порту из PORT_CANDIDATES. */
const startStaticServer = async () => {
  let lastError = null;

  for (const port of PORT_CANDIDATES) {
    const server = createStaticServer();
    try {
      const actualPort = await listen(server, port);
      return { server, port: actualPort };
    } catch (err) {
      lastError = err;
      server.close();
      if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') throw err;
      console.warn(`[server] Порт ${port} занят, пробуем следующий…`);
    }
  }

  throw lastError || new Error('Не удалось поднять локальный HTTP-сервер');
};

// --- сохранение геометрии окна -------------------------------------------

const windowStatePath = () => path.join(app.getPath('userData'), WINDOW_STATE_FILE);

/** Читает window-state.json; при любой проблеме возвращает пустую геометрию. */
const readWindowState = () => {
  const empty = { x: null, y: null, width: null, height: null };
  const num = (value) => (Number.isFinite(value) ? Math.round(value) : null);

  try {
    const data = JSON.parse(fs.readFileSync(windowStatePath(), 'utf8'));
    return {
      x: num(data.x),
      y: num(data.y),
      width: num(data.width),
      height: num(data.height)
    };
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[window] Не удалось прочитать window-state.json:', err.message);
    return empty;
  }
};

/** Пересечение окна с рабочей областью монитора (может быть отрицательным). */
const visibleAreaOn = (bounds, workArea) => ({
  width: Math.min(bounds.x + bounds.width, workArea.x + workArea.width) - Math.max(bounds.x, workArea.x),
  height: Math.min(bounds.y + bounds.height, workArea.y + workArea.height) - Math.max(bounds.y, workArea.y)
});

/**
 * Окно считается видимым, если на каком-либо активном мониторе видно
 * хотя бы 100 px по ширине и 60 px по высоте (обычно это заголовок окна).
 */
const isBoundsOnScreen = (bounds) => screen.getAllDisplays().some(({ workArea }) => {
  const area = visibleAreaOn(bounds, workArea);
  return area.width >= 100 && area.height >= 60;
});

/** Итоговая геометрия: сохранённая (если она на экране) либо по центру монитора. */
const resolveWindowBounds = () => {
  const saved = readWindowState();
  const workArea = screen.getPrimaryDisplay().workArea;

  // Размер не должен быть меньше минимума и больше рабочей области монитора
  const width = Math.min(Math.max(saved.width ?? DEFAULT_WIDTH, MIN_WIDTH), Math.max(MIN_WIDTH, workArea.width));
  const height = Math.min(Math.max(saved.height ?? DEFAULT_HEIGHT, MIN_HEIGHT), Math.max(MIN_HEIGHT, workArea.height));

  const hasPosition = saved.x !== null && saved.y !== null;

  if (hasPosition && isBoundsOnScreen({ x: saved.x, y: saved.y, width, height })) {
    return { x: saved.x, y: saved.y, width, height };
  }

  if (hasPosition) {
    console.log('[window] Сохранённая позиция вне видимой области — открываю окно по центру');
  }

  // Без x/y Electron центрирует окно на основном мониторе
  return { x: null, y: null, width, height };
};

let windowStateTimer = null;

/** Пишет позицию/размер окна в userData/window-state.json. */
const saveWindowState = (win) => {
  if (!win || win.isDestroyed()) return;

  // getNormalBounds() отдаёт «нормальные» размеры даже для развёрнутого окна
  const bounds = typeof win.getNormalBounds === 'function' ? win.getNormalBounds() : win.getBounds();
  if (!bounds || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)) return;

  try {
    const file = windowStatePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n');
  } catch (err) {
    console.warn('[window] Не удалось сохранить геометрию окна:', err.message);
  }
};

/** move/resize летят десятками в секунду — пишем файл после 300 мс тишины. */
const scheduleWindowStateSave = (win) => {
  if (windowStateTimer) clearTimeout(windowStateTimer);
  windowStateTimer = setTimeout(() => {
    windowStateTimer = null;
    saveWindowState(win);
  }, WINDOW_STATE_DEBOUNCE_MS);
};

/** Досрочное сохранение (окно закрывается — дебаунс может не успеть). */
const flushWindowStateSave = (win) => {
  if (windowStateTimer) {
    clearTimeout(windowStateTimer);
    windowStateTimer = null;
  }
  saveWindowState(win);
};

// --- Electron: окно ------------------------------------------------------

let appUrl = 'about:blank'; // заполняется после старта сервера
let httpServer = null;
let mainWindow = null;

const isInternalUrl = (url) => url.startsWith(appUrl);

// Служебные страницы Firebase Auth (всплывающее окно входа) нельзя отправлять
// в системный браузер: signInWithPopup потеряет связь с открывшим его окном.
const isAuthPopupUrl = (url) => url.includes('/__/auth/');

const openExternal = (url) => {
  if (!/^(https?|mailto):/i.test(url)) return;
  shell.openExternal(url).catch((err) => console.warn('[shell] Не удалось открыть ссылку:', url, err));
};

const createWindow = () => {
  const bounds = resolveWindowBounds();

  mainWindow = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    // Без x/y окно центрируется само — это и есть сброс «потерянной» позиции
    ...(bounds.x !== null && bounds.y !== null ? { x: bounds.x, y: bounds.y } : {}),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    title: WINDOW_TITLE,
    backgroundColor: WINDOW_BG,
    icon: path.join(ROOT, 'icon.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });

  // Заголовок окна не должен перезаписываться <title> страницы
  mainWindow.on('page-title-updated', (event) => {
    event.preventDefault();
    if (mainWindow) mainWindow.setTitle(WINDOW_TITLE);
  });

  // --- запоминание позиции и размера окна ---
  // Свернутое/развёрнутое окно не сохраняем: иначе вместо «нормальных»
  // размеров в файл попали бы координаты maximized-окна.
  ['move', 'resize'].forEach((eventName) => {
    mainWindow.on(eventName, () => {
      if (!mainWindow) return;
      if (mainWindow.isMinimized() || mainWindow.isMaximized() || mainWindow.isFullScreen()) return;
      scheduleWindowStateSave(mainWindow);
    });
  });

  // Перед закрытием фиксируем геометрию сразу — таймер дебаунса может не сработать
  mainWindow.on('close', () => flushWindowStateSave(mainWindow));

  // Окно показываем сразу: backgroundColor задаёт тёмный фон, поэтому
  // белой вспышки нет, а ready-to-show не задерживает появление приложения.

  // target="_blank" / window.open
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAuthPopupUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 500,
          height: 720,
          title: 'Вход',
          autoHideMenuBar: true,
          backgroundColor: WINDOW_BG,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
          }
        }
      };
    }

    if (isInternalUrl(url)) {
      // Внутренние ссылки приложения остаются внутри Electron
      return { action: 'allow' };
    }

    openExternal(url);
    return { action: 'deny' };
  });

  // Переход по внешней ссылке в самом окне — уводим в системный браузер
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isInternalUrl(url) || isAuthPopupUrl(url)) return;
    event.preventDefault();
    openExternal(url);
  });

  mainWindow.webContents.on('did-fail-load', (_event, code, description, url) => {
    if (code === -3) return; // ERR_ABORTED — обычная отмена навигации
    console.error(`[window] Не удалось загрузить ${url}: ${description} (${code})`);
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[window] Процесс рендерера завершился:', details.reason);
  });

  mainWindow.on('closed', () => {
    if (windowStateTimer) {
      clearTimeout(windowStateTimer);
      windowStateTimer = null;
    }
    mainWindow = null;
  });

  mainWindow.loadURL(appUrl);
  return mainWindow;
};

// --- жизненный цикл ------------------------------------------------------

const stopServer = () => {
  if (!httpServer) return;
  const server = httpServer;
  httpServer = null;
  try {
    server.closeAllConnections?.();
    server.close();
    console.log('[server] HTTP-сервер остановлен');
  } catch (err) {
    console.warn('[server] Ошибка при остановке сервера:', err);
  }
};

const bootstrap = async () => {
  logUpdate(`Kurilka ${APP_META.version} (сборка ${APP_META.buildDate}) запущена, pid ${process.pid}`);
  const started = await startStaticServer();
  httpServer = started.server;
  appUrl = `http://${HOST}:${started.port}/`;
  console.log(`[server] Курилка доступна по адресу ${appUrl}`);
  createWindow();
};

// Убираем токен Electron из User-Agent: иначе Google OAuth в окне входа
// считает встроенный браузер небезопасным и блокирует авторизацию.
const userAgentForAuth = app.userAgentFallback.replace(/\sElectron\/[\d.]+/i, '');

// При этом приложению нужно узнавать себя: index.html ищет маркер KurilkaDesktop
// (слово «Electron» в UA не возвращаем — на него ругается Google OAuth).
app.userAgentFallback = `${userAgentForAuth} KurilkaDesktop/${APP_META.version}`;

if (!app.requestSingleInstanceLock()) {
  // Второй экземпляр не нужен: две копии дрались бы за порт и данные
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(bootstrap).catch((err) => {
    console.error('[app] Не удалось запустить приложение:', err);
    app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  // Закрыли окно — гасим и встроенный HTTP-сервер, чтобы порт освободился
  app.on('window-all-closed', () => {
    stopServer();
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', stopServer);
  process.on('exit', stopServer);
}
