// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Espace client : suivi d'une course
// -----------------------------------------------------------------------------
// - La course et la position du chauffeur arrivent en temps réel (Supabase
//   Realtime). Une relecture toutes les 15 secondes prend le relais si la
//   connexion temps réel se coupe (tunnel, changement de réseau).
// - Les règles d'accès de la base ne laissent voir la position du chauffeur
//   qu'entre l'acceptation et la fin de la course.
// - L'annulation annonce les frais avant de confirmer, selon les mêmes règles
//   que la base (qui reste seule juge du montant).
// - « Messages » : conversation avec le chauffeur pendant la course et 24 heures
//   après (commun/discussion.js), réponses rapides comprises.
// - Course terminée ou annulée : « Signaler un problème sur cette course »
//   ouvre une nouvelle demande au support dans l'espace client (?signaler=…).
// - Course terminée : note du chauffeur, puis pourboire (une fois : 2, 5 ou
//   10 €, ou un autre montant de 0,50 € à 100 €). Il se règle comme la
//   course : espèces remises au chauffeur ou carte sur son terminal dans les
//   30 minutes qui suivent la fin, facture mensuelle dans les 24 heures (même
//   règle que la base, seule juge : ajouter_pourboire). Une fois laissé : la
//   consigne (« à remettre en espèces à Nadia »), et son reçu sous la facture
//   (hors TVA, en plus de la facture, réglé ou non : paiement « pourboire »).
//   Portefeuille : prélevé aussitôt (dans le disponible) ; virement : ajouté
//   à la somme à virer ; les deux dans les 24 heures.
// - Règlement, sous le prix : portefeuille (« Payé avec votre portefeuille »,
//   ou le reste dû et « Recharger ») ; virement (somme à virer, titulaire,
//   IBAN, BIC et référence à indiquer, copiables ; « Virement reçu le … »).
// - Carte (20 novembre 2026) : la voiture du chauffeur avance en direct,
//   tournée dans le sens de la route ; le client est un personnage, à sa
//   position réelle pendant l'approche (partagée avec son seul chauffeur
//   jusqu'à la prise en charge, « Ne plus partager » à tout moment), sinon
//   au point de départ ; drapeau à l'arrivée.
// - Sons : chauffeur trouvé, en route, arrivé, course terminée, nouveau
//   message ; alertes sur le téléphone même application fermée
//   (commun/push.js) ; retour sur la page : tout est relu sans rechargement.
// =============================================================================
import { supabase, profilConnecte, messageErreur, surveillerSession } from '../../commun/supabase.js';
import { RACINE } from '../../commun/config.js';
import { t, appliquerTraductions, langueActive, adopterLangueProfil, lienAvecLangue } from '../../commun/i18n.js';
import { euros, nombre, el, afficherMessage, dateHeure, distanceKm } from '../../commun/outils.js';
import { creerDiscussion } from '../../commun/discussion.js';
import { installerSons, jouer } from '../../commun/sons.js';
import { RepereMobile, iconeVoiture, iconePersonne, iconeDestination, iconeArret } from '../../commun/reperes.js';
import { activerAlertes, rafraichirAlertes, etatAlertes } from '../../commun/push.js';
import '../../commun/pwa.js';

const $ = (id) => document.getElementById(id);
const idCourse = new URLSearchParams(location.search).get('id');
const STATUTS_ACTIFS = ['acceptee', 'arrivee', 'en_cours'];
// Pourboire : montants proposés, bornes et délais (mêmes règles que la base)
const MONTANTS_POURBOIRE = [2, 5, 10];
const POURBOIRE_MIN = 0.5;
const POURBOIRE_MAX = 100;
const DELAI_SUR_PLACE_MS = 30 * 60000;          // espèces, carte au terminal
const DELAI_FACTURE_MS = 24 * 3600000;          // facture mensuelle, portefeuille, virement
const etat = {
  course: null, arrets: [], position: null, tarif: null, factures: [], noteDonnee: null,
  paiements: [], societe: null,
  parametres: { coefficient_detour: 1.3, vitesse_moyenne_kmh: 27.3, annulation_gratuite_planifiee_min: 120 },
  carte: null, reperes: {}, canalCourse: null, canalPosition: null, minuteur: null, noteChoisie: 0,
  discussion: null,
  // Paiement « pourboire » de la course (null : aucun), montant choisi
  // (nombre, « autre » ou null), minuteur de fin du délai
  pourboire: null, choixPourboire: null, minuteurPourboire: null,
  maPosition: null             // position du client (pendant l'approche)
};
// Partage de la position du client avec son chauffeur pendant l'approche
const partage = { surveillance: null, battement: null, dernierEnvoi: null, actif: false, arrete: false, refuse: false };

appliquerTraductions();
demarrer().catch((erreur) => afficherMessage(messageErreur(erreur, langueActive()), 'erreur'));

