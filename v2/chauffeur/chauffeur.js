// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Espace chauffeur : le service et les quatre onglets
// -----------------------------------------------------------------------------
// Les demandes arrivent par deux chemins, pour ne jamais en perdre une :
//   1. le temps réel (insertion dans « propositions » pour ce chauffeur) ;
//   2. une vérification toutes les 8 secondes (réseau coupé, appareil lent).
// Une demande non traitée dans le délai se ferme et la relance du dispatch
// est déclenchée tout de suite (en plus de la planification côté base).
//
// Onglets Accueil, Revenus, Courses, Compte : une seule page, sans
// rechargement. Le service (position, demandes, son, vibration) continue
// donc quel que soit l'onglet ouvert. L'onglet est gardé dans l'adresse
// (?onglet=revenus) : un rechargement rouvre le même, et le bouton Retour du
// téléphone revient à l'onglet précédent. Chaque onglet a son dossier
// (revenus/, courses/, compte/) et n'est chargé qu'à sa première ouverture.
//
// Service fiable (20 novembre 2026) :
//   - « Passer en ligne » sans attendre le GPS (dernière position connue,
//     puis le GPS précis dès qu'il répond) ; localisation coupée : le
//     chauffeur reçoit quand même les demandes, la page le lui dit ;
//   - son débloqué au premier toucher n'importe où sur la page ; sonnerie
//     forte et vibration à chaque demande ;
//   - alertes sur le téléphone même application fermée (derrière Waze ou
//     Google Maps) : la demande y apparaît et vibre ;
//   - retour sur l'application : demandes, courses et position relues aussitôt,
//     sans recharger la page ; course en cours rappelée en haut de l'accueil,
//     et rouverte directement à l'ouverture de l'application installée ;
//   - session de l'espace chauffeur séparée de celles du client et de
//     l'administration (commun/supabase.js).
//
// Cloche de la barre du haut : les notifications (notifications/), dans un
// panneau ouvert par-dessus la page ; une demande qui arrive le ferme. De même
// pour « Mes demandes au support » (commun/support.js), ouvert aussi par l'adresse :
// ?demande=<id> (lien d'une notification du support), ?signaler=<id de la
// course> (nouvelle demande sur une course, depuis la page de la course).
// =============================================================================
import { supabase, profilConnecte, messageErreur, surveillerSession, seDeconnecter } from '../commun/supabase.js';
import { RACINE } from '../commun/config.js';
import { imposerLangue, appliquerTraductions } from '../commun/i18n.js';
import { euros, nombre, el, afficherMessage, dateHeure } from '../commun/outils.js';
import { ChampAdresse, adresseDepuisPosition } from '../commun/adresse.js';
import { SuiviGps } from '../commun/gps-chauffeur.js';
import { installerNotifications } from './notifications/notifications.js';
import { installerSupport } from '../commun/support.js';
import { installerSons, debloquerSon as debloquerSonCommun, jouer, arreterVibration, sonPret, quandSonChange } from '../commun/sons.js';
import { RepereMobile, iconeVoiture } from '../commun/reperes.js';
import { activerAlertes, rafraichirAlertes, etatAlertes } from '../commun/push.js';
import '../commun/pwa.js';

imposerLangue('fr');                 // espace chauffeur en français
appliquerTraductions();

const $ = (id) => document.getElementById(id);
const ETATS = { planifiee: 'Réservation', acceptee: 'En route vers le client', arrivee: 'Arrivé au point de prise en charge', en_cours: 'Client à bord' };
const MODES = { especes: 'Espèces', carte: 'Carte au terminal', facture_mensuelle: 'Facture mensuelle', solde: 'Portefeuille du client',
  virement: 'Virement bancaire' };
const etat = {
  profil: null, fiche: null, enLigne: false, gps: null,
  carte: null, repere: null,
  gpsEtat: null,               // dernier état du GPS ({ gps, precision })
  courseActive: null,          // course acceptée, chauffeur arrivé ou client à bord
  demande: null,               // demande affichée : { id, echeance, duree, son, minuteur }
  delaiReponseMs: 30000,
  filtre: null,                // destination du filtre { adresse, lat, lng }
  attributionsVues: new Set(),
  onglet: 'accueil',
  notifications: null,         // cloche et panneau des notifications
  support: null                // panneau « Mes demandes au support »
};

