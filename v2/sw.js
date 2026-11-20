// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Service hors connexion de l'application installable, et alertes « push »
// -----------------------------------------------------------------------------
// - Pages et fichiers du site : réseau d'abord (toujours la dernière version),
//   copie de secours si le téléphone est hors connexion.
// - Base de données, carte, adresses, bibliothèques externes : jamais mis en
//   cache ici (toujours à jour, et rien de personnel n'est conservé).
// - Alertes « push » (fonction du serveur « notifier ») : affichées même
//   application fermée ; une nouvelle demande de course reste à l'écran et
//   vibre longtemps. Toucher l'alerte rouvre l'application sur la bonne page
//   (l'onglet déjà ouvert s'il existe, sans le recharger).
// Changer VERSION à chaque mise en ligne efface les anciennes copies.
// =============================================================================
const VERSION = 'loc-reaction-v2-2026-11-20-1';
const COQUILLE = [
  './',
  './connexion/',
  './commun/styles.css',
  './commun/img/logo.svg',
  './commun/polices/barlow-latin-400-normal.woff2',
  './commun/polices/barlow-latin-500-normal.woff2',
  './commun/polices/barlow-latin-600-normal.woff2',
  './commun/polices/barlow-semi-condensed-latin-500-normal.woff2',
  './commun/polices/barlow-semi-condensed-latin-600-normal.woff2',
  './commun/polices/barlow-semi-condensed-latin-700-normal.woff2'
];

self.addEventListener('install', (evenement) => {
  evenement.waitUntil(caches.open(VERSION).then((cache) => cache.addAll(COQUILLE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (evenement) => {
  evenement.waitUntil(
    caches.keys()
      .then((cles) => Promise.all(cles.filter((cle) => cle !== VERSION).map((cle) => caches.delete(cle))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (evenement) => {
  const requete = evenement.request;
  const url = new URL(requete.url);
  // Uniquement les fichiers du site lui-même, en lecture
  if (requete.method !== 'GET' || url.origin !== self.location.origin) return;
  evenement.respondWith(
    fetch(requete)
      .then((reponse) => {
        if (reponse.ok) {
          const copie = reponse.clone();
          caches.open(VERSION).then((cache) => cache.put(requete, copie));
        }
        return reponse;
      })
      .catch(() => caches.match(requete, { ignoreSearch: requete.mode === 'navigate' }))
  );
});

// ---------------------------------------------------------------------------
// Alertes « push »
// ---------------------------------------------------------------------------
// Lien d'une notification de la base (« /chauffeur/ », « /client/course/?id=… »)
// → adresse complète sous le dossier de l'application
function adresse(lien) {
  const relatif = String(lien || '').replace(/^\/+/, '');
  return new URL(relatif, self.registration.scope).href;
}

self.addEventListener('push', (evenement) => {
  let donnees = {};
  try {
    donnees = evenement.data ? evenement.data.json() : {};
  } catch {
    donnees = { titre: 'LOC RÉACTION', message: evenement.data ? evenement.data.text() : '' };
  }
  const demande = donnees.demande === true;
  const options = {
    body: donnees.message || '',
    icon: adresse('commun/img/icone-192.png'),
    badge: adresse('commun/img/icone-192.png'),
    tag: donnees.tag || 'loc-reaction',
    renotify: true,
    requireInteraction: demande,
    vibrate: demande ? [600, 200, 600, 200, 600, 200, 600] : [200, 100, 200],
    timestamp: Date.now(),
    data: { lien: adresse(donnees.lien || '') }
  };
  evenement.waitUntil(self.registration.showNotification(donnees.titre || 'LOC RÉACTION', options));
});

self.addEventListener('notificationclick', (evenement) => {
  evenement.notification.close();
  const cible = new URL(evenement.notification.data && evenement.notification.data.lien ? evenement.notification.data.lien : self.registration.scope);
  // Espace de l'alerte : /v2/chauffeur/…, /v2/client/…, /v2/admin/…
  const espace = cible.pathname.split('/').slice(0, 3).join('/') + '/';
  evenement.waitUntil((async () => {
    const fenetres = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // 1. La page exacte déjà ouverte : au premier plan, sans rechargement
    const exacte = fenetres.find((f) => {
      const u = new URL(f.url);
      return u.pathname === cible.pathname && u.search === cible.search;
    });
    if (exacte) return exacte.focus();
    // 2. Une page du même espace : au premier plan, puis vers la bonne page
    //    (la page d'accueil du chauffeur, déjà ouverte, affiche elle-même la
    //    demande en attente : elle n'est pas rechargée)
    const memeEspace = fenetres.find((f) => new URL(f.url).pathname.startsWith(espace));
    if (memeEspace) {
      await memeEspace.focus();
      const ouverte = new URL(memeEspace.url);
      if (cible.pathname === espace && ouverte.pathname.startsWith(espace)) return null;
      return 'navigate' in memeEspace ? memeEspace.navigate(cible.href).catch(() => null) : null;
    }
    // 3. Sinon : nouvelle fenêtre de l'application
    return self.clients.openWindow(cible.href);
  })());
});