async function demarrer() {
  const { data: { session } } = await supabase.auth.getSession();
  const profil = session ? await profilConnecte() : null;
  if (!profil) {
    const suite = location.pathname.slice(RACINE.length) + location.search;
    location.replace(lienAvecLangue(`${RACINE}connexion/?suite=${encodeURIComponent(suite)}`));
    return;
  }
  adopterLangueProfil(profil.langue);
  surveillerSession(profil.id);
  installerSons();
  if (!/^[0-9a-f-]{36}$/i.test(idCourse || '')) { $('introuvable').hidden = false; return; }

  const { data: parametres } = await supabase.from('parametres')
    .select('coefficient_detour, vitesse_moyenne_kmh, annulation_gratuite_planifiee_min').maybeSingle();
  if (parametres) etat.parametres = parametres;

  await chargerCourse();
  if (!etat.course) { $('introuvable').hidden = false; return; }
  const [arrets, tarif] = await Promise.all([
    supabase.from('course_arrets').select('ordre, adresse, latitude, longitude').eq('course_id', idCourse).order('ordre'),
    etat.course.tarif_id ? supabase.from('tarifs').select('frais_annulation').eq('id', etat.course.tarif_id).maybeSingle() : { data: null }
  ]);
  etat.arrets = arrets.data || [];
  etat.tarif = tarif.data;
  await chargerAnnexes();

  $('suivi').hidden = false;
  etat.discussion = creerDiscussion({ role: 'client', moi: profil.id, place: $('actions'), avant: $('partager'),
                                      interlocuteur: (c) => c.chauffeur_prenom || '' });
  initialiserCarte();
  preparerNote();
  preparerPourboire();
  preparerAnnulation();
  afficher();
  await suivrePosition();
  // Course déjà finie : rien à suivre en temps réel
  if (!['terminee', 'annulee'].includes(etat.course.statut)) {
    abonner();
    majPartage();
    majAlertes(etatAlertes());
    rafraichirAlertes();
  }
  // Retour sur la page (téléphone réveillé, autre application) : la course et
  // la position du chauffeur sont relues aussitôt, sans recharger la page
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible' || !etat.course || ['terminee', 'annulee'].includes(etat.course.statut)) return;
    const avant = etat.course;
    try { await chargerCourse(); } catch { return; }
    if (etat.course) { await miseAJour(etat.course, avant); await suivrePosition(); }
  });
}

async function chargerCourse() {
  const { data, error } = await supabase.from('courses').select('*').eq('id', idCourse).maybeSingle();
  if (error) throw error;
  etat.course = data;
}

// Factures, note déjà donnée et pourboire (fin de course ou frais d'annulation)
async function chargerAnnexes() {
  if (!['terminee', 'annulee'].includes(etat.course.statut)) return;
  const [factures, note] = await Promise.all([
    supabase.from('factures').select('numero, nature, montant_ht, taux_tva, montant_tva, montant_ttc').eq('course_id', idCourse).order('numero'),
    supabase.from('evaluations').select('note').eq('course_id', idCourse).eq('sens', 'client_vers_chauffeur').maybeSingle(),
    chargerPaiements()
  ]);
  etat.factures = factures.data || [];
  etat.noteDonnee = note.data ? note.data.note : null;
}

// Paiements de la course (course, pourboire, frais d'annulation) : mode,
// montant, réglé ou non ; coordonnées bancaires de l'entreprise si la course
// se règle par virement
async function chargerPaiements() {
  const { data } = await supabase.from('paiements').select('nature, mode, montant, statut, encaisse_le')
    .eq('course_id', idCourse).order('cree_le');
  etat.paiements = data || [];
  etat.pourboire = etat.paiements.find((p) => p.nature === 'pourboire') || null;
  if (etat.course && etat.course.mode_paiement === 'virement' && !etat.societe) {
    const { data: societe } = await supabase.from('societe').select('raison_sociale, iban, bic').maybeSingle();
    etat.societe = societe || null;
  }
}

// ---------------------------------------------------------------------------
// Temps réel et relecture de secours
// ---------------------------------------------------------------------------
function abonner() {
  etat.canalCourse = supabase.channel(`course-${idCourse}`)
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'courses', filter: `id=eq.${idCourse}` },
      (charge) => miseAJour({ ...etat.course, ...charge.new }))
    .subscribe();
  etat.minuteur = setInterval(async () => {
    const avant = etat.course;
    try { await chargerCourse(); } catch { return; }
    if (etat.course) miseAJour(etat.course, avant);
  }, 15000);
}

async function miseAJour(course, avant = etat.course) {
  const chauffeurChange = course.chauffeur_id !== avant?.chauffeur_id;
  const statutChange = course.statut !== avant?.statut;
  etat.course = course;
  // Son à chaque étape (chauffeur trouvé, arrivé, course terminée…)
  if (avant && (statutChange || (chauffeurChange && course.chauffeur_id))) {
    jouer(course.statut === 'annulee' ? 'alerte' : 'statut');
  }
  if (statutChange) await chargerAnnexes();
  if (chauffeurChange || (statutChange && STATUTS_ACTIFS.includes(course.statut))) await suivrePosition();
  afficher();
  majPartage();
  // Course finie : plus besoin de suivre
  if (['terminee', 'annulee'].includes(course.statut)) arreterSuivi();
}