// Ce que reçoivent les onglets Revenus, Courses et Compte
const contexte = {
  get profil() { return etat.profil; },
  get enLigne() { return etat.enLigne; },
  majProfil(champs) { etat.profil = { ...etat.profil, ...champs }; },
  ouvrirOnglet: (code) => ouvrirOnglet(code),
  // options : { demande } (une demande), { nouvelle: true, course } (nouvelle
  // demande, course facultative), rien (la liste)
  ouvrirSupport: (options) => (etat.support ? etat.support.ouvrir(options) : null),
  deconnecter
};

const IDENTIFIANT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

demarrer().catch((erreur) => afficherMessage(messageErreur(erreur), 'erreur'));

async function demarrer() {
  const { data: { session } } = await supabase.auth.getSession();
  etat.profil = session ? await profilConnecte() : null;
  if (!etat.profil) {
    location.replace(`${RACINE}chauffeur/connexion/?suite=${encodeURIComponent(`chauffeur/${location.search}`)}`);
    return;
  }
  // Session perdue (déconnexion dans un autre onglet, expirée) : retour à la
  // connexion puis ici, au lieu de continuer sans rien recevoir
  surveillerSession(etat.profil.id);

  const [fiche, position, parametres] = await Promise.all([
    supabase.from('chauffeurs').select('statut, note_moyenne, nb_notes, courses_proposees, courses_acceptees, '
      + 'filtre_destination_actif, filtre_destination_lat, filtre_destination_lng').eq('id', etat.profil.id).maybeSingle(),
    supabase.from('positions').select('en_ligne, latitude, longitude').eq('chauffeur_id', etat.profil.id).maybeSingle(),
    supabase.from('parametres').select('delai_reponse_chauffeur_s').maybeSingle()
  ]);
  if (fiche.error) throw fiche.error;

  // Pas (ou plus) chauffeur en service : nouveau chauffeur (candidature),
  // dossier en cours d'examen, refusé, suspendu, compte à activer… La page
  // reste l'espace chauffeur : le dossier s'affiche à la place du service.
  if (etat.profil.role !== 'chauffeur' || etat.profil.statut !== 'actif' || !fiche.data || fiche.data.statut !== 'valide') {
    $('pastille-etat').hidden = true;
    const { afficherDossier } = await import('./dossier/dossier.js');
    await afficherDossier($('dossier'), { profil: etat.profil, fiche: fiche.data, deconnecter });
    return;
  }
  etat.fiche = fiche.data;
  if (parametres.data) etat.delaiReponseMs = parametres.data.delai_reponse_chauffeur_s * 1000;

  // L'accueil s'affiche d'abord (la carte a besoin d'être visible pour se
  // dimensionner), puis l'onglet demandé dans l'adresse
  $('espace').hidden = false;
  $('onglets').hidden = false;
  document.body.classList.add('avec-onglets');
  $('cloche').hidden = false;
  etat.notifications = installerNotifications({ cloche: $('cloche'), pastille: $('cloche-non-lues'), moi: etat.profil.id, contexte });
  etat.support = installerSupport({ moi: etat.profil.id, role: 'chauffeur',
    apresLecture: () => etat.notifications && etat.notifications.relire() });
  initialiserCarte(position.data);
  afficherFiche();
  await preparerFiltre();
  etat.gps = new SuiviGps({ chauffeurId: etat.profil.id, onPosition: majMaPosition, onErreur: erreurGps, onEtat: majEtatGps });
  installerSons();
  quandSonChange(majInvitationSon);

  // Déjà en ligne (page rechargée, retour sur l'application) : la position
  // reprend tout de suite ; le son reprend au premier toucher sur la page
  if (position.data && position.data.en_ligne) {
    etat.enLigne = true;
    etat.gps.demarrer();
  }
  majBascule();
  majInvitationSon();
  majAlertes(etatAlertes());
  rafraichirAlertes();

  // Gains du jour (dans l'angle) : un appui ouvre l'onglet Revenus
  $('pastille-gains').addEventListener('click', (e) => { e.preventDefault(); ouvrirOnglet('revenus'); });
  await Promise.all([chargerJour(), chargerMesCourses(), chargerReservations()]);
  // Application installée rouverte depuis son icône : la course en cours
  // s'ouvre directement (le chauffeur reprend là où il en était)
  if (new URLSearchParams(location.search).get('demarrage') === '1' && etat.courseActive) {
    location.replace(`course/?id=${etat.courseActive.id}`);
    return;
  }
  abonner();
  verifierDemandes();
  setInterval(verifierDemandes, 8000);
  setInterval(() => { chargerReservations(); chargerJour(); }, 30000);
  // Retour sur l'application (après la navigation, l'écran éteint) : tout est
  // relu sans recharger la page
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    verifierDemandes();
    chargerMesCourses();
    chargerReservations();
    chargerJour();
  });
  // Demande au support dans l'adresse (lue avant que l'onglet ne la réécrive)
  const adresse = new URLSearchParams(location.search);
  const demande = adresse.get('demande');
  const signaler = adresse.get('signaler');
  await ouvrirOnglet(ongletDeLAdresse(), { historique: 'remplacer' });
  if (demande && IDENTIFIANT.test(demande)) etat.support.ouvrir({ demande });
  else if (signaler && IDENTIFIANT.test(signaler)) etat.support.ouvrir({ nouvelle: true, course: signaler });
}

