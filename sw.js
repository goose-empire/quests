// Офлайн-кеш застосунку. Зміни VERSION при кожному оновленні файлів.
const VERSION = 'quests-v57';
const CORE = ['./', './index.html', './manifest.webmanifest', './sync.js', './firebase-config.js'];
// іконки — за можливості: якщо якоїсь бракує на сервері, оновлення все одно встановиться
const EXTRA = ['./icons/icon-192-v3.png', './icons/icon-512-v3.png', './icons/maskable-512-v3.png', './icons/apple-touch-icon-v3.png', './icons/favicon-32-v3.png'];

self.addEventListener('install', e => {
  // cache:'reload' — повз HTTP-кеш браузера, інакше одразу після деплою можна закешувати стару версію
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(CORE.map(u => new Request(u, { cache: 'reload' }))).then(() => Promise.all(EXTRA.map(u => c.add(new Request(u, { cache: 'reload' })).catch(() => {}))))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(async ks => {
    const old = ks.filter(k => k !== VERSION);
    await Promise.all(old.map(k => caches.delete(k)));
    await self.clients.claim();
    // оновлення: перезавантажити всі відкриті вікна апки, щоб жодне не лишилось зі старим кодом синхронізації
    if (old.length) (await self.clients.matchAll({ type: 'window' })).forEach(c => { try { c.navigate(c.url); } catch (x) {} });
  }));
});
const put = (req, res) => { if (res && (res.ok || res.type === 'opaque')) { const c = res.clone(); caches.open(VERSION).then(x => x.put(req, c)); } return res; };

self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);
  // API Firebase (вхід, Firestore) не чіпаємо — у них свій офлайн-режим
  if (u.hostname.endsWith('googleapis.com') && !u.hostname.startsWith('fonts.')) return;
  if (u.hostname.endsWith('firebaseapp.com')) return;
  const own = u.origin === self.location.origin;
  // Сторінка й код застосунку: спершу мережа (щоб оновлення приходили), без мережі — кеш
  if (r.mode === 'navigate' || (own && /(\.html|\.js|\.webmanifest|\/)$/.test(u.pathname))) {
    // no-cache: браузер щоразу перепитує сервер, чи файл не змінився (GitHub Pages тримає кеш до 10 хв)
    e.respondWith(fetch(r.mode === 'navigate' ? new Request(r.url, { cache: 'no-cache', credentials: 'same-origin' }) : new Request(r, { cache: 'no-cache' })).then(res => put(r, res))
      .catch(() => caches.match(r).then(m => m || caches.match('./index.html'))));
    return;
  }
  // Іконки, шрифти, SDK Firebase: спершу кеш, оновлення у фоні
  if ((own && /\.(png|svg|ico|css|woff2?)$/.test(u.pathname)) || /^(fonts\.googleapis\.com|fonts\.gstatic\.com|www\.gstatic\.com)$/.test(u.hostname)) {
    e.respondWith(caches.match(r).then(m => {
      const net = fetch(r).then(res => put(r, res)).catch(() => m);
      return m || net;
    }));
  }
});
