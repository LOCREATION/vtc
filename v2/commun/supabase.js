// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Connexion à la base de données (client Supabase unique pour tout le site)
// -----------------------------------------------------------------------------
// - Version de la bibliothèque figée (2.117.3) : une mise à jour ne peut pas
//   changer le comportement du site sans qu'on l'ait décidé.
// - La session de connexion est gardée par la bibliothèque dans le navigateur
//   du téléphone ou de l'ordinateur : c'est ce qui évite de redemander un code
//   à chaque visite. Aucune autre donnée de l'application n'y est stockée :
//   tout le reste vient de la base, à jour.
// - UNE SESSION PAR ESPACE (client, chauffeur, administration). Constat du
//   14 novembre 2026 : sur un même téléphone, se connecter à l'administration
//   remplaçait la session du chauffeur, et « Se déconnecter » dans un onglet
//   déconnectait l'autre ; la page du chauffeur tournait alors à vide, sans
//   plus recevoir de demandes. Chaque espace garde désormais sa propre
//   session : se connecter ou se déconnecter dans l'un ne touche pas l'autre.
// - Déconnexion : toujours limitée à cet appareil (seDeconnecter) ; « Se
//   déconnecter des autres appareils » reste un choix explicite (Sécurité).
// - surveillerSession : une page connectée qui perd sa session (déconnexion
//   dans un autre onglet du même espace, session expirée, compte changé)
//   revient à la page de connexion de son espace, puis exactement là où elle
//   était, au lieu de continuer sans rien recevoir.
// =============================================================================
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.117.3/+esm';
import { SUPABASE_URL, SUPABASE_CLE_PUBLIQUE, RACINE } from './config.js';

// Espace d'une page, d'après son adresse. La page de connexion commune
// (connexion/) qui reçoit le lien de l'e-mail d'une autre entrée (« suite »
// vers chauffeur/ ou admin/) ouvre la session de cette entrée-là.
export function espaceDeLaPage(adresse = location) {
  const chemin = adresse.pathname;
  if (chemin.startsWith(`${RACINE}admin/`)) return 'admin';
  if (chemin.startsWith(`${RACINE}chauffeur/`) || chemin.startsWith(`${RACINE}devenir-chauffeur/`)) return 'chauffeur';
  if (chemin.startsWith(`${RACINE}connexion/`)) {
    const suite = new URLSearchParams(adresse.search).get('suite');
    if (suite) {
      try {
        const cible = new URL(suite, adresse.origin + RACINE).pathname;
        if (cible.startsWith(`${RACINE}admin/`)) return 'admin';
        if (cible.startsWith(`${RACINE}chauffeur/`) || cible.startsWith(`${RACINE}devenir-chauffeur/`)) return 'chauffeur';
      } catch {
        // adresse « suite » illisible : espace client
      }
    }
  }
  return 'client';
}

export const ESPACE = espaceDeLaPage();
export const CLE_SESSION = `loc-reaction-v2-session-${ESPACE}`;
const CLE_SESSION_COMMUNE = `sb-${new URL(SUPABASE_URL).hostname.split('.')[0]}-auth-token`;

// Session ouverte avant la séparation par espace : reprise une seule fois par
// l'espace client (celui de presque tous les comptes), puis retirée. Un
// chauffeur ou un administrateur se reconnecte une fois dans son espace : on
// ne devine pas à qui appartenait l'ancienne session.
try {
  const ancienne = ESPACE === 'client' ? localStorage.getItem(CLE_SESSION_COMMUNE) : null;
  if (ancienne) {
    if (!localStorage.getItem(CLE_SESSION)) localStorage.setItem(CLE_SESSION, ancienne);
    localStorage.removeItem(CLE_SESSION_COMMUNE);
  }
} catch {
  // Stockage du navigateur indisponible (navigation privée stricte) : la
  // bibliothèque garde alors la session le temps de la visite
}

export const supabase = createClient(SUPABASE_URL, SUPABASE_CLE_PUBLIQUE, {
  auth: {
    storageKey: CLE_SESSION,    // une session par espace
    persistSession: true,       // rester connecté d'une visite à l'autre
    autoRefreshToken: true,     // renouveler la session avant qu'elle n'expire
    detectSessionInUrl: true    // accepter aussi le lien reçu par e-mail
  }
});

