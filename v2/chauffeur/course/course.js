// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Espace chauffeur : course en cours
// -----------------------------------------------------------------------------
// Étapes, dans l'ordre (la base refuse toute étape dans le désordre) :
//   réservation → « Partir maintenant » → « Je suis arrivé » → « Client à bord »
//   → « Terminer la course » → encaissement et note du client.
// La position est envoyée pendant toute la course : le client suit la voiture.
// Si le client annule, l'écran le montre en temps réel (relecture de secours
// toutes les 15 s).
// « Messages » : conversation avec le client pendant la course et 24 heures
// après (commun/discussion.js), réponses rapides comprises.
// Course terminée ou annulée : « Signaler un problème sur cette course »
// ouvre une nouvelle demande au support dans l'espace chauffeur (?signaler=).
// Pourboire laissé par le client dans l'application (dans les 30 minutes en
// espèces ou par carte) : il apparaît sous le paiement de la course, sans
// recharger la page (relecture toutes les 15 s), avec son propre bouton
// « Pourboire reçu » (espèces) ou « Pourboire encaissé » (carte) ; sur
// facture mensuelle, l'administration l'encaisse avec le relevé.
// =============================================================================
import { supabase, profilConnecte, messageErreur, surveillerSession } from '../../commun/supabase.js';
import { RACINE } from '../../commun/config.js';
import { imposerLangue, appliquerTraductions } from '../../commun/i18n.js';
import { euros, nombre, el, afficherMessage, dateHeure } from '../../commun/outils.js';
import { SuiviGps } from '../../commun/gps-chauffeur.js';
import { lignesFeuilleDeRoute } from '../commun/feuille-route.js';
import { creerDiscussion, discussionOuverte } from '../../commun/discussion.js';
import { installerSons, jouer } from '../../commun/sons.js';
import { RepereMobile, iconeVoiture, iconePersonne, iconeDestination, iconeArret } from '../../commun/reperes.js';
import '../../commun/pwa.js';

imposerLangue('fr');
appliquerTraductions();

const $ = (id) => document.getElementById(id);
const idCourse = new URLSearchParams(location.search).get('id');
const MODES = { especes: 'Espèces', carte: 'Carte bancaire, au terminal', facture_mensuelle: 'Facture mensuelle du compte professionnel',
  solde: 'Portefeuille du client', virement: 'Virement bancaire du client' };
// Portefeuille et virement : le chauffeur n'encaisse rien
const RIEN_A_ENCAISSER = {
  solde: 'Payé avec le portefeuille du client : rien à encaisser.',
  virement: 'Le client règle par virement : rien à encaisser.'
};
// Pourboire : comment il se règle, puis ce qu'il est devenu s'il n'est ni à
// encaisser ni encaissé
const POURBOIRE_MODES = {
  especes: 'En espèces : le client vous le remet.',
  carte: 'Par carte : à encaisser sur votre terminal.',
  facture_mensuelle: 'Sur la facture mensuelle du compte professionnel : encaissé par l\'administration.',
  solde: 'Payé avec le portefeuille du client.',
  virement: 'Réglé par virement avec la course : encaissé par l\'administration.'
};
const POURBOIRE_SUITES = { echoue: 'Déclaré non réglé.', rembourse: 'Remboursé au client.', annule: 'Annulé.' };
// Étape suivante selon le statut : [titre, texte, bouton, étape envoyée à la base]
const ETAPES = {
  planifiee: ['Réservation à venir', 'Prise en charge le {date}.', 'Partir maintenant', 'en_route'],
  acceptee: ['En route vers le client', 'Rendez-vous au point de prise en charge.', 'Je suis arrivé', 'arrivee'],
  arrivee: ['Arrivé : le client est prévenu', 'Attendez le client au point de prise en charge.', 'Client à bord', 'a_bord'],
  en_cours: ['Client à bord', 'Conduisez le client à destination.', 'Terminer la course', 'terminee'],
  terminee: ['Course terminée', 'Encaissez le paiement puis notez le client.', null, null],
  annulee: ['Course annulée', 'Cette course a été annulée.', null, null]
};
const etat = {
  profil: null, course: null, arrets: [], societe: null, paiements: [], noteDonnee: false, discussion: null,
  attenteGratuiteMin: 5, gps: null, carte: null, reperes: {}, minuteurAttente: null, noteChoisie: 0,
  confirmation: null,
  positionClient: null         // position partagée par le client pendant l'approche
};

