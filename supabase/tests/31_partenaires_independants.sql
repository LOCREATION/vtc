-- =============================================================================
-- LOC RÉACTION S.A.S — Tests de la base v2
-- Partenaires indépendants (migration 36) : candidature avec son propre
-- véhicule VTC, pièces de l'entreprise et du véhicule déposées par le
-- partenaire (jamais par un salarié), dates des pièces validées reportées
-- sur son véhicule quel que soit l'ordre des étapes, liste de
-- l'administration. Dans une transaction annulée à la fin : la base revient
-- à son état de départ. Toutes les personnes sont fictives.
-- =============================================================================
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null

\set admin  a0000000-0000-4000-8000-000000000001
\set karim  e3100000-0000-4000-8000-000000000031
\set sofia  e3100000-0000-4000-8000-000000000032

begin;
call test.systeme();

-- Deux comptes créés sur le site (prénom, nom et téléphone repris à la création)
set role supabase_auth_admin;
insert into auth.users (id, email, raw_user_meta_data) values
  (:'karim', 'yanis.amrani@exemple.test',  '{"prenom":"Yanis","nom":"Amrani","telephone":"+33611003131"}'),
  (:'sofia', 'sofia.lemaire@exemple.test', '{"prenom":"Sofia","nom":"Lemaire","telephone":"+33611003232"}');
reset role;
call test.systeme();
select cat.id as berline from public.categories cat where cat.code = 'berline_hybride' \gset
-- Dates d'assurance des véhicules déjà enregistrés (flotte) : comparées à la fin
select coalesce(jsonb_object_agg(v.id, v.assurance_expiration), '{}'::jsonb) as flotte_avant from public.vehicules v \gset


-- #############################################################################
-- 1. CANDIDATURE D'UN PARTENAIRE INDÉPENDANT
-- #############################################################################
call test.connexion(:'karim');
select test.doit_echouer($$select public.deposer_candidature('Sarcelles', 'Six ans de VTC', true, null, 'VTC-0031', current_date + 400,
  null, null, true, null, 'Corolla', 'GA-321-KB')$$, 'marque et le modèle');
select test.doit_echouer($$select public.deposer_candidature('Sarcelles', 'Six ans de VTC', true, null, 'VTC-0031', current_date + 400,
  null, null, true, 'Toyota', 'Corolla', 'GA_321')$$, 'Immatriculation invalide');
select test.doit_echouer($$select public.deposer_candidature('Sarcelles', 'Six ans de VTC', true, null, 'VTC-0031', current_date + 400,
  null, null, true, 'Toyota', 'Corolla', 'GA-321-KB', 2022, 4, '1234')$$, 'SIRET invalide');
select test.doit_echouer($$select public.deposer_candidature('Sarcelles', 'Six ans de VTC', true, null, 'VTC-0031', current_date + 400,
  null, null, true, 'Toyota', 'Corolla', 'GA-321-KB', 2022, 9)$$, 'Places passagers');
select test.doit_echouer($$select public.deposer_candidature('Sarcelles', 'Six ans de VTC', true, null, 'VTC-0031', current_date + 400,
  null, null, true, 'Toyota', 'Corolla', 'GA-321-KB', 1985)$$, 'Année du véhicule');
select test.doit_echouer($$select public.deposer_candidature('Sarcelles', 'Six ans de VTC', true, null, 'VTC-0031', current_date + 400,
  null, null, true, 'Toyota', 'Corolla', 'GA-321-KB', 2022, 4, null, 'fioul')$$, 'Énergie du véhicule');
select public.deposer_candidature('Sarcelles', 'Six ans de VTC en Île-de-France', true, null, 'VTC-0031', current_date + 400,
  'PERMIS-0031', null, true, ' Toyota ', 'Corolla Touring Sports', 'ga 321 kb', 2022, 4, '123 456 789 00012', 'hybride') \gset rien_
select test.verifier((select ca.independant and ca.vehicule_marque = 'Toyota' and ca.vehicule_modele = 'Corolla Touring Sports'
                             and ca.vehicule_immatriculation = 'GA-321-KB' and ca.vehicule_annee = 2022 and ca.vehicule_places = 4
                             and ca.siret = '12345678900012' and ca.vehicule_energie = 'hybride'
                      from public.candidatures ca where ca.profil_id = :'karim'),
                     'partenaire : formule, véhicule (immatriculation « ga 321 kb » → « GA-321-KB ») et SIRET enregistrés');
