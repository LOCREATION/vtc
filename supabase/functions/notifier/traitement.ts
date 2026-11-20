// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Fonction du serveur « notifier » : une notification de la base part aussi
// vers les téléphones du destinataire (alerte « push »)
// -----------------------------------------------------------------------------
// Appelée par la base elle-même (déclencheur pousser_notification, appel
// asynchrone pg_net) à chaque nouvelle notification d'un destinataire qui a
// au moins un appareil enregistré :
//   1. clé d'appel vérifiée (en-tête x-loc-secret = clé « notifier_secret »
//      du coffre de la base) : personne d'autre ne peut faire envoyer
//      d'alertes ;
//   2. notification_pour_push (clé de service) : titre, message, lien,
//      appareils ; rien si le client a coupé les alertes de l'application ;
//   3. envoi chiffré à chaque appareil (webpush.ts) ; un abonnement expiré
//      (404, 410) est retiré de la base.
// Nouvelle demande de course : alerte qui insiste (vibration longue, reste à
// l'écran), durée de vie courte (la demande expire vite), urgence haute.
// Clé d'appel et clés VAPID : dans le coffre de la base (vault), lues avec la
// clé de service (reglages_push) et gardées 5 minutes en mémoire ; à défaut,
// secrets du serveur NOTIFIER_SECRET, VAPID_PUBLIQUE, VAPID_PRIVEE (clé JWK),
// VAPID_SUJET. Aucun n'apparaît dans le site.
// =============================================================================
import { envoyerPush, type Abonnement, type CleVapid, type ReglagesVapid } from './webpush.ts';

/** Lecture des variables d'environnement (Deno.env, ou une table en essai). */
export interface Env {
  get(nom: string): string | undefined;
}

type Notification = {
  id: string; titre: string; message: string; lien: string | null; type: string; role: string;
  appareils: Abonnement[];
};

export type Envoi = typeof envoyerPush;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Clé de service : nouvelle forme (objet JSON, clé « default ») ou ancienne
function cleService(env: Env): string {
  const brut = env.get('SUPABASE_SECRET_KEYS');
  if (brut) {
    try {
      const cles = JSON.parse(brut);
      if (cles && typeof cles.default === 'string') return cles.default;
    } catch (_) { /* ancienne forme ci-dessous */ }
  }
  return env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
}

async function rpc(env: Env, nom: string, parametres: Record<string, unknown>): Promise<{ ok: boolean; statut: number; donnees: unknown }> {
  const cle = cleService(env);
  const entetes: Record<string, string> = { 'Content-Type': 'application/json', apikey: cle };
  if (!cle.startsWith('sb_')) entetes.Authorization = `Bearer ${cle}`;
  try {
    const rep = await fetch(`${env.get('SUPABASE_URL')}/rest/v1/rpc/${nom}`, {
      method: 'POST', headers: entetes, body: JSON.stringify(parametres)
    });
    const brut = await rep.text();
    let donnees: unknown = null;
    try { donnees = brut ? JSON.parse(brut) : null; } catch (_) { donnees = brut; }
    return { ok: rep.ok, statut: rep.status, donnees };
  } catch (_) {
    return { ok: false, statut: 503, donnees: null };
  }
}

