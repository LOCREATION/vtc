// =============================================================================
// LOC RÉACTION S.A.S — Version 2
// Fonction du serveur « notifier » (Supabase Edge Function) : point d'entrée.
// Tout le traitement est dans traitement.ts et webpush.ts (essayés hors ligne
// par supabase/tests/fonctions/notifier_test.ts).
// Déploiement : vérification du jeton par la plateforme désactivée
// (verify_jwt = false) : l'appel vient de la base, avec la clé d'appel
// x-loc-secret, vérifiée par la fonction elle-même.
// Clés : dans le coffre de la base (vault : notifier_secret, vapid_publique,
// vapid_privee, vapid_sujet), lues par la fonction avec la clé de service
// (reglages_push). Rien à saisir dans les secrets des fonctions.
// =============================================================================
import { traiter } from './traitement.ts';

Deno.serve((req: Request) => traiter(req, Deno.env));
