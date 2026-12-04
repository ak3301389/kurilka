const CACHE_NAME = 'ne-kuryu-cache-v2';
const OFFLINE_SHELL = '/index.html';   // оболочка приложения для офлайна
const NETWORK_TIMEOUT = 1500;          // мс: дольше сеть не ждём — отдаём кэш

const ASSETS = [
    '/',
    '/index.html',
    '/manifest.json',
    '/icon-192.png',
    '/icon-512.png',
    '/notification.mp3',
    // Firebase SDK лежит локально — кэшируем сразу, чтобы офлайн-запуск
    // не зависел от сети вообще (раньше модули тянулись с внешнего CDN)
    '/vendor/firebase/firebase-app.js',
    '/vendor/firebase/firebase-auth.js',
    '/vendor/firebase/firebase-firestore.js'
];

// Запросы, которые SW не перехватывает вообще:
// авторизация Firebase, её служебные файлы и Google API (там нужна живая сеть)
const BYPASS = [
    '/__/auth/',
    '/__/firebase/',
    'accounts.google.com',
    'googleapis.com'
];

// --- утилиты ---
const isBypass = (url) => BYPASS.some((part) => url.includes(part));

// Кладём в кэш безопасно: ошибки записи не должны ломать ответ
const putInCache = async (request, response) => {
    try {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(request, response);
    } catch (err) {
        console.log('Не удалось положить в кэш:', request.url || request, err);
    }
};

const offlineResponse = () => new Response('Offline', {
    status: 503,
    statusText: 'Offline',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
});

// Сеть с коротким таймаутом: медленный ответ не задерживает старт приложения
const fetchWithTimeout = (request, ms = NETWORK_TIMEOUT) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    return fetch(request, { signal: controller.signal })
        .finally(() => clearTimeout(timer));
};

// Оболочка приложения из кэша: точное совпадение -> /index.html -> /
const matchShell = async (request) => {
    const exact = await caches.match(request, { ignoreSearch: true });
    if (exact) return exact;
    const shell = await caches.match(OFFLINE_SHELL);
    if (shell) return shell;
    return (await caches.match('/')) || null;
};

// Установка: пофайловая загрузка, устойчивая к частичным сбоям.
// cache: 'reload' + проверка status === 200 — notification.mp3
// скачивается целиком (200), без Range-ответа 206.
self.addEventListener('install', (event) => {
    self.skipWaiting(); // Активируем новый SW сразу
    event.waitUntil((async () => {
        const cache = await caches.open(CACHE_NAME);
        const results = await Promise.allSettled(ASSETS.map(async (url) => {
            const response = await fetch(new Request(url, { cache: 'reload' }));
            if (!response || !response.ok || response.status !== 200) {
                throw new Error(`${url}: статус ${response ? response.status : 'нет ответа'}`);
            }
            await cache.put(url, response.clone());
            return url;
        }));
        results
            .filter((r) => r.status === 'rejected')
            .forEach((r) => console.log('Ресурс не закэширован:', r.reason && r.reason.message));
    })());
});

// Активация: удаляем старые версии кэша
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) => {
            return Promise.all(
                keys.map((key) => {
                    if (key !== CACHE_NAME) {
                        return caches.delete(key);
                    }
                })
            );
        })
    );
    self.clients.claim();
});

// --- СТРАТЕГИИ ---

// Навигация: быстрый старт. Сеть ждём не дольше NETWORK_TIMEOUT,
// при офлайне или задержке мгновенно отдаём кэшированную оболочку.
// Успешный ответ сети (200) обновляет кэш в фоне.
const handleNavigate = async (event, request) => {
    try {
        const response = await fetchWithTimeout(request);
        if (response && response.status === 200) {
            event.waitUntil(putInCache(request, response.clone()));
            return response;
        }
        // Ответ не 200 — отдаём оболочку, чтобы приложение всё равно открылось
        const shell = await matchShell(request);
        return shell || response || offlineResponse();
    } catch (err) {
        // Офлайн или сеть «задумалась» дольше таймаута — отдаём кэш сразу
        const shell = await matchShell(request);
        return shell || offlineResponse();
    }
};

// Неизменяемые локальные библиотеки (Firebase SDK): их версия меняется только
// вместе с CACHE_NAME, поэтому фоновое обновление для них не нужно
const VENDOR_PREFIX = '/vendor/firebase/';

// Локальные файлы и модули Firebase SDK: кэш отдаём мгновенно,
// свежесть локальных файлов поддерживаем фоновым обновлением.
const handleAsset = async (event, request, isImmutable) => {
    const cached = await caches.match(request);
    if (cached) {
        // Версии SDK зафиксированы в пути — перепроверять их незачем
        if (!isImmutable) {
            event.waitUntil((async () => {
                try {
                    const fresh = await fetch(request);
                    if (fresh && fresh.status === 200) {
                        await putInCache(request, fresh);
                    }
                } catch (err) {
                    // офлайн — остаёмся на кэше
                }
            })());
        }
        return cached;
    }

    try {
        const response = await fetchWithTimeout(request);
        if (response && response.status === 200) {
            event.waitUntil(putInCache(request, response.clone()));
        }
        return response || offlineResponse();
    } catch (err) {
        return (await caches.match(request)) || offlineResponse();
    }
};

self.addEventListener('fetch', (event) => {
    const request = event.request;

    // 1. Только GET: POST/PUT и прочее отдаём сети как есть
    if (request.method !== 'GET') {
        return;
    }

    // 2. Firebase Auth/Firestore/Google API не перехватываем никогда,
    //    иначе ломаются вход и синхронизация БД
    const url = request.url;
    if (isBypass(url)) {
        return;
    }

    // 3. Перехватываем только свои файлы: Firebase SDK теперь лежит локально
    //    в /vendor/firebase/, внешнего CDN больше нет
    const isLocal = url.startsWith(self.location.origin);
    if (!isLocal) {
        return;
    }
    const isVendor = new URL(url).pathname.startsWith(VENDOR_PREFIX);

    // 4. Навигация — быстрый старт с фолбэком на оболочку приложения
    if (request.mode === 'navigate') {
        event.respondWith(handleNavigate(event, request));
        return;
    }

    // 5. Остальное (иконки, манифест, звук, модули SDK) — сразу из кэша
    event.respondWith(handleAsset(event, request, isVendor));
});