// ---------------------------------------------------------------------------
// Onglets
// ---------------------------------------------------------------------------
const ONGLETS = {
  accueil: null,
  revenus: () => import('./revenus/revenus.js'),
  courses: () => import('./courses/courses.js'),
  compte: () => import('./compte/compte.js')
};
const modulesCharges = {};

function ongletDeLAdresse() {
  const code = new URLSearchParams(location.search).get('onglet');
  return code && Object.prototype.hasOwnProperty.call(ONGLETS, code) ? code : 'accueil';
}

// historique : « ajouter » (clic sur un onglet), « remplacer » (ouverture de
// la page), « aucun » (bouton Retour du téléphone)
async function ouvrirOnglet(code, { historique = 'ajouter' } = {}) {
  etat.onglet = code;
  document.querySelectorAll('#espace > .vue').forEach((vue) => { vue.hidden = vue.dataset.onglet !== code; });
  document.querySelectorAll('#onglets .onglet-bas').forEach((lien) => {
    if (lien.dataset.onglet === code) lien.setAttribute('aria-current', 'page');
    else lien.removeAttribute('aria-current');
  });
  const adresse = code === 'accueil' ? location.pathname : `${location.pathname}?onglet=${code}`;
  if (historique === 'ajouter' && adresse !== location.pathname + location.search) history.pushState({ onglet: code }, '', adresse);
  // À l'ouverture de la page, l'ancre éventuelle est gardée (#compte-documents :
  // lien d'une notification vers une section de l'onglet)
  else if (historique === 'remplacer') history.replaceState({ onglet: code }, '', adresse + location.hash);
  window.scrollTo(0, 0);

  if (code === 'accueil') {
    // La carte a pu changer de taille pendant qu'elle était cachée
    if (etat.carte) setTimeout(() => etat.carte.invalidateSize(), 0);
    return;
  }
  const conteneur = $(`vue-${code}`);
  try {
    modulesCharges[code] = modulesCharges[code] || await ONGLETS[code]();
    // Onglet rouvert : ses chiffres sont relus (une course a pu se terminer)
    await modulesCharges[code].afficher(conteneur, contexte);
  } catch (erreur) {
    // L'onglet est reconstruit à la prochaine ouverture (ou par « Réessayer »)
    delete conteneur.dataset.pret;
    const reessayer = el('button', { type: 'button', classe: 'bouton bouton-secondaire', texte: 'Réessayer' });
    reessayer.addEventListener('click', () => ouvrirOnglet(code, { historique: 'aucun' }));
    conteneur.replaceChildren(el('div', { classe: 'panneau' },
      el('p', { classe: 'alerte', role: 'alert', texte: messageErreur(erreur) }), reessayer));
  }
}

document.querySelectorAll('#onglets .onglet-bas').forEach((lien) => {
  lien.addEventListener('click', (e) => {
    // Ouverture dans un nouvel onglet du navigateur : laisser faire
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    debloquerSon();            // tout toucher autorise aussi le son des demandes
    ouvrirOnglet(lien.dataset.onglet);
  });
});
window.addEventListener('popstate', () => { if (etat.fiche) ouvrirOnglet(ongletDeLAdresse(), { historique: 'aucun' }); });

