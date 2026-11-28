// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Administration : RH et paie — bulletin de paie imprimable
// -----------------------------------------------------------------------------
// (?bulletin=…) Le bulletin tel que calculé et validé par la base, dans la
// mise en page du bulletin de paye modèle (une page A4), en version
// LOC RÉACTION :
//   - en-tête : « Bulletin de paye », employeur et adresse du siège, mention
//     « à conserver… sans limitation de durée », logo ; n° URSSAF, RCS et
//     SIRET, code APE ; mois et période ; matricule, n° de Sécurité sociale,
//     nom du salarié ; emploi ;
//   - informations : statut (contrat ou mandat social), entrée, convention
//     collective, salaire mensuel, taux horaire exact, temps travaillé,
//     plafond de la Sécurité sociale, page ;
//   - tableau à 8 colonnes (code paie, libellé, origine, montant ou base,
//     taux salarial, montant salarié, taux employeur, montant employeur),
//     filets verticaux jusqu'au pied : rémunération, salaire brut, cotisations
//     par risque (santé, accidents du travail, retraite, famille, assurance
//     chômage, autres contributions de l'employeur, CSG et CRDS,
//     exonérations), total des cotisations, net imposable, net social,
//     congés, net à payer avant impôt, prélèvement à la source et son cumul,
//     éléments après le net ;
//   - pied : salaire brut et net imposable (mois et année), net à payer et
//     date du virement, total versé par l'employeur, allègements ; « €=EUROS »
//     et rubrique du site service-public.fr ;
//   - au-dessus (jamais imprimé) : état, contrôles, actions (modifier ou
//     valider un brouillon, noter la remise, voir le PDF remis).
// Lecture : admin_document_bulletin (le salarié, lui, lit ses bulletins
// validés depuis son espace : ../../chauffeur/document/document.js).
// =============================================================================
import { supabase } from '../../commun/supabase.js';
import { el, afficherMessage } from '../../commun/outils.js';
import { RACINE } from '../../commun/config.js';
import { lienAdmin } from '../commun/admin.js';
import { messageErreurAdmin, dateCourte, boutonAction, confirmer, ouvrirPiece, siretLisible } from '../commun/composants.js';
import { barreDocument } from '../commun/documents.js';
import { STATUTS_BULLETIN, TYPES_CONTRAT, pastille, decimal, montant, deMois, nssLisible } from './commun-rh.js';
import { remettreBulletin } from './bulletins.js';

const $ = (id) => document.getElementById(id);

export async function ouvrirBulletin(id) {
  $('onglets').hidden = true;
  if (!/^[0-9a-f-]{36}$/i.test(id)) { introuvable(); return; }
  const { data: d, error } = await supabase.rpc('admin_document_bulletin', { p_bulletin: id });
  if (error) {
    if (/introuvable/i.test(error.message || '')) introuvable();
    else $('contenu').replaceChildren(el('p', { classe: 'alerte', texte: messageErreurAdmin(error) }));
    return;
  }
  const c = d.calcul;
  const s = c.salarie;
  document.title = `Bulletin de paie ${deMois(d.periode)}, ${s.prenom} ${s.nom}, LOC RÉACTION`;
  $('titre-page').textContent = `Bulletin ${deMois(d.periode)} · ${s.prenom} ${s.nom}`;
  $('entete-actions').replaceChildren(
    el('a', { classe: 'bouton bouton-secondaire bouton-petit', href: lienAdmin(`rh/?vue=bulletins&periode=${d.periode}`), texte: `Bulletins ${deMois(d.periode)}` }),
    el('a', { classe: 'bouton bouton-secondaire bouton-petit', href: lienAdmin(`rh/?salarie=${d.salarie_id}`), texte: 'Dossier' }));
  $('contenu').replaceChildren(barreDocument(...actions(d)), suivi(d), documentBulletin(d));
}

function introuvable() {
  $('contenu').replaceChildren(el('section', { classe: 'carte-admin' },
    el('p', { texte: 'Bulletin introuvable.' }), el('a', { href: lienAdmin('rh/?vue=bulletins'), texte: 'Retour aux bulletins' })));
}

