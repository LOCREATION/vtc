-- =============================================================================
-- LOC RÉACTION S.A.S — Tests de la base v2
-- Service en temps réel (migration 33), joué après 28_portefeuille.sql sur les
-- comptes fictifs :
--   1. position du chauffeur : point GPS avec précision, battement sans GPS,
--      horodatage (signe de vie, point GPS), droits ;
--   2. en ligne sans position (le GPS peut mettre du temps) ;
--   3. dispatch en trois rangs : application ouverte et GPS frais d'abord,
--      puis application ouverte sans position fraîche, puis application en
--      arrière-plan (délai doublé) ; personne : course à attribuer ;
--   4. hors ligne automatique après 3 heures sans signe de l'application ;
--   5. position du client pendant l'approche : partage, lecture par son seul
--      chauffeur, effacement à la prise en charge ;
--   6. alertes sur le téléphone : appareils, appel de la fonction « notifier »
--      à chaque notification (clé d'appel, préférence du client).
-- Tout se joue dans une transaction annulée à la fin : la base revient à son
-- état de départ. Le moindre écart arrête le script avec « ÉCHEC : … ».
-- =============================================================================
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null

\set admin      a0000000-0000-4000-8000-000000000001
\set client1    c0000000-0000-4000-8000-000000000001
\set client2    c0000000-0000-4000-8000-000000000002
\set chauffeur1 d0000000-0000-4000-8000-000000000001
\set chauffeuse d0000000-0000-4000-8000-000000000002

call test.systeme();
select (select count(*) from public.propositions) as propositions_avant,
       (select count(*) from public.notifications) as notifications_avant,
       (select count(*) from public.appareils) as appareils_avant \gset

begin;

-- ---------------------------------------------------------------------------
-- Préparation : Paul et la chauffeuse en règle, hors ligne, sans course ;
-- Claire sans course en cours
-- ---------------------------------------------------------------------------
call test.systeme();
update public.profils set statut = 'actif' where id in (:'chauffeur1', :'chauffeuse');
update public.vehicules
   set actif = true, categorie_id = (select id from public.categories where code = 'berline_hybride'),
       assurance_expiration = current_date + 365, controle_technique_expiration = null, vignette_vtc_expiration = null
 where immatriculation in ('GA-123-BC', 'GB-456-CD');
update public.chauffeurs
   set statut = 'valide', carte_vtc_expiration = current_date + 365, permis_expiration = null, filtre_destination_actif = false,
       vehicule_id = (select v.id from public.vehicules v
                       where v.immatriculation = case when chauffeurs.id = 'd0000000-0000-4000-8000-000000000001'::uuid
                                                      then 'GA-123-BC' else 'GB-456-CD' end)
 where id in (:'chauffeur1', :'chauffeuse');
update public.positions set en_ligne = false where chauffeur_id in (:'chauffeur1', :'chauffeuse');
update public.propositions set statut = 'expiree', repondue_le = now() where statut = 'envoyee';
select test.verifier(not exists (select 1 from public.courses c
                                  where (c.chauffeur_id in (:'chauffeur1', :'chauffeuse') and c.statut in ('acceptee', 'arrivee', 'en_cours'))
                                     or (c.client_id = :'client1' and c.statut in ('recherche', 'a_attribuer', 'acceptee', 'arrivee', 'en_cours'))),
                     'départ : aucun des comptes d''essai n''a de course en cours');
select delai_reponse_chauffeur_s as delai from public.parametres where id = 1 \gset

-- Course immédiate de Claire (trajet des essais) ; renvoie son identifiant
create procedure test.tr_commander(inout course uuid)
language plpgsql
as $$
begin
  call test.connexion('c0000000-0000-4000-8000-000000000001');
  select c.id into course from public.commander_course(
    'berline_hybride', '12 rue des Essais, 75011 Paris', 48.8590, 2.3800, 'Gare du Nord, 75010 Paris', 48.8809, 2.3553) c;
end;
$$;

-- Course annulée par l'administration (remise à zéro entre deux essais)
create procedure test.tr_annuler(p_course uuid)
language plpgsql
as $$
begin
  call test.connexion('a0000000-0000-4000-8000-000000000001', 'aal2');
  perform public.annuler_course(p_course, 'Essai terminé');
end;
$$;


-- #############################################################################
-- 1. POSITION DU CHAUFFEUR
-- #############################################################################
call test.visiteur();
select test.doit_echouer('select public.signaler_position(48.85, 2.35)', 'permission denied');

-- En ligne sans position : accepté (le GPS peut mettre du temps)
call test.connexion(:'chauffeur1');
select public.mettre_en_ligne(true);
select test.verifier((select en_ligne and vu_le > now() - interval '5 seconds' from public.positions where chauffeur_id = auth.uid()),
                     'en ligne sans position : accepté, signe de vie noté');

-- Point GPS précis
select test.verifier((public.signaler_position(48.8601, 2.3801, 8.4, 359.96, 32.44) ->> 'en_ligne')::boolean,
                     'point GPS : l''application apprend qu''elle est en ligne');
select test.verifier((select latitude = 48.8601 and longitude = 2.3801 and precision_m = 8.4 and cap = 0 and vitesse_kmh = 32.4
                             and position_le > now() - interval '5 seconds'
                      from public.positions where chauffeur_id = auth.uid()),
                     'point GPS : position, précision, cap ramené à 0 (359,96), vitesse et heure du point');

-- Battement sans GPS : la position reste, le signe de vie avance
call test.systeme();
update public.positions set position_le = now() - interval '10 minutes', vu_le = now() - interval '10 minutes'
 where chauffeur_id = :'chauffeur1';
call test.connexion(:'chauffeur1');
select public.signaler_position();
select test.verifier((select latitude = 48.8601 and position_le < now() - interval '9 minutes' and vu_le > now() - interval '5 seconds'
                      from public.positions where chauffeur_id = auth.uid()),
                     'battement sans GPS : position gardée, point GPS inchangé, signe de vie noté');

-- Point hors des bornes : ignoré (seul le signe de vie compte)
select public.signaler_position(123, 456, 5);
select test.verifier((select latitude = 48.8601 from public.positions where chauffeur_id = auth.uid()),
                     'point impossible (123, 456) : ignoré');

-- Ancienne application (mise à jour directe de la ligne) : signe de vie et
-- point GPS notés aussi
call test.systeme();
update public.positions set position_le = now() - interval '10 minutes', vu_le = now() - interval '10 minutes'
 where chauffeur_id = :'chauffeur1';
call test.connexion(:'chauffeur1');
update public.positions set latitude = 48.8602, longitude = 2.3802 where chauffeur_id = auth.uid();
select test.verifier((select position_le > now() - interval '5 seconds' and vu_le > now() - interval '5 seconds'
                      from public.positions where chauffeur_id = auth.uid()),
                     'mise à jour directe par le chauffeur : point GPS et signe de vie notés');
select test.doit_echouer('update public.positions set vu_le = now() - interval ''1 hour''', 'permission denied');

-- Un client n'a pas de position de chauffeur
call test.connexion(:'client1');
select test.verifier(not (public.signaler_position(48.85, 2.35) ->> 'en_ligne')::boolean,
                     'client : rien à signaler (pas de ligne de position)');

-- Mise à jour par la base elle-même (sans utilisateur) : pas un signe de vie
call test.systeme();
update public.positions set vu_le = now() - interval '10 minutes' where chauffeur_id = :'chauffeur1';
update public.positions set cap = 90 where chauffeur_id = :'chauffeur1';
select test.verifier((select vu_le < now() - interval '9 minutes' from public.positions where chauffeur_id = :'chauffeur1'),
                     'mise à jour sans utilisateur : signe de vie inchangé');


-- #############################################################################
-- 2. DISPATCH EN TROIS RANGS
-- #############################################################################
-- La chauffeuse en ligne aussi, plus loin du départ que Paul
call test.connexion(:'chauffeuse');
select public.mettre_en_ligne(true, 48.8300, 2.3000, 12);

-- a) Paul : application ouverte mais GPS ancien (rang 1), tout près ;
--    chauffeuse : application ouverte, GPS frais (rang 0), plus loin
call test.systeme();
update public.positions set latitude = 48.8591, longitude = 2.3801, position_le = now() - interval '10 minutes', vu_le = now()
 where chauffeur_id = :'chauffeur1';