function arreterSuivi() {
  clearInterval(etat.minuteur);
  if (etat.canalCourse) supabase.removeChannel(etat.canalCourse);
  if (etat.canalPosition) supabase.removeChannel(etat.canalPosition);
  etat.canalCourse = null;
  etat.canalPosition = null;
}

async function suivrePosition() {
  if (etat.canalPosition) { supabase.removeChannel(etat.canalPosition); etat.canalPosition = null; }
  etat.position = null;
  const chauffeur = etat.course.chauffeur_id;
  if (!chauffeur || !STATUTS_ACTIFS.includes(etat.course.statut)) { majCarte(); return; }
  const { data } = await supabase.from('positions').select('latitude, longitude, cap, maj_le').eq('chauffeur_id', chauffeur).maybeSingle();
  etat.position = data && data.latitude !== null ? data : null;
  etat.canalPosition = supabase.channel(`position-${chauffeur}`)
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'positions', filter: `chauffeur_id=eq.${chauffeur}` },
      (charge) => {
        if (charge.new.latitude === null) return;
        etat.position = charge.new;
        majCarte();
        afficherEtat();
      })
    .subscribe();
  // La position vient d'arriver : carte et heure d'arrivée estimée à jour
  majCarte();
  afficherEtat();
}

// ---------------------------------------------------------------------------
// Affichage
// ---------------------------------------------------------------------------
function cleStatut(c) {
  return c.statut === 'planifiee' && c.chauffeur_id ? 'planifiee_attribuee' : c.statut;
}

// Minutes de route estimées entre deux points (mêmes réglages que le prix)
function minutesDeRoute(lat1, lng1, lat2, lng2) {
  const km = distanceKm(lat1, lng1, lat2, lng2) * Number(etat.parametres.coefficient_detour);
  return Math.max(1, Math.round((km / Number(etat.parametres.vitesse_moyenne_kmh)) * 60));
}

function afficher() {
  afficherEtat();
  afficherChauffeur();
  afficherRecapitulatif();
  afficherNote();
  afficherPourboire();
  majCarte();
}

function afficherEtat() {
  const c = etat.course;
  const cle = cleStatut(c);
  document.querySelector('.etat-course').dataset.statut = c.statut;
  $('etat-titre').textContent = t(`suivi.statut.${cle}`);
  let texte;
  const p = etat.position;
  if (cle === 'planifiee') texte = t('suivi.texte.planifiee', { date: dateHeure(c.prise_en_charge_le) });
  else if (cle === 'planifiee_attribuee') texte = t('suivi.texte.planifiee_attribuee', { date: dateHeure(c.prise_en_charge_le), prenom: c.chauffeur_prenom || '' });
  else if (cle === 'acceptee') texte = p
    ? t('suivi.texte.acceptee', { min: minutesDeRoute(p.latitude, p.longitude, c.depart_lat, c.depart_lng) })
    : t('suivi.texte.acceptee_sans_position');
  else if (cle === 'en_cours') texte = p
    ? t('suivi.texte.en_cours', { heure: dateHeure(Date.now() + minutesDeRoute(p.latitude, p.longitude, c.arrivee_lat, c.arrivee_lng) * 60000, { timeStyle: 'short' }) })
    : t('suivi.texte.en_cours_sans_position');
  else texte = t(`suivi.texte.${cle}`);
  $('etat-texte').textContent = texte;
}

function afficherChauffeur() {
  const c = etat.course;
  const visible = !!c.chauffeur_id && ['planifiee', 'acceptee', 'arrivee', 'en_cours', 'terminee'].includes(c.statut);
  $('bloc-chauffeur').hidden = !visible;
  if (visible) {
    $('chauffeur-prenom').textContent = c.chauffeur_prenom || '';
    $('chauffeur-vehicule').textContent = [c.vehicule_libelle, c.vehicule_couleur].filter(Boolean).join(', ');
    $('immatriculation').textContent = c.vehicule_immatriculation || '';
  }
  const enRoute = STATUTS_ACTIFS.includes(c.statut) || cleStatut(c) === 'planifiee_attribuee';
  $('appeler').hidden = !(enRoute && c.chauffeur_telephone);
  if (!$('appeler').hidden) {
    $('appeler').href = `tel:${c.chauffeur_telephone}`;
    $('appeler').textContent = t('suivi.appeler', { prenom: c.chauffeur_prenom || '' });
  }
  $('partager').hidden = !STATUTS_ACTIFS.includes(c.statut);
  if (etat.discussion) etat.discussion.majCourse(c);
}