// Déconnexion (onglet Compte) : hors ligne d'abord, pour qu'aucune demande ne
// parte vers un téléphone déconnecté
async function deconnecter() {
  if (etat.enLigne) {
    const { error } = await supabase.rpc('mettre_en_ligne', { p_en_ligne: false });
    if (error) throw error;
    etat.enLigne = false;
    majBascule();
  }
  if (etat.gps) etat.gps.arreter();
  // Réseau coupé pendant la déconnexion : la session reste ouverte sur ce
  // téléphone ; on le dit plutôt que de laisser croire qu'elle est fermée
  await seDeconnecter();
  const { data: { session } } = await supabase.auth.getSession();
  if (session) throw new Error('Déconnexion impossible pour le moment : vérifiez votre connexion et réessayez.');
  location.replace(`${RACINE}chauffeur/connexion/`);
}

// ---------------------------------------------------------------------------
// En ligne / hors ligne
// ---------------------------------------------------------------------------
// Position rapide pour passer en ligne : la dernière connue du téléphone
// (jusqu'à 5 minutes) ou un premier repérage, en 5 secondes au plus. Le GPS
// précis prend le relais ensuite. Renvoie null sans position (la mise en
// ligne se fait quand même), { refusee: true } si la localisation est refusée.
function positionRapide() {
  return new Promise((resoudre) => {
    if (!navigator.geolocation) { resoudre(null); return; }
    navigator.geolocation.getCurrentPosition(
      (p) => resoudre({ lat: p.coords.latitude, lng: p.coords.longitude,
        precision: Number.isFinite(p.coords.accuracy) ? Math.round(p.coords.accuracy * 10) / 10 : null }),
      (erreur) => resoudre(erreur && erreur.code === 1 ? { refusee: true } : null),
      { enableHighAccuracy: false, timeout: 5000, maximumAge: 300000 }
    );
  });
}

function erreurGps() {
  // Les erreurs de position sont affichées par majEtatGps (état du GPS) :
  // le service continue, les demandes arrivent quand même
}

// État du GPS sous le bouton : précis, approximatif, recherche, refusé
const TEXTES_GPS = {
  precis: (m) => `GPS précis${m ? ` (à ${nombre(m, 0)} m près)` : ''} : le client vous voit arriver.`,
  approximatif: (m) => `Position approximative${m ? ` (à ${m >= 1000 ? `${nombre(m / 1000, 1)} km` : `${nombre(m, 0)} m`} près)` : ''} : `
    + 'activez la localisation précise du téléphone (Paramètres, Localisation, « Précision de la localisation »).',
  recherche: () => 'Recherche du GPS… Vous recevez déjà les demandes.',
  refuse: () => 'Localisation refusée : vous recevez quand même les demandes, mais le client ne vous voit pas venir. '
    + 'Autorisez la localisation pour ce site (cadenas à gauche de l\'adresse, puis Autorisations).',
  indisponible: () => 'Ce téléphone ne donne pas sa position : vous recevez quand même les demandes.'
};

function majEtatGps(info) {
  if (info.enLigne === false && etat.enLigne) {
    // La base l'a passé hors ligne (inactivité, administration) : la page suit
    etat.enLigne = false;
    etat.gps.arreter();
    majBascule();
    afficherMessage('Vous êtes hors ligne : touchez « Passer en ligne » pour recevoir les demandes.', 'erreur');
  }
  if (info.gps) etat.gpsEtat = { gps: info.gps, precision: info.precision };
  const zone = $('etat-gps');
  if (!etat.enLigne || !etat.gpsEtat) { zone.hidden = true; return; }
  zone.dataset.etat = etat.gpsEtat.gps;
  zone.textContent = TEXTES_GPS[etat.gpsEtat.gps](etat.gpsEtat.precision);
  zone.hidden = false;
}