demarrer().catch((erreur) => afficherMessage(messageErreur(erreur), 'erreur'));

async function demarrer() {
  const { data: { session } } = await supabase.auth.getSession();
  etat.profil = session ? await profilConnecte() : null;
  if (!etat.profil) {
    location.replace(`${RACINE}chauffeur/connexion/?suite=${encodeURIComponent(location.pathname.slice(RACINE.length) + location.search)}`);
    return;
  }
  surveillerSession(etat.profil.id);
  installerSons();
  if (!/^[0-9a-f-]{36}$/i.test(idCourse || '')) { $('introuvable').hidden = false; return; }
  await chargerCourse();
  if (!etat.course || etat.course.chauffeur_id !== etat.profil.id) { $('introuvable').hidden = false; return; }

  const [arrets, societe, parametres] = await Promise.all([
    supabase.from('course_arrets').select('ordre, adresse, latitude, longitude').eq('course_id', idCourse).order('ordre'),
    supabase.from('societe').select('raison_sociale, siren, registre_vtc_numero, adresse, code_postal, ville, telephone').maybeSingle(),
    supabase.from('parametres').select('attente_gratuite_min').maybeSingle()
  ]);
  etat.arrets = arrets.data || [];
  etat.societe = societe.data;
  if (parametres.data) etat.attenteGratuiteMin = parametres.data.attente_gratuite_min;
  await chargerFin();

  $('espace').hidden = false;
  etat.discussion = creerDiscussion({ role: 'chauffeur', moi: etat.profil.id, place: $('actions-client'),
                                      interlocuteur: (c) => c.client_prenom || 'le client' });
  etat.gps = new SuiviGps({ chauffeurId: etat.profil.id, onPosition: majMaPosition });
  initialiserCarte();
  preparerNote();
  afficher();
  abonner();
  await suivreClient();
  // Retour sur l'application (après Waze ou Google Maps) : la course et la
  // position du client sont relues aussitôt, sans recharger la page
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible') return;
    const { data } = await supabase.from('courses').select('*').eq('id', idCourse).maybeSingle();
    if (data) majDepuisBase(data);
    lireClient();
  });
}

async function chargerCourse() {
  const { data, error } = await supabase.from('courses').select('*').eq('id', idCourse).maybeSingle();
  if (error) throw error;
  etat.course = data;
}

// Paiements et note déjà donnée (après la fin de course)
async function chargerFin() {
  if (etat.course.statut !== 'terminee') return;
  const [paiements, note] = await Promise.all([
    supabase.from('paiements').select('id, nature, mode, montant, statut').eq('course_id', idCourse).order('cree_le'),
    supabase.from('evaluations').select('id').eq('course_id', idCourse).eq('sens', 'chauffeur_vers_client').maybeSingle()
  ]);
  etat.paiements = paiements.data || [];
  etat.noteDonnee = !!note.data;
}

// ---------------------------------------------------------------------------
// Affichage
// ---------------------------------------------------------------------------
function cible() {
  const c = etat.course;
  return c.statut === 'en_cours' ? { lat: c.arrivee_lat, lng: c.arrivee_lng } : { lat: c.depart_lat, lng: c.depart_lng };
}

function liensNavigation(lat, lng) {
  return {
    waze: `https://waze.com/ul?ll=${lat},${lng}&navigate=yes`,
    maps: `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`
  };
}

