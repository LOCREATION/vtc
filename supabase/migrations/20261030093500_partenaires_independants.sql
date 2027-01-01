-- =============================================================================
-- LOC RÉACTION S.A.S — Version 2
-- Migration 36 : partenaires indépendants (chauffeurs avec leur propre
-- véhicule VTC)
-- -----------------------------------------------------------------------------
-- Deux façons de conduire pour LOC RÉACTION :
--   - salarié, avec un véhicule de la flotte (cas d'origine) ;
--   - partenaire indépendant, avec son propre véhicule VTC : il a son
--     entreprise, son inscription au registre des exploitants VTC, la carte
--     grise et l'assurance « transport de personnes à titre onéreux » de son
--     véhicule, et facture ses courses à LOC RÉACTION.
--
--   1. Candidature : la formule choisie, le véhicule déclaré (marque,
--      modèle, immatriculation, année, places, énergie) et le SIRET.
--   2. Pièces : nouveau type « justificatif d'entreprise » (Kbis ou avis de
--      situation SIRENE).
--   3. Dépôt d'une pièce : un partenaire dépose aussi les pièces de son
--      entreprise et de son véhicule (carte grise, assurance, contrôle
--      technique, vignette VTC) ; un salarié, toujours pas (véhicule de la
--      flotte, géré par LOC RÉACTION).
--   4. deposer_candidature : la formule et le véhicule ; la fiche chauffeur
--      d'un partenaire est créée « indépendant » (salarie = false).
--   5. Véhicule d'un partenaire : les dates de ses pièces validées
--      (assurance, contrôle technique, vignette VTC) sont reportées sur son
--      véhicule, quel que soit l'ordre des étapes (pièce validée avant ou
--      après l'affectation du véhicule). Sans assurance à jour sur le
--      véhicule, personne ne peut passer en ligne avec lui.
--   6. admin_lister_chauffeurs : la formule et le véhicule déclaré de la
--      candidature, pour l'administration.
-- =============================================================================


-- #############################################################################
-- 1. CANDIDATURE : FORMULE ET VÉHICULE DÉCLARÉ
-- #############################################################################
alter table public.candidatures
  add column independant              boolean not null default false,
  add column vehicule_marque          text check (char_length(vehicule_marque) <= 40),
  add column vehicule_modele          text check (char_length(vehicule_modele) <= 60),
  add column vehicule_immatriculation text check (vehicule_immatriculation ~ '^[A-Z0-9-]{4,12}$'),
  add column vehicule_annee           integer check (vehicule_annee between 1990 and 2100),
  add column vehicule_places          integer check (vehicule_places between 1 and 8),
  add column vehicule_energie         text check (vehicule_energie in ('hybride', 'electrique', 'essence', 'diesel', 'autre')),
  add column siret                    text check (siret ~ '^[0-9]{14}$'),
  add constraint candidatures_vehicule_partenaire check (
    not independant
    or (vehicule_marque is not null and vehicule_modele is not null and vehicule_immatriculation is not null));

comment on column public.candidatures.independant is
  'Partenaire indépendant avec son propre véhicule VTC (sinon : salarié, véhicule de la flotte).';
comment on column public.candidatures.vehicule_immatriculation is
  'Véhicule déclaré par un partenaire : majuscules, sans espace (ex. GA-123-BC).';
comment on column public.candidatures.siret is
  'SIRET de l''entreprise du partenaire (14 chiffres), s''il l''a déjà.';


-- #############################################################################
-- 2. PIÈCES : JUSTIFICATIF D'ENTREPRISE
-- #############################################################################
alter table public.documents drop constraint documents_type_check;
alter table public.documents add constraint documents_type_check check (type in (
  'permis', 'carte_vtc', 'registre_vtc', 'piece_identite', 'justificatif_domicile', 'justificatif_entreprise',
  'assurance', 'carte_grise', 'controle_technique', 'vignette_vtc', 'autre'));