call test.tr_commander(null) \gset a_
call test.systeme();
select test.verifier((select chauffeur_id from public.propositions where course_id = :'a_course' and statut = 'envoyee') = :'chauffeuse',
                     'rang 0 d''abord : la chauffeuse (GPS frais) avant Paul (GPS ancien), même plus loin');
select test.verifier((select (details ->> 'rang')::int from public.evenements_course
                       where course_id = :'a_course' and type = 'proposee' order by cree_le desc limit 1) = 0,
                     'historique : rang 0 noté');
select test.verifier((select expire_le between now() + make_interval(secs => :delai - 2) and now() + make_interval(secs => :delai + 2)
                      from public.propositions where course_id = :'a_course' and statut = 'envoyee'),
                     'rang 0 : délai de réponse normal');

-- Elle refuse : Paul (application ouverte, GPS ancien) reçoit la demande
call test.connexion(:'chauffeuse');
select public.refuser_proposition((select id from public.propositions where course_id = :'a_course' and statut = 'envoyee'));
call test.systeme();
select test.verifier((select chauffeur_id from public.propositions where course_id = :'a_course' and statut = 'envoyee') = :'chauffeur1',
                     'rang 1 ensuite : Paul reçoit la demande malgré un GPS ancien');
call test.tr_annuler(:'a_course');

