// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Envoi d'une alerte « push » vers un navigateur (Web Push), sans bibliothèque
// extérieure : uniquement la cryptographie standard du serveur (WebCrypto).
// -----------------------------------------------------------------------------
// - Chiffrement du message pour le seul navigateur abonné : RFC 8291
//   (« aes128gcm », clé éphémère ECDH P-256, secret d'authentification de
//   l'abonnement). Le service de push du navigateur (Google, Apple, Mozilla)
//   transporte le message sans pouvoir le lire.
// - Identification de LOC RÉACTION auprès de ce service : RFC 8292 (VAPID),
//   jeton signé ES256 avec la clé privée VAPID (coffre de la base).
// Vérifié par supabase/tests/fonctions/notifier_test.ts, dont l'exemple
// officiel de la RFC 8291 (message chiffré attendu, octet pour octet).
// =============================================================================

const texte = new TextEncoder();

/** Base64 « URL » (sans remplissage) → octets. */
export function depuisBase64Url(valeur: string): Uint8Array<ArrayBuffer> {
  const b64 = valeur.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  const complet = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const binaire = atob(complet);
  const octets = new Uint8Array(binaire.length);
  for (let i = 0; i < binaire.length; i++) octets[i] = binaire.charCodeAt(i);
  return octets;
}

/** Octets → base64 « URL » (sans remplissage). */
export function versBase64Url(octets: Uint8Array): string {
  let binaire = '';
  for (const o of octets) binaire += String.fromCharCode(o);
  return btoa(binaire).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function assembler(...parties: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parties.reduce((somme, p) => somme + p.length, 0);
  const sortie = new Uint8Array(total);
  let decalage = 0;
  for (const p of parties) { sortie.set(p, decalage); decalage += p.length; }
  return sortie;
}

// HKDF (extraction puis expansion) en une fois, SHA-256
async function hkdf(sel: Uint8Array<ArrayBuffer>, matiere: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>,
                    longueur: number): Promise<Uint8Array<ArrayBuffer>> {
  const cle = await crypto.subtle.importKey('raw', matiere, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: sel, info }, cle, longueur * 8);
  return new Uint8Array(bits);
}

export interface OptionsChiffrement {
  /** Essais seulement : clé éphémère et sel imposés (exemple de la RFC). */
  paireEphemere?: CryptoKeyPair;
  sel?: Uint8Array<ArrayBuffer>;
}

/**
 * Chiffre un message pour un abonnement (clés « p256dh » et « auth » du
 * navigateur). Renvoie le corps à envoyer : sel (16) · taille des
 * enregistrements (4) · longueur de la clé (1) · clé publique éphémère (65) ·
 * message chiffré.
 */
export async function chiffrer(message: Uint8Array<ArrayBuffer>, p256dh: string, auth: string,
                               options: OptionsChiffrement = {}): Promise<Uint8Array<ArrayBuffer>> {
  const clePubliqueNavigateur = depuisBase64Url(p256dh);
  const secretAuth = depuisBase64Url(auth);
  if (clePubliqueNavigateur.length !== 65 || secretAuth.length !== 16) throw new Error('Abonnement invalide');

  const paire = options.paireEphemere
    ?? await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const clePubliqueServeur = new Uint8Array(await crypto.subtle.exportKey('raw', paire.publicKey));
  const cleNavigateur = await crypto.subtle.importKey('raw', clePubliqueNavigateur, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secretPartage = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: cleNavigateur }, paire.privateKey, 256));

  // RFC 8291, section 3.4
  const infoCle = assembler(texte.encode('WebPush: info\0'), clePubliqueNavigateur, clePubliqueServeur);
  const matiere = await hkdf(secretAuth, secretPartage, infoCle, 32);
  const sel = options.sel ?? crypto.getRandomValues(new Uint8Array(16));
  const cleContenu = await hkdf(sel, matiere, texte.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(sel, matiere, texte.encode('Content-Encoding: nonce\0'), 12);

  // Un seul enregistrement : le message, puis le délimiteur de fin (0x02)
  const cleAes = await crypto.subtle.importKey('raw', cleContenu, 'AES-GCM', false, ['encrypt']);
  const chiffre = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, cleAes,
    assembler(message, new Uint8Array([2]))));
  const tailleEnregistrement = new Uint8Array([0, 0, 0x10, 0]);          // 4096
  return assembler(sel, tailleEnregistrement, new Uint8Array([clePubliqueServeur.length]), clePubliqueServeur, chiffre);
}

/** Clé privée VAPID (format JWK : kty EC, crv P-256, d, x, y). */
export interface CleVapid { d: string; x: string; y: string }

/** Jeton VAPID (RFC 8292) pour le service de push de l'abonnement. */
export async function jetonVapid(endpoint: string, sujet: string, cle: CleVapid, maintenant = Date.now()): Promise<string> {
  const audience = new URL(endpoint).origin;
  const entete = versBase64Url(texte.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const corps = versBase64Url(texte.encode(JSON.stringify({
    aud: audience, exp: Math.floor(maintenant / 1000) + 12 * 3600, sub: sujet
  })));
  const privee = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d: cle.d, x: cle.x, y: cle.y },
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privee,
    texte.encode(`${entete}.${corps}`)));
  return `${entete}.${corps}.${versBase64Url(signature)}`;
}

export interface Abonnement { endpoint: string; p256dh: string; auth: string }
export interface ReglagesVapid { publique: string; privee: CleVapid; sujet: string }

/**
 * Envoie un message à un abonnement. Renvoie le code HTTP du service de push :
 * 201 (accepté), 404 ou 410 (abonnement expiré : à retirer), autre (échec).
 */
export async function envoyerPush(abonnement: Abonnement, message: unknown, vapid: ReglagesVapid,
                                  { ttl = 3600, urgence = 'normal' }: { ttl?: number; urgence?: string } = {},
                                  requete: typeof fetch = fetch): Promise<number> {
  const corps = await chiffrer(texte.encode(JSON.stringify(message)), abonnement.p256dh, abonnement.auth);
  const jeton = await jetonVapid(abonnement.endpoint, vapid.sujet, vapid.privee);
  const reponse = await requete(abonnement.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      'TTL': String(ttl),
      'Urgency': urgence,
      'Authorization': `vapid t=${jeton}, k=${vapid.publique}`
    },
    body: corps
  });
  await reponse.body?.cancel();
  return reponse.status;
}
