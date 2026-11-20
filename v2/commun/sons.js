// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Sons et vibrations de l'application (chauffeur et client)
// -----------------------------------------------------------------------------
// - Les navigateurs n'autorisent le son qu'après un geste de la personne
//   (toucher, clic, touche). Le son se débloque donc au PREMIER toucher
//   n'importe où sur la page, plus seulement sur « Activer le son ». Constat du
//   14 novembre 2026 : après un retour sur la page, le son des demandes
//   restait muet tant que le chauffeur ne touchait pas ce bouton précis.
// - Sons fabriqués sur place (aucun fichier à télécharger) :
//     demande   sonnerie forte, répétée tant que la demande attend (chauffeur)
//     message   double note brève (nouveau message dans une course)
//     statut    trois notes montantes (chauffeur trouvé, en route, arrivé…)
//     alerte    note grave (rappel, information importante)
// - Vibration en même temps sur les téléphones qui la permettent.
// - iPhone : le son suit le bouton « silencieux » du téléphone (réglage du
//   système, que le site ne peut pas changer).
// =============================================================================

const etat = { contexte: null, debloque: false, abonnes: new Set(), installe: false };

const VIBRATIONS = {
  demande: [500, 150, 500, 150, 500],
  message: [120, 80, 120],
  statut: [200, 100, 200],
  alerte: [300]
};

// Notes de chaque son : [décalage en secondes, fréquence en Hz, durée, volume]
const NOTES = {
  demande: [[0, 880, 0.22, 0.6], [0.25, 1174.7, 0.22, 0.6], [0.5, 880, 0.22, 0.6], [0.75, 1174.7, 0.3, 0.6]],
  message: [[0, 1318.5, 0.12, 0.35], [0.16, 1568, 0.16, 0.35]],
  statut: [[0, 659.3, 0.16, 0.4], [0.18, 830.6, 0.16, 0.4], [0.36, 987.8, 0.28, 0.4]],
  alerte: [[0, 523.3, 0.35, 0.45]]
};

function creerContexte() {
  if (etat.contexte) return etat.contexte;
  const Contexte = window.AudioContext || window.webkitAudioContext;
  if (!Contexte) return null;
  try {
    etat.contexte = new Contexte();
  } catch {
    etat.contexte = null;
  }
  return etat.contexte;
}

// Débloque le son (à appeler dans un geste ; sans effet s'il l'est déjà)
export function debloquerSon() {
  const contexte = creerContexte();
  if (!contexte) return false;
  try {
    if (contexte.state !== 'running') contexte.resume().then(prevenir).catch(() => {});
    // Une note muette jouée dans le geste : exigée par certains iPhone
    const oscillateur = contexte.createOscillator();
    const volume = contexte.createGain();
    volume.gain.value = 0.0001;
    oscillateur.connect(volume).connect(contexte.destination);
    oscillateur.start();
    oscillateur.stop(contexte.currentTime + 0.01);
  } catch {
    return false;
  }
  prevenir();
  return true;
}

function prevenir() {
  const pret = sonPret();
  if (pret !== etat.debloque) {
    etat.debloque = pret;
    etat.abonnes.forEach((rappel) => { try { rappel(pret); } catch { /* rappel défaillant */ } });
  }
}

// Le son est-il audible maintenant ?
export function sonPret() {
  return !!(etat.contexte && etat.contexte.state === 'running');
}

// Rappel quand le son devient audible (ou plus) : pour cacher ou montrer
// l'invitation « Touchez l'écran pour activer le son »
export function quandSonChange(rappel) {
  etat.abonnes.add(rappel);
  return () => etat.abonnes.delete(rappel);
}

// Joue un son (et vibre). Sans son débloqué : la vibration seule.
export function jouer(type = 'alerte') {
  if (navigator.vibrate) {
    try { navigator.vibrate(VIBRATIONS[type] || VIBRATIONS.alerte); } catch { /* vibration refusée */ }
  }
  const contexte = etat.contexte;
  if (!contexte || contexte.state !== 'running') return false;
  const debut = contexte.currentTime + 0.02;
  (NOTES[type] || NOTES.alerte).forEach(([decalage, frequence, duree, fort]) => {
    const oscillateur = contexte.createOscillator();
    const volume = contexte.createGain();
    oscillateur.type = type === 'demande' ? 'square' : 'sine';
    oscillateur.frequency.value = frequence;
    const t0 = debut + decalage;
    volume.gain.setValueAtTime(0.0001, t0);
    volume.gain.exponentialRampToValueAtTime(type === 'demande' ? fort * 0.5 : fort, t0 + 0.02);
    volume.gain.exponentialRampToValueAtTime(0.0001, t0 + duree);
    oscillateur.connect(volume).connect(contexte.destination);
    oscillateur.start(t0);
    oscillateur.stop(t0 + duree + 0.02);
  });
  return true;
}

// Arrête toute vibration en cours
export function arreterVibration() {
  if (navigator.vibrate) {
    try { navigator.vibrate(0); } catch { /* sans effet */ }
  }
}

// Premier geste n'importe où sur la page → son débloqué. Au retour sur la
// page, le navigateur peut avoir suspendu le son : il reprend au premier
// geste suivant (et tout de suite quand le navigateur l'accepte).
export function installerSons() {
  if (etat.installe) return;
  etat.installe = true;
  const geste = () => debloquerSon();
  ['pointerdown', 'touchend', 'keydown', 'click'].forEach((type) =>
    document.addEventListener(type, geste, { capture: true, passive: true }));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !etat.contexte) return;
    if (etat.contexte.state !== 'running') etat.contexte.resume().then(prevenir).catch(() => {});
    setTimeout(prevenir, 300);
  });
}