function afficherRecapitulatif() {
  const c = etat.course;
  $('recap-trajet').replaceChildren(
    el('li', { texte: c.depart_adresse + (c.depart_precision ? ` (${c.depart_precision})` : '') }),
    ...etat.arrets.map((a) => el('li', { texte: a.adresse })),
    el('li', { texte: c.arrivee_adresse })
  );
  $('recap-prix').textContent = euros(c.prix_total);
  $('recap-paiement').textContent = t(`suivi.mode.${c.mode_paiement}`);
  $('recap-attente').hidden = !(Number(c.frais_attente) > 0);
  $('recap-attente').textContent = t('suivi.attente', { min: c.attente_min, montant: euros(c.frais_attente) });
  $('recap-frais').hidden = !(Number(c.frais_annulation) > 0);
  $('recap-frais').textContent = t('suivi.frais', { montant: euros(c.frais_annulation) });
  afficherReglement();
  $('recap-factures').replaceChildren(...etat.factures.map((f) => el('p', { classe: 'facture' },
    el('strong', { texte: t('suivi.facture', { numero: f.numero }) }),
    el('span', { texte: t('suivi.facture_detail', {
      ht: euros(f.montant_ht), taux: nombre(f.taux_tva, 2), tva: euros(f.montant_tva), ttc: euros(f.montant_ttc) }) }))));

  $('annuler').hidden = !['planifiee', 'recherche', 'a_attribuer', 'acceptee', 'arrivee'].includes(c.statut);
  const fini = ['terminee', 'annulee'].includes(c.statut);
  $('recommander').hidden = !fini;
  if (fini) {
    const lien = new URLSearchParams({
      d: c.depart_adresse, dlat: c.depart_lat, dlng: c.depart_lng,
      a: c.arrivee_adresse, alat: c.arrivee_lat, alng: c.arrivee_lng,
      ch: c.option_chauffeuse ? '1' : '0'
    });
    $('recommander').href = lienAvecLangue(`${RACINE}client/commande/?${lien}`);
  }
  // Un problème après la course : « Mes demandes au support », course déjà choisie
  $('signaler').hidden = !fini;
  if (fini) $('signaler').href = lienAvecLangue(`${RACINE}client/?signaler=${encodeURIComponent(c.id)}`);
}

// ---------------------------------------------------------------------------
// Carte
// ---------------------------------------------------------------------------
function initialiserCarte() {
  if (!window.L) { $('carte').hidden = true; return; }       // carte indisponible : le suivi reste lisible
  const L = window.L;
  const c = etat.course;
  etat.carte = L.map('carte', { zoomControl: false, scrollWheelZoom: false });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
  }).addTo(etat.carte);
  // Le client : un personnage (sa position pendant l'approche, sinon le départ)
  etat.reperes.moi = new RepereMobile(L, etat.carte, iconePersonne(L), { tourner: false });
  etat.reperes.arrivee = L.marker([c.arrivee_lat, c.arrivee_lng], { icon: iconeDestination(L), keyboard: false }).addTo(etat.carte);
  etat.arrets.forEach((a) => L.marker([a.latitude, a.longitude], { icon: iconeArret(L), keyboard: false }).addTo(etat.carte));
  majMoi();
  cadrer();
}

// La voiture du chauffeur, en direct, tournée dans le sens de la route
function majCarte() {
  if (!etat.carte) return;
  const L = window.L;
  const p = etat.position;
  if (p && STATUTS_ACTIFS.includes(etat.course.statut)) {
    if (!etat.reperes.voiture) etat.reperes.voiture = new RepereMobile(L, etat.carte, iconeVoiture(L));
    const cap = p.cap === null || p.cap === undefined ? null : Number(p.cap);
    etat.reperes.voiture.placer(p.latitude, p.longitude, cap);
  } else if (etat.reperes.voiture) {
    etat.reperes.voiture.retirer();
    etat.reperes.voiture = null;
  }
  majMoi();
  cadrer();
}

// Le personnage du client : sa position réelle pendant l'approche (si elle
// est partagée), sinon le point de départ ; client à bord, il est dans la
// voiture : le départ devient une simple pastille
function majMoi() {
  if (!etat.carte) return;
  const L = window.L;
  const c = etat.course;
  if (['en_cours', 'terminee'].includes(c.statut)) {
    etat.reperes.moi.retirer();
    if (!etat.reperes.depart) etat.reperes.depart = L.marker([c.depart_lat, c.depart_lng], { icon: iconeArret(L), keyboard: false }).addTo(etat.carte);
    return;
  }
  if (etat.reperes.depart) { etat.reperes.depart.remove(); etat.reperes.depart = null; }
  const ici = etat.maPosition;
  etat.reperes.moi.changerIcone(iconePersonne(L, { direct: !!ici }));
  if (ici) etat.reperes.moi.placer(ici.lat, ici.lng, null, ici.precision);
  else etat.reperes.moi.placer(c.depart_lat, c.depart_lng);
}

// ---------------------------------------------------------------------------
// Position du client pendant l'approche (chauffeur en route ou arrivé)
// ---------------------------------------------------------------------------
function majPartage() {
  const approche = ['acceptee', 'arrivee'].includes(etat.course.statut);
  if (approche && !partage.actif && !partage.arrete && !partage.refuse) demarrerPartage();
  if (!approche && partage.actif) arreterPartage(false);
  afficherPartage();
}