-- b) Seule Paul, application en arrière-plan depuis 20 min (rang 2) et
--    position inconnue : la demande part quand même, délai doublé
call test.systeme();
update public.positions set en_ligne = false where chauffeur_id = :'chauffeuse';
update public.positions set latitude = null, longitude = null, position_le = null where chauffeur_id = :'chauffeur1';
alter table public.positions disable trigger horodater_position;
update public.positions set vu_le = now() - interval '20 minutes', maj_le = now() - interval '20 minutes'
 where chauffeur_id = :'chauffeur1';
alter table public.positions enable trigger horodater_position;
call test.tr_commander(null) \gset b_
call test.systeme();
select test.verifier((select chauffeur_id from public.propositions where course_id = :'b_course' and statut = 'envoyee') = :'chauffeur1',
                     'rang 2 : application en arrière-plan, position inconnue : la demande part quand même');
select test.verifier((select distance_km is null and expire_le > now() + make_interval(secs => 2 * :delai - 3)
                      from public.propositions where course_id = :'b_course' and statut = 'envoyee'),
                     'rang 2 : distance inconnue, délai de réponse doublé');
select test.verifier(exists (select 1 from public.notifications
                              where destinataire_id = :'chauffeur1' and titre = 'Nouvelle demande de course' and cree_le = now()),
                     'rang 2 : notification « Nouvelle demande de course » (partira sur le téléphone)');
call test.tr_annuler(:'b_course');

-- c) Paul sans signe depuis 3 heures : plus proposé ; course à attribuer
call test.systeme();
alter table public.positions disable trigger horodater_position;
update public.positions set vu_le = now() - interval '4 hours', maj_le = now() - interval '4 hours'
 where chauffeur_id = :'chauffeur1';
alter table public.positions enable trigger horodater_position;
call test.tr_commander(null) \gset c_
call test.systeme();
select test.verifier(not exists (select 1 from public.propositions where course_id = :'c_course')
                     and (select statut from public.courses where id = :'c_course') = 'a_attribuer',
                     'plus de 2 heures sans signe : plus de demande, course à attribuer');
call test.tr_annuler(:'c_course');