function actions(d) {
  const c = d.calcul;
  const bloquants = c.controles.filter((x) => x.niveau === 'bloquant').length;
  if (d.statut === 'brouillon') {
    return [
      el('a', { classe: 'bouton bouton-secondaire bouton-petit', href: lienAdmin(`rh/?preparer=${d.salarie_id}&periode=${d.periode}`), texte: 'Modifier' }),
      bloquants ? null : boutonAction('Valider', async () => {
        const ok = await confirmer({ titre: 'Valider ce bulletin ?', texte: `Net à payer ${montant(c.net_a_payer)}. Il est recalculé avec les paramètres du moment, puis figé.`, libelle: 'Valider' });
        if (!ok) return;
        const { error } = await supabase.rpc('admin_valider_bulletin', { p_bulletin: d.id });
        if (error) { afficherMessage(messageErreurAdmin(error), 'erreur'); return; }
        afficherMessage('Bulletin validé.', 'succes');
        ouvrirBulletin(d.id);
      }, 'bouton-principal')
    ];
  }
  return [
    boutonAction(d.statut === 'valide' ? 'Remis au salarié' : 'Remplacer le PDF remis', async () => {
      const fait = await remettreBulletin({ id: d.id, salarieId: d.salarie_id, nom: `${c.salarie.prenom} ${c.salarie.nom}`, periode: d.periode });
      if (fait) { afficherMessage('Bulletin noté comme remis.', 'succes'); ouvrirBulletin(d.id); }
    }),
    d.pdf_chemin ? boutonAction('PDF remis', async () => {
      try { await ouvrirPiece('paie', d.pdf_chemin); } catch (erreur) { afficherMessage(messageErreurAdmin(erreur), 'erreur'); }
    }) : null
  ];
}

// Au-dessus du document (jamais imprimé) : état et contrôles
function suivi(d) {
  const c = d.calcul;
  const ordre = { bloquant: 0, attention: 1, info: 2 };
  const controles = [...c.controles].sort((a, b) => ordre[a.niveau] - ordre[b.niveau]);
  return el('section', { classe: 'carte-admin non-imprimable', 'aria-label': 'Suivi du bulletin' },
    el('p', {}, 'État : ', pastille(STATUTS_BULLETIN, d.statut),
      d.valide_le ? ` · validé le ${dateCourte(d.valide_le)}${d.valide_par_nom ? ` par ${d.valide_par_nom}` : ''}` : ' · brouillon : recalculé à chaque enregistrement'),
    controles.length ? el('ul', { classe: 'liste-controles' }, ...controles.map((x) => el('li', { dataset: { niveau: x.niveau } },
      el('span', { classe: 'controle-niveau', texte: { bloquant: 'Bloquant', attention: 'Attention', info: 'Info' }[x.niveau] }),
      el('span', { texte: x.message })))) : el('p', { classe: 'texte-vert', texte: 'Tous les montants ont été revérifiés : aucun point à signaler.' }));
}

// #############################################################################
// DOCUMENT IMPRIMABLE : LA MISE EN PAGE DU BULLETIN MODÈLE
// #############################################################################
// Nombres comme sur le modèle : virgule décimale, pas de séparateur de
// milliers (« 2531,48 », « -217,91 »), taux à 3 décimales (« 6,900 % »),
// heures à 3 décimales (« 151,670 h »).
const vide = (v) => v === null || v === undefined || v === '';
const nb = (v, d = 2) => (vide(v) ? '' : Number(v).toFixed(d).replace('.', ','));
const negatif = (v) => (vide(v) || !Number(v) ? '' : nb(-Number(v)));
const euros = (v) => `${nb(v || 0)} €`;
const heures3 = (v) => `${nb(v, 3)} h`;
function tx(v) {
  if (vide(v) || !Number(v)) return '';
  const n = Math.abs(Number(v));
  return `${n.toFixed(Math.round(n * 1000) / 1000 === n ? 3 : 4).replace('.', ',')} %`;
}
const somme = (lignes, cle) => Math.round(lignes.reduce((n, l) => n + Number(l[cle] || 0) * 100, 0)) / 100;
const majuscules = (texte) => String(texte || '').toLocaleUpperCase('fr-FR');

