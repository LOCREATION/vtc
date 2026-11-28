-- =============================================================================
-- LOC RÉACTION S.A.S — Tests de la base v2
-- Paie (migration 35) : dirigeant assimilé salarié (mandat social), net à
-- payer voulu, salaire de base du mois, cumuls repris d'un brouillon,
-- recalcul automatique des brouillons. Joué après 16_rh.sql (paramètres 2026
-- validés : taux AT 0,90 %, complémentaire santé 21,50 € + 21,50 €), dans une
-- transaction annulée à la fin : la base revient à son état de départ.
-- Les montants attendus viennent d'un calcul de référence indépendant de la
-- base (programme Python écrit à part, mêmes règles et même recherche du
-- brut) : le moindre centime d'écart arrête le script.
-- Toutes les personnes sont fictives.
-- =============================================================================
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null

\set admin      a0000000-0000-4000-8000-000000000001

begin;
call test.systeme();
select id as nadia from public.salaries where nom = 'Moreau' \gset
call test.connexion(:'admin', 'aal2');


-- #############################################################################
-- 1. FICHE D'UNE DIRIGEANTE ASSIMILÉE SALARIÉE
-- #############################################################################
-- Un salarié en CDI est payé au moins au SMIC ; un mandataire social, non
select test.doit_echouer($$select public.admin_enregistrer_salarie(null, '{"prenom": "Claire", "nom": "Martin", "type_contrat": "CDI",
  "date_entree": "2026-09-01", "salaire_base_mensuel": 1000}')$$, 'inférieur au SMIC');
select test.doit_echouer($$select public.admin_enregistrer_salarie(null, '{"prenom": "Claire", "nom": "Martin", "type_contrat": "gérance",
  "date_entree": "2026-09-01", "salaire_base_mensuel": 1000}')$$, 'CDI, CDD, apprentissage ou mandat social');
select (public.admin_enregistrer_salarie(null, '{"civilite": "Madame", "prenom": "Claire", "nom": "Martin", "emploi": "Chauffeuse VTC",
  "qualification": "Présidente, assimilée salariée", "type_contrat": "mandat", "temps": "plein", "date_entree": "2026-09-01",
  "salaire_base_mensuel": 1000, "numero_securite_sociale": "2 85 03 75 056 123 06"}')) ->> 'id' as claire \gset
select test.verifier((select s.type_contrat = 'mandat' and s.salaire_base_mensuel = 1000 and s.heures_mensuelles = 151.67
                      from public.salaries s where s.id = :'claire'),
                     'mandat social : fiche acceptée sous le SMIC (rémunération fixée par les associés)');
-- Pas de contrat de travail pour un mandataire
call test.systeme();
select test.doit_echouer(format('insert into public.contrats (salarie_id, type, date_debut) values (%L, %L, %L)', :'claire', 'CDI', '2026-09-01'),
                         'Mandataire social : pas de contrat de travail');
call test.connexion(:'admin', 'aal2');


-- #############################################################################
-- 2. SEPTEMBRE ET OCTOBRE : NET À PAYER VOULU DE 1 850,00 €
-- #############################################################################
select test.doit_echouer(format('select public.admin_calculer_bulletin(%L, %L, %L)', :'claire', '2026-09-01', '{"net_a_payer_voulu": "beaucoup"}'),
                         'nombre attendu');
select test.doit_echouer(format('select public.admin_calculer_bulletin(%L, %L, %L)', :'claire', '2026-09-01', '{"heures_sup_25": 2}'),
                         'mandataire social n''a pas d''heures supplémentaires');
select (public.admin_enregistrer_bulletin(:'claire', '2026-09-01', '{"net_a_payer_voulu": 1850}')) ->> 'id' as b_sept \gset
-- Référence : brut 2 440,11 (salaire de base recherché) ; salariales 532,12 ;
-- patronales 933,52 (maladie 13 %, sans réduction générale) ; net avant impôt
-- 1 907,99 ; net imposable 1 999,64 ; taux neutre 2,9 % : 57,99 ; net à payer
-- 1 850,00 ; coût 3 373,63
select test.verifier((select b.brut = 2440.11 and b.salaire_base = 2440.11 and b.total_cotisations_salariales = 532.12
                             and b.total_cotisations_patronales = 933.52 and b.net_avant_impot = 1907.99 and b.net_social = 1907.99
                             and b.net_imposable = 1999.64 and b.taux_pas = 2.9 and b.montant_pas = 57.99 and b.net_a_payer = 1850.00
                             and b.cout_employeur = 3373.63 and b.allegements = 0 and b.calcul -> 'allegements' = '[]'::jsonb
                             and (b.variables ->> 'net_a_payer_voulu')::numeric = 1850 and b.variables -> 'salaire_base_mois' = 'null'::jsonb
                             and b.calcul ->> 'precedent' = 'entree' and (b.calcul -> 'salarie' ->> 'mandat')::boolean
                             and b.calcul -> 'salarie' ->> 'convention_collective' = 'Sans objet (mandataire social)'
                             and (b.conges ->> 'acquis_mois')::numeric = 0 and (b.conges ->> 'n_solde')::numeric = 0
                             and not exists (select 1 from jsonb_array_elements(b.calcul -> 'cotisations') k where k ->> 'code' in ('chomage', 'ags'))
                             and exists (select 1 from jsonb_array_elements(b.calcul -> 'cotisations') k
                                          where k ->> 'code' = 'maladie' and (k ->> 'taux_patronal')::numeric = 13 and (k ->> 'montant_patronal')::numeric = 317.21)
                             and b.calcul -> 'controles' @> '[{"code": "net_voulu", "niveau": "info"}]'::jsonb
                             and not (b.calcul -> 'controles' @> '[{"niveau": "bloquant"}]'::jsonb)
                      from public.bulletins b where b.id = :'b_sept'),
                     'septembre : net voulu atteint au centime, brut et cotisations égaux au calcul de référence, ni chômage, ni AGS, ni réduction, ni congés');

select (public.admin_enregistrer_bulletin(:'claire', '2026-10-01', '{"net_a_payer_voulu": 1850}')) ->> 'id' as b_oct \gset
select test.verifier((select b.brut = 2440.11 and b.net_a_payer = 1850.00 and b.calcul ->> 'precedent' = 'brouillon'
                             and (b.cumuls ->> 'brut')::numeric = 4880.22 and (b.cumuls ->> 'net_a_payer')::numeric = 3700.00
                             and (b.cumuls ->> 'pas')::numeric = 115.98 and (b.cumuls ->> 'net_imposable')::numeric = 3999.28
                             and b.calcul -> 'controles' @> '[{"code": "precedent", "niveau": "bloquant"}]'::jsonb
                      from public.bulletins b where b.id = :'b_oct'),
                     'octobre : cumuls de l''année repris du brouillon de septembre ; validation dans l''ordre exigée');
select test.doit_echouer(format('select public.admin_valider_bulletin(%L)', :'b_oct'), 'encore en brouillon');


-- #############################################################################
-- 3. RECALCUL AUTOMATIQUE : FICHE, ENTREPRISE, SALAIRE DE BASE DU MOIS
-- #############################################################################
-- Taux personnalisé de 1,5 % sur la fiche : les deux brouillons se
-- recalculent seuls, le net reste celui voulu, le brut s'adapte
-- (référence : brut 2 404,17 ; prélèvement 29,55)
select public.admin_enregistrer_salarie(:'claire', '{"civilite": "Madame", "prenom": "Claire", "nom": "Martin", "emploi": "Chauffeuse VTC",
  "qualification": "Présidente, assimilée salariée", "type_contrat": "mandat", "temps": "plein", "date_entree": "2026-09-01",
  "salaire_base_mensuel": 2600, "taux_pas": 1.5, "numero_securite_sociale": "285037505612306"}');
select test.verifier((select bool_and(b.brut = 2404.17 and b.montant_pas = 29.55 and b.net_a_payer = 1850.00 and b.taux_pas = 1.5)
                             and count(*) = 2
                      from public.bulletins b where b.salarie_id = :'claire'),
                     'fiche modifiée (taux personnalisé) : septembre et octobre recalculés seuls, net inchangé, brut ajusté');
select test.verifier((select (b.cumuls ->> 'brut')::numeric = 4808.34 from public.bulletins b where b.id = :'b_oct'),
                     'octobre : cumuls recalculés après septembre (dans l''ordre des mois)');
select public.admin_enregistrer_salarie(:'claire', '{"civilite": "Madame", "prenom": "Claire", "nom": "Martin", "emploi": "Chauffeuse VTC",
  "qualification": "Présidente, assimilée salariée", "type_contrat": "mandat", "temps": "plein", "date_entree": "2026-09-01",
  "salaire_base_mensuel": 2600, "numero_securite_sociale": "285037505612306"}');
select test.verifier((select bool_and(b.brut = 2440.11 and b.montant_pas = 57.99 and b.net_a_payer = 1850.00)
                      from public.bulletins b where b.salarie_id = :'claire'),
                     'retour au taux neutre : brouillons recalculés (brut 2 440,11)');

-- Entreprise modifiée : l'identité de l'employeur suit sur les brouillons
call test.systeme();
select numero_urssaf as urssaf_avant from public.societe where id = 1 \gset
update public.societe set numero_urssaf = '117000000000000099' where id = 1;
select test.verifier((select bool_and(b.calcul -> 'societe' ->> 'numero_urssaf' = '117000000000000099')
                      from public.bulletins b where b.salarie_id = :'claire'),
                     'entreprise modifiée : n° URSSAF repris sur les brouillons');
update public.societe set numero_urssaf = :'urssaf_avant' where id = 1;
call test.connexion(:'admin', 'aal2');

-- Salaire de base du mois saisi (sans net voulu) : référence brut 2 500,00,
-- net à payer 1 896,00 ; sinon, le salaire de la fiche (2 600,00 : 1 959,99)
select test.verifier((select (x ->> 'brut')::numeric = 2500 and (x ->> 'net_a_payer')::numeric = 1896.00
                             and (x -> 'variables' ->> 'salaire_base_mois')::numeric = 2500 and x -> 'variables' -> 'net_a_payer_voulu' = 'null'::jsonb
                      from (select public.admin_calculer_bulletin(:'claire', '2026-11-01', '{"salaire_base_mois": 2500}') as x) t)
                     and (select (x ->> 'brut')::numeric = 2600 and (x ->> 'net_a_payer')::numeric = 1959.99
                          from (select public.admin_calculer_bulletin(:'claire', '2026-11-01', '{}') as x) t),
                     'salaire de base du mois : 2 500,00 € ce mois-ci ; sinon celui de la fiche (2 600,00 €)');


-- #############################################################################
-- 4. VALIDATION DANS L'ORDRE, BROUILLON SUPPRIMÉ
-- #############################################################################
select public.admin_valider_bulletin(:'b_sept');
select test.verifier((select b.calcul ->> 'precedent' = 'bulletin' and b.net_a_payer = 1850.00
                             and not (b.calcul -> 'controles' @> '[{"niveau": "bloquant"}]'::jsonb)
                      from public.bulletins b where b.id = :'b_oct'),
                     'septembre validé : octobre recalculé sur le bulletin validé, plus rien de bloquant');
select public.admin_valider_bulletin(:'b_oct');
select test.verifier((select b.statut = 'valide' and b.net_a_payer = 1850.00 and (b.cumuls ->> 'brut')::numeric = 4880.22
                      from public.bulletins b where b.id = :'b_oct'), 'octobre validé : net 1 850,00 €, cumuls justes');
-- Un bulletin validé ne bouge plus, même si la fiche change
select public.admin_enregistrer_salarie(:'claire', '{"civilite": "Madame", "prenom": "Claire", "nom": "Martin", "emploi": "Chauffeuse VTC",
  "qualification": "Présidente, assimilée salariée", "type_contrat": "mandat", "temps": "plein", "date_entree": "2026-09-01",
  "salaire_base_mensuel": 2600, "taux_pas": 3, "numero_securite_sociale": "285037505612306"}');
select test.verifier((select bool_and(b.brut = 2440.11 and b.montant_pas = 57.99) from public.bulletins b where b.salarie_id = :'claire'),
                     'bulletins validés : inchangés quand la fiche change');

-- Novembre et décembre en brouillon ; novembre supprimé : décembre ne
-- reprend plus ses cumuls (point bloquant)
select (public.admin_enregistrer_bulletin(:'claire', '2026-11-01', '{}')) ->> 'id' as b_nov \gset
select (public.admin_enregistrer_bulletin(:'claire', '2026-12-01', '{}')) ->> 'id' as b_dec \gset
select test.verifier((select b.calcul ->> 'precedent' = 'brouillon' and (b.cumuls ->> 'brut')::numeric = 4880.22 + 2600 + 2600
                      from public.bulletins b where b.id = :'b_dec'), 'décembre : cumuls repris de novembre (brouillon)');
delete from public.bulletins where id = :'b_nov';
select test.verifier((select b.calcul ->> 'precedent' = 'manquant' and (b.cumuls ->> 'brut')::numeric = 2600
                             and b.calcul -> 'controles' @> '[{"code": "precedent", "niveau": "bloquant"}]'::jsonb
                      from public.bulletins b where b.id = :'b_dec'),
                     'brouillon de novembre supprimé : décembre recalculé seul, sans ses cumuls, bloquant');

-- Les vrais salariés gardent l'assurance chômage
select test.verifier((select exists (select 1 from jsonb_array_elements(x -> 'cotisations') k where k ->> 'code' = 'chomage')
                             and exists (select 1 from jsonb_array_elements(x -> 'cotisations') k where k ->> 'code' = 'ags')
                      from (select public.admin_calculer_bulletin(:'nadia', '2026-10-01', '{}') as x) t),
                     'salariée en CDI : assurance chômage et AGS toujours dues');
call test.systeme();
select test.verifier(not has_function_privilege('authenticated', 'prive.recalculer_brouillons(uuid, date)', 'execute')
                     and not has_function_privilege('authenticated', 'prive.calcul_bulletin(uuid, date, jsonb, numeric)', 'execute'),
                     'fonctions internes du recalcul : fermées aux comptes');

rollback;
\o
\echo '✔ Paie des dirigeants assimilés salariés, net voulu et recalcul automatique : tout est conforme.'