-- #############################################################################
-- 3. HORS LIGNE AUTOMATIQUE
-- #############################################################################
call test.systeme();
select test.verifier(prive.mettre_hors_ligne_inactifs() = 1, 'hors ligne automatique : Paul (3 heures sans signe)');
select test.verifier(not (select en_ligne from public.positions where chauffeur_id = :'chauffeur1')
                     and (select vu_le < now() - interval '2 hours' from public.positions where chauffeur_id = :'chauffeur1'),
                     'hors ligne automatique : pas compté comme un signe de vie');
select test.verifier(exists (select 1 from public.notifications
                              where destinataire_id = :'chauffeur1' and titre = 'Vous êtes passé hors ligne'),
                     'hors ligne automatique : Paul est prévenu');
select test.verifier(prive.mettre_hors_ligne_inactifs() = 0, 'hors ligne automatique : rien de plus au second passage');
call test.connexion(:'chauffeur1');
select test.doit_echouer('select prive.mettre_hors_ligne_inactifs()', 'permission denied');


-- #############################################################################
-- 4. POSITION DU CLIENT PENDANT L'APPROCHE
-- #############################################################################
call test.systeme();
update public.positions set en_ligne = false where chauffeur_id = :'chauffeuse';
call test.connexion(:'chauffeur1');
select public.mettre_en_ligne(true, 48.8580, 2.3790, 6);
call test.tr_commander(null) \gset d_
call test.connexion(:'chauffeur1');
select public.accepter_proposition((select id from public.propositions where course_id = :'d_course' and statut = 'envoyee'));

-- Claire partage sa position
call test.connexion(:'client1');
select test.verifier(public.partager_ma_position(:'d_course', 48.85905, 2.38012, 14),
                     'client : position partagée pendant l''approche');
select test.verifier((select count(*) from public.positions_clients) = 1, 'client : voit sa position partagée');
select test.doit_echouer($$select public.partager_ma_position('$$ || :'d_course' || $$', 200, 2.38)$$, 'Position invalide');
select test.doit_echouer('insert into public.positions_clients (course_id, client_id, latitude, longitude) values (gen_random_uuid(), auth.uid(), 1, 1)',
                         'permission denied');

-- Seul son chauffeur la voit
call test.connexion(:'chauffeur1');
select test.verifier((select latitude = 48.859050 and longitude = 2.380120 and precision_m = 14 from public.positions_clients
                       where course_id = :'d_course'),
                     'son chauffeur : voit la position du client');
call test.connexion(:'chauffeuse');
select test.verifier((select count(*) from public.positions_clients) = 0, 'autre chauffeur : rien');
call test.connexion(:'client2');
select test.verifier((select count(*) from public.positions_clients) = 0, 'autre client : rien');
select test.doit_echouer($$select public.partager_ma_position('$$ || :'d_course' || $$', 48.85, 2.38)$$, 'Course introuvable');

-- Arrivé : toujours partagée ; à bord : effacée, partage refusé ensuite
call test.connexion(:'chauffeur1');
select public.avancer_course(:'d_course', 'arrivee');
select test.verifier((select count(*) from public.positions_clients where course_id = :'d_course') = 1,
                     'chauffeur arrivé : position du client toujours visible');
select public.avancer_course(:'d_course', 'a_bord');
call test.systeme();
select test.verifier(not exists (select 1 from public.positions_clients where course_id = :'d_course'),
                     'client à bord : sa position est effacée');
call test.connexion(:'client1');
select test.verifier(not public.partager_ma_position(:'d_course', 48.85905, 2.38012, 14),
                     'client à bord : le partage s''arrête (réponse « non »)');
select public.arreter_partage_position(:'d_course');
call test.systeme();
select test.verifier(exists (select 1 from pg_publication_tables
                              where pubname = 'supabase_realtime' and tablename = 'positions_clients'),
                     'temps réel : la position du client est diffusée à son chauffeur');


-- #############################################################################
-- 5. ALERTES SUR LE TÉLÉPHONE
-- #############################################################################
call test.visiteur();
select test.doit_echouer($$select public.enregistrer_appareil('https://push.exemple/a', 'x', 'y')$$, 'permission denied');

