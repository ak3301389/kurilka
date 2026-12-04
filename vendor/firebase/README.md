# Firebase JS SDK 10.12.0 (локальная копия)

Браузерные ES-модули Firebase, скачанные с CDN Firebase и переведённые на локальные
импорты, чтобы приложение работало полностью офлайн, без обращений к внешней сети.

| Файл | Что это |
| --- | --- |
| `firebase-app.js` | `firebase/app` — `initializeApp`, ядро SDK |
| `firebase-firestore.js` | `firebase/firestore` — Firestore + offline-кэш |
| `firebase-auth.js` | `firebase/auth` — Google-вход |

Других файлов не нужно: бандлы `firestore` и `auth` самодостаточны, единственная
внешняя зависимость у них — `firebase-app.js`, поэтому внутри них импорт вида
`import {...} from "./firebase-app.js"`.

## Как обновить версию SDK

1. Скачать три файла нужной версии с CDN Firebase — каталог `firebasejs/<версия>/`:
   `firebase-app.js`, `firebase-firestore.js`, `firebase-auth.js`.
2. В каждом файле заменить префикс `https://<CDN-хост>/firebasejs/<версия>/`
   на `./` (внутри останется только `from "./firebase-app.js"`).
3. Обновить номер версии в этом README; `index.html` менять не нужно, а `sw.js`
   подхватит новые файлы после смены `CACHE_NAME` при деплое.

Важно: ES-модули не грузятся по `file://` из-за политики CORS — открывать
приложение нужно через локальный HTTP-сервер (например, `firebase serve`)
или прямо с Firebase Hosting. Интернет при этом не требуется.