// Comparaison à durée constante (la clé d'appel ne se devine pas octet par octet)
function egal(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

function reponse(statut: number, corps: unknown): Response {
  return new Response(JSON.stringify(corps), { status: statut, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

type Reglages = { secret: string; vapid: ReglagesVapid | null };
let enMemoire: { instant: number; valeur: Reglages } | null = null;

/** Essais seulement : oublie les réglages gardés en mémoire. */
export function oublierReglages() { enMemoire = null; }

// Clé d'appel et clés VAPID : secrets du serveur s'ils existent, sinon le
// coffre de la base (gardés 5 minutes)
async function reglages(env: Env): Promise<Reglages | null> {
  if (env.get('NOTIFIER_SECRET')) return { secret: env.get('NOTIFIER_SECRET') ?? '', vapid: reglagesVapid(env) };
  if (enMemoire && Date.now() - enMemoire.instant < 5 * 60000) return enMemoire.valeur;
  const lus = await rpc(env, 'reglages_push', {});
  if (!lus.ok || !lus.donnees || typeof lus.donnees !== 'object') return null;
  const d = lus.donnees as Record<string, string | null>;
  const valeurs: Record<string, string> = {
    VAPID_PUBLIQUE: d.vapid_publique ?? '', VAPID_PRIVEE: d.vapid_privee ?? '', VAPID_SUJET: d.vapid_sujet ?? ''
  };
  const valeur = { secret: d.secret ?? '', vapid: reglagesVapid({ get: (nom: string) => valeurs[nom] }) };
  enMemoire = { instant: Date.now(), valeur };
  return valeur;
}

/** Réglages VAPID (null s'il en manque). */
export function reglagesVapid(env: Env): ReglagesVapid | null {
  const publique = env.get('VAPID_PUBLIQUE') ?? '';
  let privee: CleVapid | null = null;
  try {
    const jwk = JSON.parse(env.get('VAPID_PRIVEE') ?? '');
    if (jwk && typeof jwk.d === 'string' && typeof jwk.x === 'string' && typeof jwk.y === 'string') privee = { d: jwk.d, x: jwk.x, y: jwk.y };
  } catch (_) { privee = null; }
  if (!/^[A-Za-z0-9_-]{86,88}$/.test(publique) || !privee) return null;
  return { publique, privee, sujet: env.get('VAPID_SUJET') || 'mailto:servicetech@vtclocreation.site' };
}

/** Ce que reçoit le téléphone (lu par le service de l'application, sw.js). */
export function messagePour(n: Notification) {
  const demande = n.role === 'chauffeur' && n.titre === 'Nouvelle demande de course';
  const conversation = /^Message de /.test(n.titre);
  return {
    id: n.id,
    titre: n.titre,
    message: (n.message || '').slice(0, 500),
    lien: n.lien || '/',
    type: n.type,
    demande,
    tag: demande ? 'demande' : conversation ? `message-${n.lien || ''}` : `loc-${n.id}`
  };
}

export async function traiter(req: Request, env: Env, envoi: Envoi = envoyerPush): Promise<Response> {
  if (req.method !== 'POST') return reponse(405, { erreur: 'Demande non prise en charge.' });
  const cle = req.headers.get('x-loc-secret') ?? '';
  if (!cle) return reponse(401, { erreur: 'Accès refusé.' });
  const r = await reglages(env);
  if (!r) return reponse(503, { erreur: 'Réglages illisibles.' });
  if (!egal(cle, r.secret)) return reponse(401, { erreur: 'Accès refusé.' });
  let corps: Record<string, unknown> | null = null;
  try { corps = await req.json(); } catch (_) { corps = null; }
  const id = String(corps?.notification ?? '');
  if (!UUID.test(id)) return reponse(400, { erreur: 'Notification invalide.' });

  const vapid = r.vapid;
  if (!vapid) {
    console.error('notifier : clés VAPID absentes ou invalides');
    return reponse(503, { erreur: 'Alertes non configurées.' });
  }

  const lue = await rpc(env, 'notification_pour_push', { p_notification: id });
  if (!lue.ok) {
    console.error('notification_pour_push', lue.statut);
    return reponse(lue.statut >= 500 ? 502 : 400, { erreur: 'Notification illisible.' });
  }
  const n = lue.donnees as Notification | null;
  if (!n || !Array.isArray(n.appareils) || !n.appareils.length) return reponse(200, { envoyes: 0, expires: 0, echecs: 0 });

  const message = messagePour(n);
  const options = message.demande ? { ttl: 90, urgence: 'high' } : { ttl: 6 * 3600, urgence: message.tag.startsWith('message-') ? 'high' : 'normal' };
  let envoyes = 0, expires = 0, echecs = 0;
  await Promise.all(n.appareils.map(async (appareil) => {
    try {
      const statut = await envoi(appareil, message, vapid, options);
      if (statut >= 200 && statut < 300) envoyes++;
      else if (statut === 404 || statut === 410) {
        expires++;
        await rpc(env, 'appareil_expire', { p_endpoint: appareil.endpoint });
      } else {
        echecs++;
        console.error('push refusé', statut, new URL(appareil.endpoint).host);
      }
    } catch (e) {
      echecs++;
      console.error('push impossible', String(e));
    }
  }));
  return reponse(200, { envoyes, expires, echecs });
}