select test.verifier((select c.statut = 'candidat' and not c.salarie and c.carte_vtc_numero = 'VTC-0031'
                      from public.chauffeurs c where c.id = :'karim'),
                     'partenaire : fiche « candidat » indépendante (pas salariée) dès la candidature');

-- Pièces de l'entreprise et du véhicule : le partenaire les dépose lui-même
insert into public.documents (chauffeur_id, type, fichier_chemin, numero)
values (:'karim', 'justificatif_entreprise', :'karim' || '/justificatif_entreprise-1.pdf', '12345678900012');
insert into public.documents (chauffeur_id, type, fichier_chemin)
values (:'karim', 'carte_grise', :'karim' || '/carte_grise-1.pdf');
insert into public.documents (chauffeur_id, type, fichier_chemin, expire_le)
values (:'karim', 'assurance', :'karim' || '/assurance-1.pdf', current_date + 300);
insert into public.documents (chauffeur_id, type, fichier_chemin, expire_le)
values (:'karim', 'controle_technique', :'karim' || '/controle_technique-1.pdf', current_date + 330);
select test.verifier((select count(*) from public.documents d where d.chauffeur_id = :'karim') = 4
                     and (select bool_and(d.statut = 'en_attente') from public.documents d where d.chauffeur_id = :'karim'),
                     'partenaire : justificatif d''entreprise, carte grise, assurance et contrôle technique déposés, en attente');
select test.doit_echouer($$insert into public.documents (chauffeur_id, type, fichier_chemin, statut)
  values ('e3100000-0000-4000-8000-000000000031', 'assurance', 'e3100000-0000-4000-8000-000000000031/a.pdf', 'valide')$$,
  'row-level security');


-- #############################################################################
-- 2. CANDIDATURE D'UN SALARIÉ : PIÈCES DU VÉHICULE REFUSÉES
-- #############################################################################
call test.connexion(:'sofia');
select public.deposer_candidature('Paris', 'Débutante, carte VTC obtenue cette année', true) \gset rien_
select test.verifier((select not ca.independant and ca.vehicule_immatriculation is null and ca.siret is null
                      from public.candidatures ca where ca.profil_id = :'sofia')
                     and (select c.salarie from public.chauffeurs c where c.id = :'sofia'),
                     'salariée : candidature sans véhicule, fiche salariée (appel d''origine à trois paramètres accepté)');
select test.doit_echouer($$insert into public.documents (chauffeur_id, type, fichier_chemin)
  values ('e3100000-0000-4000-8000-000000000032', 'carte_grise', 'e3100000-0000-4000-8000-000000000032/carte_grise.pdf')$$,
  'Les pièces du véhicule sont déposées par LOC RÉACTION');
select test.doit_echouer($$insert into public.documents (chauffeur_id, type, fichier_chemin)
  values ('e3100000-0000-4000-8000-000000000032', 'justificatif_entreprise', 'e3100000-0000-4000-8000-000000000032/kbis.pdf')$$,
  'Les pièces du véhicule sont déposées par LOC RÉACTION');
insert into public.documents (chauffeur_id, type, fichier_chemin, expire_le)
values (:'sofia', 'permis', :'sofia' || '/permis-1.pdf', current_date + 3000);
select test.verifier((select count(*) from public.documents d where d.chauffeur_id = :'sofia') = 1,
                     'salariée : ses pièces personnelles restent acceptées (permis)');


-- #############################################################################
-- 3. ADMINISTRATION : CANDIDATURE, VÉHICULE DU PARTENAIRE, DATES REPORTÉES
-- #############################################################################
call test.connexion(:'admin', 'aal2');
select test.verifier((select (x -> 'candidature' ->> 'independant')::boolean
                             and x -> 'candidature' ->> 'vehicule_immatriculation' = 'GA-321-KB'
                             and x -> 'candidature' ->> 'siret' = '12345678900012'
                             and x ->> 'salarie' = 'false'
                      from jsonb_array_elements(public.admin_lister_chauffeurs()) x where x ->> 'id' = :'karim'),
                     'administration : la candidature montre la formule, le véhicule déclaré et le SIRET');

-- Assurance validée avant que le véhicule existe : rien à reporter encore
select public.verifier_document((select d.id from public.documents d where d.chauffeur_id = :'karim' and d.type = 'assurance'), 'valide')
  \gset rien_
