const CACHE_NAME = 'ne-kuryu-cache-v1';
const ASSETS = [
    '/',
    '/index.html',
    '/manifest.json',
    '/icon-192.png',
    '/icon-512.png',
    '/notification.mp3'
];

// Установка: кэшируем основные файлы
self.addEventListener('install', (event) => {
    self.skipWaiting(); // Активируем новый SW сразу
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => {
            return cache.addAll(ASSETS).catch(err => console.log('Ошибка кэширования:', err));
        })
    );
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

// Стратегия: Network First (Сеть в приоритете, кэш как запасной вариант)
self.addEventListener('fetch', (event) => {
    // 1. Кэшируем только GET: POST/PUT и прочее отдаём сети как есть
    if (event.request.method !== 'GET') {
        return;
    }

    // 2. Не перехватываем Firebase Auth/Firestore/Google CDN,
    //    иначе ломаются вход и синхронизация БД
    const url = event.request.url;
    if (
        url.includes('/__/auth/') ||
        url.includes('/__/firebase/') ||
        url.includes('accounts.google.com') ||
        url.includes('googleapis.com') ||
        url.includes('gstatic.com')
    ) {
        return;
    }

    event.respondWith(
        fetch(event.request)
            .then((response) => {
                // Сеть ответила: локальные успешные ответы складываем в кэш
                if (response && response.ok && response.type === 'basic') {
                    const responseClone = response.clone();
                    event.waitUntil(
                        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, responseClone))
                    );
                }
                return response;
            })
            .catch(() => {
                // Сеть недоступна (офлайн): сначала ищем точное совпадение в кэше
                return caches.match(event.request).then((cached) => {
                    if (cached) {
                        return cached;
                    }
                    // Для навигации всегда отдаём оболочку приложения
                    if (event.request.mode === 'navigate') {
                        return caches.match('/index.html').then((shell) => shell || caches.match('/'));
                    }
                    // Ничего нет — возвращаем корректный «офлайн» ответ
                    return new Response('Offline', {
                        status: 503,
                        statusText: 'Offline',
                        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
                    });
                });
            })
    );
});