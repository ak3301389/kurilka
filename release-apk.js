/**
 * release-apk.js — сборка и публикация релиза «Курилки»: Android APK + Windows exe.
 *
 * Что делает по шагам:
 *   1. Поднимает patch-версию и ставит сегодняшнюю дату сборки (DD.MM.YYYY)
 *      в package.json (version + buildDate), index.html (APP_VERSION + APP_BUILD_DATE)
 *      и android/app/build.gradle (versionCode + versionName).
 *   2. Освобождает dist/ от прошлых сборок: занятый (запущенный) .exe уводится в сторону.
 *   3. Собирает Windows-версию установщиком nsis: npm run build:win -> dist/Kurilka-Setup.exe
 *      (если dist/ занят — автоматически собирает в резервный dist/win-build).
 *   4. Синхронизирует web-часть и собирает Android APK -> dist/Kurilka.apk.
 *   5. Публикует релиз на GitHub:
 *      gh release create v<ver> dist/Kurilka.apk dist/Kurilka-Setup.exe [dist/latest.yml].
 *
 * Использование:
 *   npm run release                      — версия + обе сборки + публикация
 *   npm run release -- --no-publish      — версия + обе сборки, без публикации
 *   npm run release -- --no-bump         — пересборка той же версии (только дата сборки)
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = __dirname;
const REPO = 'ak3301389/kurilka';
const PACKAGE_FILE = path.join(ROOT, 'package.json');
const INDEX_FILE = path.join(ROOT, 'index.html');
const GRADLE_FILE = path.join(ROOT, 'android', 'app', 'build.gradle');
const DIST_DIR = path.join(ROOT, 'dist');
const APK_SOURCE = path.join(ROOT, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
const APK_TARGET = path.join(DIST_DIR, 'Kurilka.apk');
// Установщик называется Kurilka-Setup.exe: имя Kurilka.exe занято самим приложением,
// и nsis-установщик с тем же именем принимал запущенную сборку за себя («Не удалось закрыть Kurilka»).
const EXE_TARGET = path.join(DIST_DIR, 'Kurilka-Setup.exe');
// Прошлые релизы клали установщик в dist/Kurilka.exe — чистим, чтобы старый файл не уехал в релиз
const LEGACY_EXE_TARGET = path.join(DIST_DIR, 'Kurilka.exe');
// Метаданные electron-builder (нужны для electron-updater, если он когда-нибудь появится)
const LATEST_YML = path.join(DIST_DIR, 'latest.yml');

// Зеркало бинарников electron/electron-builder: прямая загрузка с GitHub часто отваливается
const ELECTRON_MIRROR = process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron/';

const NO_PUBLISH = process.argv.slice(2).includes('--no-publish');
// Пересборка после неудачи: версию не поднимаем, только обновляем дату сборки
const NO_BUMP = process.argv.slice(2).includes('--no-bump');

const log = (...args) => console.log('[release-apk]', ...args);
const quote = (value) => `"${String(value).replace(/"/g, '\\"')}"`;
const sizeMb = (file) => (fs.statSync(file).size / (1024 * 1024)).toFixed(1);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Удаление с повторами: на Windows свежесозданные файлы бывают заняты
 * антивирусом/индексатором несколько секунд, и первая попытка падает с EBUSY/EPERM.
 */
function removeWithRetry(target, attempts) {
  let lastError = null;

  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
      return;
    } catch (err) {
      lastError = err;
      if (i < attempts - 1) sleep(400);
    }
  }

  throw lastError;
}

/** Запуск команды через shell: строкой, чтобы кавычки в аргументах работали и в cmd, и в sh */
function runShell(commandLine, cwd, env) {
  log(`$ ${commandLine}`);
  const result = spawnSync(commandLine, {
    cwd: cwd || ROOT,
    env: env || process.env,
    stdio: 'inherit',
    shell: true
  });
  if (result.status !== 0) {
    throw new Error(`Команда завершилась с кодом ${result.status}: ${commandLine}`);
  }
}

/** 1.0.0 -> 1.0.1 */
function bumpPatch(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version).trim());
  if (!m) throw new Error(`Не удалось разобрать версию: ${version}`);
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