function afficher() {
  const c = etat.course;
  const [titre, texte, bouton] = ETAPES[c.statut] || ['', '', null];
  $('numero-course').textContent = c.numero;
  $('etape-titre').textContent = titre;
  $('etape-texte').textContent = texte.replace('{date}', dateHeure(c.prise_en_charge_le, { dateStyle: 'full', timeStyle: 'short' }));
  const vol = [c.numero_vol ? `Vol ${c.numero_vol}` : null, c.terminal ? `terminal ${c.terminal}` : null].filter(Boolean).join(', ');
  $('etape-vol').hidden = !vol;
  $('etape-vol').textContent = vol;

  const active = ['planifiee', 'acceptee', 'arrivee', 'en_cours'].includes(c.statut);
  $('navigation').hidden = !active;
  if (active) {
    const liens = liensNavigation(cible().lat, cible().lng);
    $('nav-waze').href = liens.waze;
    $('nav-maps').href = liens.maps;
  }
  // Client : pendant la course (appel et messages), puis 24 heures pour les
  // messages seulement
  const enCourse = ['acceptee', 'arrivee', 'en_cours'].includes(c.statut);
  $('bloc-client').hidden = !(c.client_prenom && (enCourse || discussionOuverte(c)));
  $('client-prenom').textContent = c.client_prenom || '';
  $('appeler-client').hidden = !(enCourse && c.client_telephone);
  $('appeler-client').href = c.client_telephone ? `tel:${c.client_telephone}` : '#';
  if (etat.discussion) etat.discussion.majCourse(c);
  $('action-etape').hidden = !bouton;
  $('action-etape').textContent = bouton || '';
  $('desister').hidden = !['planifiee', 'acceptee', 'arrivee'].includes(c.statut);
  $('signaler').hidden = !['terminee', 'annulee'].includes(c.statut);
  $('signaler').href = `../?signaler=${encodeURIComponent(c.id)}`;

  afficherAttente();
  afficherPaiement();
  afficherTrajet();
  afficherFeuilleDeRoute();
  $('bloc-note').hidden = !(c.statut === 'terminee' && !etat.noteDonnee);

  // Position envoyée pendant la course, arrêtée ensuite
  if (['acceptee', 'arrivee', 'en_cours'].includes(c.statut)) etat.gps.demarrer(); else etat.gps.arreter();
  majClient();
  majCarte();
}

// Attente au point de prise en charge : minutes gratuites, puis facturées
function afficherAttente() {
  clearInterval(etat.minuteurAttente);
  const c = etat.course;
  if (c.statut !== 'arrivee' || !c.arrivee_le) { $('attente').hidden = true; return; }
  const majAttente = () => {
    const depuis = Math.max(new Date(c.arrivee_le).getTime(), new Date(c.prise_en_charge_le).getTime());
    const minutes = Math.max(0, Math.floor((Date.now() - depuis) / 60000));
    const payante = minutes > etat.attenteGratuiteMin;
    $('attente').hidden = false;
    $('attente').dataset.payante = String(payante);
    $('attente').textContent = payante
      ? `Attente : ${minutes} min (au-delà de ${etat.attenteGratuiteMin} min gratuites)`
      : `Attente : ${minutes} min sur ${etat.attenteGratuiteMin} gratuites`;
  };
  majAttente();
  etat.minuteurAttente = setInterval(majAttente, 15000);
}

