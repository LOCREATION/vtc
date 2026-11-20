-- =============================================================================
-- LOC RÉACTION S.A.S — Version 2 — migration 34
-- Extension pg_net rangée dans le schéma « extensions »
-- -----------------------------------------------------------------------------
-- La migration 33 a activé pg_net (appels asynchrones de la base vers la
-- fonction du serveur « notifier », pour les alertes sur le téléphone) sans
-- préciser de schéma : l'extension s'est inscrite dans « public », ce que
-- signale l'analyse de sécurité de Supabase (« Extension in Public »).
-- Ses fonctions sont de toute façon dans le schéma « net » (net.http_post),
-- mais l'extension ne se déplace pas : on la retire puis on la réinstalle
-- dans « extensions », comme le recommande Supabase.
-- Seul l'historique des appels (net._http_response) repart de zéro ; le
-- déclencheur pousser_notification appelle net.http_post par son nom, au
-- moment de chaque notification : il n'en dépend pas.
-- Base sans pg_net inscrite dans « public » (base de test) : rien ne change.
-- =============================================================================

do $$
begin
  if exists (select 1 from pg_extension
              where extname = 'pg_net' and extnamespace = 'public'::regnamespace)
     and exists (select 1 from pg_namespace where nspname = 'extensions') then
    drop extension pg_net;
    create extension pg_net with schema extensions;
  end if;
end $$;