call test.connexion(:'client1');
select test.doit_echouer($$select public.enregistrer_appareil('http://push.exemple/a', repeat('A', 87), repeat('B', 22))$$, 'invalide');
select test.doit_echouer($$select public.enregistrer_appareil('https://push.exemple/a', 'trop-court', repeat('B', 22))$$, 'invalide');
update public.profils set notif_push = false where id = auth.uid();
select public.enregistrer_appareil('https://push.exemple/claire', repeat('A', 87), repeat('B', 22), 'Essai');
select test.verifier((select count(*) from public.appareils where endpoint = 'https://push.exemple/claire') = 1
                     and (select notif_push from public.profils where id = auth.uid()),
                     'client : appareil enregistré, alertes de l''application activées');
select public.enregistrer_appareil('https://push.exemple/claire', repeat('C', 87), repeat('D', 22), 'Essai 2');
select test.verifier((select count(*) = 1 and min(cle_p256dh) = repeat('C', 87) from public.appareils where endpoint = 'https://push.exemple/claire'),
                     'même appareil : clés mises à jour, pas de doublon');
select test.doit_echouer('select public.notification_pour_push(gen_random_uuid())', 'permission denied');

-- Le même navigateur passe au compte de Paul : l'appareil change de main
call test.connexion(:'chauffeur1');
select public.enregistrer_appareil('https://push.exemple/claire', repeat('E', 87), repeat('F', 22));
call test.systeme();
select test.verifier((select profil_id from public.appareils where endpoint = 'https://push.exemple/claire') = :'chauffeur1',
                     'appareil passé à un autre compte : il ne sert plus qu''au nouveau');
call test.connexion(:'client1');
select public.enregistrer_appareil('https://push.exemple/claire-2', repeat('A', 87), repeat('B', 22));

-- Sans clé d'appel : la notification est créée, rien ne part
call test.systeme();
delete from net.appels;
select prive.notifier(:'client1', 'course', 'Essai sans clé', 'Rien ne part');
select test.verifier((select count(*) from net.appels) = 0, 'sans clé d''appel : aucun appel, notification créée quand même');

-- Avec la clé : un appel par notification, vers « notifier », clé en en-tête
insert into prive.reglages (cle, valeur) values ('notifier_secret', 'cle-essai');
select prive.notifier(:'client1', 'course', 'Essai avec clé', 'Un appel part');
select test.verifier((select count(*) from net.appels) = 1
                     and (select url = 'https://rolfbdmrhwslwxluhfwr.supabase.co/functions/v1/notifier'
                                 and headers ->> 'x-loc-secret' = 'cle-essai'
                                 and (body ->> 'notification')::uuid = (select n.id from public.notifications n
                                                                         where n.titre = 'Essai avec clé' and n.destinataire_id = :'client1'
                                                                         order by n.cree_le desc limit 1)
                          from net.appels),
                     'notification : appel de la fonction « notifier » avec la clé et l''identifiant');

-- Ce que la fonction du serveur lit (clé de service)
set role service_role;
select ((x ->> 'titre') = 'Essai avec clé' and jsonb_array_length(x -> 'appareils') = 1
        and x -> 'appareils' -> 0 ->> 'endpoint' = 'https://push.exemple/claire-2') as push_ok
  from (select public.notification_pour_push((select n.id from public.notifications n
                                              where n.titre = 'Essai avec clé' and n.destinataire_id = 'c0000000-0000-4000-8000-000000000001'
                                              order by n.cree_le desc limit 1)) as x) s \gset
select public.appareil_expire('https://push.exemple/claire-2');
select (public.reglages_push() ->> 'secret') = 'cle-essai'
       and (public.reglages_push() ->> 'vapid_sujet') = 'mailto:servicetech@vtclocreation.site' as reglages_ok \gset
