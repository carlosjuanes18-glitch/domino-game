// Service Worker para Dominó Clásico - Web Push & PWA
const CACHE_NAME = 'domino-cache-v47.0';
const STATIC_ASSETS = [
  '/',
  '/index.html',
  '/css/style.css',
  '/js/game.js',
  '/js/domino-renderer.js',
  '/js/audio.js',
  '/js/avatars.js',
  '/favicon.ico',
  '/images/domino-icon.svg',
  '/images/domino-psycho.svg',
  '/images/domino-scared.svg',
  '/images/icon-192.png',
  '/images/icon-512.png',
  '/images/icon-maskable-512.png',
  '/images/apple-touch-icon.png',
  '/images/favicon.png',
  '/manifest.json'
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(STATIC_ASSETS).catch((err) => {
        console.warn('Error precacheando algunos assets:', err);
      });
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((k) => {
          if (k !== CACHE_NAME) return caches.delete(k);
        })
      );
    }).then(() => self.clients.claim())
  );
});

// Intercepción de red: Caché local persistente para audios e imágenes externas (CDN)
// Una vez descargado en el teléfono, nunca más vuelve a pedir datos a internet
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Ignorar sockets y peticiones que no sean GET
  if (event.request.method !== 'GET' || url.pathname.startsWith('/socket.io/')) {
    return;
  }

  // Audios desde CDN, GitHub Pages o locales: Cache-First
  const isAudioOrAsset = url.pathname.endsWith('.mp3') ||
    url.pathname.endsWith('.mpeg') ||
    url.hostname.includes('jsdelivr.net') ||
    url.hostname.includes('github.io');

  if (isAudioOrAsset) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cachedResponse = await cache.match(event.request);
        if (cachedResponse) {
          return cachedResponse;
        }
        try {
          const networkResponse = await fetch(event.request);
          if (networkResponse && networkResponse.status === 200) {
            cache.put(event.request, networkResponse.clone());
          }
          return networkResponse;
        } catch (err) {
          return cachedResponse || Response.error();
        }
      })
    );
    return;
  }
});

// Manejo de notificaciones Push cuando la pestaña está cerrada
self.addEventListener('push', (event) => {
  let data = {
    title: '🀫 ¡Invitación a jugar Dominó!',
    body: 'Un amigo te ha invitado a una partida de Dominó.',
    data: { url: '/' }
  };

  if (event.data) {
    try {
      data = event.data.json();
    } catch (e) {
      data.body = event.data.text();
    }
  }

  const options = {
    body: data.body,
    icon: '/images/icon-192.png',
    badge: '/images/favicon.png',
    vibrate: [200, 100, 200],
    data: data.data || { url: '/' },
    actions: [
      { action: 'open', title: '🎮 Entrar a Jugar' }
    ],
    tag: 'game-invitation'
  };

  // Actualizar el número de badge en el icono de la aplicación en la pantalla del celular / escritorio
  if ('setAppBadge' in self.navigator) {
    const badgeNum = (data && typeof data.badge === 'number') ? data.badge : 1;
    self.navigator.setAppBadge(badgeNum).catch(() => {});
  }

  event.waitUntil(
    self.registration.showNotification(data.title, options)
  );
});

// Al tocar la notificación: abrir el juego en la sala invitada
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  // Limpiar el badge numérico del icono de la app al entrar
  if ('clearAppBadge' in self.navigator) {
    self.navigator.clearAppBadge().catch(() => {});
  }
  const targetUrl = (event.notification.data && event.notification.data.url)
    ? event.notification.data.url
    : '/';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      // Si ya hay una ventana abierta, enfocarla y navegar a la sala
      for (const client of clientList) {
        if ('focus' in client) {
          client.navigate(targetUrl);
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(targetUrl);
      }
    })
  );
});