-- #############################################################################
-- 3. DÉPÔT D'UNE PIÈCE PAR LE CHAUFFEUR (OU LE CANDIDAT)
-- #############################################################################
-- Reprise de la migration 19 : seule la liste des types change. Pièces de
-- l'entreprise et du véhicule : réservées aux partenaires indépendants.
create or replace function prive.controler_depot_document()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if public.est_admin() then
    return new;
  end if;
  if new.chauffeur_id is distinct from auth.uid() or new.vehicule_id is not null
     or new.statut is distinct from 'en_attente' then
    return new;                                   -- refusée par les règles d'accès
  end if;
  if new.type not in ('permis', 'carte_vtc', 'registre_vtc', 'piece_identite', 'justificatif_domicile', 'autre')
     and not (new.type in ('justificatif_entreprise', 'carte_grise', 'assurance', 'controle_technique', 'vignette_vtc')
              and exists (select 1 from public.chauffeurs c where c.id = new.chauffeur_id and not c.salarie)) then
    raise exception 'Les pièces du véhicule sont déposées par LOC RÉACTION.';
  end if;
  if new.fichier_chemin is null or split_part(new.fichier_chemin, '/', 1) <> new.chauffeur_id::text
     or new.fichier_chemin like '%..%' or new.fichier_chemin !~ '^[0-9a-f-]{36}/[^/]+$' then
    raise exception 'Fichier invalide : déposez le document depuis votre espace.';
  end if;
  new.commentaire := null;
  new.numero := nullif(left(trim(coalesce(new.numero, '')), 60), '');
  new.cree_le := now();
  return new;
end;
$$;


-- #############################################################################
-- 4. CANDIDATURE : FORMULE ET VÉHICULE
-- #############################################################################
-- Nouveaux paramètres ajoutés à la fin, avec une valeur par défaut : les
-- appels existants (salariés) restent valables. L'ancienne signature part,
-- pour qu'aucun appel ne soit ambigu.
drop function public.deposer_candidature(text, text, boolean, text, text, date, text, date);

create function public.deposer_candidature(
  p_ville                    text,
  p_experience               text,
  p_a_carte_vtc              boolean,
  p_message                  text    default null,
  p_carte_vtc_numero         text    default null,
  p_carte_vtc_expiration     date    default null,
  p_permis_numero            text    default null,
  p_permis_expiration        date    default null,
  p_independant              boolean default false,
  p_vehicule_marque          text    default null,
  p_vehicule_modele          text    default null,
  p_vehicule_immatriculation text    default null,
  p_vehicule_annee           integer default null,
  p_vehicule_places          integer default null,
  p_siret                    text    default null,
  p_vehicule_energie         text    default null
)
returns public.candidatures
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_profil       public.profils;
  v_candidature  public.candidatures;
  v_independant  boolean := coalesce(p_independant, false);
  v_marque       text := nullif(left(trim(coalesce(p_vehicule_marque, '')), 40), '');
  v_modele       text := nullif(left(trim(coalesce(p_vehicule_modele, '')), 60), '');
  -- Immatriculation sans espace, point ni tiret (« ga 123 bc » → « GA123BC ») ;
  -- format actuel (deux lettres, trois chiffres, deux lettres) remis avec
  -- ses tirets plus bas (« GA-123-BC »), comme dans la flotte
  v_immat        text := nullif(upper(regexp_replace(coalesce(p_vehicule_immatriculation, ''), '[\s.-]', '', 'g')), '');
  v_siret        text := nullif(regexp_replace(coalesce(p_siret, ''), '\s', '', 'g'), '');
