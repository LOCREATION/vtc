// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Repères de la carte (Leaflet), communs au client et au chauffeur
// -----------------------------------------------------------------------------
// - Voiture vue de dessus, tournée dans le sens de la route (cap du GPS, ou
//   déduit des deux dernières positions), qui glisse d'un point à l'autre au
//   lieu de sauter.
// - Personnage : le client, là où il se trouve (position partagée pendant
//   l'approche) ou à son point de départ ; halo animé quand la position est
//   en direct.
// - Drapeau : l'arrivée ; pastille : les arrêts.
// - Cercle de précision : la zone où se trouve vraiment le téléphone quand le
//   GPS est approximatif (au-delà de 30 m).
// Les couleurs viennent des styles communs (commun/styles.css).
// =============================================================================

const SVG_VOITURE = '<svg viewBox="0 0 40 40" aria-hidden="true">'
  + '<rect x="11" y="4" width="18" height="32" rx="7" fill="currentColor"/>'
  + '<rect x="13.5" y="10" width="13" height="7" rx="2.5" fill="#E8EEF7"/>'
  + '<rect x="13.5" y="26" width="13" height="5" rx="2" fill="#E8EEF7" opacity=".85"/>'
  + '<rect x="9" y="12" width="3" height="5" rx="1.2" fill="currentColor"/>'
  + '<rect x="28" y="12" width="3" height="5" rx="1.2" fill="currentColor"/>'
  + '<rect x="14" y="4.6" width="3.2" height="2" rx="1" fill="#F7D774"/>'
  + '<rect x="22.8" y="4.6" width="3.2" height="2" rx="1" fill="#F7D774"/>'
  + '</svg>';

const SVG_PERSONNE = '<svg viewBox="0 0 40 48" aria-hidden="true">'
  + '<path d="M20 47c-1.2-5.5-13-14.5-13-25a13 13 0 0 1 26 0c0 10.5-11.8 19.5-13 25z" fill="currentColor"/>'
  + '<circle cx="20" cy="16" r="4.6" fill="#FFFFFF"/>'
  + '<path d="M11.8 28.5c1.2-4.6 4.5-7 8.2-7s7 2.4 8.2 7a12 12 0 0 1-16.4 0z" fill="#FFFFFF"/>'
  + '</svg>';

const SVG_DRAPEAU = '<svg viewBox="0 0 32 40" aria-hidden="true">'
  + '<rect x="6" y="4" width="2.6" height="34" rx="1.3" fill="currentColor"/>'
  + '<path d="M8.6 5h17l-4 6 4 6h-17z" fill="currentColor"/>'
  + '<path d="M12 7h3v3h-3zm6 0h3v3h-3zm-3 3h3v3h-3zm6 0h2.5v3H21zm-9 3h3v3h-3zm6 0h3v3h-3z" fill="#FFFFFF" opacity=".9"/>'
  + '</svg>';

export function iconeVoiture(L, { moi = false } = {}) {
  return L.divIcon({
    className: 'carte-icone',
    html: `<div class="carte-voiture${moi ? ' carte-voiture-moi' : ''}"><div class="carte-voiture-corps">${SVG_VOITURE}</div></div>`,
    iconSize: [44, 44], iconAnchor: [22, 22]
  });
}

export function iconePersonne(L, { direct = false } = {}) {
  return L.divIcon({
    className: 'carte-icone',
    html: `<div class="carte-personne${direct ? ' carte-personne-direct' : ''}">${SVG_PERSONNE}</div>`,
    iconSize: [40, 48], iconAnchor: [20, 46]
  });
}

export function iconeDestination(L) {
  return L.divIcon({ className: 'carte-icone', html: `<div class="carte-destination">${SVG_DRAPEAU}</div>`, iconSize: [32, 40], iconAnchor: [7, 38] });
}

export function iconeArret(L) {
  return L.divIcon({ className: 'carte-icone', html: '<div class="carte-arret"></div>', iconSize: [16, 16], iconAnchor: [8, 8] });
}

const rad = (d) => (d * Math.PI) / 180;

// Cap (en degrés, 0 = nord) pour aller de a à b
export function capEntre(a, b) {
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

// Distance en mètres (approximation suffisante à l'échelle d'une ville)
function metres(a, b) {
  const x = rad(b.lng - a.lng) * Math.cos(rad((a.lat + b.lat) / 2));
  const y = rad(b.lat - a.lat);
  return Math.sqrt(x * x + y * y) * 6371000;
}

// Repère qui se déplace en douceur et, pour une voiture, s'oriente.
//   const voiture = new RepereMobile(L, carte, iconeVoiture(L));
//   voiture.placer(lat, lng, cap);   // cap facultatif (sinon déduit)
export class RepereMobile {
  constructor(L, carte, icone, { tourner = true } = {}) {
    this.L = L;
    this.carte = carte;
    this.icone = icone;
    this.tourner = tourner;
    this.marqueur = null;
    this.cap = null;
    this.animation = null;
    this.cercle = null;
  }

  placer(lat, lng, cap = null, precision = null) {
    const cible = { lat: Number(lat), lng: Number(lng) };
    if (!Number.isFinite(cible.lat) || !Number.isFinite(cible.lng)) return;
    if (!this.marqueur) {
      this.marqueur = this.L.marker([cible.lat, cible.lng], { icon: this.icone, keyboard: false, zIndexOffset: 500 }).addTo(this.carte);
    } else {
      const depart = this.marqueur.getLatLng();
      const ecart = metres(depart, cible);
      if (cap === null && ecart > 8) cap = capEntre(depart, cible);
      if (ecart > 3000 || document.hidden) this.marqueur.setLatLng([cible.lat, cible.lng]);
      else if (ecart > 0.5) this.glisser(depart, cible);
    }
    if (this.tourner && Number.isFinite(cap)) this.orienter(cap);
    this.precision(cible, precision);
  }

  glisser(depart, cible, duree = 1200) {
    cancelAnimationFrame(this.animation);
    const t0 = performance.now();
    const pas = (t) => {
      const k = Math.min(1, (t - t0) / duree);
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      this.marqueur.setLatLng([depart.lat + (cible.lat - depart.lat) * e, depart.lng + (cible.lng - depart.lng) * e]);
      if (k < 1) this.animation = requestAnimationFrame(pas);
    };
    this.animation = requestAnimationFrame(pas);
  }

  orienter(cap) {
    this.cap = cap;
    const corps = this.marqueur && this.marqueur.getElement() && this.marqueur.getElement().querySelector('.carte-voiture-corps');
    if (corps) corps.style.transform = `rotate(${Math.round(cap)}deg)`;
  }

  precision(point, rayon) {
    const r = Number(rayon);
    if (!Number.isFinite(r) || r <= 30) {
      if (this.cercle) { this.cercle.remove(); this.cercle = null; }
      return;
    }
    if (!this.cercle) {
      this.cercle = this.L.circle([point.lat, point.lng], { radius: r, className: 'carte-precision', interactive: false }).addTo(this.carte);
    } else {
      this.cercle.setLatLng([point.lat, point.lng]);
      this.cercle.setRadius(r);
    }
  }

  changerIcone(icone) {
    this.icone = icone;
    if (this.marqueur) {
      this.marqueur.setIcon(icone);
      if (this.cap !== null) this.orienter(this.cap);
    }
  }

  position() {
    return this.marqueur ? this.marqueur.getLatLng() : null;
  }

  retirer() {
    cancelAnimationFrame(this.animation);
    if (this.marqueur) this.marqueur.remove();
    if (this.cercle) this.cercle.remove();
    this.marqueur = null;
    this.cercle = null;
  }
}