function demarrerPartage() {
  if (!navigator.geolocation) return;
  partage.actif = true;
  partage.surveillance = navigator.geolocation.watchPosition((position) => {
    const { latitude, longitude, accuracy } = position.coords;
    etat.maPosition = { lat: latitude, lng: longitude, precision: Number.isFinite(accuracy) ? Math.round(accuracy * 10) / 10 : null };
    majMoi();
    const d = partage.dernierEnvoi;
    if (!d || distanceKm(d.lat, d.lng, latitude, longitude) * 1000 >= 20 || Date.now() - d.instant >= 15000) envoyerPartage();
  }, (erreur) => {
    if (erreur && erreur.code === 1) { partage.refuse = true; arreterPartage(false); }
  }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
  // Immobile, le téléphone ne donne plus de nouveau point : la dernière
  // position est renvoyée toutes les 30 s (le chauffeur la sait récente)
  partage.battement = setInterval(() => { if (etat.maPosition && !document.hidden) envoyerPartage(); }, 30000);
  afficherPartage();
}

async function envoyerPartage() {
  const p = etat.maPosition;
  if (!p || !partage.actif) return;
  partage.dernierEnvoi = { lat: p.lat, lng: p.lng, instant: Date.now() };
  const { data, error } = await supabase.rpc('partager_ma_position', {
    p_course: idCourse, p_lat: Math.round(p.lat * 1e6) / 1e6, p_lng: Math.round(p.lng * 1e6) / 1e6, p_precision: p.precision
  });
  if (!error && data === false) arreterPartage(false);      // prise en charge : le partage s'arrête
}

function arreterPartage(volontaire) {
  if (partage.surveillance !== null && navigator.geolocation) navigator.geolocation.clearWatch(partage.surveillance);
  clearInterval(partage.battement);
  partage.surveillance = null;
  partage.actif = false;
  etat.maPosition = null;
  if (volontaire) {
    partage.arrete = true;
    supabase.rpc('arreter_partage_position', { p_course: idCourse }).then(() => {}, () => {});
  }
  majMoi();
  afficherPartage();
}

function afficherPartage() {
  const bloc = $('bloc-partage');
  const approche = ['acceptee', 'arrivee'].includes(etat.course.statut) && !!navigator.geolocation;
  bloc.hidden = !approche;
  if (!approche) return;
  bloc.dataset.actif = String(partage.actif);
  $('partage-texte').textContent = t(partage.actif ? 'suivi.partage_actif' : partage.refuse ? 'suivi.partage_refuse' : 'suivi.partage_arrete');
  $('partage-bouton').textContent = t(partage.actif ? 'suivi.partage_arreter' : 'suivi.partage_reprendre');
  $('partage-bouton').hidden = partage.refuse;
}

$('partage-bouton').addEventListener('click', () => {
  if (partage.actif) { arreterPartage(true); return; }
  partage.arrete = false;
  demarrerPartage();
});

// ---------------------------------------------------------------------------
// Alertes sur le téléphone (application fermée)
// ---------------------------------------------------------------------------
function majAlertes(etatPush) {
  const textes = { a_demander: 'suivi.alertes_texte', iphone: 'suivi.alertes_iphone', refusees: 'suivi.alertes_refusees' };
  const bloc = $('bloc-alertes');
  bloc.hidden = !textes[etatPush] || ['terminee', 'annulee'].includes(etat.course.statut);
  if (bloc.hidden) return;
  $('alertes-texte').textContent = t(textes[etatPush]);
  $('activer-alertes').hidden = etatPush !== 'a_demander';
}

$('activer-alertes').addEventListener('click', async () => {
  $('activer-alertes').disabled = true;
  const resultat = await activerAlertes();
  $('activer-alertes').disabled = false;
  majAlertes(resultat);
  if (resultat === 'actives') afficherMessage(t('suivi.alertes_ok'), 'succes');
});

// Cadre la carte sur ce qui compte maintenant : la voiture et le prochain point
function cadrer() {
  if (!etat.carte) return;
  const c = etat.course;
  const points = [];
  const p = etat.reperes.voiture ? etat.position : null;
  if (p) points.push([p.latitude, p.longitude]);
  if (!p || ['acceptee', 'arrivee'].includes(c.statut)) {
    points.push(etat.maPosition ? [etat.maPosition.lat, etat.maPosition.lng] : [c.depart_lat, c.depart_lng]);
  }
  if (!p || c.statut === 'en_cours') {
    points.push([c.arrivee_lat, c.arrivee_lng]);
    etat.arrets.forEach((a) => points.push([a.latitude, a.longitude]));
  }
  etat.carte.fitBounds(points, { padding: [40, 40], maxZoom: 16 });
}

// ---------------------------------------------------------------------------
// Partage du trajet
// ---------------------------------------------------------------------------
$('partager').addEventListener('click', async () => {
  const c = etat.course;
  const texte = t('suivi.partage_texte', {
    depart: c.depart_adresse, arrivee: c.arrivee_adresse, prenom: c.chauffeur_prenom || '',
    vehicule: [c.vehicule_libelle, c.vehicule_couleur].filter(Boolean).join(' '), plaque: c.vehicule_immatriculation || ''
  });
  try {
    if (navigator.share) { await navigator.share({ title: 'LOC RÉACTION', text: texte }); return; }
    await navigator.clipboard.writeText(texte);
    afficherMessage(t('suivi.partage_copie'), 'succes');
  } catch {
    // Partage refermé par la personne : rien à signaler
  }
});

// ---------------------------------------------------------------------------
// Annulation : frais annoncés avant de confirmer
// ---------------------------------------------------------------------------
function preparerAnnulation() {
  const dialogue = $('dialogue-annulation');
  $('annuler').addEventListener('click', () => {
    const c = etat.course;
    const frais = Number(etat.tarif?.frais_annulation || 0);
    const delai = Number(etat.parametres.annulation_gratuite_planifiee_min);
    let texte = t('suivi.annuler_gratuit');
    if (frais > 0 && ['acceptee', 'arrivee'].includes(c.statut)) {
      texte = t('suivi.annuler_frais', { montant: euros(frais) });
    } else if (frais > 0 && c.statut === 'planifiee' && c.chauffeur_id
               && new Date(c.prise_en_charge_le).getTime() < Date.now() + delai * 60000) {
      texte = t('suivi.annuler_frais_planifiee', { montant: euros(frais), heures: nombre(delai / 60, 1) });
    }
    $('annulation-frais').textContent = texte;
    $('motif').value = '';
    dialogue.showModal();
  });
  $('garder').addEventListener('click', () => dialogue.close());
  $('confirmer-annulation').addEventListener('click', async () => {
    $('confirmer-annulation').disabled = true;
    const { data, error } = await supabase.rpc('annuler_course', { p_course: idCourse, p_motif: $('motif').value.trim() || null });
    $('confirmer-annulation').disabled = false;
    if (error) { afficherMessage(messageErreur(error, langueActive()), 'erreur'); return; }
    dialogue.close();
    afficherMessage(t('suivi.annulee_ok'), 'succes');
    await miseAJour(data);
  });
}

// ---------------------------------------------------------------------------
// Note du chauffeur (fin de course)
// ---------------------------------------------------------------------------
function preparerNote() {
  const etoiles = $('etoiles');
  for (let n = 1; n <= 5; n += 1) {
    const bouton = el('button', { type: 'button', classe: 'etoile', 'aria-pressed': 'false', 'aria-label': t('suivi.note_aria', { n }) });
    bouton.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.5l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.3l-5.9 3.3 1.3-6.6-4.9-4.6 6.6-.8z"/></svg>';
    bouton.addEventListener('click', () => {
      etat.noteChoisie = n;
      [...etoiles.children].forEach((b, i) => b.setAttribute('aria-pressed', String(i < n)));
      $('erreur-note').hidden = true;
    });
    etoiles.append(bouton);
  }
  $('bloc-note').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!etat.noteChoisie) { $('erreur-note').textContent = t('suivi.note_choisir'); $('erreur-note').hidden = false; return; }
    $('envoyer-note').disabled = true;
    const { error } = await supabase.rpc('noter_course', {
      p_course: idCourse, p_note: etat.noteChoisie, p_commentaire: $('commentaire').value.trim() || null
    });
    $('envoyer-note').disabled = false;
    if (error) { afficherMessage(messageErreur(error, langueActive()), 'erreur'); return; }
    etat.noteDonnee = etat.noteChoisie;
    afficherMessage(t('suivi.note_merci'), 'succes');
    afficherNote();
  });
}