begin
  if v_immat ~ '^[A-Z]{2}[0-9]{3}[A-Z]{2}$' then
    v_immat := substr(v_immat, 1, 2) || '-' || substr(v_immat, 3, 3) || '-' || substr(v_immat, 6, 2);
  end if;
  select * into v_profil from public.profils p where p.id = auth.uid() and p.statut = 'actif';
  if v_profil.id is null then
    raise exception 'Créez votre compte ou connectez-vous pour postuler.';
  end if;
  if v_profil.role <> 'client' then
    raise exception 'Votre compte a déjà le rôle « % ».', v_profil.role;
  end if;
  if v_profil.prenom = '' or v_profil.nom = '' or v_profil.telephone is null then
    raise exception 'Complétez votre prénom, votre nom et votre téléphone dans votre compte avant de postuler.';
  end if;
  if exists (select 1 from public.candidatures c where c.profil_id = v_profil.id) then
    raise exception 'Vous avez déjà envoyé une candidature : nous revenons vers vous rapidement.';
  end if;

  -- Partenaire indépendant : son véhicule et son entreprise
  if v_independant then
    if v_marque is null or v_modele is null then
      raise exception 'Indiquez la marque et le modèle de votre véhicule.';
    end if;
    if v_immat is null or v_immat !~ '^[A-Z0-9-]{4,12}$' then
      raise exception 'Immatriculation invalide : lettres et chiffres (ex. GA-123-BC).';
    end if;
    if p_vehicule_annee is not null
       and (p_vehicule_annee < 1990 or p_vehicule_annee > extract(year from now() at time zone 'Europe/Paris')::integer + 1) then
      raise exception 'Année du véhicule invalide.';
    end if;
    if p_vehicule_places is not null and p_vehicule_places not between 1 and 8 then
      raise exception 'Places passagers : entre 1 et 8.';
    end if;
    if v_siret is not null and v_siret !~ '^[0-9]{14}$' then
      raise exception 'Numéro SIRET invalide : 14 chiffres.';
    end if;
    if p_vehicule_energie is not null and p_vehicule_energie not in ('hybride', 'electrique', 'essence', 'diesel', 'autre') then
      raise exception 'Énergie du véhicule inconnue.';
    end if;
  end if;

  insert into public.candidatures (profil_id, ville, experience, a_carte_vtc, message, independant,
                                   vehicule_marque, vehicule_modele, vehicule_immatriculation, vehicule_annee,
                                   vehicule_places, vehicule_energie, siret)
  values (v_profil.id, left(trim(coalesce(p_ville, '')), 120), left(trim(coalesce(p_experience, '')), 2000),
          coalesce(p_a_carte_vtc, false), nullif(left(trim(coalesce(p_message, '')), 2000), ''), v_independant,
          case when v_independant then v_marque end, case when v_independant then v_modele end,
          case when v_independant then v_immat end, case when v_independant then p_vehicule_annee end,
          case when v_independant then p_vehicule_places end, case when v_independant then p_vehicule_energie end,
          case when v_independant then v_siret end)
  returning * into v_candidature;

  -- Fiche « candidat » ; un partenaire est indépendant dès sa candidature
  -- (il peut ainsi déposer les pièces de son entreprise et de son véhicule)
  insert into public.chauffeurs (id, statut, salarie, carte_vtc_numero, carte_vtc_expiration, permis_numero, permis_expiration)
  values (v_profil.id, 'candidat', not v_independant, nullif(trim(coalesce(p_carte_vtc_numero, '')), ''), p_carte_vtc_expiration,
          nullif(trim(coalesce(p_permis_numero, '')), ''), p_permis_expiration)
  on conflict (id) do nothing;

  perform prive.notifier_admins('document',
    case when v_independant then 'Nouvelle candidature : partenaire indépendant' else 'Nouvelle candidature chauffeur' end,
    trim(v_profil.prenom || ' ' || v_profil.nom) || coalesce(' · ' || nullif(trim(coalesce(p_ville, '')), ''), '')
      || case when v_independant then ' · ' || v_marque || ' ' || v_modele else '' end,
    '/admin/chauffeurs/');
  return v_candidature;
end;
$$;

revoke all on function public.deposer_candidature(text, text, boolean, text, text, date, text, date, boolean,
                                                  text, text, text, integer, integer, text, text) from public, anon;
grant execute on function public.deposer_candidature(text, text, boolean, text, text, date, text, date, boolean,
                                                     text, text, text, integer, integer, text, text) to authenticated;


-- #############################################################################
-- 5. VÉHICULE D'UN PARTENAIRE : DATES DE SES PIÈCES VALIDÉES
-- #############################################################################
-- Les pièces du véhicule d'un partenaire sont rattachées à sa fiche (il les
-- dépose et les renouvelle lui-même). Leurs dates de fin de validité, une
-- fois les pièces validées, sont reportées sur le véhicule qui lui est
-- affecté : la plus lointaine de chaque type.
create or replace function prive.reporter_pieces_partenaire(p_chauffeur uuid)
returns void
language sql security definer set search_path = ''
as $$
  update public.vehicules v set
    assurance_expiration = coalesce((select max(d.expire_le) from public.documents d
                                      where d.chauffeur_id = c.id and d.type = 'assurance' and d.statut = 'valide'),
                                    v.assurance_expiration),
    controle_technique_expiration = coalesce((select max(d.expire_le) from public.documents d
                                               where d.chauffeur_id = c.id and d.type = 'controle_technique' and d.statut = 'valide'),
                                             v.controle_technique_expiration),
    vignette_vtc_expiration = coalesce((select max(d.expire_le) from public.documents d
                                         where d.chauffeur_id = c.id and d.type = 'vignette_vtc' and d.statut = 'valide'),
                                       v.vignette_vtc_expiration),
    vignette_vtc_numero = coalesce((select d.numero from public.documents d
                                     where d.chauffeur_id = c.id and d.type = 'vignette_vtc' and d.statut = 'valide'
                                       and d.numero is not null
                                     order by d.expire_le desc nulls last, d.verifie_le desc nulls last limit 1),
                                   v.vignette_vtc_numero)
    from public.chauffeurs c
   where c.id = p_chauffeur and not c.salarie and v.id = c.vehicule_id
