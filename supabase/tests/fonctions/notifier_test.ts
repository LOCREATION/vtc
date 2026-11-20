// =============================================================================
// LOC RÉACTION S.A.S — Tests de la fonction du serveur « notifier »
// -----------------------------------------------------------------------------
// Hors ligne, avec Deno : deno test --allow-env notifier_test.ts
//   1. chiffrement Web Push : exemple officiel de la RFC 8291 (résultat
//      attendu octet pour octet), puis aller-retour avec une clé de
//      navigateur neuve (déchiffrement comme le ferait le téléphone) ;
//   2. jeton VAPID : signature ES256 vérifiée avec la clé publique ;
//   3. traitement : clé d'appel, notification invalide, clés VAPID absentes,
//      envoi à chaque appareil, abonnement expiré retiré, demande de course
//      (alerte insistante), destinataire sans appareil.
// La base (PostgREST) et les services de push sont simulés.
// =============================================================================
// Vérifications (sans bibliothèque : l'essai tourne sans réseau)
function assertEquals(obtenu: unknown, attendu: unknown, libelle = 'valeur') {
  if (JSON.stringify(obtenu) !== JSON.stringify(attendu)) {
    throw new Error(`${libelle} : obtenu ${JSON.stringify(obtenu)}, attendu ${JSON.stringify(attendu)}`);
  }
}
function assert(condition: unknown, libelle = 'condition') {
  if (!condition) throw new Error(libelle);
}
import { chiffrer, depuisBase64Url, versBase64Url, jetonVapid } from '../../functions/notifier/webpush.ts';
import { traiter, messagePour, oublierReglages, type Env } from '../../functions/notifier/traitement.ts';

const texte = new TextEncoder();

function env(valeurs: Record<string, string>): Env {
  return { get: (nom: string) => valeurs[nom] };
}

async function importerPaireEcdh(publique: Uint8Array<ArrayBuffer>, privee: string): Promise<CryptoKeyPair> {
  const x = versBase64Url(publique.slice(1, 33));
  const y = versBase64Url(publique.slice(33, 65));
  const privateKey = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d: privee, x, y, ext: true },
    { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const publicKey = await crypto.subtle.importKey('raw', publique, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  return { privateKey, publicKey };
}

async function hkdf(sel: Uint8Array<ArrayBuffer>, matiere: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>,
                    longueur: number): Promise<Uint8Array<ArrayBuffer>> {
  const cle = await crypto.subtle.importKey('raw', matiere, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: sel, info }, cle, longueur * 8));
}

// Déchiffrement côté navigateur (RFC 8291), pour l'aller-retour
async function dechiffrer(corps: Uint8Array<ArrayBuffer>, privee: CryptoKey, publiqueNavigateur: Uint8Array<ArrayBuffer>,
                          auth: Uint8Array<ArrayBuffer>): Promise<string> {
  const sel = corps.slice(0, 16);
  const longueurCle = corps[20];
  const publiqueServeur = corps.slice(21, 21 + longueurCle);
  const chiffre = corps.slice(21 + longueurCle);
  const cleServeur = await crypto.subtle.importKey('raw', publiqueServeur, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const partage = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: cleServeur }, privee, 256));
  const info = new Uint8Array([...texte.encode('WebPush: info\0'), ...publiqueNavigateur, ...publiqueServeur]);
  const matiere = await hkdf(auth, partage, info, 32);
  const cle = await hkdf(sel, matiere, texte.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(sel, matiere, texte.encode('Content-Encoding: nonce\0'), 12);
  const cleAes = await crypto.subtle.importKey('raw', cle, 'AES-GCM', false, ['decrypt']);
  const clair = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, cleAes, chiffre));
  assertEquals(clair[clair.length - 1], 2, 'délimiteur de fin');
  return new TextDecoder().decode(clair.slice(0, -1));
}