function afficherPaiement() {
  const c = etat.course;
  const paiement = etat.paiements.find((p) => p.nature === 'course');
  // Portefeuille qui ne suffisait plus : la course est en deux paiements
  // (prélevé, et reste dû prélevé à la recharge suivante) ; le total s'affiche
  const totalCourse = etat.paiements.filter((p) => p.nature === 'course')
    .reduce((total, p) => total + Math.round(Number(p.montant) * 100), 0) / 100;
  const pourboire = etat.paiements.find((p) => p.nature === 'pourboire');
  $('bloc-paiement').hidden = !(c.statut === 'terminee' && (paiement || pourboire));

  // Paiement de la course (absent si la course ne coûte rien, code promo)
  $('montant-encaisser').hidden = !paiement;
  $('mode-encaisser').hidden = !paiement;
  const aDistance = !!paiement && ['solde', 'virement'].includes(paiement.mode);
  $('confirmer-encaissement').hidden = !(paiement && paiement.statut === 'a_encaisser'
    && !['facture_mensuelle', 'solde', 'virement'].includes(paiement.mode));
  $('encaisse').hidden = !(paiement && paiement.statut === 'encaisse' && !aDistance);
  $('rien-a-encaisser').hidden = !aDistance;
  $('rien-a-encaisser').textContent = aDistance ? RIEN_A_ENCAISSER[paiement.mode] : '';
  if (paiement) {
    $('montant-encaisser').textContent = euros(totalCourse);
    $('mode-encaisser').textContent = MODES[paiement.mode] || paiement.mode;
    $('confirmer-encaissement').dataset.paiement = paiement.id;
  }

  // Pourboire laissé par le client : son propre encaissement
  $('bloc-pourboire').hidden = !pourboire;
  if (!pourboire) return;
  const especes = pourboire.mode === 'especes';
  $('montant-pourboire').textContent = `Pourboire : ${euros(pourboire.montant)}`;
  $('mode-pourboire').textContent = POURBOIRE_SUITES[pourboire.statut] || POURBOIRE_MODES[pourboire.mode] || pourboire.mode;
  $('confirmer-pourboire').hidden = !(pourboire.statut === 'a_encaisser'
    && !['facture_mensuelle', 'solde', 'virement'].includes(pourboire.mode));
  $('confirmer-pourboire').dataset.paiement = pourboire.id;
  $('confirmer-pourboire').textContent = especes ? 'Pourboire reçu' : 'Pourboire encaissé';
  $('pourboire-encaisse').hidden = pourboire.statut !== 'encaisse' || ['solde', 'virement'].includes(pourboire.mode);
  $('pourboire-encaisse').textContent = especes ? 'Pourboire reçu.' : 'Pourboire encaissé.';
}

function afficherTrajet() {
  const c = etat.course;
  const point = (adresse, lat, lng, precision) => {
    const liens = liensNavigation(lat, lng);
    return el('li', {},
      el('span', { texte: adresse + (precision ? ` (${precision})` : '') }),
      el('span', { classe: 'liens-nav' },
        el('a', { href: liens.waze, target: '_blank', rel: 'noopener', texte: 'Waze' }),
        el('a', { href: liens.maps, target: '_blank', rel: 'noopener', texte: 'Google Maps' })));
  };
  $('trajet').replaceChildren(
    point(c.depart_adresse, c.depart_lat, c.depart_lng, c.depart_precision),
    ...etat.arrets.map((a) => point(a.adresse, a.latitude, a.longitude)),
    point(c.arrivee_adresse, c.arrivee_lat, c.arrivee_lng)
  );
  const lignes = [
    ['Prix fixe', euros(c.prix_total)],
    ['Paiement', MODES[c.mode_paiement] || c.mode_paiement],
    ['Distance', `${nombre(c.distance_km, 1)} km, environ ${c.duree_min} min`]
  ];
  if (c.option_chauffeuse) lignes.push(['Option', 'Chauffeuse demandée']);
  if (Number(c.frais_attente) > 0) lignes.push(['Attente facturée', `${c.attente_min} min, ${euros(c.frais_attente)}`]);
  $('infos-course').replaceChildren(...lignes.map(([cle, valeur]) => el('div', {}, el('dt', { texte: cle }), el('dd', { texte: valeur }))));
}

// Feuille de route : coordonnées de l'entreprise, identité et téléphone du
// client, date et heure de la réservation, date, heure et lieu de prise en
// charge (mentions communes avec le document PDF : commun/feuille-route.js)
function afficherFeuilleDeRoute() {
  const c = etat.course;
  const lignes = lignesFeuilleDeRoute(c, etat.societe, { arrets: etat.arrets });
  $('feuille').replaceChildren(...lignes.map(([cle, valeur]) => el('div', {}, el('dt', { texte: cle }), el('dd', { texte: valeur || '—' }))));
  $('feuille-pdf').href = `../document/?type=feuille&course=${c.id}`;
}