$$;

-- Véhicule affecté (validation de la candidature, affectation, fiche
-- modifiée) ou passage en indépendant : les dates sont reportées
create or replace function prive.reporter_pieces_au_vehicule()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  perform prive.reporter_pieces_partenaire(new.id);
  return new;
end;
$$;

create trigger reporter_pieces_au_vehicule
  after insert or update of vehicule_id, salarie on public.chauffeurs
  for each row when (new.vehicule_id is not null and not new.salarie)
  execute function prive.reporter_pieces_au_vehicule();

-- Pièce du véhicule d'un partenaire validée (assurance renouvelée…)
create or replace function prive.reporter_piece_validee()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  perform prive.reporter_pieces_partenaire(new.chauffeur_id);
  return new;
end;
$$;

create trigger reporter_piece_validee
  after update of statut on public.documents
  for each row when (new.statut = 'valide' and new.chauffeur_id is not null
                     and new.type in ('assurance', 'controle_technique', 'vignette_vtc'))
  execute function prive.reporter_piece_validee();

-- Fonctions internes : jamais appelées directement
revoke all on function prive.reporter_pieces_partenaire(uuid), prive.reporter_pieces_au_vehicule(),
  prive.reporter_piece_validee() from public, anon, authenticated;


-- #############################################################################
-- 6. ADMINISTRATION : LISTE DES CHAUFFEURS ET CANDIDATURES
-- #############################################################################
-- Reprise de la migration 9 : la candidature porte en plus la formule, le
-- véhicule déclaré et le SIRET.
create or replace function public.admin_lister_chauffeurs()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.est_admin() then
    raise exception 'Réservé à l''administration.';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', c.id, 'statut', c.statut, 'salarie', c.salarie, 'chauffeuse', c.chauffeuse,
      'prenom', p.prenom, 'nom', p.nom, 'email', p.email, 'telephone', p.telephone,
      'compte_statut', p.statut, 'role', p.role,
      'vehicule_id', c.vehicule_id,
      'vehicule', case when v.id is not null then v.marque || ' ' || v.modele || ' · ' || v.immatriculation end,
      'carte_vtc_numero', c.carte_vtc_numero, 'carte_vtc_expiration', c.carte_vtc_expiration,
      'permis_numero', c.permis_numero, 'permis_expiration', c.permis_expiration,
      'note_moyenne', c.note_moyenne, 'nb_notes', c.nb_notes,
      'courses_proposees', c.courses_proposees, 'courses_acceptees', c.courses_acceptees,
      'valide_le', c.valide_le, 'cree_le', c.cree_le,
      'en_ligne', coalesce(po.en_ligne and po.maj_le > now() - interval '3 minutes', false),
      'courses_30_jours', (select count(*) from public.courses x
                           where x.chauffeur_id = c.id and x.statut = 'terminee' and x.terminee_le > now() - interval '30 days'),
      'candidature', (select jsonb_build_object('statut', ca.statut, 'ville', ca.ville, 'experience', ca.experience,
                                                'a_carte_vtc', ca.a_carte_vtc, 'message', ca.message,
                                                'motif_refus', ca.motif_refus, 'cree_le', ca.cree_le, 'traitee_le', ca.traitee_le,
                                                'independant', ca.independant, 'vehicule_marque', ca.vehicule_marque,
                                                'vehicule_modele', ca.vehicule_modele,
                                                'vehicule_immatriculation', ca.vehicule_immatriculation,
                                                'vehicule_annee', ca.vehicule_annee, 'vehicule_places', ca.vehicule_places,
                                                'vehicule_energie', ca.vehicule_energie, 'siret', ca.siret)
                      from public.candidatures ca where ca.profil_id = c.id),
      'documents', coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'type', d.type, 'statut', d.statut,
                                                                'numero', d.numero, 'expire_le', d.expire_le,
                                                                'fichier_chemin', d.fichier_chemin, 'commentaire', d.commentaire,
                                                                'cree_le', d.cree_le, 'verifie_le', d.verifie_le)
                                              order by d.cree_le desc)
                             from public.documents d where d.chauffeur_id = c.id), '[]'::jsonb)
    ) order by case c.statut when 'candidat' then 0 when 'valide' then 1 when 'suspendu' then 2 else 3 end,
               p.prenom, p.nom)
    from public.chauffeurs c
    join public.profils p on p.id = c.id
    left join public.vehicules v on v.id = c.vehicule_id
    left join public.positions po on po.chauffeur_id = c.id
  ), '[]'::jsonb);
end;
$$;