$('bascule-en-ligne').addEventListener('click', async () => {
  debloquerSon();
  const bouton = $('bascule-en-ligne');
  $('erreur-en-ligne').hidden = true;
  bouton.disabled = true;
  try {
    if (!etat.enLigne) {
      bouton.textContent = 'Mise en ligne…';
      // Alertes sur le téléphone : demandées dans ce geste (le navigateur
      // l'exige), sans attendre pour la suite
      activerAlertes().then(majAlertes);
      const p = await positionRapide();
      const point = p && !p.refusee ? p : null;
      const { error } = await supabase.rpc('mettre_en_ligne', {
        p_en_ligne: true, p_lat: point ? point.lat : null, p_lng: point ? point.lng : null, p_precision: point ? point.precision : null
      });
      if (error) throw error;
      etat.enLigne = true;
      etat.gpsEtat = { gps: p && p.refusee ? 'refuse' : point ? (point.precision > 100 ? 'approximatif' : 'precis') : 'recherche',
        precision: point ? point.precision : null };
      etat.gps.demarrer();
      if (point) majMaPosition(point);
      verifierDemandes();
    } else {
      const { error } = await supabase.rpc('mettre_en_ligne', { p_en_ligne: false });
      if (error) throw error;
      etat.enLigne = false;
      etat.gps.arreter();
    }
  } catch (erreur) {
    $('erreur-en-ligne').textContent = messageErreur(erreur);
    $('erreur-en-ligne').hidden = false;
  } finally {
    bouton.disabled = false;
    majBascule();
  }
});

function majBascule() {
  const bouton = $('bascule-en-ligne');
  bouton.dataset.enLigne = String(etat.enLigne);
  bouton.textContent = etat.enLigne ? 'Passer hors ligne' : 'Passer en ligne';
  $('pastille-etat').dataset.enLigne = String(etat.enLigne);
  $('pastille-etat').textContent = etat.enLigne ? 'En ligne' : 'Hors ligne';
  $('aide-en-ligne').textContent = etat.enLigne
    ? 'Vous recevez les demandes : sonnerie et vibration ici, alerte sur le téléphone si l\'application est fermée.'
    : 'Touchez « Passer en ligne » : les demandes arrivent ici avec une sonnerie et une vibration.';
  majEtatGps({});
  majInvitationSon();
}

// ---------------------------------------------------------------------------
// Son, vibration et alertes sur le téléphone
// ---------------------------------------------------------------------------
// Le son se débloque au premier toucher n'importe où sur la page
// (commun/sons.js) ; tant qu'il ne l'est pas, une invitation reste visible
// pour le chauffeur en ligne.
function debloquerSon() {
  debloquerSonCommun();
  majInvitationSon();
}
$('activer-son').addEventListener('click', debloquerSon);

function majInvitationSon() {
  $('activer-son').hidden = !etat.enLigne || sonPret();
}

// Alertes sur le téléphone (application fermée) : état et marche à suivre
function majAlertes(etatPush) {
  const zone = $('alertes-telephone');
  const textes = {
    a_demander: 'Recevez les demandes même application fermée (pendant la navigation) : touchez « Activer les alertes ».',
    refusees: 'Alertes bloquées pour ce site : autorisez les notifications (cadenas à gauche de l\'adresse, puis Notifications) pour recevoir les demandes application fermée.',
    iphone: 'Sur iPhone, ajoutez l\'application à l\'écran d\'accueil (bouton Partager, puis « Sur l\'écran d\'accueil ») et ouvrez-la depuis son icône : les demandes arriveront même application fermée.',
    indisponibles: 'Ce navigateur ne reçoit pas d\'alertes application fermée : gardez l\'application ouverte, écran allumé.'
  };
  zone.hidden = etatPush === 'actives' || !textes[etatPush];
  if (zone.hidden) return;
  $('alertes-texte').textContent = textes[etatPush];
  $('activer-alertes').hidden = etatPush !== 'a_demander';
}
$('activer-alertes').addEventListener('click', async () => {
  debloquerSon();
  $('activer-alertes').disabled = true;
  const resultat = await activerAlertes();
  $('activer-alertes').disabled = false;
  majAlertes(resultat);
  if (resultat === 'actives') afficherMessage('Alertes activées : les demandes arriveront aussi application fermée.', 'succes');
});

// ---------------------------------------------------------------------------
// Demande entrante
// ---------------------------------------------------------------------------
async function verifierDemandes() {
  if (!etat.enLigne || etat.demande) return;
  const { data } = await supabase.from('propositions').select('id, expire_le')
    .eq('statut', 'envoyee').gt('expire_le', new Date().toISOString())
    .order('envoyee_le', { ascending: false }).limit(1);
  if (data && data.length) afficherDemande(data[0]);
}