// Codes de paie (colonne « CODE PAIE ») : rémunération et nets ; les
// cotisations n'en portent pas, comme sur le modèle
const CODES = {
  salaire_base: '1000', entree_sortie: '1010', absence: '1100', heures_sup_25: '1200', heures_sup_50: '1210',
  heures_comp_10: '1220', heures_comp_25: '1230', prime: '1300', avantage_nature: '1400'
};
const CODES_APRES_NET = { avantage_nature: '8100', non_soumis: '8200', acompte: '8300' };
const LIGNES_EN_HEURES = ['salaire_base', 'absence', 'heures_sup_25', 'heures_sup_50', 'heures_comp_10', 'heures_comp_25'];

// Sections de cotisations du modèle : un risque d'une seule ligne (accidents
// du travail, famille) s'écrit sur la ligne de son titre
const SECTIONS_MODELE = [
  { code: 'sante', titre: '- Santé' },
  { code: 'accidents_travail', titre: '- Accidents du travail-maladies professionnelles', surTitre: true },
  { code: 'retraite', titre: '- Retraite' },
  { code: 'famille', titre: '- Famille', surTitre: true },
  { code: 'chomage', titre: '- Assurance chômage' }
];

// Colonnes du tableau (largeurs du modèle ; le libellé un peu plus large,
// pris sur les colonnes des taux) et position de leurs filets
const COLONNES = [4.67, 37.34, 7.73, 9.03, 9.9, 10.78, 9.9, 10.65];
const ENTETES = [['Code', 'paie'], ['Libellé'], ['Origine'], ['Montant ou', 'base'], ['Mont. unit.', 'ou tx sal.'],
  ['Montant', 'salarié'], ['Mont. unit.', 'ou tx emp.'], ['Montant', 'employeur']];
const colonnes = () => el('colgroup', {}, ...COLONNES.map((l) => el('col', { style: `width: ${l}%` })));

export function documentBulletin(d) {
  const c = d.calcul;
  const s = c.salarie;
  const so = c.societe;
  const brouillon = d.statut === 'brouillon';
  const article = el('article', { classe: `bp${brouillon ? ' bp-brouillon' : ''}`, 'aria-label': `Bulletin de paie ${deMois(d.periode)}` },
    brouillon ? el('p', { classe: 'bp-filigrane', 'aria-hidden': 'true' }, el('span', { texte: 'Brouillon – non valable' })) : null,
    enTete(so),
    identites(d, c, s, so),
    informations(c, s),
    tableau(c, s),
    pied(c),
    el('p', { classe: 'bp-euros', texte: '€=EUROS' }),
    el('p', { classe: 'bp-service' }, 'Rubrique dédiée au bulletin de paie sur le site ', el('strong', { texte: 'www.service-public.fr' })));
  return el('div', { classe: 'bp-cadre' }, article);
}

// En-tête : « Bulletin de paye », employeur, mention de conservation, logo
function enTete(so) {
  return el('header', { classe: 'bp-haut' },
    el('div', { classe: 'bp-employeur' },
      el('p', { classe: 'bp-marque' }, el('span', { classe: 'bp-carre', 'aria-hidden': 'true' }), 'Bulletin de paye'),
      el('strong', { classe: 'bp-raison', texte: so.raison_sociale }),
      so.adresse ? el('span', { texte: so.adresse }) : null,
      el('span', { texte: [so.code_postal, majuscules(so.ville)].filter(Boolean).join(' ') })),
    el('p', { classe: 'bp-conserver' }, 'à conserver par le bénéficiaire', el('br'), 'sans limitation de durée'),
    el('img', { classe: 'bp-logo', src: `${RACINE}commun/img/logo.svg`, alt: so.raison_sociale, width: '120', height: '60' }));
}

