/**
 * sync-www.js — подготовка папки www/ для сборки Android-приложения (Capacitor).
 *
 * Папка www/ — это webDir для Capacitor. В неё должны попасть ТОЛЬКО файлы
 * веб-приложения, иначе в .apk уедут main.js, dist/, node_modules/ и прочие
 * артефакты Windows-сборки (Electron).
 *
 * Запуск: npm run sync:web
 */

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const WWW = path.join(ROOT, 'www');

// Файлы, которые нужны веб-приложению (PWA) в корне
const FILES = [
    'index.html',
    'sw.js',
    'manifest.json',
    'notification.mp3',
    'icon-192.png',
    'icon-512.png'
];

// Папки, которые копируются целиком (рекурсивно)
const DIRS = [
    'vendor'
];

function clean(dir) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
}

function copyFile(name) {
    const from = path.join(ROOT, name);
    const to = path.join(WWW, name);
    if (!fs.existsSync(from)) {
        console.warn(`  ! пропущено (нет файла): ${name}`);
        return false;
    }
    fs.copyFileSync(from, to);
    console.log(`  + ${name}`);
    return true;
}

function copyDir(name) {
    const from = path.join(ROOT, name);
    const to = path.join(WWW, name);
    if (!fs.existsSync(from)) {
        console.warn(`  ! пропущена (нет папки): ${name}/`);
        return false;
    }
    fs.cpSync(from, to, { recursive: true });
    console.log(`  + ${name}/ (рекурсивно)`);
    return true;
}

function main() {
    console.log('sync-www: очищаю www/');
    clean(WWW);

    console.log('sync-www: копирую файлы веб-приложения');
    FILES.forEach(copyFile);
    DIRS.forEach(copyDir);

    const total = fs.readdirSync(WWW).length;
    console.log(`sync-www: готово, в www/ ${total} элемент(ов)`);
}

main();