async function afficherDemande(proposition) {
  if (etat.demande) return;
  etat.demande = { id: proposition.id };
  const { data, error } = await supabase.rpc('demande_recue', { p_proposition: proposition.id });
  if (error || !data || data.statut !== 'envoyee') { etat.demande = null; return; }

  // Temps restant : celui de la base, borné par le délai de réponse (l'horloge
  // du téléphone peut avancer ou retarder un peu)
  const restant = Math.min(Math.max(new Date(data.expire_le).getTime() - Date.now(), 0), etat.delaiReponseMs);
  if (restant < 2000) { etat.demande = null; return; }
  etat.demande.duree = restant;
  etat.demande.echeance = Date.now() + restant;

  $('demande-prix').textContent = euros(data.prix_total);
  $('demande-approche').textContent = data.distance_approche_km !== null
    ? `Client à ${nombre(data.distance_approche_km, 1)} km de vous` : '';
  $('demande-trajet').replaceChildren(
    el('li', { texte: data.depart_adresse + (data.depart_precision ? ` (${data.depart_precision})` : '') }),
    ...(data.arrets || []).map((a) => el('li', { texte: a.adresse })),
    el('li', { texte: data.arrivee_adresse })
  );
  const infos = [
    data.type === 'immediate' ? 'Maintenant' : `Le ${dateHeure(data.prise_en_charge_le, { dateStyle: 'medium', timeStyle: 'short' })}`,
    `${nombre(data.distance_km, 1)} km, environ ${data.duree_min} min`,
    MODES[data.mode_paiement] || data.mode_paiement
  ];
  if (data.option_chauffeuse) infos.push('Chauffeuse demandée');
  if (data.numero_vol) infos.push(`Vol ${data.numero_vol}`);
  $('demande-infos').replaceChildren(...infos.map((texte) => el('span', { texte })));

  // Panneau ouvert par-dessus la page (notifications) : fermé, la demande
  // passe devant tout
  document.querySelectorAll('dialog[open]').forEach((fenetre) => fenetre.close());
  $('demande').hidden = false;
  $('accepter').disabled = false;
  $('refuser').disabled = false;
  $('accepter').focus();
  // Sonnerie forte et vibration, répétées tant que la demande attend (l'alerte
  // sur le téléphone part aussi de la base quand l'application est cachée)
  jouer('demande');
  etat.demande.son = setInterval(() => jouer('demande'), 2000);
  etat.demande.minuteur = setInterval(majDecompte, 200);
  majDecompte();
}

function majDecompte() {
  if (!etat.demande) return;
  const reste = etat.demande.echeance - Date.now();
  $('decompte-barre').style.transform = `scaleX(${Math.max(0, reste / etat.demande.duree)})`;
  $('demande-titre').textContent = `Nouvelle demande · ${Math.max(0, Math.ceil(reste / 1000))} s`;
  if (reste <= 0) expirer();
}

function fermerDemande() {
  if (!etat.demande) return;
  clearInterval(etat.demande.son);
  clearInterval(etat.demande.minuteur);
  arreterVibration();
  $('demande').hidden = true;
  etat.demande = null;
}

async function expirer() {
  fermerDemande();
  afficherMessage('Délai dépassé : la demande passe au chauffeur suivant.');
  // La requête ne part que si l'on attend sa réponse (bibliothèque Supabase) :
  // sans « await », la relance ne serait jamais envoyée
  await supabase.rpc('relancer_dispatch');
}

$('accepter').addEventListener('click', async () => {
  if (!etat.demande) return;
  $('accepter').disabled = true;
  $('refuser').disabled = true;
  const id = etat.demande.id;
  const { data, error } = await supabase.rpc('accepter_proposition', { p_proposition: id });
  fermerDemande();
  if (error) { afficherMessage(messageErreur(error), 'erreur'); return; }
  location.href = `course/?id=${data.id}`;
});

$('refuser').addEventListener('click', async () => {
  if (!etat.demande) return;
  $('accepter').disabled = true;
  $('refuser').disabled = true;
  const id = etat.demande.id;
  fermerDemande();
  const { error } = await supabase.rpc('refuser_proposition', { p_proposition: id });
  if (error) afficherMessage(messageErreur(error), 'erreur');
  chargerFiche();
});

