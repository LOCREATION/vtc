// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Adresse e-mail saisie à la connexion : fautes de frappe et domaine qui
// n'existe pas, repérés AVANT d'envoyer le code (un code envoyé à une adresse
// fausse n'arrive jamais, et la personne abandonne son inscription).
// -----------------------------------------------------------------------------
//   - suggestionEmail(email) : « claire@gmial.com » → « claire@gmail.com »
//     (messageries courantes, fautes fréquentes et erreurs d'une ou deux
//     lettres), ou null ; une messagerie d'un autre pays (« hotmail.be »,
//     « yahoo.de », « protonmail.ch ») n'est pas prise pour une faute ;
//   - domaineInexistant(domaine) : vrai seulement si le DNS répond que le
//     domaine n'existe pas (« nom@locreaction.site ») ; toute autre réponse,
//     une panne ou une réponse trop lente laissent passer l'adresse.
//     Seul le domaine part vers le résolveur DNS public (jamais l'adresse
//     entière), et jamais pour une messagerie connue.
// =============================================================================

// Messageries courantes en France (et quelques internationales)
const DOMAINES_CONNUS = [
  'gmail.com', 'googlemail.com', 'hotmail.com', 'hotmail.fr', 'outlook.com', 'outlook.fr', 'live.com', 'live.fr', 'msn.com',
  'yahoo.com', 'yahoo.fr', 'icloud.com', 'me.com', 'mac.com', 'orange.fr', 'wanadoo.fr', 'free.fr', 'sfr.fr', 'neuf.fr',
  'laposte.net', 'bbox.fr', 'aol.com', 'aol.fr', 'gmx.fr', 'gmx.com', 'protonmail.com', 'proton.me', 'numericable.fr',
  'club-internet.fr', 'noos.fr'
];
const CONNUS = new Set(DOMAINES_CONNUS);

// Fautes fréquentes que la distance entre les mots ne suffit pas à corriger
const CORRECTIONS = {
  'gmail.fr': 'gmail.com', 'gmail.co': 'gmail.com', 'gmail.cm': 'gmail.com', 'gmail.con': 'gmail.com', 'gmail.om': 'gmail.com',
  'gmail.cpm': 'gmail.com', 'gmail.comm': 'gmail.com', 'g.mail.com': 'gmail.com', 'gmail.com.fr': 'gmail.com',
  'hotmail.co': 'hotmail.com', 'hotmail.con': 'hotmail.com', 'outlook.con': 'outlook.com', 'icloud.fr': 'icloud.com',
  'yahoo.con': 'yahoo.com', 'orange.com': 'orange.fr', 'free.com': 'free.fr', 'sfr.com': 'sfr.fr', 'laposte.fr': 'laposte.net',
  'wanadoo.com': 'wanadoo.fr'
};

// Distance entre deux mots (insertions, suppressions, remplacements, deux
// lettres inversées) : « gmial » / « gmail » = 1
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cout = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cout);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

// Adresse corrigée proposée, ou null (adresse sans faute apparente)
export function suggestionEmail(email) {
  const adresse = String(email || '').trim().toLowerCase();
  const arobase = adresse.lastIndexOf('@');
  if (arobase < 1) return null;
  const local = adresse.slice(0, arobase);
  const domaine = adresse.slice(arobase + 1);
  if (!domaine || CONNUS.has(domaine)) return null;
  if (CORRECTIONS[domaine]) return `${local}@${CORRECTIONS[domaine]}`;
  // La messagerie connue la plus proche : une lettre d'écart (« gmial.com »,
  // « hotmial.fr », « outlok.fr », « yaho.fr »), ou deux pour un nom assez
  // long (« gmaill.con »)
  let meilleur = null;
  let ecart = Infinity;
  for (const connu of DOMAINES_CONNUS) {
    const e = distance(domaine, connu);
    if (e < ecart) { ecart = e; meilleur = connu; }
  }
  if (ecart === 2 && memeNomAutrePays(domaine, meilleur)) return null;
  return ecart === 1 || (ecart === 2 && domaine.length >= 8) ? `${local}@${meilleur}` : null;
}

// Même messagerie, extension d'un autre pays (« hotmail.be » / « hotmail.fr ») :
// une vraie adresse, pas une faute de frappe
function memeNomAutrePays(domaine, connu) {
  const nom = domaine.slice(0, domaine.lastIndexOf('.'));
  const extension = domaine.slice(domaine.lastIndexOf('.') + 1);
  return nom === connu.slice(0, connu.lastIndexOf('.')) && /^[a-z]{2}$/.test(extension);
}

// Domaine qui n'existe pas (réponse NXDOMAIN du DNS) : vrai ; sinon faux
const reponses = new Map();
export async function domaineInexistant(domaine) {
  const nom = String(domaine || '').trim().toLowerCase();
  if (!nom || CONNUS.has(nom)) return false;
  if (reponses.has(nom)) return reponses.get(nom);
  const controle = new AbortController();
  const minuteur = setTimeout(() => controle.abort(), 2500);
  try {
    const reponse = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(nom)}&type=MX`, {
      headers: { accept: 'application/dns-json' }, signal: controle.signal, credentials: 'omit', referrerPolicy: 'no-referrer'
    });
    if (!reponse.ok) return false;
    const inexistant = (await reponse.json()).Status === 3;      // 3 : NXDOMAIN, le domaine n'existe pas
    reponses.set(nom, inexistant);
    return inexistant;
  } catch {
    return false;                                               // réseau coupé, réponse trop lente : on laisse passer
  } finally {
    clearTimeout(minuteur);
  }
}