// Identifiants de l'employeur (gauche) ; mois, période et salarié (droite)
function identites(d, c, s, so) {
  const greffe = /RCS\s+([^\d]+?)\s*\d/i.exec(so.rcs || '');
  const civilite = { Madame: 'MME', Monsieur: 'M.' }[s.civilite] || '';
  return el('div', { classe: 'bp-milieu' },
    el('div', { classe: 'bp-ids' },
      el('p', {}, el('b', { texte: 'N° D\'IMMATRICULATION URSSAF' }), so.numero_urssaf || ''),
      el('p', {}, el('b', { texte: greffe ? `RCS ${majuscules(greffe[1])} (SIRET)` : 'SIRET' }), siretLisible(so.siret),
        el('b', { classe: 'bp-ape', texte: 'CODE APE' }), so.code_ape || ''),
      el('p', { classe: 'bp-emploi', texte: s.emploi })),
    el('div', { classe: 'bp-droite' },
      el('p', { classe: 'bp-periode', texte: `MOIS ${majuscules(deMois(d.periode))}` }),
      el('p', { classe: 'bp-periode', texte: `PÉRIODE DU ${dateCourte(c.du)} AU ${dateCourte(c.au)}` }),
      el('div', { classe: 'bp-salarie' },
        el('p', { classe: 'bp-numeros' }, el('span', { texte: s.matricule }),
          el('span', { texte: s.numero_securite_sociale ? `N° SS ${nssLisible(s.numero_securite_sociale)}` : '' })),
        el('p', { classe: 'bp-nom', texte: `${civilite ? `${civilite} ` : ''}${majuscules(s.nom)} ${majuscules(s.prenom)}` }),
        s.qualification ? el('p', { texte: majuscules(s.qualification) }) : null,
        s.adresse ? el('p', { texte: majuscules(s.adresse) }) : null,
        s.adresse ? el('p', { texte: majuscules([s.code_postal, s.ville].filter(Boolean).join(' ')) }) : null,
        s.lieu_travail && !s.adresse ? el('p', { texte: majuscules(s.lieu_travail) }) : null)));
}

// Informations du salarié, libellés en gras, comme sur le modèle
function informations(c, s) {
  const mandat = s.mandat || s.type_contrat === 'mandat';
  const accord = s.civilite === 'Madame' ? 'E' : '';
  const statut = mandat ? `MANDAT SOCIAL, ASSIMILÉ${accord} SALARIÉ${accord}`
    : `${majuscules(TYPES_CONTRAT[s.type_contrat] || s.type_contrat)} ${s.temps === 'partiel' ? 'TEMPS PARTIEL' : 'TEMPS PLEIN'}, ${s.cadre ? 'CADRE' : 'NON CADRE'}`;
  const info = (libelle, valeur) => el('p', {}, el('b', { texte: `${libelle} :` }), valeur);
  const temps = Number(c.heures.contrat) / 151.67 * 100;
  return el('div', { classe: 'bp-infos' },
    s.niveau || s.coefficient
      ? el('p', { classe: 'bp-infos-large' }, el('b', { texte: 'NIVEAU :' }), [s.niveau, s.coefficient ? `COEFFICIENT ${s.coefficient}` : null].filter(Boolean).join(' · '))
      : null,
    el('p', { classe: 'bp-infos-large' }, el('b', { texte: 'STATUT :' }), statut),
    el('p', { classe: 'bp-infos-large' }, el('b', { texte: 'CONVENTION COLLECTIVE :' }), majuscules(s.convention_collective || '')),
    info('DATE D\'ENTRÉE', dateCourte(s.date_entree)),
    info('TAUX HORAIRE', decimal(c.taux_horaire, 4, 6).replace(/\s/g, '')),
    el('span', {}),
    info('SALAIRE MENSUEL', nb(c.salaire_base)),
    info('PLAFOND SÉCURITÉ SOCIALE', nb(c.constantes.plafond_applique ?? c.constantes.plafond_mensuel)),
    el('span', {}),
    info('TEMPS TRAVAILLÉ', `${nb(Math.min(temps, 100))}% (${nb(c.heures.contrat)} H)`),
    el('span', {}),
    el('p', { classe: 'bp-page', texte: 'PAGE : 1' }));
}