function afficherNote() {
  const terminee = etat.course.statut === 'terminee' && !!etat.course.chauffeur_id;
  $('bloc-note').hidden = !(terminee && etat.noteDonnee === null);
  $('note-donnee').hidden = !(terminee && etat.noteDonnee !== null);
  if (etat.noteDonnee !== null) $('note-donnee').textContent = t('suivi.note_donnee', { n: etat.noteDonnee });
}

// ---------------------------------------------------------------------------
// Pourboire (fin de course)
// ---------------------------------------------------------------------------
// Montant court pour les boutons : « 2 € », « €2 » ; « 7,50 € » si décimales
function eurosCourt(montant) {
  const locale = langueActive() === 'en' ? 'en-GB' : 'fr-FR';
  return new Intl.NumberFormat(locale, { style: 'currency', currency: 'EUR', minimumFractionDigits: Number.isInteger(montant) ? 0 : 2 })
    .format(montant);
}

// « 7,50 », « 7.5 », « 7,50 € », « 10 » → montant ; null hors de 0,50 € à 100 €
function lireMontant(saisie) {
  const texte = String(saisie || '').replace(/[\s  €]/g, '').replace(',', '.');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(texte)) return null;
  const montant = Number(texte);
  return montant >= POURBOIRE_MIN && montant <= POURBOIRE_MAX ? montant : null;
}

// Montant retenu : bouton choisi, ou saisie de « Autre montant » (null : aucun)
function montantChoisi() {
  if (etat.choixPourboire === 'autre') return lireMontant($('pourboire-autre').value);
  return typeof etat.choixPourboire === 'number' ? etat.choixPourboire : null;
}