// ---------------------------------------------------------------------------
// Étapes
// ---------------------------------------------------------------------------
$('action-etape').addEventListener('click', () => {
  const etape = (ETAPES[etat.course.statut] || [])[3];
  if (!etape) return;
  if (etape === 'terminee') {
    confirmer('Terminer la course ?', 'Le paiement sera à encaisser et le client recevra sa facture.', 'Terminer', () => avancer(etape));
    return;
  }
  avancer(etape);
});

async function avancer(etape) {
  const bouton = $('action-etape');
  bouton.disabled = true;
  const { data, error } = await supabase.rpc('avancer_course', { p_course: idCourse, p_etape: etape });
  bouton.disabled = false;
  if (error) { afficherMessage(messageErreur(error), 'erreur'); await chargerCourse(); afficher(); return; }
  etat.course = data;
  await chargerFin();
  afficher();
}

$('confirmer-encaissement').addEventListener('click', async () => {
  const bouton = $('confirmer-encaissement');
  bouton.disabled = true;
  const { error } = await supabase.rpc('confirmer_encaissement', { p_paiement: bouton.dataset.paiement });
  bouton.disabled = false;
  if (error) { afficherMessage(messageErreur(error), 'erreur'); return; }
  await chargerFin();
  afficher();
  afficherMessage('Paiement encaissé.', 'succes');
});

// Pourboire : encaissement confirmé à part (espèces reçues, carte passée au terminal)
$('confirmer-pourboire').addEventListener('click', async () => {
  const bouton = $('confirmer-pourboire');
  const texte = bouton.textContent;
  bouton.disabled = true;
  const { error } = await supabase.rpc('confirmer_encaissement', { p_paiement: bouton.dataset.paiement });
  bouton.disabled = false;
  if (error) { afficherMessage(messageErreur(error), 'erreur'); await chargerFin(); afficher(); return; }
  await chargerFin();
  afficher();
  afficherMessage(`${texte}.`, 'succes');
});

$('desister').addEventListener('click', () => {
  confirmer('Vous désister de cette course ?', 'La course repart vers un autre chauffeur et l\'administration est prévenue.',
    'Me désister', async (motif) => {
      const { error } = await supabase.rpc('annuler_course', { p_course: idCourse, p_motif: motif || null });
      if (error) { afficherMessage(messageErreur(error), 'erreur'); return; }
      etat.gps.arreter();
      location.replace('../');
    }, true);
});

// Boîte de confirmation (avec motif facultatif)
function confirmer(titre, texte, libelle, action, avecMotif = false) {
  $('dialogue-titre').textContent = titre;
  $('dialogue-texte').textContent = texte;
  $('dialogue-confirmer').textContent = libelle;
  $('bloc-motif').hidden = !avecMotif;
  $('motif').value = '';
  etat.confirmation = action;
  $('dialogue').showModal();
}
$('dialogue-annuler').addEventListener('click', () => $('dialogue').close());
$('dialogue-confirmer').addEventListener('click', async () => {
  const action = etat.confirmation;
  $('dialogue').close();
  if (action) await action($('motif').value.trim());
});

// ---------------------------------------------------------------------------
// Note du client (visible de l'administration seulement)
// ---------------------------------------------------------------------------
function preparerNote() {
  for (let n = 1; n <= 5; n += 1) {
    const bouton = el('button', { type: 'button', classe: 'etoile', 'aria-pressed': 'false', 'aria-label': `${n} sur 5` });
    bouton.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.5l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.3l-5.9 3.3 1.3-6.6-4.9-4.6 6.6-.8z"/></svg>';
    bouton.addEventListener('click', () => {
      etat.noteChoisie = n;
      [...$('etoiles').children].forEach((b, i) => b.setAttribute('aria-pressed', String(i < n)));
    });
    $('etoiles').append(bouton);
  }
  $('bloc-note').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!etat.noteChoisie) { afficherMessage('Choisissez de 1 à 5 étoiles.', 'erreur'); return; }
    const { error } = await supabase.rpc('noter_course', { p_course: idCourse, p_note: etat.noteChoisie, p_commentaire: null });
    if (error) { afficherMessage(messageErreur(error), 'erreur'); return; }
    etat.noteDonnee = true;
    afficher();
    afficherMessage('Note enregistrée.', 'succes');
  });
}