// Une ligne du tableau
function rangee({ code = '', libelle = '', origine = '', base = '', txSal = '', sal = '', txEmp = '', emp = '', classe = null }) {
  return el('tr', { classe },
    el('td', { texte: code }), el('td', { texte: libelle }), el('td', { classe: 'c', texte: origine }),
    el('td', { classe: 'd', texte: base }), el('td', { classe: 'd', texte: txSal }), el('td', { classe: 'd', texte: sal }),
    el('td', { classe: 'd', texte: txEmp }), el('td', { classe: 'd', texte: emp }));
}
const espace = () => el('tr', { classe: 'bp-espace', 'aria-hidden': 'true' }, el('td', { colspan: '8' }));

// Ligne de cotisation : montants retenus en négatif, comme sur le modèle
const cotisation = (l, libelle = l.libelle, classe = null) => rangee({
  libelle, base: nb(l.base), classe,
  txSal: l.unite === 'euro_heure' ? '' : tx(l.taux_salarial), sal: negatif(l.montant_salarial),
  txEmp: l.unite === 'euro_heure' ? nb(Math.abs(l.taux_patronal), 3) : tx(l.taux_patronal), emp: negatif(l.montant_patronal)
});

function tableau(c, s) {
  const mandat = s.mandat || s.type_contrat === 'mandat';
  const lignes = [espace()];

  // Rémunération brute
  c.remuneration.forEach((r) => lignes.push(rangee({
    code: CODES[r.code] || '', libelle: r.detail ? `${r.libelle} (${r.detail})` : r.libelle,
    base: vide(r.base) ? '' : LIGNES_EN_HEURES.includes(r.code) ? heures3(r.base) : nb(r.base),
    txSal: vide(r.taux) ? '' : decimal(r.taux, 4, 6).replace(/\s/g, ''), sal: nb(r.montant)
  })));
  lignes.push(espace(), rangee({ code: '2000', libelle: '*** Salaire brut ***', sal: nb(c.brut), classe: 'bp-gras' }), espace());

  // Cotisations par risque
  for (const section of SECTIONS_MODELE) {
    const lignesSection = c.cotisations.filter((l) => l.section === section.code);
    if (!lignesSection.length) {
      if (section.code === 'chomage' && mandat) {
        lignes.push(rangee({ libelle: section.titre, classe: 'bp-gras' }),
          rangee({ libelle: 'Non due (mandataire social)' }));
      }
      continue;
    }
    if (section.surTitre && lignesSection.length === 1) {
      lignes.push(cotisation(lignesSection[0], section.titre, 'bp-gras'));
    } else {
      lignes.push(rangee({ libelle: section.titre, classe: 'bp-gras' }));
      lignesSection.forEach((l) => lignes.push(cotisation(l)));
    }
  }
  const autres = c.cotisations.filter((l) => l.section === 'autres');
  if (autres.length) {
    lignes.push(rangee({ libelle: 'Autres contributions dues par l\'employeur', classe: 'bp-gras',
      sal: negatif(somme(autres, 'montant_salarial')), emp: negatif(somme(autres, 'montant_patronal')) }));
  }
  c.cotisations.filter((l) => l.section === 'csg_crds').forEach((l) => lignes.push(cotisation(l, l.libelle, 'bp-gras')));
  const exoPatronales = somme(c.allegements, 'montant_patronal');
  const exoSalariales = somme(c.allegements, 'montant_salarial');
  if (exoPatronales) lignes.push(rangee({ libelle: 'Exonérations de cotisations employeur', classe: 'bp-gras', emp: negatif(exoPatronales) }));
  if (exoSalariales) lignes.push(rangee({ libelle: 'Exonérations de cotisations salariales', classe: 'bp-gras', sal: negatif(exoSalariales) }));
  lignes.push(espace(), rangee({ libelle: 'Total des cotisations et contributions', classe: 'bp-gras',
    sal: negatif(c.totaux.cotisations_salariales), emp: negatif(c.totaux.cotisations_patronales) }));
  const santePatronale = somme(c.cotisations.filter((l) => l.protection === 'sante'), 'montant_patronal');
  if (santePatronale) lignes.push(rangee({ libelle: 'Réintégration (part patronale santé)', sal: nb(santePatronale) }));

  // Nets
  lignes.push(espace(), rangee({ code: '6000', libelle: '*** Net imposable ***', sal: nb(c.net_imposable), classe: 'bp-gras' }),
    espace(), rangee({ code: '6100', libelle: '*** Net social ***', sal: nb(c.net_social) }));
  const g = c.conges;
  if (!mandat && g) {
    lignes.push(espace(), rangee({ code: '7000', libelle: `Congés payés du mois : acquis ${nb(g.acquis_mois)} j, pris ${nb(g.pris_mois)} j` }),
      rangee({ libelle: `Soldes de congés : N-1 ${nb(g.n1_solde)} j, N ${nb(g.n_solde)} j` }));
  }
  lignes.push(espace(), rangee({ code: '6200', libelle: 'Net à payer avant impôt sur le revenu', sal: nb(c.net_avant_impot), classe: 'bp-fort' }));

  // Prélèvement à la source
  const pas = c.pas;
  lignes.push(espace(), rangee({ libelle: '- Impôt sur le revenu prélevé à la source', classe: 'bp-gras' }),
    rangee({ libelle: `Montant mensuel (${pas.type === 'personnalise' ? 'taux communiqué par la DGFiP' : 'taux non personnalisé'})`,
      base: nb(pas.base), txSal: tx(pas.taux) || '0,000 %', sal: negatif(pas.montant) || '0,00' }),
    rangee({ libelle: 'Cumul annuel du prélèvement à la source', sal: nb(c.cumuls.pas) }));

  // Après le net : avantages en nature déduits, indemnités non soumises, acompte
  if (c.apres_net.length) {
    lignes.push(espace());
    c.apres_net.forEach((a) => lignes.push(rangee({ code: CODES_APRES_NET[a.code] || '', libelle: a.libelle, sal: nb(a.montant) })));
  }

  let position = 0;
  const filets = COLONNES.slice(0, -1).map((largeur) => {
    position += largeur;
    return el('span', { classe: 'bp-filet', style: `left: ${position.toFixed(2)}%`, 'aria-hidden': 'true' });
  });
  return el('div', { classe: 'bp-tableau' },
    el('table', { classe: 'bp-tete' }, colonnes(),
      el('thead', {}, el('tr', {}, ...ENTETES.map((t) => el('th', { scope: 'col' }, ...t.flatMap((m, i) => (i ? [el('br'), m] : [m]))))))),
    el('div', { classe: 'bp-corps' }, ...filets,
      el('table', { classe: 'bp-lignes' }, el('caption', { classe: 'visuellement-cache', texte: 'Lignes du bulletin de paie' }),
        colonnes(), el('tbody', {}, ...lignes))));
}