insert into public.vehicules (categorie_id, immatriculation, marque, modele, couleur, places, annee)
values (:'berline', 'GA-321-KB', 'Toyota', 'Corolla Touring Sports', 'Noir', 4, 2022);
select v.id as vehicule_karim from public.vehicules v where v.immatriculation = 'GA-321-KB' \gset
select test.verifier((select v.assurance_expiration is null from public.vehicules v where v.id = :'vehicule_karim'),
                     'véhicule du partenaire enregistré sans date d''assurance');

-- Candidature validée avec son véhicule : l'assurance déjà validée est reportée
select public.valider_candidature(:'karim', :'vehicule_karim', false) \gset rien_
select test.verifier((select v.assurance_expiration = current_date + 300 and v.controle_technique_expiration is null
                      from public.vehicules v where v.id = :'vehicule_karim'),
                     'validation avec le véhicule : la date de l''assurance validée est reportée (contrôle technique pas encore validé)');
select test.verifier((select c.statut = 'valide' and not c.salarie and c.vehicule_id = :'vehicule_karim'
                      from public.chauffeurs c where c.id = :'karim')
                     and (select p.role from public.profils p where p.id = :'karim') = 'chauffeur',
                     'partenaire validé : chauffeur indépendant, avec son véhicule');

-- Contrôle technique validé ensuite : reporté aussitôt
select public.verifier_document((select d.id from public.documents d where d.chauffeur_id = :'karim' and d.type = 'controle_technique'),
  'valide') \gset rien_
select test.verifier((select v.controle_technique_expiration = current_date + 330 from public.vehicules v where v.id = :'vehicule_karim'),
                     'contrôle technique du partenaire validé : date reportée sur son véhicule');

-- Assurance renouvelée par le partenaire, puis validée : nouvelle date
call test.connexion(:'karim');
insert into public.documents (chauffeur_id, type, fichier_chemin, expire_le)
values (:'karim', 'assurance', :'karim' || '/assurance-2.pdf', current_date + 700);
call test.connexion(:'admin', 'aal2');
select test.verifier((select v.assurance_expiration = current_date + 300 from public.vehicules v where v.id = :'vehicule_karim'),
                     'assurance renouvelée déposée : la date ne change qu''une fois la pièce validée');
select public.verifier_document((select d.id from public.documents d where d.chauffeur_id = :'karim' and d.type = 'assurance'
                                 and d.statut = 'en_attente'), 'valide') \gset rien_
select test.verifier((select v.assurance_expiration = current_date + 700 from public.vehicules v where v.id = :'vehicule_karim'),
                     'assurance renouvelée validée : nouvelle date sur le véhicule');

-- Vignette VTC validée : numéro et date reportés
call test.connexion(:'karim');
insert into public.documents (chauffeur_id, type, fichier_chemin, numero, expire_le)
values (:'karim', 'vignette_vtc', :'karim' || '/vignette_vtc-1.pdf', 'EVTC095000321', current_date + 1500);
call test.connexion(:'admin', 'aal2');
select public.verifier_document((select d.id from public.documents d where d.chauffeur_id = :'karim' and d.type = 'vignette_vtc'), 'valide')
  \gset rien_
select test.verifier((select v.vignette_vtc_numero = 'EVTC095000321' and v.vignette_vtc_expiration = current_date + 1500
                      from public.vehicules v where v.id = :'vehicule_karim'),
                     'vignette VTC du partenaire validée : numéro et date reportés sur son véhicule');

-- Véhicules de la flotte : jamais modifiés par les pièces d'un chauffeur
select test.verifier((select coalesce(jsonb_object_agg(v.id, v.assurance_expiration), '{}'::jsonb)
                        from public.vehicules v where v.id <> :'vehicule_karim') = :'flotte_avant'::jsonb,
                     'véhicules de la flotte : leurs dates d''assurance ne bougent pas');

call test.systeme();
select test.verifier(not has_function_privilege('authenticated', 'prive.reporter_pieces_partenaire(uuid)', 'execute')
                     and not has_function_privilege('anon', 'public.deposer_candidature(text, text, boolean, text, text, date, text, date, boolean, text, text, text, integer, integer, text, text)', 'execute')
                     and has_function_privilege('authenticated', 'public.deposer_candidature(text, text, boolean, text, text, date, text, date, boolean, text, text, text, integer, integer, text, text)', 'execute'),
                     'droits : candidature réservée aux comptes connectés, report des dates interne');

rollback;
\o
\echo '✔ Partenaires indépendants : candidature, pièces du véhicule et dates reportées, tout est conforme.'
