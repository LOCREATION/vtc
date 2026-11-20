-- =============================================================================
-- LOC RÉACTION S.A.S — Version 2 — migration 33
-- Service en temps réel : chauffeur joignable, position fiable, client visible,
-- alertes même application fermée
-- -----------------------------------------------------------------------------
-- Constats des journaux du 14 novembre 2026 :
--   - une demande ne partait qu'à un chauffeur dont la position avait moins de
--     3 minutes : localisation coupée, ou application passée derrière la
--     navigation (Waze, Google Maps), et plus aucune demande n'arrivait ;
--   - « Passer en ligne » était refusé sans position (« Activez la
--     localisation »), même quand le GPS mettait simplement du temps.
--
-- Ce que change cette migration :
--   1. Position du chauffeur : précision du GPS, heure du dernier point GPS
--      (position_le) et heure du dernier signe de l'application (vu_le),
--      envoyés par signaler_position (avec ou sans point GPS).
--   2. En ligne sans attendre le GPS : la dernière position connue sert en
--      attendant le premier point.
--   3. Dispatch en trois rangs, du plus sûr au moins sûr :
--        0. application ouverte et position GPS de moins de 3 minutes ;
--        1. application ouverte, position ancienne ou inconnue ;
--        2. en ligne mais application en arrière-plan (jusqu'à 2 heures) :
--           la demande lui arrive en notification sur le téléphone, avec un
--           délai de réponse doublé.
--      Dans chaque rang, le plus proche d'abord.
--   4. Hors ligne automatique après 3 heures sans aucun signe de
--      l'application (et sans course en cours) : plus de chauffeur « en
--      ligne » fantôme.
--   5. Position du client pendant l'approche (chauffeur en route ou arrivé) :
--      partagée par la page de suivi du client, vue par son seul chauffeur,
--      effacée dès la prise en charge.
--   6. Alertes sur le téléphone (notifications « push ») : chaque
--      notification de la base part aussi vers les appareils enregistrés,
--      par la fonction du serveur « notifier » (appel asynchrone pg_net).
--      La clé d'appel et la clé privée VAPID sont dans le coffre de Supabase
--      (vault), jamais ici ni dans le site ; la fonction les lit avec la clé
--      de service (reglages_push).
-- =============================================================================


-- #############################################################################
-- 1. POSITION DU CHAUFFEUR : précision, dernier point GPS, dernier signe
-- #############################################################################

alter table public.positions
  add column precision_m numeric(7,1) check (precision_m >= 0),
  add column position_le timestamptz,
  add column vu_le       timestamptz;
comment on column public.positions.precision_m is 'Précision du dernier point GPS, en mètres (rayon donné par le téléphone).';
comment on column public.positions.position_le is 'Heure du dernier point GPS reçu.';
comment on column public.positions.vu_le is 'Dernier signe de l''application du chauffeur (point GPS ou simple battement).';

-- Lignes existantes : la dernière mise à jour vaut point GPS et signe de vie
update public.positions
   set position_le = case when latitude is not null then maj_le end,
       vu_le = maj_le;

-- Horodatage d'une mise à jour : toujours maj_le ; quand c'est le chauffeur
-- lui-même qui écrit (son application), c'est aussi un signe de vie, et un
-- point qui bouge est un nouveau point GPS. Une mise hors ligne automatique
-- (planification, sans utilisateur) ne compte pas comme signe de vie.
-- Remplace le déclencheur générique maj_horodatage de cette table.
create or replace function prive.horodater_position()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.maj_le := now();
  if auth.uid() is not null and auth.uid() = new.chauffeur_id then
    new.vu_le := now();
    if new.latitude is not null
       and (new.latitude, new.longitude) is distinct from (old.latitude, old.longitude) then
      new.position_le := now();
    end if;
  end if;
  return new;
end;
$$;
drop trigger maj_horodatage on public.positions;
create trigger horodater_position
  before update on public.positions
  for each row execute function prive.horodater_position();

-- Point GPS (facultatif) et signe de vie de l'application. Sans point
-- valable, seul le signe de vie est noté : le chauffeur reste joignable.
-- Renvoie l'état utile à l'application (en ligne ou non, la base a pu le
-- passer hors ligne entre-temps).
create or replace function public.signaler_position(
  p_lat       numeric default null,
  p_lng       numeric default null,
  p_precision numeric default null,
  p_cap       numeric default null,
  p_vitesse   numeric default null
)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_moi    uuid := auth.uid();
  v_point  boolean := p_lat is not null and p_lng is not null
                      and p_lat between -90 and 90 and p_lng between -180 and 180;
  v_cap    numeric;
  v_ligne  public.positions;
begin
  if v_moi is null then
    raise exception 'Connectez-vous pour envoyer votre position.';
  end if;
  -- Cap ramené entre 0 et 359,9 (359,96 arrondi ferait 360)
  if p_cap is not null then
    v_cap := round(((p_cap % 360) + 360) % 360, 1);
    if v_cap >= 360 then v_cap := 0; end if;
  end if;

  update public.positions p
     set latitude    = case when v_point then round(p_lat, 6) else p.latitude end,
         longitude   = case when v_point then round(p_lng, 6) else p.longitude end,
         cap         = case when v_point then v_cap else p.cap end,
         vitesse_kmh = case when v_point then round(least(greatest(p_vitesse, 0), 400), 1) else p.vitesse_kmh end,
         precision_m = case when v_point then round(least(greatest(p_precision, 0), 99999), 1) else p.precision_m end,
         position_le = case when v_point then now() else p.position_le end,
         vu_le       = now()
   where p.chauffeur_id = v_moi
  returning * into v_ligne;

  if v_ligne.chauffeur_id is null then
    -- Jamais passé en ligne : rien à mettre à jour (la ligne naît avec
    -- « Passer en ligne »)
    return jsonb_build_object('en_ligne', false);
  end if;
  return jsonb_build_object('en_ligne', v_ligne.en_ligne);
end;
$$;


-- #############################################################################
-- 2. EN LIGNE SANS ATTENDRE LE GPS
-- #############################################################################

-- (reprise de 20261030090200_fonctions.sql, modifiée : précision du point,
-- position facultative, signe de vie)
drop function public.mettre_en_ligne(boolean, numeric, numeric);
create function public.mettre_en_ligne(
  p_en_ligne  boolean,
  p_lat       numeric default null,
  p_lng       numeric default null,
  p_precision numeric default null
)
returns public.positions
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_chauffeur public.chauffeurs;
  v_vehicule  public.vehicules;
  v_position  public.positions;
  v_jour      date := prive.heure_paris()::date;
  v_point     boolean := p_lat is not null and p_lng is not null
                         and p_lat between -90 and 90 and p_lng between -180 and 180;
begin
  select * into v_chauffeur from public.chauffeurs c where c.id = auth.uid();
  if v_chauffeur.id is null then
    raise exception 'Votre compte chauffeur n''est pas encore validé.';
  end if;

  -- Passer hors ligne est toujours possible ; passer en ligne demande un
  -- compte validé, un véhicule et des documents à jour. La position n'est
  -- plus exigée : le GPS peut mettre du temps, la dernière position connue
  -- sert en attendant.
  if p_en_ligne then
    if not public.est_chauffeur_actif() then
      raise exception 'Votre compte chauffeur n''est pas encore validé.';
    end if;
    select * into v_vehicule from public.vehicules v where v.id = v_chauffeur.vehicule_id;
    if v_vehicule.id is null or not v_vehicule.actif then
      raise exception 'Aucun véhicule ne vous est attribué : contactez l''administration.';
    end if;
    if v_chauffeur.carte_vtc_expiration is null or v_chauffeur.carte_vtc_expiration < v_jour then
      raise exception 'Votre carte VTC est manquante ou expirée : mettez-la à jour dans Documents.';
    end if;
    if v_chauffeur.permis_expiration is not null and v_chauffeur.permis_expiration < v_jour then
      raise exception 'Votre permis de conduire a expiré : mettez-le à jour dans Documents.';
    end if;
    if v_vehicule.assurance_expiration is null or v_vehicule.assurance_expiration < v_jour then
      raise exception 'L''assurance du véhicule est manquante ou expirée.';
    end if;
    if v_vehicule.controle_technique_expiration is not null and v_vehicule.controle_technique_expiration < v_jour then
      raise exception 'Le contrôle technique du véhicule a expiré.';
    end if;
    if v_vehicule.vignette_vtc_expiration is not null and v_vehicule.vignette_vtc_expiration < v_jour then
      raise exception 'La vignette VTC du véhicule a expiré.';
    end if;
  end if;

  insert into public.positions (chauffeur_id, en_ligne, latitude, longitude, precision_m, position_le, vu_le, maj_le)
  values (auth.uid(), p_en_ligne,
          case when v_point then round(p_lat, 6) end, case when v_point then round(p_lng, 6) end,
          case when v_point then round(least(greatest(p_precision, 0), 99999), 1) end,
          case when v_point then now() end, now(), now())
  on conflict (chauffeur_id) do update
    set en_ligne    = excluded.en_ligne,
        latitude    = coalesce(excluded.latitude, public.positions.latitude),
        longitude   = coalesce(excluded.longitude, public.positions.longitude),
        precision_m = case when excluded.latitude is not null then excluded.precision_m else public.positions.precision_m end,
        position_le = coalesce(excluded.position_le, public.positions.position_le),
        vu_le       = now(),
        maj_le      = now()
  returning * into v_position;

  -- Hors ligne avec une demande en attente : elle passe au chauffeur suivant
  if not p_en_ligne then
    perform public.refuser_proposition(p.id)
    from public.propositions p
    where p.chauffeur_id = auth.uid() and p.statut = 'envoyee';
  end if;
  return v_position;
end;
$$;


-- #############################################################################
-- 3. DISPATCH EN TROIS RANGS
-- #############################################################################

-- (reprise de 20261030090200_fonctions.sql, modifiée : rangs, position
-- facultative, délai doublé pour une application en arrière-plan)
create or replace function prive.proposer_course(p_course uuid)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_course     public.courses;
  v_param      public.parametres;
  v_chauffeur  uuid;
  v_distance   numeric;
  v_rang       integer;
  v_delai_s    integer;
  v_prop       uuid;
begin
  select * into v_course from public.courses c where c.id = p_course for update;
  -- « À attribuer » : nouvelle tentative automatique si un chauffeur s'est
  -- libéré ou connecté entre-temps (l'administration garde la main en parallèle).
  if v_course.statut not in ('recherche', 'a_attribuer') then
    return null;
  end if;
  if exists (select 1 from public.propositions p
             where p.course_id = p_course and p.statut = 'envoyee' and p.expire_le > now()) then
    return null;                                      -- une demande attend déjà une réponse
  end if;
  select * into v_param from public.parametres where id = 1;

  -- Rang 0 : application ouverte (signe de moins de 3 min) et point GPS de
  -- moins de 3 min ; rang 1 : application ouverte, position ancienne ou
  -- inconnue ; rang 2 : en ligne, application sans signe depuis plus de
  -- 3 min (navigation, téléphone en veille) mais depuis moins de 2 heures.
  select c.id,
         case when po.latitude is null then null
              else prive.distance_km(po.latitude, po.longitude, v_course.depart_lat, v_course.depart_lng) end,
         case when greatest(po.vu_le, po.maj_le) > now() - interval '3 minutes'
                   and po.latitude is not null
                   and coalesce(po.position_le, po.maj_le) > now() - interval '3 minutes' then 0
              when greatest(po.vu_le, po.maj_le) > now() - interval '3 minutes' then 1
              else 2 end
    into v_chauffeur, v_distance, v_rang
  from public.chauffeurs c
  join public.profils pr  on pr.id = c.id and pr.role = 'chauffeur' and pr.statut = 'actif'
  join public.positions po on po.chauffeur_id = c.id and po.en_ligne
                          and greatest(po.vu_le, po.maj_le) > now() - interval '2 hours'
  join public.vehicules v on v.id = c.vehicule_id and v.actif and v.categorie_id = v_course.categorie_id
  where c.statut = 'valide'
    and (not v_course.option_chauffeuse or c.chauffeuse)
    -- pas déjà occupé
    and not exists (select 1 from public.courses x
                    where x.chauffeur_id = c.id and x.statut in ('acceptee', 'arrivee', 'en_cours'))
    -- pas déjà sollicité pour cette course
    and not exists (select 1 from public.propositions p
                    where p.course_id = p_course and p.chauffeur_id = c.id)
    -- pas deux demandes à la fois
    and not exists (select 1 from public.propositions p
                    where p.chauffeur_id = c.id and p.statut = 'envoyee' and p.expire_le > now())
    -- filtre de destination : la course doit le rapprocher de sa destination
    -- (sans position connue, le filtre ne peut pas juger : la demande part)
    and (not c.filtre_destination_actif or c.filtre_destination_lat is null or po.latitude is null
         or prive.distance_km(v_course.arrivee_lat, v_course.arrivee_lng, c.filtre_destination_lat, c.filtre_destination_lng)
          < prive.distance_km(po.latitude, po.longitude, c.filtre_destination_lat, c.filtre_destination_lng))
  order by 3, 2 nulls last, c.id
  limit 1;

  if v_chauffeur is null then
    if v_course.statut = 'a_attribuer' then
      return null;                       -- toujours personne : l'administration est déjà prévenue
    end if;
    update public.courses set statut = 'a_attribuer' where id = p_course;
    perform prive.evenement(p_course, 'aucun_chauffeur_disponible');
    perform prive.notifier_admins('course', 'Course à attribuer',
      'La course ' || v_course.numero || ' n''a trouvé aucun chauffeur disponible : attribuez-la à la main.',
      '/admin/dispatch/');
    perform prive.notifier(v_course.client_id, 'course', 'Recherche en cours',
      'Aucun chauffeur n''est libre à l''instant : notre équipe s''occupe de votre course et vous prévient dès qu''elle est attribuée.');
    return null;
  end if;

  if v_course.statut = 'a_attribuer' then
    update public.courses set statut = 'recherche' where id = p_course;
  end if;
  -- Application en arrière-plan : le chauffeur est prévenu sur son
  -- téléphone et doit revenir à l'application : délai doublé
  v_delai_s := v_param.delai_reponse_chauffeur_s * case when v_rang = 2 then 2 else 1 end;
  insert into public.propositions (course_id, chauffeur_id, distance_km, expire_le)
  values (p_course, v_chauffeur, round(v_distance, 2), now() + make_interval(secs => v_delai_s))
  returning id into v_prop;

  update public.chauffeurs set courses_proposees = courses_proposees + 1 where id = v_chauffeur;
  perform prive.evenement(p_course, 'proposee',
    jsonb_build_object('chauffeur_id', v_chauffeur, 'distance_km', round(v_distance, 2), 'rang', v_rang));
  perform prive.notifier(v_chauffeur, 'course', 'Nouvelle demande de course',
    v_course.depart_adresse || ' → ' || v_course.arrivee_adresse || ' · ' || prive.euros(v_course.prix_total), '/chauffeur/');
  return v_prop;
end;
$$;


-- #############################################################################
-- 4. HORS LIGNE AUTOMATIQUE APRÈS 3 HEURES SANS SIGNE DE L'APPLICATION
-- #############################################################################

create or replace function prive.mettre_hors_ligne_inactifs()
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_ligne  record;
  v_total  integer := 0;
begin
  for v_ligne in
    update public.positions po
       set en_ligne = false
     where po.en_ligne
       and greatest(po.vu_le, po.maj_le) < now() - interval '3 hours'
       and not exists (select 1 from public.courses c
                        where c.chauffeur_id = po.chauffeur_id and c.statut in ('acceptee', 'arrivee', 'en_cours'))
    returning po.chauffeur_id
  loop
    perform prive.notifier(v_ligne.chauffeur_id, 'alerte', 'Vous êtes passé hors ligne',
      'Aucun signe de l''application depuis 3 heures : vous ne recevez plus de demandes. Ouvrez l''application et touchez « Passer en ligne » pour reprendre.',
      '/chauffeur/');
    v_total := v_total + 1;
  end loop;
  return v_total;
end;
$$;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    -- Toutes les 10 minutes (même nom = tâche mise à jour)
    perform cron.schedule('hors-ligne-inactifs', '*/10 * * * *', 'select prive.mettre_hors_ligne_inactifs()');
  else
    raise notice 'pg_cron indisponible : pas de passage hors ligne automatique.';
  end if;
end $$;


-- #############################################################################
-- 5. POSITION DU CLIENT PENDANT L'APPROCHE
-- #############################################################################

create table public.positions_clients (
  course_id    uuid primary key references public.courses (id) on delete cascade,
  client_id    uuid not null references public.profils (id) on delete cascade,
  latitude     numeric(9,6) not null,
  longitude    numeric(9,6) not null,
  precision_m  numeric(7,1) check (precision_m >= 0),
  maj_le       timestamptz not null default now()
);
comment on table public.positions_clients is
  'Position du client pendant l''approche de son chauffeur (course acceptée ou chauffeur arrivé), partagée par sa page de suivi. '
  'Effacée dès la prise en charge, la fin ou l''annulation de la course.';
create index positions_clients_client_idx on public.positions_clients (client_id);

-- Lecture : le client, le chauffeur de la course pendant l'approche,
-- l'administration. Écriture : seulement par les fonctions ci-dessous.
alter table public.positions_clients enable row level security;
revoke all on public.positions_clients from anon, authenticated;
grant select on public.positions_clients to authenticated;
create policy positions_clients_lecture on public.positions_clients for select to authenticated
  using (client_id = (select auth.uid())
         or exists (select 1 from public.courses c
                     where c.id = course_id and c.chauffeur_id = (select auth.uid())
                       and c.statut in ('acceptee', 'arrivee'))
         or (select public.est_admin()));

-- Le client partage sa position : seulement pour sa course, chauffeur en
-- route ou arrivé. Renvoie false quand le partage n'a plus lieu d'être (la
-- page arrête alors d'envoyer).
create or replace function public.partager_ma_position(
  p_course    uuid,
  p_lat       numeric,
  p_lng       numeric,
  p_precision numeric default null
)
returns boolean
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_course public.courses;
begin
  select * into v_course from public.courses c where c.id = p_course;
  if v_course.id is null or v_course.client_id is distinct from auth.uid() then
    raise exception 'Course introuvable.';
  end if;
  if v_course.statut not in ('acceptee', 'arrivee') then
    delete from public.positions_clients where course_id = p_course;
    return false;
  end if;
  if p_lat is null or p_lng is null or p_lat not between -90 and 90 or p_lng not between -180 and 180 then
    raise exception 'Position invalide.';
  end if;
  insert into public.positions_clients (course_id, client_id, latitude, longitude, precision_m, maj_le)
  values (p_course, v_course.client_id, round(p_lat, 6), round(p_lng, 6),
          round(least(greatest(p_precision, 0), 99999), 1), now())
  on conflict (course_id) do update
    set latitude = excluded.latitude, longitude = excluded.longitude,
        precision_m = excluded.precision_m, maj_le = now();
  return true;
end;
$$;

-- Le client arrête de partager
create or replace function public.arreter_partage_position(p_course uuid)
returns void
language sql volatile security definer set search_path = ''
as $$
  delete from public.positions_clients pc where pc.course_id = p_course and pc.client_id = auth.uid()
$$;

-- Prise en charge, fin, annulation, changement de chauffeur : la position
-- du client s'efface
create or replace function prive.effacer_position_client()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if new.statut not in ('acceptee', 'arrivee') or new.chauffeur_id is distinct from old.chauffeur_id then
    delete from public.positions_clients where course_id = new.id;
  end if;
  return null;
end;
$$;
create trigger effacer_position_client
  after update of statut, chauffeur_id on public.courses
  for each row execute function prive.effacer_position_client();

-- Temps réel : le chauffeur voit le client bouger
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables
                      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'positions_clients') then
    alter publication supabase_realtime add table public.positions_clients;
  end if;
end $$;


-- #############################################################################
-- 6. ALERTES SUR LE TÉLÉPHONE (notifications « push »)
-- #############################################################################

-- Appels asynchrones vers la fonction du serveur (extension pg_net)
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_net;
  else
    raise notice 'pg_net indisponible : pas d''alertes sur le téléphone.';
  end if;
end $$;

-- Réglages internes (jamais lus par le site)
create table prive.reglages (
  cle     text primary key,
  valeur  text not null
);
comment on table prive.reglages is 'Réglages internes de la base (adresse des fonctions du serveur…). Jamais exposés au site.';
revoke all on prive.reglages from public, anon, authenticated;
insert into prive.reglages (cle, valeur)
values ('url_fonctions', 'https://rolfbdmrhwslwxluhfwr.supabase.co/functions/v1');

-- Secret nommé : dans le coffre de Supabase (vault) ; à défaut, dans les
-- réglages internes (base de test). Noms : notifier_secret (clé d'appel de
-- la fonction « notifier »), vapid_publique, vapid_privee (clé JWK),
-- vapid_sujet (mailto:…).
create or replace function prive.secret(p_nom text)
returns text
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_secret text;
begin
  if to_regclass('vault.decrypted_secrets') is not null then
    execute 'select decrypted_secret from vault.decrypted_secrets where name = $1 limit 1'
      into v_secret using p_nom;
  end if;
  return coalesce(v_secret, (select r.valeur from prive.reglages r where r.cle = p_nom));
end;
$$;

-- Pour la fonction du serveur « notifier » (clé de service seulement) : sa
-- clé d'appel et les clés VAPID, lues dans le coffre
create or replace function public.reglages_push()
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'secret', prive.secret('notifier_secret'),
    'vapid_publique', prive.secret('vapid_publique'),
    'vapid_privee', prive.secret('vapid_privee'),
    'vapid_sujet', coalesce(prive.secret('vapid_sujet'), 'mailto:servicetech@vtclocreation.site'))
$$;

-- Appareil du compte connecté (abonnement « push » du navigateur). Un
-- appareil passé à un autre compte change de propriétaire. Les alertes
-- deviennent actives pour le compte (préférence « notifications de
-- l'application »). Dix appareils au plus par compte.
create or replace function public.enregistrer_appareil(
  p_endpoint text,
  p_p256dh   text,
  p_auth     text,
  p_agent    text default null
)
returns void
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_moi uuid := auth.uid();
begin
  if v_moi is null then
    raise exception 'Connectez-vous pour recevoir les alertes.';
  end if;
  if p_endpoint is null or p_endpoint !~ '^https://' or char_length(p_endpoint) > 1000
     or p_p256dh is null or p_p256dh !~ '^[A-Za-z0-9_-]{80,100}={0,2}$'
     or p_auth is null or p_auth !~ '^[A-Za-z0-9_-]{16,30}={0,2}$' then
    raise exception 'Abonnement aux alertes invalide.';
  end if;
  delete from public.appareils a where a.endpoint = p_endpoint and a.profil_id <> v_moi;
  insert into public.appareils (profil_id, endpoint, cle_p256dh, cle_auth, agent, vu_le)
  values (v_moi, p_endpoint, p_p256dh, p_auth, left(p_agent, 200), now())
  on conflict (endpoint) do update
    set cle_p256dh = excluded.cle_p256dh, cle_auth = excluded.cle_auth,
        agent = excluded.agent, vu_le = now();
  delete from public.appareils a
   where a.profil_id = v_moi
     and a.id not in (select x.id from public.appareils x where x.profil_id = v_moi order by x.vu_le desc limit 10);
  update public.profils set notif_push = true where id = v_moi and not notif_push;
end;
$$;

create or replace function public.retirer_appareil(p_endpoint text)
returns void
language sql volatile security definer set search_path = ''
as $$
  delete from public.appareils a where a.endpoint = p_endpoint and a.profil_id = auth.uid()
$$;

-- Pour la fonction du serveur (clé de service) : une notification, son
-- destinataire et ses appareils
create or replace function public.notification_pour_push(p_notification uuid)
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'id', n.id, 'titre', n.titre, 'message', n.message, 'lien', n.lien, 'type', n.type,
    'role', p.role, 'langue', p.langue,
    'appareils', coalesce((select jsonb_agg(jsonb_build_object('endpoint', a.endpoint, 'p256dh', a.cle_p256dh, 'auth', a.cle_auth)
                                            order by a.vu_le desc)
                           from public.appareils a where a.profil_id = n.destinataire_id), '[]'::jsonb))
  from public.notifications n
  join public.profils p on p.id = n.destinataire_id
  where n.id = p_notification
    and (p.notif_push or p.role in ('chauffeur', 'admin'))
$$;

-- Pour la fonction du serveur : abonnement expiré (le navigateur l'a retiré)
create or replace function public.appareil_expire(p_endpoint text)
returns void
language sql volatile security definer set search_path = ''
as $$
  delete from public.appareils a where a.endpoint = p_endpoint
$$;

-- Chaque notification part aussi vers les appareils du destinataire. Jamais
-- bloquant : sans pg_net, sans clé ou sans appareil, rien ne se passe.
create or replace function prive.pousser_notification()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_url    text;
  v_secret text;
begin
  if not exists (select 1 from public.appareils a
                   join public.profils p on p.id = a.profil_id
                  where a.profil_id = new.destinataire_id
                    and (p.notif_push or p.role in ('chauffeur', 'admin'))) then
    return null;
  end if;
  if not exists (select 1 from pg_proc f join pg_namespace s on s.oid = f.pronamespace
                  where s.nspname = 'net' and f.proname = 'http_post') then
    return null;
  end if;
  v_url := (select r.valeur from prive.reglages r where r.cle = 'url_fonctions');
  v_secret := prive.secret('notifier_secret');
  if v_url is null or v_secret is null then
    return null;
  end if;
  execute 'select net.http_post(url := $1, body := $2, headers := $3, timeout_milliseconds := 5000)'
    using v_url || '/notifier',
          jsonb_build_object('notification', new.id),
          jsonb_build_object('Content-Type', 'application/json', 'x-loc-secret', v_secret);
  return null;
exception when others then
  raise warning 'Alerte push non envoyée : %', sqlerrm;
  return null;
end;
$$;
create trigger pousser_notification
  after insert on public.notifications
  for each row execute function prive.pousser_notification();


-- #############################################################################
-- 7. DEMANDES DU SITE : l'administration prévenue tout de suite
-- #############################################################################
-- Une demande de devis (trajet hors zone, longue distance…) ou un message du
-- formulaire de contact ne doit plus attendre qu'on ouvre le module Support :
-- notification aux administrateurs (et alerte sur leur téléphone).
create or replace function prive.signaler_demande_site()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_table_name = 'demandes_devis' then
    perform prive.notifier_admins('alerte', 'Nouvelle demande de devis',
      left(new.nom || ' : ' || new.description, 300), '/admin/support/?vue=site');
  else
    perform prive.notifier_admins('alerte', 'Nouveau message du site',
      left(new.nom || ' : ' || new.message, 300), '/admin/support/?vue=site');
  end if;
  return null;
exception when others then
  raise warning 'Administration non prévenue : %', sqlerrm;
  return null;
end;
$$;
create trigger signaler_demande_site
  after insert on public.demandes_devis
  for each row execute function prive.signaler_demande_site();
create trigger signaler_demande_site
  after insert on public.messages_contact
  for each row execute function prive.signaler_demande_site();


-- #############################################################################
-- 8. DROITS
-- #############################################################################

revoke all on function prive.horodater_position() from public, anon, authenticated;
revoke all on function prive.mettre_hors_ligne_inactifs() from public, anon, authenticated;
revoke all on function prive.effacer_position_client() from public, anon, authenticated;
revoke all on function prive.secret(text) from public, anon, authenticated;
revoke all on function prive.pousser_notification() from public, anon, authenticated;
revoke all on function prive.signaler_demande_site() from public, anon, authenticated;

revoke all on function public.signaler_position(numeric, numeric, numeric, numeric, numeric) from public, anon;
revoke all on function public.mettre_en_ligne(boolean, numeric, numeric, numeric) from public, anon;
revoke all on function public.partager_ma_position(uuid, numeric, numeric, numeric) from public, anon;
revoke all on function public.arreter_partage_position(uuid) from public, anon;
revoke all on function public.enregistrer_appareil(text, text, text, text) from public, anon;
revoke all on function public.retirer_appareil(text) from public, anon;
grant execute on function public.signaler_position(numeric, numeric, numeric, numeric, numeric) to authenticated;
grant execute on function public.mettre_en_ligne(boolean, numeric, numeric, numeric) to authenticated;
grant execute on function public.partager_ma_position(uuid, numeric, numeric, numeric) to authenticated;
grant execute on function public.arreter_partage_position(uuid) to authenticated;
grant execute on function public.enregistrer_appareil(text, text, text, text) to authenticated;
grant execute on function public.retirer_appareil(text) to authenticated;

-- Fonction du serveur seulement
revoke all on function public.reglages_push() from public, anon, authenticated;
grant execute on function public.reglages_push() to service_role;
revoke all on function public.notification_pour_push(uuid) from public, anon, authenticated;
revoke all on function public.appareil_expire(text) from public, anon, authenticated;
grant execute on function public.notification_pour_push(uuid) to service_role;
grant execute on function public.appareil_expire(text) to service_role;
