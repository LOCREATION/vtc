// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Position du chauffeur, envoyée à la base tant qu'il est en ligne ou en course
// -----------------------------------------------------------------------------
// - Point GPS envoyé dès qu'il a bougé de 25 m ou toutes les 20 s en
//   mouvement ; un « battement » toutes les 45 s même à l'arrêt, AVEC OU SANS
//   GPS : la base sait ainsi que l'application est ouverte, et le chauffeur
//   reçoit les demandes même quand la localisation est coupée ou lente
//   (signaler_position).
// - Précision : chaque point porte la précision donnée par le téléphone
//   (rayon en mètres). Un point très imprécis (repérage par antennes, plus
//   de 1 500 m) n'efface pas un bon point récent : c'était la cause des
//   positions « fausses » (voiture placée à plusieurs kilomètres).
// - Retour sur l'application (après Waze, Google Maps, l'écran éteint) : le
//   suivi GPS repart aussitôt, avec un battement immédiat.
// - Écran maintenu allumé (verrou d'écran) tant que l'application est
//   visible : un navigateur mis en veille cesse d'envoyer la position.
// - onEtat({ gps, precision, enLigne }) informe la page : gps = 'precis',
//   'approximatif', 'recherche', 'refuse' ou 'indisponible'.
// =============================================================================
import { supabase } from './supabase.js';
import { distanceKm } from './outils.js';

const DISTANCE_MIN_M = 25;
const INTERVALLE_MOUVEMENT_MS = 20000;
const BATTEMENT_MS = 45000;
const PRECISION_BONNE_M = 100;          // au-delà : position « approximative »
const PRECISION_MAX_M = 1500;           // au-delà : ignorée si un meilleur point récent existe
const POINT_RECENT_MS = 120000;

export class SuiviGps {
  constructor({ chauffeurId, onPosition = () => {}, onErreur = () => {}, onEtat = () => {} }) {
    this.chauffeurId = chauffeurId;
    this.onPosition = onPosition;
    this.onErreur = onErreur;
    this.onEtat = onEtat;
    this.surveillance = null;
    this.battement = null;
    this.verrou = null;
    this.derniere = null;          // dernier point GPS retenu
    this.dernierInstant = 0;       // heure de ce point (téléphone)
    this.dernierEnvoi = null;      // { lat, lng, instant }
    this.actif = false;
    this.etatGps = 'recherche';
    this.auRetour = () => {
      if (!this.actif) return;
      if (document.visibilityState === 'visible') {
        this.verrouillerEcran();
        this.relancerSurveillance();
        this.envoyerBattement(true);
      }
    };
  }

  demarrer() {
    if (this.actif) return;
    this.actif = true;
    this.relancerSurveillance();
    this.battement = setInterval(() => this.envoyerBattement(), BATTEMENT_MS);
    this.verrouillerEcran();
    document.addEventListener('visibilitychange', this.auRetour);
    window.addEventListener('pageshow', this.auRetour);
    this.envoyerBattement(true);
  }

  arreter() {
    this.actif = false;
    if (this.surveillance !== null && navigator.geolocation) navigator.geolocation.clearWatch(this.surveillance);
    clearInterval(this.battement);
    this.surveillance = null;
    document.removeEventListener('visibilitychange', this.auRetour);
    window.removeEventListener('pageshow', this.auRetour);
    if (this.verrou) { this.verrou.release().catch(() => {}); this.verrou = null; }
  }

  // Suivi GPS (re)démarré : après un retour sur l'application, certains
  // téléphones ont coupé le suivi sans prévenir
  relancerSurveillance() {
    if (!navigator.geolocation) { this.changerEtat('indisponible'); return; }
    if (this.surveillance !== null) navigator.geolocation.clearWatch(this.surveillance);
    this.surveillance = navigator.geolocation.watchPosition(
      (position) => this.recevoir(position),
      (erreur) => {
        if (erreur && erreur.code === 1) this.changerEtat('refuse');
        else if (!this.derniere) this.changerEtat('recherche');
        this.onErreur(erreur);
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 }
    );
  }

  changerEtat(gps) {
    this.etatGps = gps;
    this.onEtat({ gps, precision: this.derniere ? this.derniere.precision : null });
  }

  async verrouillerEcran() {
    try {
      if ('wakeLock' in navigator && !this.verrou && document.visibilityState === 'visible') {
        this.verrou = await navigator.wakeLock.request('screen');
        this.verrou.addEventListener('release', () => { this.verrou = null; });
      }
    } catch {
      // Verrou refusé (économie d'énergie) : l'application fonctionne, écran à garder allumé
    }
  }

  recevoir(position) {
    const { latitude, longitude, heading, speed, accuracy } = position.coords;
    const precision = Number.isFinite(accuracy) ? Math.round(accuracy * 10) / 10 : null;
    // Point très imprécis alors qu'un bon point est récent : ignoré
    if (precision !== null && precision > PRECISION_MAX_M && this.derniere
        && (this.derniere.precision ?? 0) <= PRECISION_BONNE_M && Date.now() - this.dernierInstant < POINT_RECENT_MS) {
      return;
    }
    this.derniere = {
      lat: latitude,
      lng: longitude,
      precision,
      cap: Number.isFinite(heading) && Number.isFinite(speed) && speed > 0.5 ? ((heading % 360) + 360) % 360 : null,
      vitesse: Number.isFinite(speed) && speed >= 0 ? Math.round(speed * 3.6 * 10) / 10 : null
    };
    this.dernierInstant = Date.now();
    this.changerEtat(precision !== null && precision > PRECISION_BONNE_M ? 'approximatif' : 'precis');
    this.onPosition(this.derniere);
    const precedent = this.dernierEnvoi;
    const deplacementM = precedent && Number.isFinite(precedent.lat) ? distanceKm(precedent.lat, precedent.lng, latitude, longitude) * 1000 : Infinity;
    const ecoule = precedent ? Date.now() - precedent.instant : Infinity;
    if (deplacementM >= DISTANCE_MIN_M || ecoule >= INTERVALLE_MOUVEMENT_MS) this.envoyer(this.derniere);
  }

  // Battement : le dernier point s'il est récent, sinon un simple signe de vie
  envoyerBattement(force = false) {
    if (!this.actif) return;
    if (!force && this.dernierEnvoi && Date.now() - this.dernierEnvoi.instant < BATTEMENT_MS - 1000) return;
    const recent = this.derniere && Date.now() - this.dernierInstant < POINT_RECENT_MS;
    this.envoyer(recent ? this.derniere : null);
  }

  async envoyer(p) {
    this.dernierEnvoi = p ? { lat: p.lat, lng: p.lng, instant: Date.now() } : { ...(this.dernierEnvoi || {}), instant: Date.now() };
    const parametres = p
      ? { p_lat: round6(p.lat), p_lng: round6(p.lng), p_precision: p.precision, p_cap: p.cap, p_vitesse: p.vitesse }
      : {};
    const { data, error } = await supabase.rpc('signaler_position', parametres);
    if (error) { this.onErreur(error); return; }
    this.onEtat({ gps: this.etatGps, precision: this.derniere ? this.derniere.precision : null, enLigne: data ? data.en_ligne : undefined });
  }
}

function round6(valeur) {
  return Math.round(valeur * 1e6) / 1e6;
}