// Pied : salaire brut et net imposable (mois, année), net à payer, total
// versé par l'employeur, allègements
function pied(c) {
  const cumul = (titre, mois, annee) => el('div', { classe: 'bp-cumul' },
    el('p', { classe: 'bp-cumul-titre', texte: titre }),
    el('span', { texte: 'MENSUEL' }), el('span', { texte: 'ANNUEL' }),
    el('span', { texte: euros(mois) }), el('span', { texte: euros(annee) }));
  const allegements = Number(c.totaux.allegements || 0);
  return el('div', { classe: 'bp-pied' },
    cumul('SALAIRE BRUT', c.brut, c.cumuls.brut),
    cumul('NET IMPOSABLE', c.net_imposable, c.cumuls.net_imposable),
    el('div', { classe: 'bp-net' },
      el('div', { classe: 'bp-net-montant' },
        el('strong', { texte: 'NET À PAYER' }), el('strong', { texte: euros(c.net_a_payer) }),
        el('span', { texte: `Viré au crédit de votre compte le ${dateCourte(c.date_paiement)}` })),
      el('div', { classe: 'bp-net-cout' },
        el('span', { texte: 'TOTAL VERSÉ PAR L\'EMPLOYEUR' }), el('span', { texte: 'ALLÈGEMENT DE COTISATIONS' }),
        el('span', { texte: euros(c.cout_employeur) }), el('span', { texte: allegements ? euros(-allegements) : euros(0) }))));
}
