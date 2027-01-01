// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Connexion et création de compte par code reçu par e-mail, commune aux trois
// entrées du site :
//   - espace client          v2/connexion/
//   - espace chauffeur       v2/chauffeur/connexion/
//   - administration         v2/admin/connexion/ (première connexion d'un
//                            administrateur, ou mot de passe oublié)
// Chaque page fournit les mêmes formulaires (identifiants etape-email,
// etape-code, etape-profil, email, code, prenom, nom, telephone…) et dit où
// mène la connexion. Code de 6 à 10 chiffres (la longueur se règle dans
// Supabase, la page accepte toutes ces longueurs).
// -----------------------------------------------------------------------------
// - Même parcours pour un nouveau compte et pour un compte existant : la base
//   crée le profil à la première validation du code.
// - Un nouveau code au plus toutes les 60 secondes (limite aussi appliquée par
//   Supabase), code valable une heure.
// - Le lien reçu dans l'e-mail ramène toujours sur la page de connexion de
//   l'espace client (adresse autorisée dans Supabase), qui renvoie aussitôt
//   vers la page de l'espace d'où vient la demande (« suite »).
// - Après connexion : profil à compléter la première fois (prénom, téléphone ;
//   nom aussi pour un chauffeur), puis la page demandée (« suite », seulement
//   si elle appartient au site) ou l'espace de la page.
// - Inscription rapide (espace client) :
//   · prénom, nom et téléphone se saisissent avec l'e-mail (« Première fois ? ») :
//     la base les reprend à la création du compte, et la connexion mène
//     directement à la page demandée, sans étape « profil » ;
//   · « Continuer avec Google », affiché dès que Google est activé dans
//     Supabase (réglages publics de l'authentification) : prénom et nom
//     viennent du compte Google, il ne reste que le téléphone ;
//   · faute de frappe dans l'adresse (« gmial.com ») proposée en correction,
//     domaine qui n'existe pas refusé avant l'envoi (commun/verification-email.js).
// =============================================================================
import { supabase, profilConnecte, messageErreur } from './supabase.js';
import { RACINE, SUPABASE_URL, SUPABASE_CLE_PUBLIQUE } from './config.js';
import { t, langueActive, adopterLangueProfil, lienAvecLangue } from './i18n.js';
import { afficherMessage, telephoneInternational, telephoneLisible, emailValide } from './outils.js';
import { suggestionEmail, domaineInexistant } from './verification-email.js';

const $ = (id) => document.getElementById(id);
const DELAI_RENVOI_S = 60;

// Pages de connexion des espaces autres que le client (chemins sous RACINE)
const PAGES_ESPACES = { chauffeur: 'chauffeur/connexion/', admin: 'admin/connexion/' };

// Adresse « suite » de la page, si elle appartient au site (sinon null)
export function suiteDemandee() {
  const suite = new URLSearchParams(location.search).get('suite');
  if (!suite) return null;
  const url = new URL(suite, location.origin + RACINE);
  return url.origin === location.origin && url.pathname.startsWith(RACINE) ? url : null;
}