// Fin du délai pour laisser un pourboire (0 : course sans heure de fin)
function finDuPourboire(c) {
  if (!c.terminee_le) return 0;
  const surPlace = ['especes', 'carte'].includes(c.mode_paiement);
  return new Date(c.terminee_le).getTime() + (surPlace ? DELAI_SUR_PLACE_MS : DELAI_FACTURE_MS);
}

// Prénom du chauffeur dans les phrases, ou « votre chauffeur »
function quiPourboire() {
  return etat.course.chauffeur_prenom || t('pourboire.votre_chauffeur');
}

function majBoutonPourboire() {
  const montant = montantChoisi();
  $('envoyer-pourboire').textContent = montant === null
    ? t('pourboire.envoyer') : t('pourboire.envoyer_montant', { montant: euros(montant) });
}

function erreurPourboire(texte) {
  $('erreur-pourboire').textContent = texte || '';
  $('erreur-pourboire').hidden = !texte;
  $('pourboire-autre').setAttribute('aria-invalid', texte && etat.choixPourboire === 'autre' ? 'true' : 'false');
}

function choisirPourboire(choix) {
  etat.choixPourboire = choix;
  [...$('montants-pourboire').children].forEach((b) =>
    b.setAttribute('aria-pressed', String(b.dataset.montant === String(choix))));
  $('bloc-pourboire-autre').hidden = choix !== 'autre';
  erreurPourboire(null);
  majBoutonPourboire();
  if (choix === 'autre') $('pourboire-autre').focus();
}

// Réponse de la base → texte dans la langue de la page
const ERREURS_POURBOIRE = [
  ['déjà laissé un pourboire', 'pourboire.erreur_deja'],
  ['dans les 30 minutes', 'pourboire.erreur_sur_place'],
  ['dans les 24 heures', 'pourboire.erreur_24h'],
  ['de 0,50 € à 100 €', 'pourboire.invalide'],
  ['une fois la course terminée', 'pourboire.erreur_statut'],
  ['par le solde', 'pourboire.erreur_solde'],
  ['Course introuvable', 'suivi.introuvable']
];
function texteErreurPourboire(erreur) {
  const message = (erreur && erreur.message) || '';
  const connue = ERREURS_POURBOIRE.find(([extrait]) => message.includes(extrait));
  return connue ? t(connue[1]) : messageErreur(erreur, langueActive());
}

function preparerPourboire() {
  const montants = $('montants-pourboire');
  MONTANTS_POURBOIRE.forEach((n) => montants.append(el('button', {
    type: 'button', classe: 'montant-pourboire', 'aria-pressed': 'false', dataset: { montant: String(n) },
    texte: eurosCourt(n), onclick: () => choisirPourboire(n) })));
  montants.append(el('button', {
    type: 'button', classe: 'montant-pourboire', 'aria-pressed': 'false', dataset: { montant: 'autre' },
    id: 'pourboire-choix-autre', texte: t('pourboire.autre'), onclick: () => choisirPourboire('autre') }));
  $('pourboire-autre').addEventListener('input', () => { erreurPourboire(null); majBoutonPourboire(); });

  $('bloc-pourboire').addEventListener('submit', async (e) => {
    e.preventDefault();
    const montant = montantChoisi();
    if (montant === null) {
      erreurPourboire(t(etat.choixPourboire === 'autre' ? 'pourboire.invalide' : 'pourboire.choisir'));
      if (etat.choixPourboire === 'autre') $('pourboire-autre').focus();
      return;
    }
    $('envoyer-pourboire').disabled = true;
    const { data, error } = await supabase.rpc('ajouter_pourboire', { p_course: idCourse, p_montant: montant });
    $('envoyer-pourboire').disabled = false;
    if (error) {
      afficherMessage(texteErreurPourboire(error), 'erreur');
      // Pourboire déjà laissé (autre appareil), délai passé : l'écran se remet à jour
      if (/déjà laissé|dans les 30 minutes|dans les 24 heures|une fois la course terminée/.test(error.message || '')) {
        try { await chargerCourse(); } catch { return; }
        if (!etat.course) return;
        await chargerAnnexes();
        afficher();
      }
      return;
    }
    etat.course = { ...etat.course, ...data };
    await chargerPaiements();
    afficherPourboire();
    afficherReglement();
    afficherMessage(t('pourboire.merci', { montant: euros(montant) }), 'succes');
  });
}

// Règlement d'une course payée par le portefeuille ou par virement
const centimes = (x) => Math.round(Number(x || 0) * 100);
function somme(paiements) {
  return paiements.reduce((total, p) => total + centimes(p.montant), 0) / 100;
}