// ---------------------------------------------------------------------------
// Chiffres du jour, note, acceptation
// ---------------------------------------------------------------------------
async function chargerFiche() {
  const { data } = await supabase.from('chauffeurs').select('statut, note_moyenne, nb_notes, courses_proposees, courses_acceptees, '
    + 'filtre_destination_actif, filtre_destination_lat, filtre_destination_lng').eq('id', etat.profil.id).maybeSingle();
  if (data) { etat.fiche = data; afficherFiche(); }
}

function afficherFiche() {
  const f = etat.fiche;
  $('note').textContent = f.note_moyenne !== null ? `${nombre(f.note_moyenne, 2)} / 5` : '—';
  $('acceptation').textContent = f.courses_proposees > 0
    ? `${Math.round((f.courses_acceptees / f.courses_proposees) * 100)} %` : '—';
}

async function chargerJour() {
  const jour = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris' }).format(new Date());   // AAAA-MM-JJ
  const { data } = await supabase.rpc('revenus_chauffeur', { p_debut: jour, p_fin: jour });
  const ligne = (data || [])[0];
  $('courses-jour').textContent = ligne ? ligne.courses : 0;
  $('ca-jour').textContent = euros(ligne ? Number(ligne.chiffre_affaires) + Number(ligne.attente) : 0);
  // Dans l'angle : ce que la journée a rapporté, pourboires compris
  const pourboires = ligne ? Number(ligne.pourboires) : 0;
  const gains = ligne ? Number(ligne.chiffre_affaires) + Number(ligne.attente) + pourboires : 0;
  $('gains-jour').textContent = euros(gains);
  $('gains-detail').textContent = `${ligne ? ligne.courses : 0} course${ligne && ligne.courses > 1 ? 's' : ''} terminée${ligne && ligne.courses > 1 ? 's' : ''} aujourd'hui`
    + (pourboires > 0 ? `, dont ${euros(pourboires)} de pourboires` : '');
  $('bandeau-gains').hidden = false;
  chargerFiche();
}