Deno.test('chiffrement : exemple officiel de la RFC 8291', async () => {
  const publiqueServeur = depuisBase64Url('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
  const paire = await importerPaireEcdh(publiqueServeur, 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw');
  const corps = await chiffrer(texte.encode('When I grow up, I want to be a watermelon'),
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', 'BTBZMqHH6r4Tts7J_aSIgg',
    { paireEphemere: paire, sel: depuisBase64Url('DGv6ra1nlYgDCS1FRnbzlw') });
  assertEquals(versBase64Url(corps),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

Deno.test('chiffrement : aller-retour avec une clé de navigateur neuve', async () => {
  const navigateur = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const publique = new Uint8Array(await crypto.subtle.exportKey('raw', navigateur.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const message = JSON.stringify({ titre: 'Nouvelle demande de course', message: 'Gare du Nord → Orly · 58,00 €' });
  const corps = await chiffrer(texte.encode(message), versBase64Url(publique), versBase64Url(auth));
  assertEquals(corps.length, 16 + 4 + 1 + 65 + texte.encode(message).length + 1 + 16, 'taille du corps');
  assertEquals(await dechiffrer(corps, navigateur.privateKey, publique, auth), message);
});

Deno.test('jeton VAPID : signature ES256 vérifiable avec la clé publique', async () => {
  const paire = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', paire.privateKey);
  const jeton = await jetonVapid('https://fcm.googleapis.com/fcm/send/abc', 'mailto:servicetech@vtclocreation.site',
    { d: jwk.d!, x: jwk.x!, y: jwk.y! }, Date.UTC(2026, 10, 20, 10, 0, 0));
  const [entete, corps, signature] = jeton.split('.');
  assertEquals(JSON.parse(new TextDecoder().decode(depuisBase64Url(entete))), { typ: 'JWT', alg: 'ES256' });
  const contenu = JSON.parse(new TextDecoder().decode(depuisBase64Url(corps)));
  assertEquals(contenu.aud, 'https://fcm.googleapis.com');
  assertEquals(contenu.exp, Date.UTC(2026, 10, 20, 22, 0, 0) / 1000);
  assertEquals(contenu.sub, 'mailto:servicetech@vtclocreation.site');
  assert(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, paire.publicKey, depuisBase64Url(signature),
    texte.encode(`${entete}.${corps}`)));
});

// ---------------------------------------------------------------------------
// Traitement
// ---------------------------------------------------------------------------
async function reglages(): Promise<Record<string, string>> {
  const paire = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', paire.privateKey);
  const publique = versBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', paire.publicKey)));
  return {
    SUPABASE_URL: 'https://projet.supabase.co',
    SUPABASE_SECRET_KEYS: JSON.stringify({ default: 'sb_secret_essai' }),
    NOTIFIER_SECRET: 'cle-appel-essai',
    VAPID_PUBLIQUE: publique,
    VAPID_PRIVEE: JSON.stringify({ kty: 'EC', crv: 'P-256', d: jwk.d, x: jwk.x, y: jwk.y })
  };
}

const ID = '7d8f2a1e-3b4c-4d5e-8f6a-1b2c3d4e5f60';

function appel(secret: string | null, corps: unknown): Request {
  const entetes: Record<string, string> = { 'Content-Type': 'application/json' };
  if (secret !== null) entetes['x-loc-secret'] = secret;
  return new Request('https://projet.supabase.co/functions/v1/notifier', { method: 'POST', headers: entetes, body: JSON.stringify(corps) });
}

// Base simulée : notification_pour_push et appareil_expire
function simulerBase(notification: unknown) {
  const appels: { nom: string; corps: unknown; apikey: string | null; jeton: string | null }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (entree: RequestInfo | URL, init?: RequestInit) => {
    const url = String(entree);
    const entetes = new Headers(init?.headers);
    const nom = url.split('/rpc/')[1];
    appels.push({ nom, corps: JSON.parse(String(init?.body ?? 'null')), apikey: entetes.get('apikey'), jeton: entetes.get('Authorization') });
    if (nom === 'notification_pour_push') return new Response(JSON.stringify(notification), { status: 200 });
    return new Response('', { status: 204 });
  }) as typeof fetch;
  return { appels, restaurer: () => { globalThis.fetch = original; } };
}

Deno.test('traitement : clé d\'appel absente ou fausse → 401, rien n\'est lu', async () => {
  const base = simulerBase(null);
  try {
    const e = env(await reglages());
    assertEquals((await traiter(appel(null, { notification: ID }), e)).status, 401);
    assertEquals((await traiter(appel('autre-cle-essai', { notification: ID }), e)).status, 401);
    assertEquals(base.appels.length, 0);
  } finally { base.restaurer(); }
});

Deno.test('traitement : notification invalide → 400 ; clés VAPID absentes → 503', async () => {
  const base = simulerBase(null);
  try {
    const valeurs = await reglages();
    assertEquals((await traiter(appel('cle-appel-essai', { notification: 'pas-un-uuid' }), env(valeurs))).status, 400);
    const sansVapid = { ...valeurs, VAPID_PRIVEE: '' };
    assertEquals((await traiter(appel('cle-appel-essai', { notification: ID }), env(sansVapid))).status, 503);
    assertEquals(base.appels.length, 0);
  } finally { base.restaurer(); }
});

Deno.test('traitement : envoi à chaque appareil, abonnement expiré retiré', async () => {
  const base = simulerBase({
    id: ID, titre: 'Nouvelle demande de course', message: 'Gare du Nord → Orly · 58,00 €', lien: '/chauffeur/', type: 'course',
    role: 'chauffeur',
    appareils: [
      { endpoint: 'https://fcm.googleapis.com/fcm/send/actif', p256dh: 'x', auth: 'y' },
      { endpoint: 'https://fcm.googleapis.com/fcm/send/expire', p256dh: 'x', auth: 'y' }
    ]
  });
  const envois: { endpoint: string; message: Record<string, unknown>; options: Record<string, unknown> }[] = [];
  try {
    const rep = await traiter(appel('cle-appel-essai', { notification: ID }), env(await reglages()),
      (async (abonnement: { endpoint: string }, message: unknown, _vapid: unknown, options: unknown) => {
        envois.push({ endpoint: abonnement.endpoint, message: message as Record<string, unknown>, options: options as Record<string, unknown> });
        return abonnement.endpoint.endsWith('expire') ? 410 : 201;
      }) as never);
    assertEquals(rep.status, 200);
    assertEquals(await rep.json(), { envoyes: 1, expires: 1, echecs: 0 });
    assertEquals(envois.length, 2);
    assertEquals(envois[0].message.demande, true, 'demande de course : alerte insistante');
    assertEquals(envois[0].message.tag, 'demande');
    assertEquals(envois[0].message.lien, '/chauffeur/');
    assertEquals(envois[0].options, { ttl: 90, urgence: 'high' });
    assertEquals(base.appels.map((a) => a.nom), ['notification_pour_push', 'appareil_expire']);
    assertEquals(base.appels[0].corps, { p_notification: ID });
    assertEquals(base.appels[1].corps, { p_endpoint: 'https://fcm.googleapis.com/fcm/send/expire' });
    assertEquals(base.appels[0].apikey, 'sb_secret_essai');
    assertEquals(base.appels[0].jeton, null, 'clé secrète nouvelle forme : seulement dans apikey');
  } finally { base.restaurer(); }
});

Deno.test('traitement : destinataire sans appareil (ou alertes coupées) → rien n\'est envoyé', async () => {
  const base = simulerBase(null);
  try {
    let envois = 0;
    const rep = await traiter(appel('cle-appel-essai', { notification: ID }), env(await reglages()),
      (async () => { envois++; return 201; }) as never);
    assertEquals(await rep.json(), { envoyes: 0, expires: 0, echecs: 0 });
    assertEquals(envois, 0);
  } finally { base.restaurer(); }
});

Deno.test('réglages lus dans le coffre de la base (sans secrets du serveur)', async () => {
  const valeurs = await reglages();
  const reglagesBase = { secret: 'cle-du-coffre', vapid_publique: valeurs.VAPID_PUBLIQUE, vapid_privee: valeurs.VAPID_PRIVEE,
    vapid_sujet: 'mailto:servicetech@vtclocreation.site' };
  const appels: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (entree: RequestInfo | URL) => {
    const nom = String(entree).split('/rpc/')[1];
    appels.push(nom);
    if (nom === 'reglages_push') return new Response(JSON.stringify(reglagesBase), { status: 200 });
    if (nom === 'notification_pour_push') {
      return new Response(JSON.stringify({ id: ID, titre: 'Votre chauffeur est arrivé', message: 'Il vous attend', lien: '/client/course/?id=1',
        type: 'course', role: 'client', appareils: [{ endpoint: 'https://web.push.apple.com/abc', p256dh: 'x', auth: 'y' }] }), { status: 200 });
    }
    return new Response('', { status: 204 });
  }) as typeof fetch;
  oublierReglages();
  try {
    const sansSecrets = env({ SUPABASE_URL: 'https://projet.supabase.co', SUPABASE_SECRET_KEYS: JSON.stringify({ default: 'sb_secret_essai' }) });
    assertEquals((await traiter(appel('mauvaise-cle', { notification: ID }), sansSecrets)).status, 401, 'mauvaise clé');
    let envois = 0;
    const rep = await traiter(appel('cle-du-coffre', { notification: ID }), sansSecrets, (async () => { envois++; return 201; }) as never);
    assertEquals(await rep.json(), { envoyes: 1, expires: 0, echecs: 0 });
    assertEquals(envois, 1);
    assertEquals(appels.filter((n) => n === 'reglages_push').length, 1, 'réglages lus une fois puis gardés en mémoire');
  } finally {
    globalThis.fetch = original;
    oublierReglages();
  }
});

Deno.test('message : conversation et information', () => {
  const message = messagePour({ id: ID, titre: 'Message de Paul', message: 'x'.repeat(800), lien: '/client/course/?id=1', type: 'course',
    role: 'client', appareils: [] });
  assertEquals(message.demande, false);
  assertEquals(message.tag, 'message-/client/course/?id=1');
  assertEquals(message.message.length, 500);
  const info = messagePour({ id: ID, titre: 'Votre chauffeur est arrivé', message: 'Il vous attend', lien: null, type: 'course', role: 'client', appareils: [] });
  assertEquals(info.tag, `loc-${ID}`);
  assertEquals(info.lien, '/');
});