function afficherReglement() {
  const c = etat.course;
  const zone = $('recap-reglement');
  const paiements = (etat.paiements || []).filter((p) => p.mode === c.mode_paiement);
  if (!['solde', 'virement'].includes(c.mode_paiement) || !paiements.length) { zone.hidden = true; return; }
  const regle = somme(paiements.filter((p) => ['encaisse', 'rembourse'].includes(p.statut)));
  const du = somme(paiements.filter((p) => p.statut === 'a_encaisser'));
  const contenu = [];

  if (c.mode_paiement === 'solde') {
    if (regle > 0) contenu.push(el('p', { classe: 'reglement-ok', texte: t('suivi.paye_portefeuille', { montant: euros(regle) }) }));
    if (du > 0) {
      contenu.push(el('p', { classe: 'reglement-du', texte: t('suivi.reste_du', { montant: euros(du) }) }),
        el('a', { classe: 'bouton bouton-principal bouton-petit', id: 'reglement-recharger',
          href: lienAvecLangue(`${RACINE}client/compte/#compte-recharger`), texte: t('commande.recharger') }));
    }
  } else if (du > 0 && etat.societe && etat.societe.iban) {
    // Virement à faire : à qui, sur quel compte, avec quelle référence
    const facture = etat.factures.find((f) => f.nature === 'course') || etat.factures[0];
    const reference = facture ? facture.numero : c.numero;
    const iban = etat.societe.iban.replace(/(.{4})/g, '$1 ').trim();
    contenu.push(
      el('p', { classe: 'reglement-titre', texte: t('suivi.virement_titre', { montant: euros(du) }) }),
      el('dl', { classe: 'reglement-banque' },
        ligneBanque('suivi.virement_titulaire', etat.societe.raison_sociale),
        ligneBanque('suivi.virement_iban', iban, etat.societe.iban),
        ligneBanque('suivi.virement_bic', etat.societe.bic),
        ligneBanque('suivi.virement_reference', reference, reference)),
      el('p', { classe: 'aide', texte: t('suivi.virement_aide') }));
  } else if (regle > 0 && du === 0) {
    const recu = paiements.filter((p) => p.encaisse_le).map((p) => p.encaisse_le).sort().pop();
    contenu.push(el('p', { classe: 'reglement-ok', texte: t('suivi.virement_recu', {
      date: recu ? dateHeure(recu, { day: 'numeric', month: 'long', year: 'numeric' }) : '' }) }));
  }
  zone.hidden = !contenu.length;
  zone.dataset.mode = c.mode_paiement;
  zone.replaceChildren(...contenu);
}

// Ligne des coordonnées bancaires ; « Copier » quand une valeur est donnée
function ligneBanque(cle, valeur, aCopier = null) {
  const copier = aCopier ? el('button', { type: 'button', classe: 'bouton-copier', texte: t('suivi.copier'),
    'aria-label': `${t('suivi.copier')} : ${t(cle)}` }) : null;
  if (copier) {
    copier.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(aCopier);
        copier.textContent = t('suivi.copie');
        setTimeout(() => { copier.textContent = t('suivi.copier'); }, 2000);
      } catch (_) { /* presse-papiers refusé : la valeur reste lisible */ }
    });
  }
  return el('div', {}, el('dt', { texte: t(cle) }), el('dd', {}, el('span', { texte: valeur || '—' }), copier));
}

function afficherPourboire() {
  const c = etat.course;
  const terminee = c.statut === 'terminee' && !!c.chauffeur_id;
  const montant = Number(c.pourboire) || 0;
  const fin = finDuPourboire(c);
  const possible = terminee && montant === 0 && Date.now() < fin;
  clearTimeout(etat.minuteurPourboire);

  // Formulaire, tant que le délai court ; il se retire de lui-même à la fin
  $('bloc-pourboire').hidden = !possible;
  if (possible) {
    $('pourboire-titre').textContent = t('pourboire.titre', { qui: quiPourboire() });
    $('pourboire-aide').textContent = t(`pourboire.aide.${c.mode_paiement}`, { qui: quiPourboire() });
    majBoutonPourboire();
    etat.minuteurPourboire = setTimeout(afficherPourboire, fin - Date.now() + 1000);
  }

  // Pourboire laissé : la consigne en haut, le reçu sous la facture
  const p = etat.pourboire;
  $('pourboire-donne').hidden = !(terminee && montant > 0);
  $('recu-pourboire').hidden = !(montant > 0 && p);
  if (montant > 0) {
    // À régler : où et comment ; réglé (ou autre suite) : un simple merci
    const consigne = p && p.statut === 'a_encaisser' && ['especes', 'carte', 'facture_mensuelle', 'virement'].includes(p.mode)
      ? `pourboire.donne_${p.mode}` : 'pourboire.donne';
    $('pourboire-donne').textContent = t(consigne, { montant: euros(montant), qui: quiPourboire() });
  }
  if (montant > 0 && p) {
    $('recu-pourboire-montant').textContent = t('pourboire.recu', { montant: euros(p.montant) });
    const statut = t(`pourboire.statut.${p.statut}`, {
      date: p.encaisse_le ? dateHeure(p.encaisse_le, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) : '' });
    $('recu-pourboire-statut').textContent = `${t(`suivi.mode.${p.mode}`)} · ${statut}`;
  }
}