// ---------------------------------------------------------------------------
// Mes courses (attribuées) et réservations disponibles
// ---------------------------------------------------------------------------
function carteCourse(c, action) {
  const moment = c.statut === 'planifiee'
    ? dateHeure(c.prise_en_charge_le, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : ETATS[c.statut];
  return el('li', { classe: 'course-carte' },
    el('div', { classe: 'entete-course' }, el('span', { classe: 'moment', texte: moment }), el('span', { classe: 'montant', texte: euros(c.prix_total) })),
    el('p', { classe: 'adresses', texte: `${c.depart_adresse} → ${c.arrivee_adresse}` }),
    action);
}

async function chargerMesCourses() {
  const { data } = await supabase.from('courses')
    .select('id, numero, statut, prise_en_charge_le, depart_adresse, arrivee_adresse, prix_total')
    .eq('chauffeur_id', etat.profil.id).in('statut', ['planifiee', 'acceptee', 'arrivee', 'en_cours'])
    .order('prise_en_charge_le');
  const courses = data || [];
  $('bloc-mes-courses').hidden = !courses.length;
  $('mes-courses').replaceChildren(...courses.map((c) =>
    carteCourse(c, el('a', { classe: 'bouton bouton-principal', href: `course/?id=${c.id}`, texte: 'Ouvrir la course' }))));
  // Course en cours : rappelée en haut de l'accueil, un toucher pour la reprendre
  etat.courseActive = courses.find((c) => ['acceptee', 'arrivee', 'en_cours'].includes(c.statut)) || null;
  const bandeau = $('course-active');
  bandeau.hidden = !etat.courseActive;
  if (etat.courseActive) {
    $('course-active-etat').textContent = `${ETATS[etat.courseActive.statut]} · ${etat.courseActive.numero}`;
    $('course-active-adresses').textContent = `${etat.courseActive.depart_adresse} → ${etat.courseActive.arrivee_adresse}`;
    $('course-active-lien').href = `course/?id=${etat.courseActive.id}`;
  }
}

async function chargerReservations() {
  const { data, error } = await supabase.rpc('reservations_disponibles');
  if (error) return;
  const liste = data || [];
  $('aucune-reservation').hidden = liste.length > 0;
  $('reservations').replaceChildren(...liste.map((r) => {
    const bouton = el('button', { type: 'button', classe: 'bouton bouton-secondaire', texte: 'Prendre cette course' });
    bouton.addEventListener('click', async () => {
      bouton.disabled = true;
      const { error: erreur } = await supabase.rpc('prendre_course_planifiee', { p_course: r.course_id });
      if (erreur) { afficherMessage(messageErreur(erreur), 'erreur'); bouton.disabled = false; return; }
      afficherMessage('Réservation prise : elle apparaît dans « Mes courses ».', 'succes');
      chargerReservations();
      chargerMesCourses();
    });
    return carteCourse({ ...r, statut: 'planifiee' }, bouton);
  }));
}

// ---------------------------------------------------------------------------
// Filtre de destination
// ---------------------------------------------------------------------------
async function preparerFiltre() {
  const f = etat.fiche;
  $('filtre-actif').checked = !!f.filtre_destination_actif;
  if (f.filtre_destination_lat !== null && f.filtre_destination_lng !== null) {
    etat.filtre = { lat: Number(f.filtre_destination_lat), lng: Number(f.filtre_destination_lng) };
    etat.filtre.adresse = await adresseDepuisPosition(etat.filtre.lat, etat.filtre.lng);
  }
  const champ = new ChampAdresse({
    champ: $('filtre-adresse'), zones: [],
    onChoix: (valeur) => { if (valeur) { etat.filtre = valeur; enregistrerFiltre(); } }
  });
  if (etat.filtre) champ.definir(etat.filtre);
  $('filtre-actif').addEventListener('change', () => {
    if ($('filtre-actif').checked && !etat.filtre) {
      $('filtre-actif').checked = false;
      afficherMessage('Choisissez d\'abord l\'adresse vers laquelle vous voulez aller.', 'erreur');
      $('filtre-adresse').focus();
      return;
    }
    enregistrerFiltre();
  });
}

async function enregistrerFiltre() {
  const { error } = await supabase.from('chauffeurs').update({
    filtre_destination_actif: $('filtre-actif').checked,
    filtre_destination_lat: etat.filtre ? Math.round(etat.filtre.lat * 1e6) / 1e6 : null,
    filtre_destination_lng: etat.filtre ? Math.round(etat.filtre.lng * 1e6) / 1e6 : null
  }).eq('id', etat.profil.id);
  if (error) { afficherMessage(messageErreur(error), 'erreur'); return; }
  afficherMessage($('filtre-actif').checked ? 'Filtre de destination activé.' : 'Filtre de destination désactivé.', 'succes');
}

// ---------------------------------------------------------------------------
// Carte
// ---------------------------------------------------------------------------
function initialiserCarte(position) {
  if (!window.L) { $('carte').hidden = true; return; }
  const depart = position && position.latitude !== null ? [position.latitude, position.longitude] : [48.8566, 2.3522];
  etat.carte = window.L.map('carte', { zoomControl: false }).setView(depart, 14);
  window.L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
  }).addTo(etat.carte);
  // Le chauffeur se voit en voiture, tournée dans le sens de la route
  etat.repere = new RepereMobile(window.L, etat.carte, iconeVoiture(window.L, { moi: true }));
  if (position && position.latitude !== null) majMaPosition({ lat: position.latitude, lng: position.longitude });
}

function majMaPosition(p) {
  if (!etat.carte || !etat.repere) return;
  etat.repere.placer(p.lat, p.lng, Number.isFinite(p.cap) ? p.cap : null, p.precision);
  etat.carte.panTo([p.lat, p.lng], { animate: !document.hidden });
}

// ---------------------------------------------------------------------------
// Temps réel : nouvelles demandes et courses attribuées
// ---------------------------------------------------------------------------
function abonner() {
  const moi = etat.profil.id;
  supabase.channel(`chauffeur-${moi}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'propositions', filter: `chauffeur_id=eq.${moi}` },
      (charge) => { if (etat.enLigne) afficherDemande(charge.new); })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'courses', filter: `chauffeur_id=eq.${moi}` },
      (charge) => {
        chargerMesCourses();
        const c = charge.new || {};
        // Course attribuée à la main par l'administration : prévenir une fois
        if (c.attribution === 'manuelle' && ['acceptee', 'planifiee'].includes(c.statut) && !etat.attributionsVues.has(c.id)) {
          etat.attributionsVues.add(c.id);
          jouer('statut');
          afficherMessage('L\'administration vous a attribué une course : ouvrez-la dans « Mes courses ».', 'succes');
        }
      })
    .subscribe();
}
