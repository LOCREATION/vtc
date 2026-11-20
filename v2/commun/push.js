// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Alertes sur le téléphone, même application fermée (notifications « push »)
// -----------------------------------------------------------------------------
// Le navigateur crée un abonnement (adresse de son service de push + clés de
// chiffrement) ; la base l'enregistre (enregistrer_appareil). Ensuite, chaque
// notification de la base (nouvelle demande de course, message, chauffeur
// arrivé…) part aussi vers ce téléphone par la fonction du serveur
// « notifier », même quand l'application est fermée ou derrière Waze.
// - activerAlertes() : à appeler dans un geste (bouton) la première fois ;
//   le navigateur demande l'autorisation.
// - rafraichirAlertes() : sans rien demander, réenregistre l'abonnement si
//   l'autorisation est déjà donnée (abonnement renouvelé par le navigateur).
// - iPhone : les alertes n'existent que pour l'application ajoutée à l'écran
//   d'accueil (Partager → « Sur l'écran d'accueil ») ; l'état « iphone » le
//   signale pour afficher la marche à suivre.
// =============================================================================
import { supabase } from './supabase.js';
import { VAPID_CLE_PUBLIQUE } from './config.js';

function octets(base64Url) {
  const b64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
  const binaire = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(binaire, (c) => c.charCodeAt(0));
}

const estIphone = () => /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const estInstallee = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

// État des alertes sur cet appareil :
//   'actives'       autorisées et abonnement enregistré (ou à rafraîchir)
//   'a_demander'    possibles, pas encore autorisées
//   'refusees'      refusées dans les réglages du navigateur
//   'iphone'        iPhone : ajouter l'application à l'écran d'accueil d'abord
//   'indisponibles' navigateur sans alertes
export function etatAlertes() {
  const possibles = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  if (!possibles) return estIphone() && !estInstallee() ? 'iphone' : 'indisponibles';
  if (Notification.permission === 'granted') return 'actives';
  if (Notification.permission === 'denied') return 'refusees';
  return 'a_demander';
}

async function service() {
  const attente = new Promise((_, rejeter) => setTimeout(() => rejeter(new Error('service indisponible')), 8000));
  return Promise.race([navigator.serviceWorker.ready, attente]);
}

async function enregistrer() {
  const enregistrement = await service();
  let abonnement = await enregistrement.pushManager.getSubscription();
  if (!abonnement) {
    abonnement = await enregistrement.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: octets(VAPID_CLE_PUBLIQUE) });
  }
  const json = abonnement.toJSON();
  const { error } = await supabase.rpc('enregistrer_appareil', {
    p_endpoint: json.endpoint, p_p256dh: json.keys.p256dh, p_auth: json.keys.auth,
    p_agent: navigator.userAgent.slice(0, 200)
  });
  if (error) throw error;
}

// Dans un geste : autorisation demandée si besoin, puis abonnement
// enregistré. Renvoie l'état final (voir etatAlertes).
export async function activerAlertes() {
  const etat = etatAlertes();
  if (etat === 'iphone' || etat === 'indisponibles' || etat === 'refusees') return etat;
  try {
    if (Notification.permission !== 'granted') {
      const reponse = await Notification.requestPermission();
      if (reponse !== 'granted') return reponse === 'denied' ? 'refusees' : 'a_demander';
    }
    await enregistrer();
    return 'actives';
  } catch {
    return 'indisponibles';
  }
}

// Sans geste : seulement si l'autorisation est déjà donnée
export async function rafraichirAlertes() {
  if (etatAlertes() !== 'actives') return false;
  try {
    await enregistrer();
    return true;
  } catch {
    return false;
  }
}

// Coupe les alertes de cet appareil (préférence du client)
export async function couperAlertes() {
  try {
    const enregistrement = await service();
    const abonnement = await enregistrement.pushManager.getSubscription();
    if (!abonnement) return;
    await supabase.rpc('retirer_appareil', { p_endpoint: abonnement.endpoint });
    await abonnement.unsubscribe();
  } catch {
    // Rien à couper sur cet appareil
  }
}