/** Сегодняшняя дата сборки в формате DD.MM.YYYY */
function currentBuildDate() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(now.getDate())}.${pad(now.getMonth() + 1)}.${now.getFullYear()}`;
}

/** Инкремент версии и дата сборки в package.json, index.html и build.gradle */
function updateVersions() {
  const buildDate = currentBuildDate();
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_FILE, 'utf8'));
  const prevVersion = String(pkg.version || '0.0.0');
  const nextVersion = NO_BUMP ? prevVersion : bumpPatch(prevVersion);

  pkg.version = nextVersion;
  pkg.buildDate = buildDate;
  fs.writeFileSync(PACKAGE_FILE, JSON.stringify(pkg, null, 2) + '\n');

  // index.html: APP_VERSION (проверка обновлений) + APP_BUILD_DATE (подпись в настройках)
  const html = fs.readFileSync(INDEX_FILE, 'utf8');
  if (!/const APP_VERSION = '[^']*';/.test(html)) throw new Error('Не нашёл const APP_VERSION в index.html');
  if (!/const APP_BUILD_DATE = '[^']*';/.test(html)) throw new Error('Не нашёл const APP_BUILD_DATE в index.html');

  const htmlNext = html
    .replace(/(const APP_VERSION = ')[^']*(';)/, `$1${nextVersion}$2`)
    .replace(/(const APP_BUILD_DATE = ')[^']*(';)/, `$1${buildDate}$2`);
  fs.writeFileSync(INDEX_FILE, htmlNext);

  // build.gradle: versionCode +1, versionName = новая версия
  const gradle = fs.readFileSync(GRADLE_FILE, 'utf8');
  const codeMatch = /versionCode\s+(\d+)/.exec(gradle);
  if (!codeMatch) throw new Error('Не нашёл versionCode в android/app/build.gradle');
  const nextCode = NO_BUMP ? Number(codeMatch[1]) : Number(codeMatch[1]) + 1;
  const gradleNext = gradle
    .replace(/(versionCode\s+)\d+/, `$1${nextCode}`)
    .replace(/(versionName\s+")[^"]*(")/, `$1${nextVersion}$2`);
  fs.writeFileSync(GRADLE_FILE, gradleNext);

  log(
    `версия: ${prevVersion} -> ${nextVersion}${NO_BUMP ? ' (без повышения)' : ''}, ` +
    `versionCode ${nextCode}, дата сборки ${buildDate}`
  );
  return { version: nextVersion, buildDate };
}

/**
 * Освобождает dist/ от прошлых сборок. На Windows запущенный .exe удалить нельзя —
 * такой файл уводим в сторону, чтобы electron-builder мог записать новый.
 * Возвращает признак того, что распаковка прошлой сборки осталась занятой.
 */
function prepareDist() {
  fs.mkdirSync(DIST_DIR, { recursive: true });

  [EXE_TARGET, LEGACY_EXE_TARGET, APK_TARGET].forEach((file) => {
    if (!fs.existsSync(file)) return;

    try {
      removeWithRetry(file, 3);
      return;
    } catch (err) {
      log(`! ${path.basename(file)} занят (${err.code}) — пробую переименовать`);
    }

    const backup = `${file}.${Date.now()}.old`;
    try {
      fs.renameSync(file, backup);
      log(`! ${path.basename(file)} переименован в ${path.basename(backup)}`);
    } catch (err) {
      throw new Error(
        `Не удалось освободить ${path.relative(ROOT, file)} (${err.code}). ` +
        'Закройте запущенное приложение и повторите сборку.'
      );
    }
  });

  // Распаковка от прошлой сборки: electron-builder перезаписывает её поверх,
  // а занятый (антивирусом/запущенным exe) app.asar роняет сборку с EBUSY.
  let locked = false;
  for (const dir of [path.join(DIST_DIR, 'win-unpacked'), path.join(DIST_DIR, 'win-unpacked.tmp')]) {
    if (!fs.existsSync(dir)) continue;
    try {
      removeWithRetry(dir, 2);
    } catch (err) {
      locked = true;
      log(`! ${path.relative(ROOT, dir)} занят (${err.code}) — соберу exe в резервный каталог`);
    }
  }

  return { locked };
}

/**
 * Настоящий JDK/JRE-каталог: в нём есть bin/java(.exe). Каталоги-обёртки
 * (например D:\TEMP\jdk21, внутри которого распакован jdk-21.0.13.1+2)
 * JAVA_HOME не подходят — gradlew падает с «invalid directory».
 */
function isJdkHome(dir) {
  if (!dir) return false;
  return fs.existsSync(path.join(dir, 'bin', 'java.exe')) || fs.existsSync(path.join(dir, 'bin', 'java'));
}

/**
 * Поиск установленного JDK 21+: Capacitor 9 компилирует с source/target 21,
 * на JDK 17 сборка падает с "invalid source release: 21".
 */
function findJdk21() {
  const roots = [
    'D:\\TEMP',
    'C:\\Program Files\\Java',
    'C:\\Program Files\\Eclipse Adoptium',
    'C:\\Program Files\\Android\\Android Studio'
  ];
  const versionOf = (dir) => {
    const m = /(\d+)/.exec(path.basename(dir).replace(/^(jdk|jbr)/i, ''));
    return m ? Number(m[1]) : 0;
  };

  const found = [];
  roots.forEach((root) => {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { return; }
    entries.forEach((entry) => {
      if (!entry.isDirectory() || !/^(jdk|jbr)/i.test(entry.name)) return;
      const dir = path.join(root, entry.name);

      if (isJdkHome(dir)) {
        found.push(dir);
        return;
      }

      // Распаковка во вложенную папку: D:\TEMP\jdk21\jdk-21.0.13.1+2
      let inner = [];
      try { inner = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      inner.forEach((sub) => {
        if (!sub.isDirectory()) return;
        const subDir = path.join(dir, sub.name);
        if (isJdkHome(subDir)) found.push(subDir);
      });
    });
  });

  return found
    .filter((dir) => versionOf(dir) >= 21)
    .sort((a, b) => versionOf(b) - versionOf(a));
}

/**
 * JAVA_HOME / ANDROID_HOME: берём из окружения, иначе ищем типовые установки,
 * чтобы сборка работала и без ручной настройки переменных.
 */
function resolveEnv() {
  const env = { ...process.env };
  const versionOf = (dir) => {
    const m = /(\d+)/.exec(path.basename(dir || '').replace(/^(jdk|jbr)/i, ''));
    return m ? Number(m[1]) : 0;
  };

  // JAVA_HOME принимаем только если это настоящий JDK 21+, иначе ищем сами
  if (!env.JAVA_HOME || !isJdkHome(env.JAVA_HOME) || versionOf(env.JAVA_HOME) < 21) {
    if (env.JAVA_HOME) log(`! JAVA_HOME = ${env.JAVA_HOME} не подходит (нет bin/java или JDK < 21)`);
    const jdk21 = findJdk21()[0];
    if (jdk21) {
      env.JAVA_HOME = jdk21;
      log(`JAVA_HOME = ${jdk21} (Capacitor 9 требует JDK 21+)`);
    } else {
      log('! JDK 21+ не найден — сборка Capacitor 9 на JDK 17 упадёт (invalid source release: 21)');
    }
  } else {
    log(`JAVA_HOME = ${env.JAVA_HOME}`);
  }

  if (!env.ANDROID_HOME || !fs.existsSync(env.ANDROID_HOME)) {
    const androidHome = [
      'D:\\android-sdk',
      path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk')
    ].find((p) => p && fs.existsSync(p));

    if (androidHome) {
      env.ANDROID_HOME = androidHome;
      log(`ANDROID_HOME = ${androidHome}`);
    } else {
      log('! ANDROID_HOME не найден — Android SDK обязателен для сборки');
    }
  }

  if (env.ANDROID_HOME && !env.ANDROID_SDK_ROOT) env.ANDROID_SDK_ROOT = env.ANDROID_HOME;
  return env;
}

/**
 * Самый свежий установщик .exe каталога сборки. Каталоги win-*-unpacked пропускаем:
 * внутри них лежит Kurilka.exe самого приложения, а не установщик — для
 * релиза и автообновления нужен именно установщик из корня каталога сборки.
 * Приоритет — файлам вида *-Setup.exe (Kurilka-Setup.exe), чтобы старый
 * dist/Kurilka.exe от прошлых сборок не перебивал новый установщик.
 */
function findNewestExe(dir) {
  const stack = [dir];
  const found = [];
  const depthOf = (file) => path.relative(dir, file).split(path.sep).length;
  const isSetup = (file) => /-Setup\.exe$/i.test(file);

  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (e) { continue; }

    entries.forEach((entry) => {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (/^win-.*unpacked(\.tmp)?$/i.test(entry.name)) return;
        stack.push(full);
      } else if (entry.name.toLowerCase().endsWith('.exe')) {
        found.push(full);
      }
    });
  }

  // Приоритет — установщику *-Setup.exe, затем файлам ближе к корню: nsis кладёт установщик прямо в output
  return found.sort((a, b) =>
    Number(isSetup(b)) - Number(isSetup(a)) ||
    depthOf(a) - depthOf(b) ||
    fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs
  )[0] || null;
}

/** 3. Сборка Windows-установщика (nsis) -> dist/Kurilka-Setup.exe */
function buildWindows(env, options) {
  const distLocked = Boolean(options && options.distLocked);
  const buildEnv = {
    ...env,
    // Зеркало бинарников electron: без него загрузка с GitHub часто отваливается
    ELECTRON_BUILDER_BINARIES_MIRROR: env.ELECTRON_BUILDER_BINARIES_MIRROR || ELECTRON_MIRROR
  };
  log(`ELECTRON_BUILDER_BINARIES_MIRROR = ${buildEnv.ELECTRON_BUILDER_BINARIES_MIRROR}`);

  let built = false;

  if (!distLocked) {
    try {
      runShell('npm run build:win', ROOT, buildEnv);
      built = true;
    } catch (err) {
      log('! сборка в dist/ не удалась — повторяю в резервном каталоге');
    }
  }

  if (!built) {
    // dist/ занят (запущенный Kurilka.exe, антивирус) — собираем в dist/win-build
    const fallbackDir = path.join(DIST_DIR, 'win-build');
    try { removeWithRetry(fallbackDir, 2); } catch (e) { /* каталог всё равно перезапишется */ }

    runShell(
      `npx electron-builder --win nsis --config.directories.output=${quote(fallbackDir)}`,
      ROOT,
      buildEnv
    );

    const fallbackExe = findNewestExe(fallbackDir);
    if (!fallbackExe) throw new Error(`EXE не найден в ${path.relative(ROOT, fallbackDir)}`);

    fs.mkdirSync(DIST_DIR, { recursive: true });
    fs.copyFileSync(fallbackExe, EXE_TARGET);
    log(`установщик забран из резервного каталога: ${path.relative(ROOT, fallbackExe)}`);
  }

  if (!fs.existsSync(EXE_TARGET)) {
    // Страховка: electron-builder назвал артефакт иначе — забираем установщик из корня сборки
    const newest = findNewestExe(DIST_DIR);
    if (!newest) throw new Error(`EXE не найден: ${EXE_TARGET}`);
    fs.copyFileSync(newest, EXE_TARGET);
    log(`установщик забран из ${path.relative(ROOT, newest)}`);
  }

  log(`EXE готов: dist/${path.basename(EXE_TARGET)} (${sizeMb(EXE_TARGET)} МБ, установщик nsis)`);
}

/** 4. Синхронизация web-части и сборка dist/Kurilka.apk */
function buildApk(env) {
  runShell('npm run android:sync', ROOT, env);

  const gradleCmd = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
  runShell(
    `${quote(path.join(ROOT, 'android', gradleCmd))} assembleDebug`,
    path.join(ROOT, 'android'),
    env
  );

  if (!fs.existsSync(APK_SOURCE)) {
    throw new Error(`APK не найден: ${APK_SOURCE}`);
  }
  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.copyFileSync(APK_SOURCE, APK_TARGET);

  log(`APK готов: dist/Kurilka.apk (${sizeMb(APK_TARGET)} МБ)`);
}

/** 5. Публикация релиза на GitHub: тег v<ver>, ассеты APK, установщик и latest.yml (если есть) */
function publish(version, buildDate) {
  const tag = `v${version}`;
  // latest.yml публикуем только если он есть в сборке (метаданные electron-updater)
  const assets = [APK_TARGET, EXE_TARGET].concat(fs.existsSync(LATEST_YML) ? [LATEST_YML] : []);

  const missing = [APK_TARGET, EXE_TARGET].filter((file) => !fs.existsSync(file));
  if (missing.length) {
    throw new Error(`Не хватает файлов для релиза: ${missing.map((f) => path.relative(ROOT, f)).join(', ')}`);
  }

  const commandLine = [
    'gh release create',
    tag,
    ...assets.map(quote),
    '--repo', REPO,
    '--title', quote(`Kurilka ${tag}`),
    '--notes', quote(
      `Версия ${version} от ${buildDate}: Android APK (Kurilka.apk) и Windows-установщик (Kurilka-Setup.exe, nsis)`
    )
  ].join(' ');

  runShell(commandLine, ROOT, process.env);
  log(`релиз опубликован: https://github.com/${REPO}/releases/tag/${tag}`);
}

function main() {
  const { version, buildDate } = updateVersions();
  const env = resolveEnv();

  const dist = prepareDist();
  buildWindows(env, { distLocked: dist.locked });
  buildApk(env);

  if (NO_PUBLISH) {
    log(`готово без публикации. Запустите: gh release create v${version} dist/Kurilka.apk dist/Kurilka-Setup.exe --repo ${REPO}`);
    return;
  }
  publish(version, buildDate);
}

try {
  main();
} catch (e) {
  console.error('[release-apk] ОШИБКА:', e.message);
  process.exit(1);
}