// config :
//   espace        'client' | 'chauffeur' | 'admin'
//   destination   (profil, suite) => adresse où aller une fois connecté
//   nomObligatoire  le nom de famille est demandé (chauffeur : candidature)
//   codeParrain   code de parrainage du lien d'invitation (client) : la base
//                 relie le nouveau compte à son parrain à la création
//                 (ignoré pour un compte qui existe déjà)
export function demarrerConnexion({ espace, destination, nomObligatoire = false, codeParrain = null }) {
  // Arrivée ici parce que la session s'est terminée (commun/supabase.js,
  // surveillerSession) : on le dit, et la connexion ramène à la même page
  if (new URLSearchParams(location.search).get('raison') === 'session') {
    setTimeout(() => afficherMessage(t('connexion.session_terminee'), 'info'), 0);
  }
  let emailSaisi = '';
  let minuteurRenvoi = null;
  let redirectionEnCours = false;
  let longueurPrecedente = 0;
  let verificationEnCours = false;
  let apresEnCours = false;                 // suite de la connexion en cours (un seul passage à la fois)
  let inscription = null;                   // prénom, nom et téléphone saisis avec l'e-mail (première fois)
  let correctionProposee = null;            // adresse pour laquelle une correction a été proposée
  const etat = { profil: null };            // profil en cours de complétion
  const zoneCorrection = creerZoneCorrection();
  initialiserGoogle();

  // -------------------------------------------------------------------------
  // Étape 1 : adresse e-mail
  // -------------------------------------------------------------------------
  $('etape-email').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('email').value.trim().toLowerCase();
    if (!emailValide(email)) {
      erreurChamp('email', t('connexion.email_invalide'));
      return;
    }
    erreurChamp('email', null);
    // Faute de frappe probable (« gmial.com ») : la correction est proposée une
    // fois ; un nouvel envoi sans la prendre garde l'adresse telle quelle
    const suggestion = suggestionEmail(email);
    if (suggestion && correctionProposee !== email) {
      correctionProposee = email;
      proposerCorrection(suggestion);
      return;
    }
    zoneCorrection.hidden = true;
    // Première fois (espace client) : prénom, nom et téléphone partent avec
    // la demande de code, la base les reprend à la création du compte
    if (lireInscription() === false) return;
    occuper('bouton-email', t('connexion.envoi'));
    // Domaine qui n'existe pas : le code n'arriverait jamais
    const domaine = email.slice(email.lastIndexOf('@') + 1);
    if (await domaineInexistant(domaine)) {
      liberer('bouton-email', t('connexion.recevoir'));
      erreurChamp('email', t('connexion.domaine_inexistant', { domaine }));
      $('email').focus();
      return;
    }
    const erreur = await envoyerCode(email);
    liberer('bouton-email', t('connexion.recevoir'));
    if (erreur) { erreurChamp('email', erreur); return; }

    emailSaisi = email;
    $('code-envoye').textContent = t('connexion.code_envoye', { email });
    montrerEtape('etape-code');
    $('code').value = '';
    $('code').focus();
    lancerCompteARebours();
  });

  // Envoie le code ; renvoie un message d'erreur, ou null si tout va bien.
  // Le lien de l'e-mail revient par la page du client (adresse autorisée),
  // avec la page d'où vient la demande en « suite ».
  function adresseRetour({ avecParrain = false } = {}) {
    const retour = new URL(`${RACINE}connexion/`, location.origin);
    if (espace === 'client') {
      const suite = new URLSearchParams(location.search).get('suite');
      if (suite) retour.searchParams.set('suite', suite);
      if (avecParrain && codeParrain) retour.searchParams.set('parrain', codeParrain);
    } else {
      retour.searchParams.set('suite', PAGES_ESPACES[espace] + location.search);
    }
    if (langueActive() === 'en') retour.searchParams.set('lang', 'en');
    return retour;
  }

  async function envoyerCode(email) {
    const { error } = await supabase.auth.signInWithOtp({
      email,
      options: {
        shouldCreateUser: true,
        emailRedirectTo: adresseRetour().href,
        // Repris dans le profil à la création du compte (langue, parrain,
        // prénom, nom et téléphone de la première fois) ; ignoré pour un
        // compte qui existe déjà (apresConnexion complète alors le profil)
        data: {
          langue: langueActive(),
          ...(codeParrain ? { code_parrain: codeParrain } : {}),
          ...(inscription && inscription.prenom ? { prenom: inscription.prenom } : {}),
          ...(inscription && inscription.nom ? { nom: inscription.nom } : {}),
          ...(inscription && inscription.telephone ? { telephone: inscription.telephone } : {})
        }
      }
    });
    if (!error) return null;
    if (error.status === 429 || /rate limit|only request this after|security purposes/i.test(error.message || '')) {
      return t('connexion.trop');
    }
    return messageErreur(error, langueActive());
  }

  // -------------------------------------------------------------------------
  // Étape 2 : code reçu
  // -------------------------------------------------------------------------
  // Ne garder que les chiffres. Code collé ou proposé par le téléphone (arrivée
  // de plusieurs chiffres d'un coup) : validation immédiate. Code tapé chiffre
  // par chiffre : validation au 8e chiffre (longueur réglée dans Supabase) ;
  // un code plus court se valide avec « Valider ».
  $('code').addEventListener('input', () => {
    $('code').value = $('code').value.replace(/\D/g, '').slice(0, 10);
    erreurChamp('code', null);
    const longueur = $('code').value.length;
    if ((longueur - longueurPrecedente >= 4 && longueur >= 6) || (longueur === 8 && longueurPrecedente === 7)) $('etape-code').requestSubmit();
    longueurPrecedente = longueur;
  });

  $('etape-code').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (verificationEnCours) return;
    const code = $('code').value;
    if (!/^\d{6,10}$/.test(code)) {
      erreurChamp('code', t('connexion.code_invalide'));
      return;
    }
    verificationEnCours = true;
    occuper('bouton-code', t('connexion.verification'));
    const { error } = await supabase.auth.verifyOtp({ email: emailSaisi, token: code, type: 'email' });
    liberer('bouton-code', t('connexion.valider'));
    verificationEnCours = false;
    if (error) {
      erreurChamp('code', /expired|invalid/i.test(error.message || '') ? t('connexion.code_invalide') : messageErreur(error, langueActive()));
      $('code').select();
      return;
    }
    // La suite se fait dans apresConnexion (événement SIGNED_IN)
  });

  $('renvoyer').addEventListener('click', async () => {
    $('renvoyer').disabled = true;
    const erreur = await envoyerCode(emailSaisi);
    if (erreur) { afficherMessage(erreur, 'erreur'); $('renvoyer').disabled = false; return; }
    afficherMessage(t('connexion.code_renvoye'), 'succes');
    lancerCompteARebours();
  });

  $('changer').addEventListener('click', () => {
    clearInterval(minuteurRenvoi);
    montrerEtape('etape-email');
    $('email').focus();
  });

  function lancerCompteARebours() {
    let restant = DELAI_RENVOI_S;
    const bouton = $('renvoyer');
    bouton.disabled = true;
    bouton.textContent = t('connexion.renvoyer_dans', { s: restant });
    clearInterval(minuteurRenvoi);
    minuteurRenvoi = setInterval(() => {
      restant -= 1;
      if (restant <= 0) {
        clearInterval(minuteurRenvoi);
        bouton.disabled = false;
        bouton.textContent = t('connexion.renvoyer');
      } else {
        bouton.textContent = t('connexion.renvoyer_dans', { s: restant });
      }
    }, 1000);
  }

  // -------------------------------------------------------------------------
  // Après connexion : compte suspendu, profil à compléter, ou redirection
  // -------------------------------------------------------------------------
  async function apresConnexion() {
    // Déjà en route vers la suite, suite déjà en cours (deux événements de
    // connexion rapprochés), ou profil en cours de saisie : rien à refaire
    if (redirectionEnCours || apresEnCours || !$('etape-profil').hidden) return;
    apresEnCours = true;
    try {
      await suiteConnexion();
    } finally {
      apresEnCours = false;
    }
  }

  async function suiteConnexion() {
    // Retour par le lien de l'e-mail d'une autre entrée (chauffeur,
    // administration) : cette entrée-là termine la connexion
    const suite = suiteDemandee();
    if (espace === 'client' && suite && Object.values(PAGES_ESPACES).some((page) => suite.pathname === RACINE + page)) {
      redirectionEnCours = true;
      location.replace(suite.pathname + suite.search);
      return;
    }

    let profil;
    try {
      profil = await profilConnecte();
    } catch (erreur) {
      afficherMessage(messageErreur(erreur, langueActive()), 'erreur');
      return;
    }
    if (!profil) return;
    if (profil.statut === 'bloque') {
      await supabase.auth.signOut({ scope: 'local' });
      montrerEtape('etape-email');
      erreurChamp('email', t('connexion.compte_bloque'));
      return;
    }
    if (espace === 'client') adopterLangueProfil(profil.langue);
    const { data: { session } } = await supabase.auth.getSession();
    const utilisateur = session ? session.user : null;
    await parrainageGoogle(utilisateur);

    // Première connexion : prénom et téléphone indispensables (le nom aussi
    // pour un chauffeur : il figure sur les feuilles de route)
    if (!profil.prenom || !profil.telephone || (nomObligatoire && !profil.nom)) {
      const google = nomsGoogle(utilisateur);
      const propose = {
        prenom: profil.prenom || (inscription && inscription.prenom) || google.prenom || '',
        nom: profil.nom || (inscription && inscription.nom) || google.nom || '',
        telephone: profil.telephone || (inscription && inscription.telephone) || ''
      };
      // Tout a déjà été saisi avec l'e-mail : enregistré sans étape de plus
      const telephone = telephoneInternational(propose.telephone);
      if (propose.prenom && telephone && (!nomObligatoire || propose.nom)) {
        const { error } = await supabase.from('profils')
          .update({ prenom: propose.prenom, nom: propose.nom, telephone, langue: langueActive() })
          .eq('id', profil.id);
        if (!error) {
          allerA(destination({ ...profil, ...propose, telephone }, suite));
          return;
        }
      }
      // Sinon : l'étape du profil, préremplie (Google, saisie de la première fois)
      $('prenom').value = propose.prenom;
      $('nom').value = propose.nom;
      $('telephone').value = propose.telephone ? telephoneLisible(propose.telephone) : '';
      montrerEtape('etape-profil');
      (!propose.prenom ? $('prenom') : (nomObligatoire && !propose.nom ? $('nom') : $('telephone'))).focus();
      $('etape-profil').dataset.profil = profil.id;
      etat.profil = profil;
      return;
    }
    allerA(destination(profil, suite));
  }

  // Prénom et nom d'un compte Google (métadonnées du compte de connexion)
  function nomsGoogle(utilisateur) {
    const m = (utilisateur && utilisateur.user_metadata) || {};
    const complet = String(m.full_name || m.name || '').trim();
    const prenom = String(m.given_name || complet.split(/\s+/)[0] || '').trim().slice(0, 80);
    const nom = String(m.family_name || (complet.includes(' ') ? complet.slice(complet.indexOf(' ') + 1) : '')).trim().slice(0, 80);
    return { prenom, nom };
  }

  // Lien d'invitation suivi d'une inscription avec Google (le code ne peut pas
  // partir avec la demande, comme pour l'e-mail) : appliqué au compte tout
  // juste créé ; déjà parrainé, code inconnu… : sans suite, sans message
  async function parrainageGoogle(utilisateur) {
    if (espace !== 'client' || !codeParrain || !utilisateur) return;
    if ((utilisateur.app_metadata || {}).provider !== 'google') return;
    if (Date.now() - Date.parse(utilisateur.created_at) > 15 * 60 * 1000) return;
    await supabase.rpc('appliquer_code_parrain', { p_code: codeParrain });
  }

  // -------------------------------------------------------------------------
  // Étape 3 : profil
  // -------------------------------------------------------------------------
  $('etape-profil').addEventListener('submit', async (e) => {
    e.preventDefault();
    const prenom = $('prenom').value.trim();
    const nom = $('nom').value.trim();
    const telephone = telephoneInternational($('telephone').value);
    erreurChamp('prenom', prenom ? null : t('profil.prenom_requis'));
    if ($('erreur-nom')) erreurChamp('nom', !nomObligatoire || nom ? null : t('profil.nom_requis'));
    erreurChamp('telephone', telephone ? null : t('profil.telephone_invalide'));
    if (!prenom || !telephone || (nomObligatoire && !nom)) return;

    occuper('bouton-profil', t('profil.enregistrement'));
    const { error } = await supabase
      .from('profils')
      .update({ prenom, nom, telephone, langue: langueActive() })
      .eq('id', $('etape-profil').dataset.profil);
    liberer('bouton-profil', t('profil.enregistrer'));
    if (error) { afficherMessage(messageErreur(error, langueActive()), 'erreur'); return; }
    allerA(destination({ ...etat.profil, prenom, nom, telephone }, suiteDemandee()));
  });

  function allerA(cible) {
    redirectionEnCours = true;
    location.replace(espace === 'client' ? lienAvecLangue(cible) : cible);
  }

  // -------------------------------------------------------------------------
  // Petits outils de la page
  // -------------------------------------------------------------------------
  function montrerEtape(id) {
    ['etape-email', 'etape-code', 'etape-profil'].forEach((etape) => { $(etape).hidden = etape !== id; });
  }

  function erreurChamp(champ, message) {
    const zone = $(`erreur-${champ}`);
    zone.hidden = !message;
    zone.textContent = message || '';
    $(champ).setAttribute('aria-invalid', String(!!message));
  }

  function occuper(id, texte) { $(id).disabled = true; $(id).textContent = texte; }
  function liberer(id, texte) { $(id).disabled = false; $(id).textContent = texte; }

  // Zone « Vouliez-vous dire … ? » sous l'adresse (créée ici : les trois
  // entrées du site en profitent sans changer leur page)
  function creerZoneCorrection() {
    const zone = document.createElement('p');
    zone.className = 'correction-email';
    zone.id = 'correction-email';
    zone.hidden = true;
    zone.setAttribute('role', 'status');
    $('erreur-email').after(zone);
    return zone;
  }

  function proposerCorrection(suggestion) {
    const bouton = document.createElement('button');
    bouton.type = 'button';
    bouton.className = 'lien-correction';
    bouton.id = 'corriger-email';
    bouton.textContent = suggestion;
    bouton.addEventListener('click', () => {
      $('email').value = suggestion;
      zoneCorrection.hidden = true;
      $('etape-email').requestSubmit();
    });
    const sinon = document.createElement('span');
    sinon.className = 'aide';
    sinon.textContent = t('connexion.suggestion_sinon');
    zoneCorrection.replaceChildren(`${t('connexion.suggestion')} `, bouton, t('connexion.suggestion_fin'), sinon);
    zoneCorrection.hidden = false;
    bouton.focus();
  }

  // Prénom, nom et téléphone de la première fois (espace client seulement) :
  // renvoie false si le téléphone est mal saisi
  function lireInscription() {
    if (!$('prenom-inscription')) return null;
    const prenom = $('prenom-inscription').value.trim().slice(0, 80);
    const nom = $('nom-inscription').value.trim().slice(0, 80);
    const saisie = $('telephone-inscription').value.trim();
    const telephone = saisie ? telephoneInternational(saisie) : null;
    erreurChamp('telephone-inscription', saisie && !telephone ? t('profil.telephone_invalide') : null);
    if (saisie && !telephone) { $('telephone-inscription').focus(); return false; }
    inscription = prenom || nom || telephone ? { prenom: prenom || null, nom: nom || null, telephone } : null;
    return inscription;
  }

  // « Continuer avec Google » : affiché seulement si Google est activé dans
  // Supabase (réglages publics de l'authentification)
  function initialiserGoogle() {
    signalerRetourEnErreur();
    const zone = $('connexion-rapide');
    if (!zone) return;
    fetch(`${SUPABASE_URL}/auth/v1/settings`, { headers: { apikey: SUPABASE_CLE_PUBLIQUE } })
      .then((reponse) => (reponse.ok ? reponse.json() : {}))
      .then((reglages) => { zone.hidden = !(reglages.external && reglages.external.google); })
      .catch(() => { zone.hidden = true; });
    $('bouton-google').addEventListener('click', async () => {
      $('bouton-google').disabled = true;
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: adresseRetour({ avecParrain: true }).href, queryParams: { prompt: 'select_account' } }
      });
      if (error) {
        $('bouton-google').disabled = false;
        afficherMessage(messageErreur(error, langueActive()), 'erreur');
      }
    });
  }

  // Retour sur la page avec une erreur d'authentification dans l'adresse :
  // lien de l'e-mail expiré ou déjà utilisé, connexion Google annulée ou
  // refusée. La page le dit au lieu de rester muette.
  function signalerRetourEnErreur() {
    const parametres = new URLSearchParams(`${location.search.slice(1)}&${location.hash.slice(1)}`);
    if (!parametres.get('error')) return;
    const message = parametres.get('error_code') === 'otp_expired' ? t('connexion.lien_expire') : t('connexion.retour_erreur');
    setTimeout(() => afficherMessage(message, 'info'), 0);
  }

  // -------------------------------------------------------------------------
  // Démarrage : déjà connecté (ou retour par le lien de l'e-mail) → la suite
  // -------------------------------------------------------------------------
  (async () => {
    const { data: { session } } = await supabase.auth.getSession();
    if (session) await apresConnexion();
    // Rappel exécuté pendant le traitement de la connexion : on diffère la
    // suite (appeler la bibliothèque à l'intérieur bloquerait la connexion)
    supabase.auth.onAuthStateChange((evenement) => {
      if (evenement === 'SIGNED_IN') setTimeout(apresConnexion, 0);
    });
  })();
}