// ---------------------------------------------------------------------------
// Carte
// ---------------------------------------------------------------------------
// Le chauffeur se voit en voiture ; le client est un personnage, là où il
// se trouve (position partagée par sa page de suivi pendant l'approche) ou,
// à défaut, au point de prise en charge ; le drapeau marque l'arrivée.
function initialiserCarte() {
  if (!window.L) { $('carte').hidden = true; return; }
  const L = window.L;
  const c = etat.course;
  etat.carte = L.map('carte', { zoomControl: false });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
  }).addTo(etat.carte);
  etat.arrets.forEach((a) => L.marker([a.latitude, a.longitude], { icon: iconeArret(L), keyboard: false }).addTo(etat.carte));
  L.marker([c.arrivee_lat, c.arrivee_lng], { icon: iconeDestination(L), keyboard: false, title: 'Arrivée' }).addTo(etat.carte);
  etat.reperes.client = new RepereMobile(L, etat.carte, iconePersonne(L), { tourner: false });
  etat.reperes.voiture = new RepereMobile(L, etat.carte, iconeVoiture(L, { moi: true }));
  majClient();
  majCarte();
}

function majMaPosition(p) {
  etat.moi = p;
  if (!etat.carte) return;
  etat.reperes.voiture.placer(p.lat, p.lng, Number.isFinite(p.cap) ? p.cap : null, p.precision);
  majInfoClient();
}

// Position du client pendant l'approche : en direct si elle date de moins de
// 5 minutes, sinon le point de prise en charge. Client à bord : le
// personnage disparaît (il est dans la voiture).
function majClient() {
  if (!etat.carte) return;
  const c = etat.course;
  const L = window.L;
  if (!['acceptee', 'arrivee'].includes(c.statut)) {
    etat.reperes.client.retirer();
    if (!etat.reperes.depart) {
      etat.reperes.depart = L.marker([c.depart_lat, c.depart_lng], { icon: iconeArret(L), keyboard: false, title: 'Départ' }).addTo(etat.carte);
    }
    majInfoClient();
    return;
  }
  if (etat.reperes.depart) { etat.reperes.depart.remove(); etat.reperes.depart = null; }
  const p = etat.positionClient;
  const direct = !!(p && Date.now() - new Date(p.maj_le).getTime() < 5 * 60000);
  etat.reperes.client.changerIcone(iconePersonne(L, { direct }));
  if (direct) etat.reperes.client.placer(p.latitude, p.longitude, null, p.precision_m);
  else etat.reperes.client.placer(c.depart_lat, c.depart_lng);
  majInfoClient();
}

// Sous la carte : où est le client, à quelle distance
function majInfoClient() {
  const zone = $('position-client');
  const c = etat.course;
  if (!zone || !['acceptee', 'arrivee'].includes(c.statut)) { if (zone) zone.hidden = true; return; }
  const p = etat.positionClient;
  const direct = !!(p && Date.now() - new Date(p.maj_le).getTime() < 5 * 60000);
  const point = direct ? { lat: Number(p.latitude), lng: Number(p.longitude) } : { lat: Number(c.depart_lat), lng: Number(c.depart_lng) };
  let texte = direct ? 'Le client partage sa position (personnage sur la carte)' : 'Client au point de prise en charge (il ne partage pas sa position)';
  if (etat.moi) {
    const m = distanceMetres(etat.moi, point);
    texte += ` · à ${m >= 1000 ? `${nombre(m / 1000, 1)} km` : `${Math.round(m / 10) * 10} m`} de vous`;
  }
  zone.textContent = `${texte}.`;
  zone.dataset.direct = String(direct);
  zone.hidden = false;
}