// Utilisateur connecté et son profil (rôle, prénom, langue…), ou null.
// Le profil est lu dans la table « profils » : la règle d'accès ne renvoie
// que la ligne de la personne connectée.
export async function profilConnecte() {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return null;
  const { data, error } = await supabase
    .from('profils')
    .select('id, role, statut, prenom, nom, email, telephone, langue, code_parrainage')
    .eq('id', session.user.id)
    .maybeSingle();
  if (error) throw error;
  return data;
}

// Déconnexion voulue par la personne (bouton « Se déconnecter », compte
// supprimé) : la surveillance de session ne la prend pas pour une session
// perdue (pas de retour automatique à la connexion, la page décide)
let sortieVoulue = false;

// Déconnexion de CET appareil seulement (les autres téléphones du même
// compte restent connectés).
export async function seDeconnecter() {
  sortieVoulue = true;
  try {
    await supabase.auth.signOut({ scope: 'local' });
  } catch {
    // Réseau coupé : la session locale est effacée quand même par la bibliothèque
  }
}

// Page de connexion de l'espace de la page (chemin sous RACINE)
const PAGES_CONNEXION = { client: 'connexion/', chauffeur: 'chauffeur/connexion/', admin: 'admin/connexion/' };

// Surveillance de la session d'une page connectée (moi : identifiant du compte
// affiché). Retour à la connexion de l'espace avec la page actuelle en
// « suite » ; compte changé dans un autre onglet du même espace : la page se
// recharge avec le bon compte.
export function surveillerSession(moi, { pageConnexion = PAGES_CONNEXION[ESPACE] } = {}) {
  let depart = false;
  const allerALaConnexion = () => {
    if (depart || sortieVoulue) return;
    depart = true;
    const suite = location.pathname.slice(RACINE.length) + location.search;
    location.replace(`${RACINE}${pageConnexion}?suite=${encodeURIComponent(suite)}&raison=session`);
  };
  supabase.auth.onAuthStateChange((evenement, session) => {
    // Appeler la bibliothèque dans ce rappel la bloquerait : on diffère
    if (evenement === 'SIGNED_OUT' || !session) { setTimeout(allerALaConnexion, 0); return; }
    if (session.user && session.user.id !== moi) setTimeout(() => location.reload(), 0);
  });
  // Au retour sur la page (téléphone réveillé, retour de la navigation GPS)
  // et toutes les 5 minutes : la session est-elle encore valable sur le
  // serveur ? Un simple réseau coupé ne déconnecte pas.
  const verifier = async () => {
    if (depart || sortieVoulue || document.visibilityState !== 'visible') return;
    const { data, error } = await supabase.auth.getUser();
    if (error) {
      if (error.name === 'AuthSessionMissingError' || error.status === 401 || error.status === 403) allerALaConnexion();
      return;
    }
    if (data && data.user && data.user.id !== moi) location.reload();
  };
  document.addEventListener('visibilitychange', verifier);
  setInterval(verifier, 5 * 60 * 1000);
}

// Traduit une erreur de la base en message lisible. Les fonctions serveur
// renvoient déjà des messages en français (« Ajoutez votre numéro… ») : on les
// affiche tels quels ; les erreurs techniques reçoivent un message générique.
export function messageErreur(erreur, langue = 'fr') {
  const brut = (erreur && (erreur.message || erreur.error_description || String(erreur))) || '';
  const technique = /permission denied|violates|duplicate key|JWT|fetch|network|Failed to fetch|row-level security/i.test(brut);
  if (brut && !technique) return brut;
  if (/Failed to fetch|network|fetch/i.test(brut)) {
    return langue === 'en'
      ? 'No connection. Check your network and try again.'
      : 'Pas de connexion. Vérifiez votre réseau et réessayez.';
  }
  return langue === 'en'
    ? 'Something went wrong. Please try again in a moment.'
    : 'L\'opération n\'a pas abouti. Réessayez dans un instant.';
}