reset role;
select test.verifier(:'reglages_ok'::boolean, 'clé de service : clé d''appel et réglages VAPID (coffre ou réglages internes)');
call test.connexion(:'chauffeur1');
select test.doit_echouer('select public.reglages_push()', 'permission denied');
call test.systeme();
select test.verifier(:'push_ok'::boolean, 'clé de service : la notification et les appareils du destinataire');
select test.verifier(not exists (select 1 from public.appareils where endpoint = 'https://push.exemple/claire-2'),
                     'abonnement expiré : retiré');

-- Client qui a coupé les alertes de l'application : rien ne part
call test.connexion(:'client1');
select public.enregistrer_appareil('https://push.exemple/claire-3', repeat('A', 87), repeat('B', 22));
update public.profils set notif_push = false where id = auth.uid();
call test.systeme();
delete from net.appels;
select prive.notifier(:'client1', 'course', 'Coupé', 'Rien ne part');
select test.verifier((select count(*) from net.appels) = 0, 'client sans alertes de l''application : rien ne part');

-- Un chauffeur est toujours prévenu sur ses appareils
select prive.notifier(:'chauffeur1', 'course', 'Nouvelle demande de course', 'Essai');
select test.verifier((select count(*) from net.appels) = 1, 'chauffeur : prévenu sur son appareil');

-- Retrait par son propriétaire seulement
call test.connexion(:'client2');
select public.retirer_appareil('https://push.exemple/claire');
call test.systeme();
select test.verifier(exists (select 1 from public.appareils where endpoint = 'https://push.exemple/claire'),
                     'un autre compte ne retire pas l''appareil');
call test.connexion(:'chauffeur1');
select public.retirer_appareil('https://push.exemple/claire');
call test.systeme();
select test.verifier(not exists (select 1 from public.appareils where endpoint = 'https://push.exemple/claire'),
                     'retrait par son propriétaire');

-- Panne de l'envoi : la notification est créée quand même
create or replace function net.http_post(url text, body jsonb default '{}'::jsonb, params jsonb default '{}'::jsonb,
  headers jsonb default '{"Content-Type": "application/json"}'::jsonb, timeout_milliseconds integer default 5000)
returns bigint language plpgsql as $$ begin raise exception 'file pleine'; end $$;
call test.connexion(:'chauffeur1');
select public.enregistrer_appareil('https://push.exemple/paul', repeat('A', 87), repeat('B', 22));
call test.systeme();
select prive.notifier(:'chauffeur1', 'course', 'Malgré la panne', 'La notification reste');
select test.verifier(exists (select 1 from public.notifications where titre = 'Malgré la panne'),
                     'panne de l''envoi : la notification est créée quand même');

-- #############################################################################
-- 6. DEMANDES DU SITE : l'administration prévenue
-- #############################################################################
call test.visiteur();
insert into public.demandes_devis (service, nom, email, telephone, adresse, description)
values ('longue_distance', 'Béa Martin', 'bea@exemple.fr', '+33612345678', 'Lille', 'Trajet Lille → Paris, samedi 10 h');
insert into public.messages_contact (nom, email, sujet, message)
values ('Jean Dupont', 'jean@exemple.fr', 'Question', 'Faites-vous les mariages ?');
call test.connexion(:'admin', 'aal2');
select test.verifier(exists (select 1 from public.notifications
                              where titre = 'Nouvelle demande de devis' and message like 'Béa Martin : Trajet Lille%'
                                and lien = '/admin/support/?vue=site'),
                     'demande de devis d''un visiteur : l''administration est prévenue');
select test.verifier(exists (select 1 from public.notifications
                              where titre = 'Nouveau message du site' and message like 'Jean Dupont : Faites-vous%'),
                     'message du formulaire de contact : l''administration est prévenue');

rollback;

call test.systeme();
select test.verifier((select count(*) from public.propositions) = :propositions_avant
                     and (select count(*) from public.notifications) = :notifications_avant
                     and (select count(*) from public.appareils) = :appareils_avant,
                     'fin des essais du service en temps réel : la base est revenue à son état de départ');
