-- =============================================================================
-- LOC RÉACTION S.A.S — Base de données de la version 2
-- Migration 35 : PAIE — mandat social, net à payer voulu, recalcul automatique
-- -----------------------------------------------------------------------------
--   1. Mandat social : nouveau type « mandat » pour le dirigeant assimilé
--      salarié (président(e) de SAS rémunéré(e) pour son mandat, sans contrat
--      de travail) : ni assurance chômage ni AGS, ni réduction générale, ni
--      congés payés, ni SMIC, ni heures majorées, ni contrat de travail.
--      Nouvelle condition des lignes de cotisation : « salarie » (titulaires
--      d'un contrat de travail seulement) pour l'assurance chômage et l'AGS.
--   2. Calcul détaillé (prive.calcul_bulletin) : le calcul de la migration
--      16b avec un salaire de base du mois imposé, le mandat social, et les
--      cumuls repris du brouillon du mois précédent.
--   3. Variables du mois « salaire de base du mois » et « net à payer voulu » :
--      pour un net voulu, le salaire de base est recherché au centime près
--      (prive.calculer_bulletin, même signature qu'avant).
--   4. Recalcul automatique des brouillons : à chaque changement de la fiche
--      du salarié, des paramètres de paie, de l'entreprise, du SMIC, de la
--      grille du taux neutre, d'une absence, d'une reprise, ou d'un bulletin
--      du mois précédent (enregistré, validé, supprimé), dans l'ordre des
--      mois. Un bulletin validé, lui, ne bouge jamais.
--   5. Fonctions de l'administration mises à jour (préparer, enregistrer,
--      valider, fiche du salarié).
--   6. Déclencheurs et droits.
-- =============================================================================


-- #############################################################################
-- 1. MANDAT SOCIAL
-- #############################################################################
alter table public.salaries drop constraint salaries_type_contrat_check;
alter table public.salaries add constraint salaries_type_contrat_check
  check (type_contrat in ('CDI', 'CDD', 'apprentissage', 'mandat'));
comment on column public.salaries.type_contrat is
  'CDI, CDD, apprentissage, ou mandat : dirigeant assimilé salarié (président(e) de SAS rémunéré(e) pour son mandat, sans contrat de travail).';

alter table public.parametres_paie drop constraint parametres_paie_condition;
alter table public.parametres_paie add constraint parametres_paie_condition
  check (condition in ('toujours', 'cadre', 'non_cadre', 'au_dela_plafond', 'salarie'));
comment on column public.parametres_paie.condition is
  'toujours ; cadre (Apec, prévoyance) ; non_cadre ; au_dela_plafond (CET : salaire au-dessus du plafond) ; '
  'salarie : titulaires d''un contrat de travail seulement (assurance chômage, AGS), jamais un mandataire social.';

-- Assurance chômage et AGS : dues pour les seuls titulaires d'un contrat de
-- travail (années dont les paramètres ne sont pas encore validés ; une année
-- validée se corrige après retrait de la validation)
update public.parametres_paie p set condition = 'salarie'
 where p.code in ('chomage', 'ags') and p.condition = 'toujours'
   and exists (select 1 from public.constantes_paie c where c.annee = p.annee and not c.valide_par_comptable);


-- #############################################################################
-- 2. CALCUL DÉTAILLÉ D'UN BULLETIN (salaire de base du mois imposé ou non)
-- #############################################################################
-- Le calcul de la migration 16b, avec : mandat social (ni chômage, ni AGS,
-- ni réduction générale, ni congés payés, ni SMIC, ni heures majorées),
-- salaire de base du mois, cumuls repris du brouillon du mois précédent.
create or replace function prive.calcul_bulletin(p_salarie uuid, p_periode date, p_variables jsonb, p_base_mois numeric)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  s               public.salaries;
  so              public.societe;
  c               public.constantes_paie;
  rp              public.reprises_paie;
  bp              public.bulletins;
  l               public.parametres_paie;
  v_annee         integer := extract(year from p_periode)::integer;
  v_fin           date := (p_periode + interval '1 month')::date - 1;
  v_prec          date := (p_periode - interval '1 month')::date;
  v_mois          text := prive.mois_lisible(p_periode);
  v_nom           text;
  v_mandat        boolean;                -- dirigeant assimilé salarié (mandat social)
  v_convention    text;
  v_manquants     text[];
  v_suivant       date;
  -- Présence dans le mois
  v_du            date;
  v_au            date;
  v_complet       boolean;
  v_jours_mois    integer;
  v_jours_pres    integer;
  v_ouvres_mois   integer;
  v_ouvres_pres   integer;
  v_ratio         numeric := 1;
  -- Salaire de base
  v_heures        numeric;
  v_heures_ref    numeric;
  v_base_mensuel  numeric;
  v_taux          numeric;
  v_base_mois     numeric;
  v_heures_base   numeric;
  v_smic          numeric;
  v_smic_du       date;
  -- Variables du mois
  v_hs25          numeric;
  v_hs50          numeric;
  v_hc10          numeric;
  v_hc25          numeric;
  v_absences      jsonb;
  v_primes        jsonb;
  v_avantages     jsonb;
  v_non_soumis    jsonb;
  v_acompte       numeric;
  v_paiement      date;
  -- Lignes
  v_rem           jsonb := '[]'::jsonb;
  v_cot           jsonb := '[]'::jsonb;
  v_all           jsonb := '[]'::jsonb;
  v_apres         jsonb := '[]'::jsonb;
  v_ctrl          jsonb := '[]'::jsonb;
  e               jsonb;
  v_taux_maj      numeric;
  v_montant       numeric;
  v_brut          numeric := 0;
  v_abs_heures    numeric := 0;
  v_hs_heures     numeric := 0;
  v_hs_sup        numeric := 0;
  v_hs_montant    numeric := 0;
  v_avantages_tot numeric := 0;
  v_non_soumis_tot numeric := 0;
  v_heures_payees numeric;
  -- Cotisations
  v_plafond       numeric;
  v_t1            numeric;
  v_t2            numeric;
  v_assiette      numeric;
  v_sal           numeric;
  v_pat           numeric;
  v_psc_pat       numeric := 0;
  v_sante_pat     numeric := 0;
  v_prev_pat      numeric := 0;
  v_prev_sal      numeric := 0;
  v_taux_retraite numeric := 0;
  v_taux_sal_hs   numeric := 0;
  v_taux_csg_ded  numeric := 0;
  v_base_csg      numeric;
  v_sante_active  boolean := false;
  v_at_nul        boolean := false;
  -- Allègements
  v_red_taux      numeric := 0;
  v_red_sal       numeric := 0;
  v_ded_pat       numeric := 0;
  v_smic_mois     numeric := 0;
  v_smic_cumul    numeric := 0;
  v_remu_cumul    numeric := 0;
  v_coef          numeric := 0;
  v_rgdu_cumul    numeric := 0;
  v_rgdu_mois     numeric := 0;
  v_rgdu_imputable numeric := 0;
  v_rgdu_applique numeric := 0;
  -- Totaux et nets
  v_total_sal     numeric := 0;
  v_total_pat     numeric := 0;
  v_sal_deduct    numeric := 0;
  v_allegements   numeric := 0;
  v_net_avant     numeric;
  v_net_social    numeric;
  v_hs_net        numeric := 0;
  v_hs_exo        numeric := 0;
  v_csg_hs        numeric := 0;
  v_net_imposable numeric;
  v_taux_pas      numeric;
  v_pas_type      text;
  v_grille_du     date;
  v_pas           numeric := 0;
  v_net_payer     numeric;
  v_cout          numeric;
  -- Mois précédent : cumuls de l'année et congés
  v_source        text;
  v_prec_cumuls   jsonb := '{}'::jsonb;
  v_prec_conges   jsonb;
  -- Congés payés
  v_ref           date;
  v_n1            numeric := 0;
  v_n             numeric := 0;
  v_n_acquis      numeric := 0;
  v_n_pris        numeric := 0;
  v_n1_pris       numeric := 0;
  v_j_ss          integer := 0;
  v_j_mal         integer := 0;
  v_acquis        numeric := 0;
  v_pris          numeric := 0;
  v_pris_n1       numeric := 0;
  -- Vérification
  v_ecarts        integer := 0;
begin
  -- ===========================================================================
  -- 1. Salarié, entreprise, paramètres de l'année
  -- ===========================================================================
  select * into s from public.salaries sa where sa.id = p_salarie;
  if not found then
    raise exception 'Salarié introuvable.';
  end if;
  v_nom := s.prenom || ' ' || s.nom;
  v_mandat := s.type_contrat = 'mandat';
  if p_periode is null or extract(day from p_periode) <> 1 then
    raise exception 'Période invalide : un bulletin couvre un mois.';
  end if;
  select * into so from public.societe so1 where so1.id = 1;
  select * into c from public.constantes_paie cp where cp.annee = v_annee;
  if not found then
    raise exception 'Paramètres de paie % absents : créez-les dans l''onglet « Paramètres de paie ».', v_annee;
  end if;
  -- Mandataire social : aucune convention collective ne régit son mandat
  v_convention := case when v_mandat then coalesce(nullif(trim(s.convention_collective), ''), 'Sans objet (mandataire social)')
                       else coalesce(nullif(trim(s.convention_collective), ''), nullif(trim(so.convention_collective), '')) end;

  -- ===========================================================================
  -- 2. Présence dans le mois : entrée ou sortie en cours de mois
  -- ===========================================================================
  v_du := greatest(p_periode, s.date_entree);
  v_au := least(v_fin, coalesce(s.date_sortie, v_fin));
  if v_du > v_au then
    raise exception '%', v_nom || ' n''est pas sous contrat en ' || v_mois || ' (entrée le ' || to_char(s.date_entree, 'DD/MM/YYYY')
                         || coalesce(', sortie le ' || to_char(s.date_sortie, 'DD/MM/YYYY'), '') || ').';
  end if;
  v_complet := v_du = p_periode and v_au = v_fin;
  v_jours_mois := v_fin - p_periode + 1;
  v_jours_pres := v_au - v_du + 1;
  v_ouvres_mois := prive.jours_ouvres(p_periode, v_fin);
  v_ouvres_pres := prive.jours_ouvres(v_du, v_au);
  if not v_complet then
    v_ratio := v_ouvres_pres::numeric / v_ouvres_mois;
  end if;

  -- ===========================================================================
  -- 3. Mois précédent : d'où viennent les cumuls de l'année et les congés
  --    (bulletin validé du mois précédent, ou reprise d'une paie faite
  --    ailleurs, ou entrée dans le mois)
  -- ===========================================================================
  select * into rp from public.reprises_paie r where r.salarie_id = s.id;
  if rp.salarie_id is not null and p_periode <= rp.mois then
    raise exception '%', 'Jusqu''en ' || prive.mois_lisible(rp.mois) || ' compris, la paie de ' || v_nom
                         || ' a été faite ailleurs (reprise des cumuls) : ce bulletin ne s''établit pas ici.';
  end if;
  select * into bp from public.bulletins b where b.salarie_id = s.id and b.periode = v_prec;
  if bp.id is not null and bp.statut <> 'brouillon' then
    v_source := 'bulletin';
    v_prec_conges := bp.calcul -> 'conges';
    if extract(month from p_periode) <> 1 then
      v_prec_cumuls := coalesce(bp.calcul -> 'cumuls', '{}'::jsonb);
    end if;
  elsif bp.id is not null and bp.calcul ? 'cumuls' then
    -- Brouillon du mois précédent : ses cumuls et ses congés sont repris pour
    -- que chaque brouillon soit juste (et s'imprime juste) ; la validation,
    -- elle, se fait toujours dans l'ordre des mois
    v_source := 'brouillon';
    v_prec_conges := bp.calcul -> 'conges';
    if extract(month from p_periode) <> 1 then
      v_prec_cumuls := coalesce(bp.calcul -> 'cumuls', '{}'::jsonb);
    end if;
    v_ctrl := v_ctrl || prive.controle('bloquant', 'precedent', 'Le bulletin ' || prive.de_mois(v_prec)
      || ' est encore en brouillon : validez les mois dans l''ordre (ses cumuls sont déjà repris ici).');
  elsif rp.salarie_id is not null and rp.mois = v_prec then
    v_source := 'reprise';
    v_prec_conges := jsonb_build_object(
      'reference', make_date(extract(year from rp.mois)::integer - case when extract(month from rp.mois) >= 6 then 0 else 1 end, 6, 1),
      'n1_solde', rp.cp_n1, 'n_solde', rp.cp_n, 'n_acquis', rp.cp_n, 'n_pris', 0, 'n1_pris', 0);
    if extract(month from p_periode) <> 1 then
      v_prec_cumuls := rp.cumuls;
    end if;
  elsif s.date_entree >= p_periode then
    v_source := 'entree';
  else
    v_source := 'manquant';
    v_ctrl := v_ctrl || prive.controle('bloquant', 'precedent', case
      when bp.id is not null then 'Le bulletin ' || prive.de_mois(v_prec) || ' est encore en brouillon : validez les mois dans l''ordre.'
      else 'Aucun bulletin validé en ' || prive.mois_lisible(v_prec) || ' : établissez d''abord ce bulletin, ou saisissez la reprise de la paie '
           || 'faite ailleurs (fiche du salarié). Sans cela, les cumuls de l''année, la réduction générale et les congés seraient faux.' end);
  end if;
  select b.periode into v_suivant from public.bulletins b
   where b.salarie_id = s.id and b.periode > p_periode and b.statut <> 'brouillon' order by b.periode limit 1;
  if v_suivant is not null then
    v_ctrl := v_ctrl || prive.controle('bloquant', 'ordre', 'Le bulletin ' || prive.de_mois(v_suivant)
      || ' est déjà validé : un mois antérieur ne s''établit plus, l''oubli se régularise sur le prochain bulletin.');
  end if;

  -- ===========================================================================
  -- 4. Salaire de base mensualisé ; taux horaire exact, jamais arrondi au
  --    centime : 4 décimales, ou 5 ou 6 s'il le faut pour que heures × taux
  --    redonne le salaire de base au centime près
  -- ===========================================================================
  v_heures := s.heures_mensuelles;
  v_heures_ref := case when v_heures = 151.67 then 1820.0 / 12 else v_heures end;     -- 35 h × 52 semaines / 12 mois
  -- Salaire de base du mois : saisi pour ce mois (ou recherché pour un net
  -- à payer voulu), sinon celui de la fiche
  v_base_mensuel := coalesce(round(p_base_mois, 2), s.salaire_base_mensuel, round(s.taux_horaire * v_heures, 2));
  if v_base_mensuel is null then
    raise exception 'Indiquez le salaire de base mensuel (ou le taux horaire) sur la fiche de %.', v_nom;
  end if;
  v_taux := round(v_base_mensuel / v_heures, 4);
  if round(v_heures * v_taux, 2) <> v_base_mensuel then
    v_taux := round(v_base_mensuel / v_heures, 5);
  end if;
  if round(v_heures * v_taux, 2) <> v_base_mensuel then
    v_taux := round(v_base_mensuel / v_heures, 6);
  end if;
  v_base_mois := case when v_complet then v_base_mensuel else round(v_base_mensuel * v_ratio, 2) end;
  v_heures_base := case when v_complet then v_heures else round(v_heures * v_ratio, 2) end;
  select m.horaire, m.valable_du into v_smic, v_smic_du
    from public.smic m where m.valable_du <= v_fin order by m.valable_du desc limit 1;
  if v_smic is null then
    v_smic := c.smic_horaire;
    v_smic_du := make_date(v_annee, 1, 1);
  end if;

  -- ===========================================================================
  -- 5. Variables du mois
  -- ===========================================================================
  v_hs25 := prive.variable_nombre(p_variables, 'heures_sup_25', 'Heures supplémentaires majorées à 25 %', 100);
  v_hs50 := prive.variable_nombre(p_variables, 'heures_sup_50', 'Heures supplémentaires majorées à 50 %', 100);
  v_hc10 := prive.variable_nombre(p_variables, 'heures_comp_10', 'Heures complémentaires majorées à 10 %', 100);
  v_hc25 := prive.variable_nombre(p_variables, 'heures_comp_25', 'Heures complémentaires majorées à 25 %', 100);
  if s.temps = 'partiel' and v_hs25 + v_hs50 > 0 then
    raise exception 'Un salarié à temps partiel fait des heures complémentaires, pas des heures supplémentaires.';
  end if;
  if v_mandat and v_hs25 + v_hs50 + v_hc10 + v_hc25 > 0 then
    raise exception 'Un mandataire social n''a pas d''heures supplémentaires ni complémentaires : sa rémunération est fixée pour le mandat.';
  end if;
  if s.temps = 'plein' and v_hc10 + v_hc25 > 0 then
    raise exception 'Les heures complémentaires concernent un temps partiel : saisissez des heures supplémentaires.';
  end if;
  v_absences := prive.variable_liste(p_variables, 'absences', 'Absences non rémunérées', 'heures', 200);
  v_primes := prive.variable_liste(p_variables, 'primes', 'Primes et indemnités soumises', 'montant', 100000);
  v_avantages := prive.variable_liste(p_variables, 'avantages', 'Avantages en nature', 'montant', 10000);
  v_non_soumis := prive.variable_liste(p_variables, 'non_soumis', 'Indemnités non soumises', 'montant', 10000);
  v_acompte := prive.variable_nombre(p_variables, 'acompte', 'Acompte', 100000);
  v_paiement := v_fin;
  if jsonb_typeof(p_variables -> 'date_paiement') = 'string' then
    begin
      v_paiement := (p_variables ->> 'date_paiement')::date;
    exception when others then
      raise exception 'Date de paiement invalide.';
    end;
    if v_paiement < p_periode or v_paiement > v_fin + 15 then
      raise exception 'Date de paiement : entre le % et le %.', to_char(p_periode, 'DD/MM/YYYY'), to_char(v_fin + 15, 'DD/MM/YYYY');
    end if;
  end if;

  -- ===========================================================================
  -- 6. Rémunération brute
  -- ===========================================================================
  v_rem := v_rem || jsonb_build_array(jsonb_build_object('code', 'salaire_base', 'libelle', 'Salaire de base',
    'base', v_heures, 'taux', v_taux, 'montant', v_base_mensuel));
  if not v_complet then
    v_rem := v_rem || jsonb_build_array(jsonb_build_object('code', 'entree_sortie',
      'libelle', case when v_du > p_periode and v_au < v_fin then 'Entrée le ' || to_char(v_du, 'DD/MM/YYYY') || ', sortie le ' || to_char(v_au, 'DD/MM/YYYY')
                      when v_du > p_periode then 'Entrée en cours de mois, le ' || to_char(v_du, 'DD/MM/YYYY')
                      else 'Sortie en cours de mois, le ' || to_char(v_au, 'DD/MM/YYYY') end,
      'detail', v_ouvres_pres || ' jour(s) ouvré(s) payé(s) sur ' || v_ouvres_mois,
      'base', null, 'taux', null, 'montant', v_base_mois - v_base_mensuel));
  end if;
  for e in select x from jsonb_array_elements(v_absences) as t(x) loop
    v_abs_heures := v_abs_heures + (e ->> 'heures')::numeric;
    v_rem := v_rem || jsonb_build_array(jsonb_build_object('code', 'absence', 'libelle', e ->> 'libelle',
      'base', (e ->> 'heures')::numeric, 'taux', v_taux, 'montant', -round((e ->> 'heures')::numeric * v_taux, 2)));
  end loop;
  if v_abs_heures > v_heures_base then
    raise exception 'Les absences (% h) dépassent les heures payées du mois (% h).', prive.nombre_fr(v_abs_heures), prive.nombre_fr(v_heures_base);
  end if;
  for e in select x from jsonb_array_elements(jsonb_build_array(
      jsonb_build_object('code', 'heures_sup_25', 'libelle', 'Heures supplémentaires majorées à 25 %', 'heures', v_hs25, 'majoration', 1.25, 'sup', true),
      jsonb_build_object('code', 'heures_sup_50', 'libelle', 'Heures supplémentaires majorées à 50 %', 'heures', v_hs50, 'majoration', 1.50, 'sup', true),
      jsonb_build_object('code', 'heures_comp_10', 'libelle', 'Heures complémentaires majorées à 10 %', 'heures', v_hc10, 'majoration', 1.10, 'sup', false),
      jsonb_build_object('code', 'heures_comp_25', 'libelle', 'Heures complémentaires majorées à 25 %', 'heures', v_hc25, 'majoration', 1.25, 'sup', false)))
      as t(x) loop
    continue when (e ->> 'heures')::numeric = 0;
    v_taux_maj := round(v_taux * (e ->> 'majoration')::numeric, 6);
    v_montant := round((e ->> 'heures')::numeric * v_taux_maj, 2);
    v_hs_heures := v_hs_heures + (e ->> 'heures')::numeric;
    if (e ->> 'sup')::boolean then
      v_hs_sup := v_hs_sup + (e ->> 'heures')::numeric;
    end if;
    v_hs_montant := v_hs_montant + v_montant;
    v_rem := v_rem || jsonb_build_array(jsonb_build_object('code', e ->> 'code', 'libelle', e ->> 'libelle',
      'base', (e ->> 'heures')::numeric, 'taux', v_taux_maj, 'montant', v_montant));
  end loop;
  for e in select x from jsonb_array_elements(v_primes) as t(x) loop
    v_rem := v_rem || jsonb_build_array(jsonb_build_object('code', 'prime', 'libelle', e ->> 'libelle',
      'base', null, 'taux', null, 'montant', (e ->> 'montant')::numeric));
  end loop;
  for e in select x from jsonb_array_elements(v_avantages) as t(x) loop
    v_avantages_tot := v_avantages_tot + (e ->> 'montant')::numeric;
    v_rem := v_rem || jsonb_build_array(jsonb_build_object('code', 'avantage_nature', 'libelle', 'Avantage en nature : ' || (e ->> 'libelle'),
      'base', null, 'taux', null, 'montant', (e ->> 'montant')::numeric));
  end loop;
  select coalesce(sum((x ->> 'montant')::numeric), 0) into v_brut from jsonb_array_elements(v_rem) as t(x);
  if v_brut < 0 then
    raise exception 'Le salaire brut est négatif : vérifiez les absences.';
  end if;
  v_heures_payees := v_heures_base - v_abs_heures + v_hs_heures;

  -- ===========================================================================
  -- 7. Plafond de la Sécurité sociale du mois : réduit pour un temps partiel
  --    (durée du contrat / durée légale) et pour une entrée ou une sortie en
  --    cours de mois (jours calendaires de présence / jours du mois)
  -- ===========================================================================
  v_plafond := c.plafond_mensuel_ss;
  if s.temps = 'partiel' then
    v_plafond := round(v_plafond * v_heures / 151.67, 2);
  end if;
  if not v_complet then
    v_plafond := round(v_plafond * v_jours_pres / v_jours_mois, 2);
  end if;
  v_t1 := least(v_brut, v_plafond);
  v_t2 := greatest(least(v_brut, 8 * v_plafond) - v_plafond, 0);

  -- ===========================================================================
  -- 8. Cotisations ligne par ligne (CSG et CRDS ensuite, sur leur assiette)
  -- ===========================================================================
  for l in select * from public.parametres_paie p
            where p.annee = v_annee and p.actif and p.assiette <> 'csg_crds' order by p.ordre, p.code loop
    continue when (l.condition = 'cadre' and not s.cadre) or (l.condition = 'non_cadre' and s.cadre)
               or (l.condition = 'au_dela_plafond' and v_brut <= v_plafond)
               or (l.condition = 'salarie' and v_mandat);
    continue when l.assiette = 'tranche_2' and v_t2 = 0;
    v_assiette := case l.assiette when 'brut' then v_brut when 'tranche_1' then v_t1 when 'tranche_2' then v_t2 end;
    if l.plafond_pmss is not null and l.assiette = 'brut' then
      v_assiette := least(v_assiette, round(l.plafond_pmss * v_plafond, 2));
    end if;
    if l.assiette = 'forfait' then
      v_sal := l.montant_salarial;
      v_pat := l.montant_patronal;
    else
      v_sal := round(v_assiette * l.taux_salarial / 100, 2);
      v_pat := round(v_assiette * l.taux_patronal / 100, 2);
    end if;
    if l.section = 'accidents_travail' and l.taux_patronal = 0 then
      v_at_nul := true;
    end if;
    -- Part patronale sur laquelle s'impute la réduction générale (accidents
    -- du travail : dans la limite fixée, 0,49 % du salaire en 2026)
    if l.rgdu then
      v_rgdu_imputable := v_rgdu_imputable + case when l.section = 'accidents_travail' and c.rgdu_taux_at is not null
                                                  then least(v_pat, round(v_assiette * c.rgdu_taux_at / 100, 2)) else v_pat end;
    end if;
    if l.protection is not null then
      v_psc_pat := v_psc_pat + v_pat;
    end if;
    if l.protection = 'sante' then
      v_sante_pat := v_sante_pat + v_pat;
      v_sante_active := true;
    elsif l.protection = 'prevoyance' then
      v_prev_pat := v_prev_pat + v_pat;
      v_prev_sal := v_prev_sal + v_sal;
    end if;
    -- Taux qui s'appliquent aussi aux heures supplémentaires (le haut du salaire)
    if (l.assiette = 'brut' and (l.plafond_pmss is null or v_brut <= l.plafond_pmss * v_plafond))
       or (l.assiette = 'tranche_1' and v_brut <= v_plafond) or (l.assiette = 'tranche_2' and v_brut > v_plafond) then
      v_taux_sal_hs := v_taux_sal_hs + l.taux_salarial;
      if l.section = 'retraite' then
        v_taux_retraite := v_taux_retraite + l.taux_salarial;
      end if;
    end if;
    v_cot := v_cot || jsonb_build_array(jsonb_build_object('section', l.section, 'code', l.code, 'libelle', l.libelle,
      'base', v_assiette,
      'taux_salarial', case when l.assiette = 'forfait' or l.taux_salarial = 0 then null else l.taux_salarial end, 'montant_salarial', v_sal,
      'taux_patronal', case when l.assiette = 'forfait' or l.taux_patronal = 0 then null else l.taux_patronal end, 'montant_patronal', v_pat,
      'deductible', l.deductible, 'protection', l.protection));
  end loop;

  -- CSG et CRDS : 98,25 % du brut jusqu'à 4 plafonds, le surplus en totalité,
  -- plus la part patronale de la santé et de la prévoyance
  v_base_csg := round(least(v_brut, 4 * v_plafond) * (1 - c.abattement_csg / 100) + greatest(v_brut - 4 * v_plafond, 0) + v_psc_pat, 2);
  for l in select * from public.parametres_paie p
            where p.annee = v_annee and p.actif and p.assiette = 'csg_crds' order by p.ordre, p.code loop
    continue when (l.condition = 'cadre' and not s.cadre) or (l.condition = 'non_cadre' and s.cadre)
               or (l.condition = 'au_dela_plafond' and v_brut <= v_plafond)
               or (l.condition = 'salarie' and v_mandat);
    v_sal := round(v_base_csg * l.taux_salarial / 100, 2);
    v_pat := round(v_base_csg * l.taux_patronal / 100, 2);
    if l.deductible then
      v_taux_csg_ded := v_taux_csg_ded + l.taux_salarial;
    end if;
    v_cot := v_cot || jsonb_build_array(jsonb_build_object('section', l.section, 'code', l.code, 'libelle', l.libelle,
      'base', v_base_csg,
      'taux_salarial', case when l.taux_salarial = 0 then null else l.taux_salarial end, 'montant_salarial', v_sal,
      'taux_patronal', case when l.taux_patronal = 0 then null else l.taux_patronal end, 'montant_patronal', v_pat,
      'deductible', l.deductible, 'protection', null));
  end loop;

  -- ===========================================================================
  -- 9. Allègements
  -- ===========================================================================
  -- 9a. Heures supplémentaires et complémentaires : réduction des cotisations
  --     salariales de retraite (11,31 % au plus), déduction forfaitaire
  --     patronale par heure supplémentaire
  if v_hs_montant > 0 then
    v_red_taux := least(c.reduction_salariale_hs, v_taux_retraite);
    v_red_sal := round(v_hs_montant * v_red_taux / 100, 2);
    if v_red_sal > 0 then
      v_all := v_all || jsonb_build_array(jsonb_build_object('section', 'allegements', 'code', 'reduction_salariale_hs',
        'libelle', 'Réduction de cotisations salariales sur heures ' || case when s.temps = 'partiel' then 'complémentaires' else 'supplémentaires' end,
        'base', v_hs_montant, 'taux_salarial', -v_red_taux, 'montant_salarial', -v_red_sal, 'taux_patronal', null, 'montant_patronal', 0));
    end if;
  end if;
  if v_hs_sup > 0 and c.deduction_patronale_hs > 0 then
    v_ded_pat := round(v_hs_sup * c.deduction_patronale_hs, 2);
    v_all := v_all || jsonb_build_array(jsonb_build_object('section', 'allegements', 'code', 'deduction_patronale_hs',
      'libelle', 'Déduction forfaitaire patronale sur heures supplémentaires', 'unite', 'euro_heure',
      'base', v_hs_sup, 'taux_salarial', null, 'montant_salarial', 0, 'taux_patronal', -c.deduction_patronale_hs, 'montant_patronal', -v_ded_pat));
  end if;

  -- 9b. Réduction générale dégressive unique : coefficient calculé sur les
  --     cumuls de l'année (rémunération brute et SMIC des heures payées),
  --     réduction de l'année moins celle des mois précédents (régularisation
  --     progressive)
  if v_mandat then
    null;                     -- pas de réduction générale pour un mandataire social
  elsif c.smic_horaire_rgdu is null then
    v_ctrl := v_ctrl || prive.controle('attention', 'rgdu', 'Réduction générale non paramétrée pour ' || v_annee || ' : aucune réduction calculée.');
  else
    v_smic_mois := round(c.smic_horaire_rgdu * greatest(v_heures_ref * v_ratio - v_abs_heures + v_hs_heures, 0), 2);
    v_smic_cumul := prive.cumul(v_prec_cumuls, 'smic_rgdu') + v_smic_mois;
    v_remu_cumul := prive.cumul(v_prec_cumuls, 'brut') + v_brut;
    if v_remu_cumul > 0 and v_remu_cumul < 3 * v_smic_cumul then
      v_coef := least(round(c.rgdu_tmin + c.rgdu_tdelta * power(0.5 * (3 * v_smic_cumul / v_remu_cumul - 1), c.rgdu_p), 4),
                      c.rgdu_tmin + c.rgdu_tdelta);
    end if;
    v_rgdu_cumul := round(v_coef * v_remu_cumul, 2);
    v_rgdu_mois := v_rgdu_cumul - prive.cumul(v_prec_cumuls, 'rgdu');
    -- Jamais plus que les cotisations du mois sur lesquelles elle s'impute :
    -- le reste se reprend les mois suivants (cumul de l'appliqué)
    if v_rgdu_mois > v_rgdu_imputable then
      v_ctrl := v_ctrl || prive.controle('attention', 'rgdu_plafond', 'Réduction générale limitée aux cotisations du mois ('
        || prive.euros(v_rgdu_imputable) || ') : ' || prive.euros(v_rgdu_mois - v_rgdu_imputable)
        || ' seront repris sur les mois suivants. Vérifiez les cumuls repris si ce n''est pas attendu.');
      v_rgdu_mois := v_rgdu_imputable;
    end if;
    v_rgdu_applique := prive.cumul(v_prec_cumuls, 'rgdu') + v_rgdu_mois;
    if v_rgdu_mois <> 0 then
      v_all := v_all || jsonb_build_array(jsonb_build_object('section', 'allegements', 'code', 'reduction_generale',
        'libelle', 'Réduction générale des cotisations patronales',
        'detail', 'Coefficient ' || replace(to_char(v_coef, 'FM0.0000'), '.', ',') || ' sur les rémunérations de l''année',
        'base', v_brut, 'taux_salarial', null, 'montant_salarial', 0, 'taux_patronal', null, 'montant_patronal', -v_rgdu_mois));
    end if;
  end if;

  -- ===========================================================================
  -- 10. Totaux, net avant impôt, net social
  -- ===========================================================================
  select coalesce(sum((x ->> 'montant_salarial')::numeric), 0), coalesce(sum((x ->> 'montant_patronal')::numeric), 0)
    into v_total_sal, v_total_pat
    from jsonb_array_elements(v_cot || v_all) as t(x);
  select coalesce(sum((x ->> 'montant_salarial')::numeric), 0) into v_sal_deduct
    from jsonb_array_elements(v_cot || v_all) as t(x) where coalesce((x ->> 'deductible')::boolean, true);
  select -coalesce(sum((x ->> 'montant_patronal')::numeric), 0) into v_allegements
    from jsonb_array_elements(v_all) as t(x);
  v_net_avant := v_brut - v_total_sal;
  -- Net social : brut − cotisations salariales obligatoires (CSG et CRDS
  -- comprises) + part patronale de la prévoyance ; la part salariale de la
  -- prévoyance n'en est pas retranchée
  v_net_social := v_brut - v_total_sal + v_prev_sal + v_prev_pat;

  -- ===========================================================================
  -- 11. Net imposable : heures supplémentaires et complémentaires exonérées
  --     d'impôt (leur montant net de cotisations) dans la limite annuelle ;
  --     la CSG déductible qui s'y rapporte ne l'est alors plus
  -- ===========================================================================
  if v_hs_montant > 0 then
    v_hs_net := v_hs_montant - greatest(round(v_hs_montant * v_taux_sal_hs / 100, 2) - v_red_sal, 0);
    v_hs_exo := least(v_hs_net, greatest(c.plafond_exoneration_hs - prive.cumul(v_prec_cumuls, 'hs_exonerees'), 0));
    if v_hs_exo > 0 then
      v_csg_hs := round(v_hs_montant * (1 - c.abattement_csg / 100) * v_taux_csg_ded / 100 * v_hs_exo / v_hs_net, 2);
    end if;
    if v_hs_exo < v_hs_net then
      v_ctrl := v_ctrl || prive.controle('info', 'heures_sup_plafond', 'Plafond annuel d''exonération d''impôt des heures supplémentaires atteint ('
        || prive.euros(c.plafond_exoneration_hs) || ') : ' || prive.euros(v_hs_net - v_hs_exo) || ' restent imposables.');
    end if;
  end if;
  v_net_imposable := v_brut - v_sal_deduct + v_csg_hs + v_sante_pat - v_hs_exo;

  -- ===========================================================================
  -- 12. Prélèvement à la source : taux personnalisé de la fiche, sinon grille
  --     du taux neutre en vigueur
  -- ===========================================================================
  if s.taux_pas is not null then
    v_taux_pas := s.taux_pas;
    v_pas_type := 'personnalise';
  else
    v_pas_type := 'neutre';
    select g.valable_du into v_grille_du from public.grille_taux_neutre g
     where g.valable_du <= v_fin order by g.valable_du desc limit 1;
    if v_grille_du is null then
      v_taux_pas := 0;
      v_ctrl := v_ctrl || prive.controle('bloquant', 'grille_pas', 'Aucune grille de taux neutre du prélèvement à la source en vigueur : complétez les paramètres de paie.');
    else
      select g.taux into v_taux_pas from public.grille_taux_neutre g
       where g.valable_du = v_grille_du and g.de <= greatest(v_net_imposable, 0) order by g.de desc limit 1;
      v_taux_pas := coalesce(v_taux_pas, 0);
      v_ctrl := v_ctrl || prive.controle('info', 'pas_neutre', 'Taux neutre appliqué (taux non personnalisé) : reportez sur la fiche le taux '
        || 'transmis par l''administration fiscale dès qu''il est connu.');
    end if;
  end if;
  if v_net_imposable > 0 then
    v_pas := round(v_net_imposable * v_taux_pas / 100, 2);
  end if;

  -- ===========================================================================
  -- 13. Après le net : avantages en nature (déjà dans le brut), indemnités
  --     non soumises, acompte ; net à payer ; coût total employeur
  -- ===========================================================================
  for e in select x from jsonb_array_elements(v_avantages) as t(x) loop
    v_apres := v_apres || jsonb_build_array(jsonb_build_object('code', 'avantage_nature',
      'libelle', 'Avantage en nature : ' || (e ->> 'libelle'), 'montant', -(e ->> 'montant')::numeric));
  end loop;
  for e in select x from jsonb_array_elements(v_non_soumis) as t(x) loop
    v_non_soumis_tot := v_non_soumis_tot + (e ->> 'montant')::numeric;
    v_apres := v_apres || jsonb_build_array(jsonb_build_object('code', 'non_soumis', 'libelle', e ->> 'libelle', 'montant', (e ->> 'montant')::numeric));
  end loop;
  if v_acompte > 0 then
    v_apres := v_apres || jsonb_build_array(jsonb_build_object('code', 'acompte', 'libelle', 'Acompte versé', 'montant', -v_acompte));
  end if;
  v_net_payer := v_net_avant - v_pas - v_avantages_tot + v_non_soumis_tot - v_acompte;
  v_cout := v_brut + v_total_pat;

  -- ===========================================================================
  -- 14. Congés payés : période de référence du 1er juin au 31 mai ;
  --     2,5 jours ouvrables par mois (2 jours par mois d'arrêt maladie),
  --     au prorata des jours du mois ; les congés pris se décomptent d'abord
  --     du solde N-1
  -- ===========================================================================
  v_ref := make_date(v_annee - case when extract(month from p_periode) >= 6 then 0 else 1 end, 6, 1);
  if v_prec_conges is not null then
    v_n1 := prive.cumul(v_prec_conges, 'n1_solde');
    v_n := prive.cumul(v_prec_conges, 'n_solde');
    v_n_acquis := prive.cumul(v_prec_conges, 'n_acquis');
    v_n_pris := prive.cumul(v_prec_conges, 'n_pris');
    v_n1_pris := prive.cumul(v_prec_conges, 'n1_pris');
    if (v_prec_conges ->> 'reference')::date < v_ref then
      if v_n1 > 0 then
        v_ctrl := v_ctrl || prive.controle('info', 'report_conges', prive.nombre_fr(v_n1)
          || ' jour(s) de congés de l''avant-dernière période n''ont pas été pris : ils restent au solde N-1 (report). Vérifiez-le avec l''expert-comptable.');
      end if;
      v_n1 := v_n1 + v_n;
      v_n := 0;
      v_n_acquis := 0;
      v_n_pris := 0;
      v_n1_pris := 0;
    end if;
  end if;
  select coalesce(sum(greatest(least(a.fin, v_au) - greatest(a.debut, v_du) + 1, 0)) filter (where a.type = 'sans_solde'), 0),
         coalesce(sum(greatest(least(a.fin, v_au) - greatest(a.debut, v_du) + 1, 0)) filter (where a.type = 'maladie'), 0)
    into v_j_ss, v_j_mal
    from public.absences a
   where a.salarie_id = s.id and a.statut = 'validee' and a.debut <= v_au and a.fin >= v_du;
  v_acquis := round((2.5 * greatest(v_jours_pres - v_j_ss - v_j_mal, 0) + 2.0 * least(v_j_mal, v_jours_pres)) / v_jours_mois, 2);
  select coalesce(sum(round(a.jours * prive.jours_ouvrables(greatest(a.debut, p_periode), least(a.fin, v_fin))
                            / nullif(prive.jours_ouvrables(a.debut, a.fin), 0), 2)), 0)
    into v_pris
    from public.absences a
   where a.salarie_id = s.id and a.statut = 'validee' and a.type = 'conges_payes' and a.debut <= v_fin and a.fin >= p_periode;
  if v_mandat then
    v_acquis := 0;           -- pas de congés payés pour un mandataire social
    v_pris := 0;
  end if;
  v_pris_n1 := least(v_pris, greatest(v_n1, 0));
  v_n1 := v_n1 - v_pris_n1;
  v_n := v_n + v_acquis - (v_pris - v_pris_n1);
  v_n_acquis := v_n_acquis + v_acquis;
  v_n_pris := v_n_pris + (v_pris - v_pris_n1);
  v_n1_pris := v_n1_pris + v_pris_n1;

  -- ===========================================================================
  -- 15. Contrôles
  -- ===========================================================================
  if not c.valide_par_comptable then
    v_ctrl := v_ctrl || prive.controle('bloquant', 'parametres', 'Paramètres de paie ' || v_annee
      || ' pas encore validés par l''expert-comptable : le bulletin se prépare, il ne se valide pas.');
  end if;
  if s.type_contrat not in ('apprentissage', 'mandat') and v_taux < v_smic then
    v_ctrl := v_ctrl || prive.controle('bloquant', 'smic', 'Taux horaire (' || prive.nombre_fr(v_taux) || ' €) inférieur au SMIC ('
      || prive.nombre_fr(v_smic) || ' € depuis le ' || to_char(v_smic_du, 'DD/MM/YYYY') || ') : corrigez le salaire sur la fiche.');
  end if;
  if v_at_nul then
    v_ctrl := v_ctrl || prive.controle('bloquant', 'at_mp', 'Taux accidents du travail à 0 : saisissez dans les paramètres de paie le taux '
      || 'notifié à l''entreprise (compte AT/MP sur net-entreprises.fr).');
  end if;
  v_manquants := array_remove(array[
    case when nullif(trim(so.siret), '') is null then 'SIRET' end,
    case when nullif(trim(so.code_ape), '') is null then 'code APE' end,
    case when nullif(trim(so.numero_urssaf), '') is null then 'n° URSSAF' end,
    case when nullif(trim(so.adresse), '') is null or nullif(trim(so.code_postal), '') is null or nullif(trim(so.ville), '') is null
         then 'adresse du siège' end], null);
  if cardinality(v_manquants) > 0 then
    v_ctrl := v_ctrl || prive.controle('bloquant', 'employeur', 'Identité de l''employeur incomplète (Paramètres, Entreprise) : '
      || array_to_string(v_manquants, ', ') || '.');
  end if;
  if v_convention is null then
    v_ctrl := v_ctrl || prive.controle('bloquant', 'convention', 'Convention collective non renseignée : indiquez-la, ou « Aucune convention '
      || 'collective applicable », dans Paramètres, Entreprise.');
  end if;
  if s.numero_securite_sociale is null then
    v_ctrl := v_ctrl || prive.controle('attention', 'nss', 'N° de Sécurité sociale absent de la fiche (indispensable à la déclaration sociale).');
  end if;
  if not v_sante_active and v_mandat then
    v_ctrl := v_ctrl || prive.controle('info', 'sante', 'Complémentaire santé : pas obligatoire pour un mandataire social ; '
      || 'activez sa ligne dans les paramètres de paie si le contrat d''entreprise le couvre.');
  elsif not v_sante_active then
    v_ctrl := v_ctrl || prive.controle('attention', 'sante', 'Complémentaire santé non paramétrée : la mutuelle d''entreprise est obligatoire '
      || '(sauf dispense du salarié). Activez sa ligne dans les paramètres de paie.');
  end if;
  if p_base_mois is null and s.taux_horaire is not null and s.salaire_base_mensuel is not null and s.taux_horaire <> v_taux then
    v_ctrl := v_ctrl || prive.controle('attention', 'taux_horaire', 'La fiche indique un taux horaire de ' || prive.nombre_fr(s.taux_horaire)
      || ' € ; le salaire de base (' || prive.euros(s.salaire_base_mensuel) || ' pour ' || prive.nombre_fr(v_heures) || ' h) donne '
      || prive.nombre_fr(v_taux) || ' € : le bulletin retient ce taux exact.');
  end if;
  if v_net_payer < 0 then
    v_ctrl := v_ctrl || prive.controle('bloquant', 'net_negatif', 'Net à payer négatif : vérifiez l''acompte et les absences.');
  end if;
  if not v_mandat and (v_n1 < 0 or v_n < 0) then
    v_ctrl := v_ctrl || prive.controle('attention', 'conges', 'Solde de congés payés négatif : congés pris par anticipation.');
  end if;
  if v_mandat and s.date_sortie between p_periode and v_fin then
    v_ctrl := v_ctrl || prive.controle('info', 'sortie', 'Fin du mandat le ' || to_char(s.date_sortie, 'DD/MM/YYYY')
      || ' : dernier bulletin (ni congés à payer, ni attestation France Travail).');
  elsif s.date_sortie between p_periode and v_fin then
    v_ctrl := v_ctrl || prive.controle('info', 'sortie', 'Sortie le ' || to_char(s.date_sortie, 'DD/MM/YYYY') || ' : solde de congés de '
      || prive.nombre_fr(v_n1 + v_n) || ' jour(s) à payer (indemnité compensatrice, en prime), puis certificat de travail, attestation '
      || 'France Travail et solde de tout compte.');
  end if;

  -- Revérification de chaque ligne (base × taux) et de chaque total
  for e in select x from jsonb_array_elements(v_rem) as t(x) loop
    if e ->> 'code' = 'salaire_base' then
      if abs(round((e ->> 'base')::numeric * (e ->> 'taux')::numeric, 2) - (e ->> 'montant')::numeric) > 0.01 then
        v_ecarts := v_ecarts + 1;
      end if;
    elsif (e ->> 'base') is not null and (e ->> 'taux') is not null
          and round((e ->> 'base')::numeric * (e ->> 'taux')::numeric, 2) <> abs((e ->> 'montant')::numeric) then
      v_ecarts := v_ecarts + 1;
    end if;
  end loop;
  for e in select x from jsonb_array_elements(v_cot || v_all) as t(x) loop
    if e ->> 'unite' = 'euro_heure' then
      if round((e ->> 'base')::numeric * (e ->> 'taux_patronal')::numeric, 2) <> (e ->> 'montant_patronal')::numeric then
        v_ecarts := v_ecarts + 1;
      end if;
    else
      if (e ->> 'taux_salarial') is not null
         and round((e ->> 'base')::numeric * (e ->> 'taux_salarial')::numeric / 100, 2) <> (e ->> 'montant_salarial')::numeric then
        v_ecarts := v_ecarts + 1;
      end if;
      if (e ->> 'taux_patronal') is not null
         and round((e ->> 'base')::numeric * (e ->> 'taux_patronal')::numeric / 100, 2) <> (e ->> 'montant_patronal')::numeric then
        v_ecarts := v_ecarts + 1;
      end if;
    end if;
  end loop;
  if v_net_payer <> v_net_avant - v_pas + coalesce((select sum((x ->> 'montant')::numeric) from jsonb_array_elements(v_apres) as t(x)), 0)
     or v_net_avant + v_total_sal <> v_brut or v_cout - v_total_pat <> v_brut then
    v_ecarts := v_ecarts + 1;
  end if;
  if v_ecarts > 0 then
    v_ctrl := v_ctrl || prive.controle('bloquant', 'verification', 'Écart de calcul détecté (' || v_ecarts
      || ' ligne(s)) : bulletin bloqué. Signalez-le avant toute validation.');
  end if;

  -- ===========================================================================
  -- 16. Résultat : tout ce qu'il faut pour imprimer le bulletin tel quel
  -- ===========================================================================
  return jsonb_build_object(
    'version', 2,
    'periode', p_periode, 'du', v_du, 'au', v_au, 'date_paiement', v_paiement,
    'salarie', jsonb_build_object('id', s.id, 'matricule', s.matricule, 'civilite', s.civilite, 'prenom', s.prenom, 'nom', s.nom,
      'adresse', s.adresse, 'code_postal', s.code_postal, 'ville', s.ville, 'numero_securite_sociale', s.numero_securite_sociale,
      'emploi', s.emploi, 'qualification', s.qualification, 'niveau', s.niveau, 'coefficient', s.coefficient, 'cadre', s.cadre,
      'type_contrat', s.type_contrat, 'mandat', v_mandat, 'temps', s.temps, 'heures_mensuelles', s.heures_mensuelles,
      'date_entree', s.date_entree, 'date_sortie', s.date_sortie, 'lieu_travail', s.lieu_travail, 'convention_collective', v_convention),
    'societe', jsonb_build_object('raison_sociale', so.raison_sociale, 'forme_juridique', so.forme_juridique, 'capital', so.capital,
      'adresse', so.adresse, 'code_postal', so.code_postal, 'ville', so.ville, 'siret', so.siret, 'code_ape', so.code_ape,
      'numero_urssaf', so.numero_urssaf, 'rcs', so.rcs, 'caisse_retraite', so.caisse_retraite, 'organisme_sante', so.organisme_sante,
      'organisme_prevoyance', so.organisme_prevoyance),
    'constantes', jsonb_build_object('annee', v_annee, 'plafond_mensuel', c.plafond_mensuel_ss, 'plafond_applique', v_plafond,
      'smic_horaire', v_smic, 'smic_depuis', v_smic_du, 'smic_rgdu', c.smic_horaire_rgdu, 'valide', c.valide_par_comptable,
      'valide_le', c.valide_le),
    'variables', jsonb_build_object('heures_sup_25', v_hs25, 'heures_sup_50', v_hs50, 'heures_comp_10', v_hc10, 'heures_comp_25', v_hc25,
      'absences', v_absences, 'primes', v_primes, 'avantages', v_avantages, 'non_soumis', v_non_soumis, 'acompte', v_acompte,
      'date_paiement', v_paiement, 'salaire_base_mois', null, 'net_a_payer_voulu', null),
    'heures', jsonb_build_object('contrat', v_heures, 'payees', v_heures_payees, 'absences', v_abs_heures,
      'sup_25', v_hs25, 'sup_50', v_hs50, 'comp_10', v_hc10, 'comp_25', v_hc25),
    'salaire_base', v_base_mensuel, 'taux_horaire', v_taux,
    'remuneration', v_rem, 'brut', v_brut,
    'cotisations', v_cot, 'allegements', v_all,
    'totaux', jsonb_build_object('cotisations_salariales', v_total_sal, 'cotisations_patronales', v_total_pat, 'allegements', v_allegements),
    'net_avant_impot', v_net_avant, 'net_social', v_net_social, 'net_imposable', v_net_imposable,
    'pas', jsonb_build_object('base', v_net_imposable, 'taux', v_taux_pas, 'type', v_pas_type, 'montant', v_pas),
    'apres_net', v_apres, 'net_a_payer', v_net_payer, 'cout_employeur', v_cout,
    'rgdu', jsonb_build_object('coefficient', v_coef, 'smic_mois', v_smic_mois, 'smic_cumul', v_smic_cumul,
      'remuneration_cumul', v_remu_cumul, 'reduction_cumul', v_rgdu_cumul, 'reduction_mois', v_rgdu_mois,
      'imputable', v_rgdu_imputable),
    'heures_sup', jsonb_build_object('montant', v_hs_montant, 'reduction_salariale', v_red_sal, 'net', v_hs_net,
      'exoneration_impot', v_hs_exo, 'csg_non_deductible', v_csg_hs, 'deduction_patronale', v_ded_pat),
    'cumuls', jsonb_build_object(
      'brut', prive.cumul(v_prec_cumuls, 'brut') + v_brut,
      'net_imposable', prive.cumul(v_prec_cumuls, 'net_imposable') + v_net_imposable,
      'net_social', prive.cumul(v_prec_cumuls, 'net_social') + v_net_social,
      'cotisations_salariales', prive.cumul(v_prec_cumuls, 'cotisations_salariales') + v_total_sal,
      'cotisations_patronales', prive.cumul(v_prec_cumuls, 'cotisations_patronales') + v_total_pat,
      'allegements', prive.cumul(v_prec_cumuls, 'allegements') + v_allegements,
      'pas', prive.cumul(v_prec_cumuls, 'pas') + v_pas,
      'net_a_payer', prive.cumul(v_prec_cumuls, 'net_a_payer') + v_net_payer,
      'cout_employeur', prive.cumul(v_prec_cumuls, 'cout_employeur') + v_cout,
      'heures', prive.cumul(v_prec_cumuls, 'heures') + v_heures_payees,
      'heures_sup', prive.cumul(v_prec_cumuls, 'heures_sup') + v_hs_heures,
      'hs_exonerees', prive.cumul(v_prec_cumuls, 'hs_exonerees') + v_hs_exo,
      'rgdu', case when c.smic_horaire_rgdu is null then prive.cumul(v_prec_cumuls, 'rgdu') else v_rgdu_applique end,
      'smic_rgdu', prive.cumul(v_prec_cumuls, 'smic_rgdu') + v_smic_mois),
    'conges', jsonb_build_object('reference', v_ref, 'reference_fin', (v_ref + interval '1 year')::date - 1,
      'acquis_mois', v_acquis, 'pris_mois', v_pris, 'n1_solde', v_n1, 'n1_pris', v_n1_pris,
      'n_acquis', v_n_acquis, 'n_pris', v_n_pris, 'n_solde', v_n),
    'precedent', v_source,
    'controles', v_ctrl);
end;
$$;
comment on function prive.calcul_bulletin(uuid, date, jsonb, numeric) is
  'Calcule un bulletin de paie complet (sans rien écrire) avec un salaire de base du mois donné (ou celui de la fiche si null).';


-- #############################################################################
-- 3. CALCUL D'UN BULLETIN : SALAIRE DE BASE DU MOIS OU NET À PAYER VOULU
-- #############################################################################
-- Variables du mois (en plus de celles de la migration 16b) :
--   - salaire_base_mois : salaire de base brut de ce mois-ci, à la place de
--     celui de la fiche (rappel, mois payé autrement…) ;
--   - net_a_payer_voulu : net à payer (après impôt) à obtenir ; le salaire de
--     base est recherché au centime près, puis tout le bulletin en découle.
--     Il se recalcule seul quand un taux, la grille du taux neutre ou la
--     fiche change : le net reste celui voulu, le brut s'adapte.
-- Même signature qu'avant : les fonctions de l'administration n'en voient
-- pas d'autre.
create or replace function prive.calculer_bulletin(p_salarie uuid, p_periode date, p_variables jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_variables jsonb := coalesce(p_variables, '{}'::jsonb);
  v_voulu     numeric := prive.variable_nombre(v_variables, 'net_a_payer_voulu', 'Net à payer voulu', 100000);
  v_base      numeric := prive.variable_nombre(v_variables, 'salaire_base_mois', 'Salaire de base du mois', 100000);
  v_autres    jsonb := v_variables - 'net_a_payer_voulu' - 'salaire_base_mois';
  r           jsonb;
  v_bas       bigint;                     -- en centimes
  v_haut      bigint;
  v_milieu    bigint;
  v_essai     bigint;
  v_rang      integer;
  v_exact     jsonb;
  v_proche    jsonb;
begin
  if v_voulu > 0 then
    -- a. Encadrement : un salaire de base dont le net à payer atteint le net
    --    voulu (2 fois le net, 1 000 € au moins ; doublé si besoin)
    v_bas := 0;
    v_haut := greatest(ceil(v_voulu * 200)::bigint, 100000);
    loop
      r := prive.calcul_bulletin(p_salarie, p_periode, v_autres, v_haut / 100.0);
      exit when (r ->> 'net_a_payer')::numeric >= v_voulu;
      if v_haut >= 10000000 then
        raise exception 'Net à payer voulu (%) inatteignable : vérifiez l''acompte et les absences du mois.', prive.euros(v_voulu);
      end if;
      v_bas := v_haut;
      v_haut := least(v_haut * 2, 10000000);
    end loop;
    -- b. Dichotomie au centime : le plus petit salaire de base dont le net
    --    atteint le net voulu
    while v_haut - v_bas > 1 loop
      v_milieu := (v_bas + v_haut) / 2;
      r := prive.calcul_bulletin(p_salarie, p_periode, v_autres, v_milieu / 100.0);
      if (r ->> 'net_a_payer')::numeric >= v_voulu then
        v_haut := v_milieu;
      else
        v_bas := v_milieu;
      end if;
    end loop;
    -- c. Net exact : chaque cotisation est arrondie au centime, le net peut
    --    sauter un centime ; on cherche autour (25 centimes de part et d'autre)
    for v_rang in 0 .. 50 loop
      v_essai := v_haut + case when v_rang % 2 = 0 then v_rang / 2 else -((v_rang + 1) / 2) end;
      continue when v_essai < 1;
      r := prive.calcul_bulletin(p_salarie, p_periode, v_autres, v_essai / 100.0);
      v_proche := coalesce(v_proche, r);
      if (r ->> 'net_a_payer')::numeric = v_voulu then
        v_exact := r;
        exit;
      end if;
    end loop;
    if v_exact is not null then
      r := jsonb_set(v_exact, '{controles}', (v_exact -> 'controles') || prive.controle('info', 'net_voulu',
        'Net à payer voulu : ' || prive.euros(v_voulu) || '. Salaire de base recalculé : ' || prive.euros((v_exact ->> 'salaire_base')::numeric)
        || ' brut (il se recalcule seul si un taux ou la fiche change).'));
    else
      r := jsonb_set(v_proche, '{controles}', (v_proche -> 'controles') || prive.controle('bloquant', 'net_voulu',
        'Net à payer de ' || prive.euros(v_voulu) || ' impossible au centime près (arrondis des cotisations) : le plus proche est '
        || prive.euros((v_proche ->> 'net_a_payer')::numeric) || '. Ajustez le net voulu d''un centime.'));
    end if;
  elsif v_base > 0 then
    r := prive.calcul_bulletin(p_salarie, p_periode, v_autres, v_base);
  else
    r := prive.calcul_bulletin(p_salarie, p_periode, v_autres, null);
  end if;
  -- Variables enregistrées : le net voulu prime sur le salaire de base du mois
  return jsonb_set(r, '{variables}', (r -> 'variables') || jsonb_build_object(
    'net_a_payer_voulu', case when v_voulu > 0 then v_voulu end,
    'salaire_base_mois', case when v_voulu = 0 and v_base > 0 then v_base end));
end;
$$;
comment on function prive.calculer_bulletin(uuid, date, jsonb) is
  'Calcule un bulletin complet (sans rien écrire) ; salaire de base du mois ou net à payer voulu (brut recherché au centime près).';


-- #############################################################################
-- 4. RECALCUL AUTOMATIQUE DES BROUILLONS
-- #############################################################################
-- 4a. Écrire un calcul sur un brouillon : colonnes de synthèse et calcul
--     complet (rien n'est réécrit si le calcul n'a pas changé)
create or replace function prive.ecrire_calcul(p_bulletin uuid, v jsonb)
returns void
language sql
volatile
set search_path = ''
as $$
  update public.bulletins set
    date_paiement = (v ->> 'date_paiement')::date,
    heures = (v -> 'heures' ->> 'payees')::numeric,
    brut = (v ->> 'brut')::numeric,
    total_cotisations_salariales = (v -> 'totaux' ->> 'cotisations_salariales')::numeric,
    total_cotisations_patronales = (v -> 'totaux' ->> 'cotisations_patronales')::numeric,
    net_avant_impot = (v ->> 'net_avant_impot')::numeric,
    net_imposable = (v ->> 'net_imposable')::numeric,
    net_social = (v ->> 'net_social')::numeric,
    taux_pas = (v -> 'pas' ->> 'taux')::numeric,
    montant_pas = (v -> 'pas' ->> 'montant')::numeric,
    net_a_payer = (v ->> 'net_a_payer')::numeric,
    cout_employeur = (v ->> 'cout_employeur')::numeric,
    allegements = (v -> 'totaux' ->> 'allegements')::numeric,
    salaire_base = (v ->> 'salaire_base')::numeric,
    taux_horaire = (v ->> 'taux_horaire')::numeric,
    cumuls = v -> 'cumuls',
    conges = v -> 'conges',
    variables = v -> 'variables',
    calcul = v
  where id = p_bulletin and statut = 'brouillon' and calcul is distinct from v;
$$;

-- 4b. Recalculer les brouillons (d'un salarié, à partir d'un mois ; tous
--     sinon), dans l'ordre des mois : chacun reprend les cumuls du précédent.
--     Un brouillon qui ne se calcule plus (fiche incomplète, salarié sorti…)
--     garde son dernier calcul, avec un point bloquant qui dit pourquoi.
create or replace function prive.recalculer_brouillons(p_salarie uuid default null, p_depuis date default null)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  b     record;
  v     jsonb;
  v_nb  integer := 0;
begin
  for b in select x.id, x.salarie_id, x.periode, x.variables
             from public.bulletins x
            where x.statut = 'brouillon'
              and (p_salarie is null or x.salarie_id = p_salarie)
              and (p_depuis is null or x.periode >= p_depuis)
            order by x.salarie_id, x.periode
              for update
  loop
    begin
      v := prive.calculer_bulletin(b.salarie_id, b.periode, b.variables);
      perform prive.ecrire_calcul(b.id, v);
      v_nb := v_nb + 1;
    exception when others then
      update public.bulletins x set calcul = jsonb_set(x.calcul, '{controles}',
          coalesce((select jsonb_agg(k) from jsonb_array_elements(x.calcul -> 'controles') as t(k) where k ->> 'code' <> 'recalcul'), '[]'::jsonb)
          || prive.controle('bloquant', 'recalcul', 'Recalcul automatique impossible : ' || sqlerrm
                            || ' Ouvrez le bulletin, corrigez ce point, puis enregistrez-le.'))
       where x.id = b.id;
    end;
  end loop;
  return v_nb;
end;
$$;
comment on function prive.recalculer_brouillons(uuid, date) is
  'Recalcule les bulletins en brouillon (d''un salarié, à partir d''un mois, ou tous), dans l''ordre des mois.';

-- #############################################################################
-- 5. FONCTIONS DE L'ADMINISTRATION MISES À JOUR
-- #############################################################################
-- 5a. Préparer : le type de contrat (un mandataire n'a pas d'heures majorées)
create or replace function public.admin_preparer_bulletin(p_salarie uuid, p_periode date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  s             public.salaries;
  b             public.bulletins;
  bp            public.bulletins;
  v_debut       date := date_trunc('month', p_periode)::date;
  v_fin         date;
  v_du          date;
  v_au          date;
  v_heures_jour numeric;
  v_semaines    jsonb;
  v_absences    jsonb;
begin
  if not public.est_admin() then
    raise exception 'Réservé à l''administration.';
  end if;
  select * into s from public.salaries sa where sa.id = p_salarie;
  if not found then
    raise exception 'Salarié introuvable.';
  end if;
  v_fin := (v_debut + interval '1 month')::date - 1;
  v_du := greatest(v_debut, s.date_entree);
  v_au := least(v_fin, coalesce(s.date_sortie, v_fin));
  v_heures_jour := round(case when s.heures_mensuelles = 151.67 then 1820.0 / 12 else s.heures_mensuelles end * 12 / 52 / 5, 2);
  select * into b from public.bulletins x where x.salarie_id = s.id and x.periode = v_debut;
  select * into bp from public.bulletins x where x.salarie_id = s.id and x.periode = (v_debut - interval '1 month')::date;
  v_semaines := prive.semaines_payees(s.id, v_debut);

  -- Absences non rémunérées suggérées : absences validées autres que les
  -- congés payés, en heures (jours ouvrés × durée d'une journée)
  select coalesce(jsonb_agg(jsonb_build_object(
           'libelle', case a.type when 'maladie' then 'Absence maladie' when 'accident_travail' then 'Absence accident du travail'
                                  else 'Absence non rémunérée' end
                      || ' du ' || to_char(greatest(a.debut, v_du), 'DD/MM') || ' au ' || to_char(least(a.fin, v_au), 'DD/MM'),
           'heures', round(prive.jours_ouvres(greatest(a.debut, v_du), least(a.fin, v_au)) * v_heures_jour, 2))
         order by a.debut), '[]'::jsonb)
    into v_absences
    from public.absences a
   where a.salarie_id = s.id and a.statut = 'validee' and a.type <> 'conges_payes'
     and a.debut <= v_au and a.fin >= v_du and v_du <= v_au
     and prive.jours_ouvres(greatest(a.debut, v_du), least(a.fin, v_au)) > 0;

  return jsonb_build_object(
    'salarie', jsonb_build_object('id', s.id, 'nom', s.prenom || ' ' || s.nom, 'matricule', s.matricule, 'emploi', s.emploi,
      'temps', s.temps, 'heures_mensuelles', s.heures_mensuelles, 'cadre', s.cadre, 'taux_pas', s.taux_pas,
      'salaire_base_mensuel', s.salaire_base_mensuel, 'taux_horaire', s.taux_horaire, 'date_entree', s.date_entree, 'date_sortie', s.date_sortie,
      'type_contrat', s.type_contrat),
    'periode', v_debut,
    'existant', case when b.id is null then null
                     else jsonb_build_object('id', b.id, 'statut', b.statut, 'variables', b.variables) end,
    'suggestion', jsonb_build_object(
      'heures_sup_25', coalesce((select sum((w ->> 'sup_25')::numeric) from jsonb_array_elements(v_semaines) as t(w)), 0),
      'heures_sup_50', coalesce((select sum((w ->> 'sup_50')::numeric) from jsonb_array_elements(v_semaines) as t(w)), 0),
      'heures_comp_10', coalesce((select sum((w ->> 'comp_10')::numeric) from jsonb_array_elements(v_semaines) as t(w)), 0),
      'heures_comp_25', coalesce((select sum((w ->> 'comp_25')::numeric) from jsonb_array_elements(v_semaines) as t(w)), 0),
      'absences', v_absences,
      'date_paiement', v_fin),
    'semaines', v_semaines,
    'precedent', case when bp.id is null then null
                      else jsonb_build_object('statut', bp.statut,
                             'primes', coalesce(bp.variables -> 'primes', '[]'::jsonb),
                             'avantages', coalesce(bp.variables -> 'avantages', '[]'::jsonb),
                             'non_soumis', coalesce(bp.variables -> 'non_soumis', '[]'::jsonb)) end);
end;
$$;

-- 5b. Enregistrer le brouillon (créé ou recalculé), puis recalcul des
--     brouillons des mois suivants (ils reprennent ses cumuls)
create or replace function public.admin_enregistrer_bulletin(p_salarie uuid, p_periode date, p_variables jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_periode date := date_trunc('month', p_periode)::date;
  v         jsonb;
  b         public.bulletins;
begin
  if not public.est_admin() then
    raise exception 'Réservé à l''administration.';
  end if;
  v := prive.calculer_bulletin(p_salarie, v_periode, coalesce(p_variables, '{}'::jsonb));
  select * into b from public.bulletins x where x.salarie_id = p_salarie and x.periode = v_periode for update;
  if b.id is not null and b.statut <> 'brouillon' then
    raise exception 'Le bulletin % est déjà validé : il ne se modifie plus.', prive.de_mois(v_periode);
  end if;
  if b.id is null then
    insert into public.bulletins (salarie_id, periode, statut)
    values (p_salarie, v_periode, 'brouillon')
    returning * into b;
  end if;
  perform prive.ecrire_calcul(b.id, v);
  perform prive.recalculer_brouillons(p_salarie, (v_periode + interval '1 month')::date);
  return jsonb_build_object('id', b.id, 'statut', 'brouillon', 'calcul', v);
end;
$$;

-- 5c. Valider : puis recalcul des brouillons des mois suivants
create or replace function public.admin_valider_bulletin(p_bulletin uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  b           public.bulletins;
  s           public.salaries;
  v           jsonb;
  v_bloquants text;
begin
  if not public.est_admin() then
    raise exception 'Réservé à l''administration.';
  end if;
  select * into b from public.bulletins x where x.id = p_bulletin for update;
  if not found then
    raise exception 'Bulletin introuvable.';
  end if;
  if b.statut <> 'brouillon' then
    raise exception 'Ce bulletin est déjà validé.';
  end if;
  select * into s from public.salaries sa where sa.id = b.salarie_id;
  v := prive.calculer_bulletin(b.salarie_id, b.periode, b.variables);
  select string_agg(x ->> 'message', ' ') into v_bloquants
    from jsonb_array_elements(v -> 'controles') as t(x) where x ->> 'niveau' = 'bloquant';
  if v_bloquants is not null then
    raise exception 'Validation impossible. %', v_bloquants;
  end if;

  update public.bulletins set
    date_paiement = (v ->> 'date_paiement')::date,
    heures = (v -> 'heures' ->> 'payees')::numeric,
    brut = (v ->> 'brut')::numeric,
    total_cotisations_salariales = (v -> 'totaux' ->> 'cotisations_salariales')::numeric,
    total_cotisations_patronales = (v -> 'totaux' ->> 'cotisations_patronales')::numeric,
    net_avant_impot = (v ->> 'net_avant_impot')::numeric,
    net_imposable = (v ->> 'net_imposable')::numeric,
    net_social = (v ->> 'net_social')::numeric,
    taux_pas = (v -> 'pas' ->> 'taux')::numeric,
    montant_pas = (v -> 'pas' ->> 'montant')::numeric,
    net_a_payer = (v ->> 'net_a_payer')::numeric,
    cout_employeur = (v ->> 'cout_employeur')::numeric,
    allegements = (v -> 'totaux' ->> 'allegements')::numeric,
    salaire_base = (v ->> 'salaire_base')::numeric,
    taux_horaire = (v ->> 'taux_horaire')::numeric,
    cumuls = v -> 'cumuls',
    conges = v -> 'conges',
    variables = v -> 'variables',
    calcul = v,
    statut = 'valide',
    valide_par = auth.uid(),
    valide_le = now()
  where id = b.id;

  -- Lignes figées : rémunération, cotisations, allègements, impôt, après le net
  insert into public.bulletin_lignes (bulletin_id, ordre, section, code, libelle, base, taux_salarial, montant_salarial, taux_patronal, montant_patronal)
  select b.id, row_number() over (order by g.rang, g.n), g.section, g.code, g.libelle, g.base, g.taux_salarial, g.montant_salarial,
         g.taux_patronal, g.montant_patronal
  from (
    select 1 as rang, r.n, 'remuneration' as section, r.x ->> 'code' as code, r.x ->> 'libelle' as libelle, (r.x ->> 'base')::numeric as base,
           (r.x ->> 'taux')::numeric as taux_salarial, (r.x ->> 'montant')::numeric as montant_salarial, null::numeric as taux_patronal,
           null::numeric as montant_patronal
      from jsonb_array_elements(v -> 'remuneration') with ordinality as r(x, n)
    union all
    select 2, k.n, k.x ->> 'section', k.x ->> 'code', k.x ->> 'libelle', (k.x ->> 'base')::numeric, (k.x ->> 'taux_salarial')::numeric,
           (k.x ->> 'montant_salarial')::numeric, (k.x ->> 'taux_patronal')::numeric, (k.x ->> 'montant_patronal')::numeric
      from jsonb_array_elements((v -> 'cotisations') || (v -> 'allegements')) with ordinality as k(x, n)
    union all
    select 3, 1, 'impot', 'prelevement_source', 'Impôt sur le revenu prélevé à la source'
           || case when v -> 'pas' ->> 'type' = 'neutre' then ' (taux non personnalisé)' else ' (taux personnalisé)' end,
           (v -> 'pas' ->> 'base')::numeric, (v -> 'pas' ->> 'taux')::numeric, (v -> 'pas' ->> 'montant')::numeric, null, null
    union all
    select 4, a.n, 'apres_net', a.x ->> 'code', a.x ->> 'libelle', null, null, (a.x ->> 'montant')::numeric, null, null
      from jsonb_array_elements(v -> 'apres_net') with ordinality as a(x, n)
  ) as g;

  -- Les brouillons des mois suivants reprennent désormais ce bulletin validé
  perform prive.recalculer_brouillons(b.salarie_id, (b.periode + interval '1 month')::date);

  perform prive.notifier(s.profil_id, 'document', 'Bulletin de paie disponible',
    'Votre bulletin de paie ' || prive.de_mois(b.periode) || ' est disponible : net à payer '
    || prive.euros((v ->> 'net_a_payer')::numeric) || '.', null);
  return jsonb_build_object('id', b.id, 'statut', 'valide', 'net_a_payer', (v ->> 'net_a_payer')::numeric);
end;
$$;

-- 5d. Fiche d'un salarié : le mandat social (pas de SMIC)
create or replace function public.admin_enregistrer_salarie(p_salarie uuid, p_fiche jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  f            jsonb := coalesce(p_fiche, '{}'::jsonb);
  s            public.salaries;
  v_aujourdhui date := (now() at time zone 'Europe/Paris')::date;
  v_prenom     text := prive.texte_json(f, 'prenom');
  v_nom        text := prive.texte_json(f, 'nom');
  v_civilite   text := prive.texte_json(f, 'civilite');
  v_type       text := prive.texte_json(f, 'type_contrat');
  v_temps      text := coalesce(prive.texte_json(f, 'temps'), 'plein');
  v_heures     numeric := prive.nombre_json(f, 'heures_mensuelles', 'Heures par mois');
  v_base       numeric := prive.nombre_json(f, 'salaire_base_mensuel', 'Salaire de base');
  v_taux       numeric := prive.nombre_json(f, 'taux_horaire', 'Taux horaire');
  v_taux_pas   numeric := prive.nombre_json(f, 'taux_pas', 'Taux de prélèvement à la source');
  v_entree     date := prive.date_json(f, 'date_entree', 'Date d''entrée');
  v_sortie     date := prive.date_json(f, 'date_sortie', 'Date de sortie');
  v_naissance  date := prive.date_json(f, 'date_naissance', 'Date de naissance');
  v_nss        text := nullif(regexp_replace(coalesce(f ->> 'numero_securite_sociale', ''), '[\s.\-]', '', 'g'), '');
  v_iban       text := nullif(upper(regexp_replace(coalesce(f ->> 'iban', ''), '\s', '', 'g')), '');
  v_bic        text := nullif(upper(regexp_replace(coalesce(f ->> 'bic', ''), '\s', '', 'g')), '');
  v_profil     uuid;
  v_matricule  text := upper(prive.texte_json(f, 'matricule'));
  v_smic       numeric;
  v_taux_eff   numeric;
begin
  if not public.est_admin() then
    raise exception 'Réservé à l''administration.';
  end if;
  if p_salarie is not null then
    select * into s from public.salaries x where x.id = p_salarie for update;
    if not found then
      raise exception 'Salarié introuvable.';
    end if;
  end if;
  if v_prenom is null or v_nom is null then
    raise exception 'Indiquez le prénom et le nom du salarié.';
  end if;
  if v_civilite is not null and v_civilite not in ('Madame', 'Monsieur') then
    raise exception 'Civilité : Madame ou Monsieur.';
  end if;
  if v_type is null or v_type not in ('CDI', 'CDD', 'apprentissage', 'mandat') then
    raise exception 'Type de contrat : CDI, CDD, apprentissage ou mandat social.';
  end if;
  if v_temps not in ('plein', 'partiel') then
    raise exception 'Durée du travail : temps plein ou temps partiel.';
  end if;
  if v_temps = 'plein' then
    v_heures := 151.67;
  elsif v_heures is null or v_heures <= 0 or v_heures >= 151.67 then
    raise exception 'Temps partiel : indiquez les heures par mois (moins de 151,67 h ; 24 h par semaine font 104 h).';
  end if;
  if v_entree is null then
    raise exception 'Indiquez la date d''entrée.';
  end if;
  if v_sortie is not null and v_sortie < v_entree then
    raise exception 'La date de sortie est avant la date d''entrée.';
  end if;
  if v_sortie is not null and prive.texte_json(f, 'motif_sortie') is null then
    raise exception 'Indiquez le motif de la sortie (fin de CDD, démission, rupture conventionnelle, licenciement…).';
  end if;
  if v_naissance is not null and (v_naissance > v_aujourdhui - interval '14 years' or v_naissance < date '1930-01-01') then
    raise exception 'Date de naissance improbable : vérifiez la saisie.';
  end if;
  if v_nss is not null and not prive.nss_valide(v_nss) then
    raise exception 'N° de Sécurité sociale invalide : 13 chiffres et la clé à 2 chiffres. La clé ne correspond pas aux 13 premiers chiffres : vérifiez la saisie.';
  end if;
  if v_base is null and v_taux is null then
    raise exception 'Indiquez le salaire de base mensuel (ou le taux horaire).';
  end if;
  if (v_base is not null and (v_base <= 0 or v_base > 100000)) or (v_taux is not null and (v_taux <= 0 or v_taux > 1000)) then
    raise exception 'Salaire invalide.';
  end if;
  if v_taux_pas is not null and (v_taux_pas < 0 or v_taux_pas > 60) then
    raise exception 'Taux de prélèvement à la source : entre 0 et 60 %%.';
  end if;
  -- Salaire au moins égal au SMIC en vigueur (à l'entrée, si elle est à venir) ;
  -- l'apprenti est payé en pourcentage du SMIC selon son âge ; le mandataire
  -- social n'est pas soumis au SMIC (sa rémunération est fixée par les associés)
  v_taux_eff := coalesce(round(v_base / v_heures, 4), v_taux);
  v_smic := prive.smic_au(greatest(v_entree, v_aujourdhui));
  if v_type not in ('apprentissage', 'mandat') and v_smic is not null and v_taux_eff < v_smic and (v_sortie is null or v_sortie >= v_aujourdhui) then
    raise exception 'Salaire inférieur au SMIC (% € de l''heure, soit % pour % h) : corrigez le salaire.',
      prive.nombre_fr(v_smic), prive.euros(round(v_smic * v_heures, 2)), prive.nombre_fr(v_heures);
  end if;
  -- Compte de l'application (facultatif) : un compte par salarié
  if prive.texte_json(f, 'profil_id') is not null then
    begin
      v_profil := (f ->> 'profil_id')::uuid;
    exception when others then
      raise exception 'Compte de l''application introuvable.';
    end;
    if not exists (select 1 from public.profils p where p.id = v_profil) then
      raise exception 'Compte de l''application introuvable.';
    end if;
    if exists (select 1 from public.salaries x where x.profil_id = v_profil and x.id is distinct from p_salarie) then
      raise exception 'Ce compte est déjà rattaché à un autre salarié.';
    end if;
  end if;
  if v_matricule is not null and v_matricule !~ '^[A-Z0-9\-]{1,20}$' then
    raise exception 'Matricule : lettres, chiffres et tirets, 20 caractères au plus.';
  end if;
  if v_matricule is not null and exists (select 1 from public.salaries x where x.matricule = v_matricule and x.id is distinct from p_salarie) then
    raise exception 'Ce matricule est déjà attribué.';
  end if;

  begin
    if p_salarie is null then
      perform pg_advisory_xact_lock(hashtext('matricule_salarie'));
      if v_matricule is null then
        select 'S' || lpad((coalesce(max((substring(x.matricule from '^S([0-9]+)$'))::integer), 0) + 1)::text, 4, '0')
          into v_matricule from public.salaries x;
      end if;
      insert into public.salaries (matricule, profil_id, civilite, prenom, nom, date_naissance, lieu_naissance, nationalite,
        numero_securite_sociale, adresse, code_postal, ville, emploi, qualification, niveau, coefficient, convention_collective, cadre,
        type_contrat, temps, heures_mensuelles, repartition_horaire, lieu_travail, date_entree, date_sortie, motif_sortie,
        salaire_base_mensuel, taux_horaire, taux_pas, iban, bic, actif)
      values (v_matricule, v_profil, v_civilite, v_prenom, v_nom, v_naissance, prive.texte_json(f, 'lieu_naissance'),
        prive.texte_json(f, 'nationalite'), v_nss, prive.texte_json(f, 'adresse'), prive.texte_json(f, 'code_postal'),
        prive.texte_json(f, 'ville'), coalesce(prive.texte_json(f, 'emploi'), 'Conducteur de VTC'), prive.texte_json(f, 'qualification'),
        prive.texte_json(f, 'niveau'), prive.texte_json(f, 'coefficient'), prive.texte_json(f, 'convention_collective'),
        coalesce((f ->> 'cadre')::boolean, false), v_type, v_temps, v_heures,
        case when v_temps = 'partiel' then prive.texte_json(f, 'repartition_horaire') end, prive.texte_json(f, 'lieu_travail'),
        v_entree, v_sortie, case when v_sortie is not null then prive.texte_json(f, 'motif_sortie') end,
        v_base, case when v_base is null then v_taux end, v_taux_pas, v_iban, v_bic, v_sortie is null or v_sortie >= v_aujourdhui)
      returning * into s;
    else
      update public.salaries set
        matricule = coalesce(v_matricule, matricule), profil_id = v_profil, civilite = v_civilite, prenom = v_prenom, nom = v_nom,
        date_naissance = v_naissance, lieu_naissance = prive.texte_json(f, 'lieu_naissance'), nationalite = prive.texte_json(f, 'nationalite'),
        numero_securite_sociale = v_nss, adresse = prive.texte_json(f, 'adresse'), code_postal = prive.texte_json(f, 'code_postal'),
        ville = prive.texte_json(f, 'ville'), emploi = coalesce(prive.texte_json(f, 'emploi'), 'Conducteur de VTC'),
        qualification = prive.texte_json(f, 'qualification'), niveau = prive.texte_json(f, 'niveau'),
        coefficient = prive.texte_json(f, 'coefficient'), convention_collective = prive.texte_json(f, 'convention_collective'),
        cadre = coalesce((f ->> 'cadre')::boolean, false), type_contrat = v_type, temps = v_temps, heures_mensuelles = v_heures,
        repartition_horaire = case when v_temps = 'partiel' then prive.texte_json(f, 'repartition_horaire') end,
        lieu_travail = prive.texte_json(f, 'lieu_travail'), date_entree = v_entree, date_sortie = v_sortie,
        motif_sortie = case when v_sortie is not null then prive.texte_json(f, 'motif_sortie') end,
        salaire_base_mensuel = v_base, taux_horaire = case when v_base is null then v_taux end, taux_pas = v_taux_pas,
        iban = v_iban, bic = v_bic, actif = v_sortie is null or v_sortie >= v_aujourdhui
      where id = s.id
      returning * into s;
    end if;
  exception
    when check_violation then
      if sqlerrm ~ 'salaries_iban' then
        raise exception 'IBAN invalide : 2 lettres du pays, 2 chiffres de clé, puis le numéro du compte.';
      elsif sqlerrm ~ 'salaries_bic' then
        raise exception 'BIC invalide : 8 ou 11 caractères.';
      elsif sqlerrm ~ 'salaries_textes' then
        raise exception 'Un champ de la fiche est trop long : raccourcissez-le.';
      end if;
      raise;
  end;
  return jsonb_build_object('id', s.id, 'matricule', s.matricule);
end;
$$;

-- 5e. Pas de contrat de travail pour un mandataire social
create or replace function prive.contrat_hors_mandat()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if exists (select 1 from public.salaries s where s.id = new.salarie_id and s.type_contrat = 'mandat') then
    raise exception 'Mandataire social : pas de contrat de travail. Sa rémunération est fixée par décision des associés (ou de l''associé unique), à classer avec les statuts.';
  end if;
  return new;
end;
$$;

create trigger contrat_hors_mandat
  before insert on public.contrats
  for each row execute function prive.contrat_hors_mandat();


-- #############################################################################
-- 6. DÉCLENCHEURS DU RECALCUL AUTOMATIQUE
-- #############################################################################
-- Un seul déclencheur pour toutes les tables qui entrent dans le calcul :
--   - par ligne : fiche du salarié, absences, reprise de paie (brouillons de
--     ce salarié) ; brouillon supprimé (brouillons des mois suivants) ;
--   - par instruction : paramètres, constantes, SMIC, grille du taux neutre,
--     entreprise (tous les brouillons).
-- (« security definer » : la page de l'administration modifie ces tables
--  directement, et les bulletins ne s'écrivent que par les fonctions.)
create or replace function prive.recalcul_paie()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ligne jsonb;
begin
  if tg_level = 'STATEMENT' then
    perform prive.recalculer_brouillons(null, null);
    return null;
  end if;
  if tg_op = 'UPDATE' and (to_jsonb(new) - 'maj_le') = (to_jsonb(old) - 'maj_le') then
    return null;                                         -- rien n'a changé
  end if;
  v_ligne := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
  if tg_table_name = 'salaries' then
    perform prive.recalculer_brouillons((v_ligne ->> 'id')::uuid, null);
  elsif tg_table_name = 'bulletins' then
    perform prive.recalculer_brouillons((v_ligne ->> 'salarie_id')::uuid, ((v_ligne ->> 'periode')::date + interval '1 month')::date);
  else
    perform prive.recalculer_brouillons((v_ligne ->> 'salarie_id')::uuid, null);
    if tg_op = 'UPDATE' and (to_jsonb(old) ->> 'salarie_id') is distinct from (v_ligne ->> 'salarie_id') then
      perform prive.recalculer_brouillons((to_jsonb(old) ->> 'salarie_id')::uuid, null);
    end if;
  end if;
  return null;
end;
$$;

create trigger recalcul_paie after update on public.salaries
  for each row execute function prive.recalcul_paie();
create trigger recalcul_paie after insert or update or delete on public.absences
  for each row execute function prive.recalcul_paie();
create trigger recalcul_paie after insert or update or delete on public.reprises_paie
  for each row execute function prive.recalcul_paie();
create trigger recalcul_paie after delete on public.bulletins
  for each row when (old.statut = 'brouillon') execute function prive.recalcul_paie();
create trigger recalcul_paie after insert or update or delete on public.parametres_paie
  for each statement execute function prive.recalcul_paie();
create trigger recalcul_paie after insert or update or delete on public.constantes_paie
  for each statement execute function prive.recalcul_paie();
create trigger recalcul_paie after insert or update or delete on public.smic
  for each statement execute function prive.recalcul_paie();
create trigger recalcul_paie after insert or update or delete on public.grille_taux_neutre
  for each statement execute function prive.recalcul_paie();
create trigger recalcul_paie after update on public.societe
  for each statement execute function prive.recalcul_paie();


-- #############################################################################
-- 7. DROITS D'EXÉCUTION
-- #############################################################################
-- Supabase accorde par défaut l'exécution de toute nouvelle fonction à tout le
-- monde : on retire tout ; les fonctions de l'administration gardent leurs
-- droits (mêmes signatures).
revoke all on function
  prive.calcul_bulletin(uuid, date, jsonb, numeric),
  prive.calculer_bulletin(uuid, date, jsonb),
  prive.ecrire_calcul(uuid, jsonb),
  prive.recalculer_brouillons(uuid, date),
  prive.contrat_hors_mandat(),
  prive.recalcul_paie()
  from public, anon, authenticated;