function distanceMetres(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const x = rad(b.lng - a.lng) * Math.cos(rad((a.lat + b.lat) / 2));
  const y = rad(b.lat - a.lat);
  return Math.sqrt(x * x + y * y) * 6371000;
}

async function lireClient() {
  if (!['acceptee', 'arrivee'].includes(etat.course.statut)) { etat.positionClient = null; majClient(); return; }
  const { data, error } = await supabase.from('positions_clients').select('latitude, longitude, precision_m, maj_le')
    .eq('course_id', idCourse).maybeSingle();
  if (error) return;                               // réseau coupé : prochain tour
  etat.positionClient = data || null;
  majClient();
  majCarte();
}

// Position du client en direct (temps réel), relue toutes les 20 s en secours
async function suivreClient() {
  supabase.channel(`client-position-${idCourse}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'positions_clients', filter: `course_id=eq.${idCourse}` },
      (charge) => {
        etat.positionClient = charge.eventType === 'DELETE' ? null : charge.new;
        majClient();
      })
    .subscribe();
  setInterval(lireClient, 20000);
  await lireClient();
}

function majCarte() {
  if (!etat.carte) return;
  const c = etat.course;
  const points = [[cible().lat, cible().lng]];
  if (etat.moi) points.push([etat.moi.lat, etat.moi.lng]);
  const client = etat.reperes.client && etat.reperes.client.position();
  if (client && ['acceptee', 'arrivee'].includes(c.statut)) points.push([client.lat, client.lng]);
  if (c.statut === 'en_cours' || c.statut === 'terminee') {
    points.push([c.depart_lat, c.depart_lng]);
    etat.arrets.forEach((a) => points.push([a.latitude, a.longitude]));
  }
  etat.carte.fitBounds(points, { padding: [40, 40], maxZoom: 16 });
}

// ---------------------------------------------------------------------------
// Temps réel : annulation par le client, changement par l'administration
// ---------------------------------------------------------------------------
function abonner() {
  supabase.channel(`course-chauffeur-${idCourse}`)
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'courses', filter: `id=eq.${idCourse}` },
      (charge) => majDepuisBase({ ...etat.course, ...charge.new }))
    .subscribe();
  setInterval(async () => {
    try {
      const { data, error } = await supabase.from('courses').select('*').eq('id', idCourse).maybeSingle();
      if (error) return;                         // réseau coupé : nouvel essai au prochain tour
      // Course devenue invisible pour ce chauffeur : l'administration la lui a
      // retirée (le temps réel ne prévient pas d'une ligne qu'on ne voit plus)
      if (!data) { majDepuisBase({ ...etat.course, chauffeur_id: null }); return; }
      majDepuisBase(data);
    } catch {
      // Réseau coupé : nouvel essai au prochain tour
    }
  }, 15000);
}

async function majDepuisBase(course) {
  const avant = etat.course.statut;
  const pourboireAvant = Number(etat.course.pourboire) || 0;
  // Plus attribuée à ce chauffeur (désistement, réattribution) : retour à l'accueil
  if (course.chauffeur_id !== etat.profil.id) {
    etat.gps.arreter();
    afficherMessage('Cette course ne vous est plus attribuée.', 'erreur');
    setTimeout(() => location.replace('../'), 2500);
    return;
  }
  etat.course = course;
  if (course.statut !== avant) {
    if (course.statut === 'annulee') {
      jouer('alerte');
      afficherMessage(course.annulee_par === 'admin' ? 'LOC RÉACTION a annulé la course.' : 'Le client a annulé la course.', 'erreur');
    }
    await chargerFin();
    afficher();
    lireClient();
  } else if (course.statut === 'terminee' && (Number(course.pourboire) || 0) !== pourboireAvant) {
    // Le client vient de laisser un pourboire : il s'affiche sous le paiement
    await chargerFin();
    afficher();
    if (Number(course.pourboire) > 0) {
      jouer('statut');
      afficherMessage(`Le client vous laisse un pourboire de ${euros(course.pourboire)}.`, 'succes');
    }
  }
}
