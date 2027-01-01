# Banc d'essai des pages v2 dans Chromium.
# Le réseau extérieur étant fermé ici, on intercepte :
#   - la bibliothèque Supabase (CDN)      → paquet local empaqueté
#   - l'API de la base (REST, RPC)        → réponses calculées par la copie locale de la base
#   - l'authentification (code e-mail)    → réponses simulées
#   - la connexion Google (réglages publics, aller-retour chez Google) → simulée
#   - le résolveur DNS public (domaine de l'adresse e-mail) → réponses simulées
#   - le service d'adresses de l'État     → réponses simulées au même format
import asyncio, base64, json, os, subprocess, sys, tempfile, time
from urllib.parse import urlparse, parse_qs, urlencode
from playwright.async_api import async_playwright

BANC = os.path.dirname(os.path.abspath(__file__))
CAPTURES = os.path.join(BANC, 'captures')
os.makedirs(CAPTURES, exist_ok=True)
SITE = 'http://localhost:8765/v2/'
API = 'https://rolfbdmrhwslwxluhfwr.supabase.co'
ID_TEST = 'e0000000-0000-4000-8000-000000000001'
erreurs_console = []

def sql(requete):
    """Exécute une requête sur la copie locale de la base et renvoie le texte du résultat."""
    with tempfile.NamedTemporaryFile('w', suffix='.sql', delete=False, encoding='utf-8') as f:
        f.write(requete)
    os.chmod(f.name, 0o644)
    sortie = subprocess.run(['su', 'postgres', '-c', f'psql -X -At -d loc_v2 -f {f.name}'],
                            capture_output=True, text=True)
    os.unlink(f.name)
    if sortie.returncode != 0 or 'ERROR' in sortie.stderr:
        raise RuntimeError(sortie.stderr)
    return sortie.stdout.strip()

def jeton():
    entete = base64.urlsafe_b64encode(json.dumps({'alg': 'HS256', 'typ': 'JWT'}).encode()).decode().rstrip('=')
    corps = base64.urlsafe_b64encode(json.dumps({'sub': ID_TEST, 'role': 'authenticated', 'email': 'essai@exemple.test',
                                                 'exp': int(time.time()) + 3600, 'aud': 'authenticated'}).encode()).decode().rstrip('=')
    return f'{entete}.{corps}.signature'

profil_test = {'id': ID_TEST, 'role': 'client', 'statut': 'actif', 'prenom': '', 'nom': '', 'email': 'essai@exemple.test',
               'telephone': None, 'langue': 'fr', 'code_parrainage': 'ABCD2345'}
modifications_profil = []
demandes_otp = []          # corps des demandes de code (e-mail, langue, code de parrainage)
demandes_dns = []          # domaines demandés au résolveur DNS public
demandes_google = []       # adresses de départ vers Google (fournisseur, adresse de retour)
codes_parrain_appliques = []
DOMAINES_INEXISTANTS = {'locreaction.site'}
# Réglages simulés : Google activé ou non dans Supabase ; création du compte
# simulée (la base reprend prénom, nom et téléphone envoyés avec la demande de
# code, comme prive.creer_profil) ; utilisateur renvoyé par /auth/v1/user
reglages = {'google': False, 'creation_compte': False}
UTILISATEUR_CODE = {'id': ID_TEST, 'aud': 'authenticated', 'role': 'authenticated', 'email': 'essai@exemple.test',
                    'app_metadata': {'provider': 'email'}, 'user_metadata': {}, 'created_at': '2026-10-30T08:00:00Z'}
utilisateur_courant = dict(UTILISATEUR_CODE)

def profil_vide():
    """Compte tout juste créé, profil encore vide (avant la première connexion)."""
    profil_test.update({'prenom': '', 'nom': '', 'telephone': None, 'langue': 'fr'})

async def router(route):
    requete = route.request
    url = requete.url
    if url.startswith('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.117.3/+esm'):
        return await route.fulfill(path=os.path.join(BANC, 'supabase-esm.js'), content_type='application/javascript',
                                   headers={'Access-Control-Allow-Origin': '*'})
    entetes = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*',
               'Content-Type': 'application/json'}
    if requete.method == 'OPTIONS':
        return await route.fulfill(status=204, headers=entetes)
    objet = 'vnd.pgrst.object' in (requete.headers.get('accept') or '')

    def reponse_ligne(ligne):
        return json.dumps(ligne if objet else [ligne])

    if url.startswith(f'{API}/rest/v1/zones'):
        corps = sql("select json_agg(z order by z.nom) from (select code, nom, type, latitude, longitude from public.zones where active) z;")
        return await route.fulfill(status=200, headers=entetes, body=corps)
    if url.startswith(f'{API}/rest/v1/parametres'):
        return await route.fulfill(status=200, headers=entetes, body=reponse_ligne(json.loads(sql(
            "select row_to_json(p) from (select delai_min_planification_min, recompense_parrain, recompense_filleul "
            "from public.parametres) p;"))))
    if url.startswith(f'{API}/rest/v1/societe'):
        return await route.fulfill(status=200, headers=entetes, body=reponse_ligne(json.loads(sql(
            "select row_to_json(s) from public.societe s;"))))
    if url.startswith(f'{API}/rest/v1/rpc/estimer_course'):
        corps = requete.post_data or '{}'
        resultat = sql(f"""select public.estimer_course(
              p_categorie => j->>'p_categorie',
              p_depart_lat => (j->>'p_depart_lat')::numeric, p_depart_lng => (j->>'p_depart_lng')::numeric,
              p_arrivee_lat => (j->>'p_arrivee_lat')::numeric, p_arrivee_lng => (j->>'p_arrivee_lng')::numeric,
              p_quand => (j->>'p_quand')::timestamptz, p_type => j->>'p_type',
              p_option_chauffeuse => coalesce((j->>'p_option_chauffeuse')::boolean, false))
            from (select $json${corps}$json$::jsonb as j) x;""")
        return await route.fulfill(status=200, headers=entetes, body=resultat)
    if url.startswith(f'{API}/rest/v1/profils'):
        if requete.method == 'PATCH':
            modif = json.loads(requete.post_data or '{}')
            modifications_profil.append(modif)
            profil_test.update(modif)
            return await route.fulfill(status=204, headers=entetes, body='')
        return await route.fulfill(status=200, headers=entetes, body=reponse_ligne(profil_test))
    if url.startswith(f'{API}/auth/v1/otp'):
        demande = json.loads(requete.post_data or '{}')
        demandes_otp.append(demande)
        if reglages['creation_compte']:
            donnees = demande.get('data') or {}
            profil_test.update({cle: donnees[cle] for cle in ('prenom', 'nom', 'telephone') if donnees.get(cle)})
        return await route.fulfill(status=200, headers=entetes, body='{}')
    if url.startswith(f'{API}/auth/v1/settings'):
        return await route.fulfill(status=200, headers=entetes, body=json.dumps(
            {'external': {'email': True, 'google': reglages['google'], 'apple': False}, 'disable_signup': False}))
    if url.startswith(f'{API}/auth/v1/authorize'):
        # Départ vers Google : l'aller-retour est simulé, Google renvoie à
        # l'adresse de retour avec la session dans l'adresse (flux implicite)
        demandes_google.append(url)
        retour = parse_qs(urlparse(url).query).get('redirect_to', [SITE + 'connexion/'])[0]
        utilisateur_courant.clear()
        utilisateur_courant.update({**UTILISATEUR_CODE, 'email': 'claire.martin@exemple.test',
                                    'app_metadata': {'provider': 'google', 'providers': ['google']},
                                    'user_metadata': {'full_name': 'Claire Martin', 'name': 'Claire Martin',
                                                      'email': 'claire.martin@exemple.test', 'email_verified': True},
                                    'created_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())})
        session = urlencode({'access_token': jeton(), 'expires_in': 3600, 'expires_at': int(time.time()) + 3600,
                             'refresh_token': 'jeton-de-renouvellement', 'token_type': 'bearer'})
        return await route.fulfill(status=302, headers={'Location': f'{retour}#{session}'})
    if url.startswith(f'{API}/auth/v1/verify'):
        donnees = json.loads(requete.post_data or '{}')
        if donnees.get('token') != '12345678':        # projet réglé sur 8 chiffres (défaut Supabase)
            return await route.fulfill(status=403, headers=entetes, body=json.dumps(
                {'code': 403, 'error_code': 'otp_expired', 'msg': 'Token has expired or is invalid'}))
        utilisateur_courant.clear()
        utilisateur_courant.update(UTILISATEUR_CODE)
        return await route.fulfill(status=200, headers=entetes, body=json.dumps({
            'access_token': jeton(), 'token_type': 'bearer', 'expires_in': 3600, 'expires_at': int(time.time()) + 3600,
            'refresh_token': 'jeton-de-renouvellement', 'user': utilisateur_courant}))
    if url.startswith(f'{API}/auth/v1/user'):
        return await route.fulfill(status=200, headers=entetes, body=json.dumps(utilisateur_courant))
    if url.startswith(f'{API}/rest/v1/rpc/appliquer_code_parrain'):
        codes_parrain_appliques.append(json.loads(requete.post_data or '{}'))
        return await route.fulfill(status=200, headers=entetes, body=json.dumps(
            {'id': 'a0000000-0000-4000-8000-000000000009', 'statut': 'en_attente', 'recompense_filleul': 5}))
    if url.startswith('https://cloudflare-dns.com/dns-query'):
        nom = parse_qs(urlparse(url).query).get('name', [''])[0]
        demandes_dns.append(url)
        return await route.fulfill(status=200, headers={**entetes, 'Content-Type': 'application/dns-json'}, body=json.dumps(
            {'Status': 3 if nom in DOMAINES_INEXISTANTS else 0, 'Question': [{'name': nom, 'type': 15}], 'Answer': []}))
    if url.startswith('https://data.geopf.fr/geocodage/search'):
        return await route.fulfill(status=200, headers=entetes, body=json.dumps({'type': 'FeatureCollection', 'features': [
            {'type': 'Feature', 'geometry': {'type': 'Point', 'coordinates': [2.36, 48.8556]},
             'properties': {'label': '10 Rue de Rivoli 75004 Paris', 'context': '75, Paris, Île-de-France'}},
            {'type': 'Feature', 'geometry': {'type': 'Point', 'coordinates': [2.3443, 48.8597]},
             'properties': {'label': '100 Rue de Rivoli 75001 Paris', 'context': '75, Paris, Île-de-France'}}]}))
    if url.startswith('http://localhost:8765/'):
        return await route.continue_()
    print('  (requête non prévue, bloquée) ', requete.method, url)
    return await route.abort()

def verifier(condition, libelle):
    if not condition:
        raise AssertionError('ÉCHEC : ' + libelle)
    print('  ok ·', libelle)

# ---------------------------------------------------------------------------
# Référencement : ce que lisent les moteurs de recherche, dans les fichiers
# servis tels quels (pages publiques ouvertes, espaces connectés fermés,
# adresses canoniques, données structurées, plan du site, robots.txt)
# ---------------------------------------------------------------------------
DEPOT = os.path.abspath(os.path.join(BANC, '..', '..', '..'))
DOMAINE = 'https://www.vtclocreation.site/'
PAGES_PUBLIQUES = ['v2/index.html', 'v2/devenir-chauffeur/index.html', 'v2/connexion/index.html', 'v2/chauffeur/connexion/index.html']

def lire(relatif):
    with open(os.path.join(DEPOT, relatif), encoding='utf-8') as f:
        return f.read()

def referencement():
    import glob, re
    import xml.etree.ElementTree as ET
    ouvertes, fermees, fautes = [], [], []
    for chemin in sorted(glob.glob(os.path.join(DEPOT, 'v2', '**', 'index.html'), recursive=True)):
        relatif = os.path.relpath(chemin, DEPOT)
        if 'node_modules' in relatif:
            continue
        html = lire(relatif)
        robots = re.findall(r'<meta name="robots" content="([^"]+)">', html)
        canoniques = re.findall(r'<link rel="canonical" href="([^"]+)">', html)
        if relatif in PAGES_PUBLIQUES:
            attendue = DOMAINE + relatif[:-len('index.html')]
            if robots and robots[0].startswith('index, follow') and canoniques == [attendue]:
                ouvertes.append(relatif)
            else:
                fautes.append(relatif)
        elif robots == ['noindex, nofollow'] and not canoniques:
            fermees.append(relatif)
        else:
            fautes.append(relatif)
    verifier(len(ouvertes) == 4 and len(fermees) == 26 and not fautes,
             f'référencement : 4 pages publiques ouvertes aux moteurs avec leur adresse canonique, {len(fermees)} pages des espaces connectés en « noindex »' + (f' (à revoir : {fautes})' if fautes else ''))
    # Données structurées de la page d'accueil : site et entreprise VTC, noms recherchés
    bloc = re.search(r'<script type="application/ld\+json">(.*?)</script>', lire('v2/index.html'), re.S)
    donnees = json.loads(bloc.group(1)) if bloc else {}
    noeuds = {n.get('@type'): n for n in donnees.get('@graph', [])}
    site, entreprise = noeuds.get('WebSite', {}), noeuds.get('LocalBusiness', {})
    noms = set(site.get('alternateName', [])) & set(entreprise.get('alternateName', []))
    verifier(site.get('url') == DOMAINE and entreprise.get('legalName') == 'LOC RÉACTION S.A.S'
             and {"VTC LOC RÉACTION", "VTC LOC'RÉATION", 'LOCREATION', 'VTC LOC'} <= noms
             and entreprise.get('address', {}).get('addressLocality') == 'Chaumontel',
             "référencement : données structurées lisibles (site, entreprise VTC à Chaumontel, noms recherchés : VTC LOC RÉACTION, VTC LOC'RÉATION, LOCREATION, VTC LOC)")
    # Plan du site : exactement les pages publiques
    espace = '{http://www.sitemaps.org/schemas/sitemap/0.9}'
    adresses = [e.text for e in ET.fromstring(lire('sitemap.xml')).iter(espace + 'loc')]
    verifier(adresses == [DOMAINE + p[:-len('index.html')] for p in PAGES_PUBLIQUES],
             'référencement : plan du site (sitemap.xml) = les 4 pages publiques')
    robots_txt = lire('robots.txt')
    verifier(f'Sitemap: {DOMAINE}sitemap.xml' in robots_txt and not re.search(r'^Disallow: /v2', robots_txt, re.M)
             and re.search(r'^Disallow: /chauffeur/$', robots_txt, re.M),
             'référencement : robots.txt indique le plan du site, laisse /v2/ ouvert, écarte l\'ancienne version')
    racine = lire('index.html')
    verifier(f'<link rel="canonical" href="{DOMAINE}v2/">' in racine and f'url={DOMAINE}v2/' in racine
             and 'VTC LOC RÉACTION' in re.search(r'<title>([^<]*)</title>', racine).group(1),
             'référencement : l\'adresse du domaine mène à /v2/ (redirection, adresse canonique, titre VTC LOC RÉACTION)')

async def nouvelle_page(navigateur, largeur, hauteur, mobile):
    contexte = await navigateur.new_context(viewport={'width': largeur, 'height': hauteur}, is_mobile=mobile,
                                            has_touch=mobile, locale='fr-FR', timezone_id='Europe/Paris',
                                            service_workers='block')
    await contexte.route('**/*', router)
    page = await contexte.new_page()
    page.on('console', lambda m: erreurs_console.append(f'{m.type}: {m.text}') if m.type in ('error', 'warning') else None)
    page.on('pageerror', lambda e: erreurs_console.append(f'pageerror: {e}'))
    return contexte, page

async def accueil(navigateur, largeur, hauteur, mobile, suffixe):
    contexte, page = await nouvelle_page(navigateur, largeur, hauteur, mobile)
    await page.goto(SITE)
    await page.wait_for_selector('#raccourcis .pastille')
    await page.screenshot(path=f'{CAPTURES}/accueil-{suffixe}-1-vide.png', full_page=True)
    verifier(await page.locator('#raccourcis .pastille').count() == 4, f'accueil {suffixe} : 4 raccourcis aéroports lus dans la base')
    verifier('RCS Pontoise' in await page.inner_text('#pied-identite'), f'accueil {suffixe} : identité légale lue dans la base')
    verifier(await page.evaluate("document.getElementById('pied-chauffeur').href") == SITE + 'chauffeur/connexion/'
             and await page.evaluate("document.getElementById('pied-admin').href") == SITE + 'admin/'
             and await page.evaluate("document.getElementById('pied-devenir').href") == SITE + 'devenir-chauffeur/',
             f'accueil {suffixe} : « Devenir chauffeur », entrées de l\'espace chauffeur et de l\'administration en bas de page')
    presentation = (await page.inner_text('.presentation')).replace('\xa0', ' ')   # espaces insécables de la marque
    verifier(await page.is_visible('#presentation-titre') and 'Chaumontel' in presentation
             and "VTC LOC'RÉATION" in presentation and 'LOCREATION' in presentation,
             f'accueil {suffixe} : présentation de l\'entreprise et noms sous lesquels on la cherche')
    # Départ par saisie et suggestion, arrivée par raccourci Roissy
    await page.fill('#depart', '10 rue de riv')
    await page.wait_for_selector('.suggestion >> text=10 Rue de Rivoli')
    await page.screenshot(path=f'{CAPTURES}/accueil-{suffixe}-2-suggestions.png', full_page=False)
    await page.click('.suggestion >> text=10 Rue de Rivoli')
    await page.click('#raccourcis .pastille >> text=Roissy-CDG')
    await page.wait_for_function("document.getElementById('prix').textContent.includes('€')")
    prix = await page.inner_text('#prix')
    attendu = sql("""select replace(to_char((public.estimer_course('berline_hybride', 48.8556, 2.36, 49.0097, 2.5479) ->> 'prix_total')::numeric, 'FM9990.00'), '.', ',');""")
    verifier(attendu in prix.replace(' ', '').replace('\xa0', ''), f'accueil {suffixe} : prix affiché = prix de la base ({prix})')
    verifier(await page.is_enabled('#commander'), f'accueil {suffixe} : bouton Commander actif')
    await page.screenshot(path=f'{CAPTURES}/accueil-{suffixe}-3-prix.png', full_page=True)
    # Plus tard : date proposée au plus tôt, bouton « Réserver »
    await page.click('label:has(input[value="plus_tard"])')
    await page.wait_for_selector('#bloc-date:not([hidden])')
    await page.wait_for_function("document.getElementById('prix').textContent.includes('€')")
    verifier((await page.inner_text('#commander')).strip() == 'Réserver', f'accueil {suffixe} : réservation à l\'avance proposée')
    # Inversion départ / arrivée
    await page.click('#inverser')
    verifier((await page.input_value('#depart')).startswith('Aéroport Paris-Charles'), f'accueil {suffixe} : inversion départ et arrivée')
    # Commander sans être connecté → page de connexion avec la suite
    await page.click('#inverser')
    await page.wait_for_function("document.getElementById('prix').textContent.includes('€')")
    await page.click('#commander')
    await page.wait_for_url('**/v2/connexion/**')
    verifier('suite=client%2Fcommande' in page.url, f'accueil {suffixe} : Commander → connexion, puis retour à la commande')
    await contexte.close()

async def connexion(navigateur):
    contexte, page = await nouvelle_page(navigateur, 390, 844, True)
    suite = 'client/commande/?d=10+Rue+de+Rivoli&p=81.43'
    await page.goto(SITE + 'connexion/?suite=' + suite.replace('/', '%2F').replace('?', '%3F').replace('=', '%3D').replace('&', '%26'))
    await page.screenshot(path=f'{CAPTURES}/connexion-1-email.png', full_page=True)
    await page.fill('#email', 'pas-une-adresse')
    await page.click('#bouton-email')
    verifier(not await page.is_hidden('#erreur-email'), 'connexion : adresse invalide signalée')
    await page.fill('#email', 'Essai@Exemple.test')
    await page.click('#bouton-email')
    await page.wait_for_selector('#etape-code:not([hidden])')
    verifier('essai@exemple.test' in await page.inner_text('#code-envoye'), 'connexion : code envoyé, adresse rappelée')
    verifier(demandes_otp and demandes_otp[-1].get('data') == {'langue': 'fr'} and await page.is_hidden('#invitation-parrainage'),
             'connexion sans invitation : langue transmise, aucun code de parrainage')
    verifier(demandes_dns and parse_qs(urlparse(demandes_dns[-1]).query)['name'] == ['exemple.test']
             and not any('@' in d or 'essai' in d for d in demandes_dns),
             'connexion : seul le domaine de l\'adresse part vers le résolveur DNS (jamais l\'adresse entière)')
    verifier(await page.is_hidden('#connexion-rapide'), 'connexion : Google pas encore activé dans Supabase → pas de bouton Google')
    verifier('60' in await page.inner_text('#renvoyer') or '59' in await page.inner_text('#renvoyer'), 'connexion : renvoi possible après 60 s')
    await page.screenshot(path=f'{CAPTURES}/connexion-2-code.png', full_page=True)
    # Code collé (tous les chiffres d'un coup) : validation immédiate
    await page.fill('#code', '000000')
    await page.wait_for_selector('#erreur-code:not([hidden])')
    verifier('incorrect' in await page.inner_text('#erreur-code'), 'connexion : mauvais code collé, refusé avec un message clair')
    # Code de 8 chiffres tapé chiffre par chiffre : validé seul au 8e chiffre
    await page.fill('#code', '')
    await page.type('#code', '12345678', delay=40)
    verifier(await page.input_value('#code') == '12345678', 'connexion : code de 8 chiffres accepté dans le champ')
    await page.wait_for_selector('#etape-profil:not([hidden])')
    verifier(True, 'connexion : bon code tapé, validé seul au 8e chiffre → profil à compléter')
    await page.screenshot(path=f'{CAPTURES}/connexion-3-profil.png', full_page=True)
    await page.fill('#prenom', 'Claire')
    await page.fill('#telephone', '06 11 22 33 44')
    await page.click('#bouton-profil')
    await page.wait_for_url('**/v2/client/commande/**')
    verifier(modifications_profil and modifications_profil[-1].get('telephone') == '+33611223344',
             'connexion : téléphone enregistré au format international (+33611223344)')
    verifier('/v2/client/commande/' in page.url and 'p=81.43' in page.url, 'connexion : retour à la commande demandée')
    # Lien de retour vers un autre site : refusé
    await page.goto(SITE + 'connexion/?suite=https%3A%2F%2Fexemple.com%2F')
    await page.wait_for_url('**/v2/**')
    verifier(page.url.startswith('http://localhost:8765/v2/'), 'connexion : redirection vers un site extérieur refusée')
    await contexte.close()

async def invitation(navigateur):
    """Lien d'invitation d'un client (connexion/?parrain=CODE) : bandeau avec le
    code et l'offre de bienvenue, code envoyé avec la demande de code de
    connexion (la base l'enregistre à la création du compte)."""
    contexte, page = await nouvelle_page(navigateur, 390, 844, True)
    offre = sql("select replace(to_char(recompense_filleul, 'FM990.00'), '.', ',') from public.parametres;")
    await page.goto(SITE + 'connexion/?parrain=k7m2%20q9xa')
    await page.wait_for_selector('#invitation-parrainage:not([hidden])')
    texte = await page.inner_text('#invitation-parrainage')
    verifier('K7M2Q9XA' in texte and (offre in texte if float(offre.replace(',', '.')) > 0 else True),
             f'invitation : bandeau avec le code (en majuscules) et l\'offre de bienvenue ({offre} €)')
    await page.screenshot(path=f'{CAPTURES}/connexion-invitation.png', full_page=True)
    await page.fill('#email', 'invite@exemple.test')
    await page.click('#bouton-email')
    await page.wait_for_selector('#etape-code:not([hidden])')
    verifier(demandes_otp and demandes_otp[-1].get('data') == {'langue': 'fr', 'code_parrain': 'K7M2Q9XA'},
             'invitation : le code de parrainage part avec la demande de code (création du compte)')
    await page.goto(SITE + 'connexion/?parrain=%3Cscript%3E&lang=en')
    await page.wait_for_selector('#etape-email:not([hidden])')
    await page.fill('#email', 'invite2@exemple.test')
    await page.click('#bouton-email')
    await page.wait_for_selector('#etape-code:not([hidden])')
    verifier(await page.is_hidden('#invitation-parrainage') and demandes_otp[-1].get('data') == {'langue': 'en'},
             'invitation : code mal formé ignoré (ni bandeau ni code envoyé)')
    await contexte.close()


async def inscription_rapide(navigateur):
    """Inscription en une fois : prénom, nom et téléphone saisis avec l'e-mail,
    faute de frappe corrigée d'un geste, domaine inexistant refusé, puis le
    code, et directement la page demandée (sans étape « profil »)."""
    suite = 'client/commande/?d=10+Rue+de+Rivoli&p=81.43'
    adresse = SITE + 'connexion/?suite=' + suite.replace('/', '%2F').replace('?', '%3F').replace('=', '%3D').replace('&', '%26')

    # 1. Nouveau compte : la base reprend prénom, nom et téléphone à la création
    profil_vide()
    reglages['creation_compte'] = True
    contexte, page = await nouvelle_page(navigateur, 390, 844, True)
    await page.goto(adresse)
    await page.fill('#prenom-inscription', 'Claire')
    await page.fill('#nom-inscription', 'Martin')
    await page.fill('#telephone-inscription', '06 11')
    await page.fill('#email', 'claire@gmial.com')
    await page.screenshot(path=f'{CAPTURES}/inscription-1-premiere-fois.png', full_page=True)
    demandes = len(demandes_otp)
    await page.click('#bouton-email')
    await page.wait_for_selector('#correction-email:not([hidden])')
    verifier('claire@gmail.com' in await page.inner_text('#correction-email') and len(demandes_otp) == demandes,
             'inscription : « gmial.com » → « Vouliez-vous dire claire@gmail.com ? », aucun code envoyé')
    await page.screenshot(path=f'{CAPTURES}/inscription-2-correction.png', full_page=True)
    await page.click('#corriger-email')
    await page.wait_for_selector('#erreur-telephone-inscription:not([hidden])')
    verifier(await page.input_value('#email') == 'claire@gmail.com' and await page.is_hidden('#correction-email')
             and len(demandes_otp) == demandes,
             'inscription : correction prise d\'un geste ; téléphone incomplet signalé avant tout envoi')
    await page.fill('#telephone-inscription', '06 11 22 33 44')
    await page.click('#bouton-email')
    await page.wait_for_selector('#etape-code:not([hidden])')
    verifier(demandes_otp[-1].get('email') == 'claire@gmail.com' and demandes_otp[-1].get('data') == {
                 'langue': 'fr', 'prenom': 'Claire', 'nom': 'Martin', 'telephone': '+33611223344'},
             'inscription : prénom, nom et téléphone (+33611223344) partent avec la demande de code')
    modifications = len(modifications_profil)
    await page.type('#code', '12345678', delay=30)
    await page.wait_for_url('**/v2/client/commande/**')
    verifier('p=81.43' in page.url and len(modifications_profil) == modifications,
             'inscription : code validé seul → directement la commande, sans étape « profil » (profil rempli à la création)')
    await contexte.close()
    reglages['creation_compte'] = False

    # 2. Compte existant au profil incomplet : complété d'après la première page, sans étape de plus
    profil_vide()
    contexte, page = await nouvelle_page(navigateur, 390, 844, True)
    await page.goto(adresse)
    await page.fill('#email', 'paul@exemple.test')
    await page.fill('#prenom-inscription', 'Paul')
    await page.fill('#nom-inscription', 'Durand')
    await page.fill('#telephone-inscription', '+33 6 22 33 44 55')
    await page.click('#bouton-email')
    await page.wait_for_selector('#etape-code:not([hidden])')
    await page.fill('#code', '12345678')
    await page.wait_for_url('**/v2/client/commande/**')
    verifier(modifications_profil[-1] == {'prenom': 'Paul', 'nom': 'Durand', 'telephone': '+33622334455', 'langue': 'fr'},
             'inscription : compte existant incomplet → profil complété d\'après la première page, puis la commande')
    await contexte.close()

    # 3. Adresse gardée telle quelle malgré la proposition ; domaine inexistant refusé
    contexte, page = await nouvelle_page(navigateur, 390, 844, True)
    await page.goto(SITE + 'connexion/')
    await page.fill('#email', 'nom@locreaction.site')
    demandes = len(demandes_otp)
    await page.click('#bouton-email')
    await page.wait_for_selector('#erreur-email:not([hidden])')
    verifier('locreaction.site' in await page.inner_text('#erreur-email') and 'existe pas' in await page.inner_text('#erreur-email')
             and len(demandes_otp) == demandes and await page.is_visible('#etape-email'),
             'inscription : domaine qui n\'existe pas (« locreaction.site ») refusé, aucun code envoyé')
    await page.screenshot(path=f'{CAPTURES}/inscription-3-domaine-inexistant.png', full_page=True)
    await page.fill('#email', 'x@hotmial.fr')
    await page.click('#bouton-email')
    await page.wait_for_selector('#correction-email:not([hidden])')
    await page.click('#bouton-email')
    await page.wait_for_selector('#etape-code:not([hidden])')
    verifier(demandes_otp[-1].get('email') == 'x@hotmial.fr', 'inscription : second envoi sans la correction → l\'adresse telle quelle')
    await contexte.close()

async def connexion_google(navigateur):
    """« Continuer avec Google » : bouton affiché dès que Google est activé dans
    Supabase, aller-retour chez Google, prénom et nom repris du compte Google,
    parrainage appliqué, il ne reste que le téléphone."""
    suite = 'client/commande/?d=10+Rue+de+Rivoli&p=81.43'
    profil_vide()
    reglages['google'] = True
    contexte, page = await nouvelle_page(navigateur, 390, 844, True)
    await page.goto(SITE + 'connexion/?parrain=K7M2Q9XA&suite=' + suite.replace('/', '%2F').replace('?', '%3F').replace('=', '%3D').replace('&', '%26'))
    await page.wait_for_selector('#connexion-rapide:not([hidden])')
    verifier(await page.inner_text('#bouton-google') == 'Continuer avec Google',
             'Google : bouton « Continuer avec Google » affiché (Google activé dans Supabase)')
    await page.screenshot(path=f'{CAPTURES}/inscription-google-1.png', full_page=True)
    await page.click('#bouton-google')
    await page.wait_for_selector('#etape-profil:not([hidden])')
    depart = parse_qs(urlparse(demandes_google[-1]).query)
    retour = urlparse(depart['redirect_to'][0])
    verifier(depart['provider'] == ['google'] and depart.get('prompt') == ['select_account']
             and retour.path == '/v2/connexion/' and parse_qs(retour.query).get('parrain') == ['K7M2Q9XA']
             and parse_qs(retour.query).get('suite') == [suite.replace('+', ' ')],
             'Google : départ vers Google, retour sur la connexion avec la commande en cours et le code de parrainage')
    verifier(await page.input_value('#prenom') == 'Claire' and await page.input_value('#nom') == 'Martin'
             and await page.evaluate("document.activeElement.id") == 'telephone',
             'Google : prénom et nom repris du compte Google, il ne reste que le téléphone')
    verifier(codes_parrain_appliques and codes_parrain_appliques[-1] == {'p_code': 'K7M2Q9XA'},
             'Google : code de parrainage du lien d\'invitation appliqué au nouveau compte')
    await page.screenshot(path=f'{CAPTURES}/inscription-google-2-telephone.png', full_page=True)
    await page.fill('#telephone', '07 12 34 56 78')
    await page.click('#bouton-profil')
    await page.wait_for_url('**/v2/client/commande/**')
    verifier(modifications_profil[-1] == {'prenom': 'Claire', 'nom': 'Martin', 'telephone': '+33712345678', 'langue': 'fr'},
             'Google : profil enregistré, puis la commande')
    await contexte.close()
    reglages['google'] = False

    # Retour en erreur : lien de l'e-mail expiré, connexion Google annulée
    contexte, page = await nouvelle_page(navigateur, 390, 844, True)
    await page.goto(SITE + 'connexion/#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired')
    await page.wait_for_selector('#zone-messages .message')
    verifier('expiré' in await page.inner_text('#zone-messages'), 'retour en erreur : lien de l\'e-mail expiré, la page le dit')
    await page.goto(SITE + 'connexion/?error=access_denied&error_description=User+cancelled')
    await page.wait_for_selector('#zone-messages .message')
    verifier('pas abouti' in await page.inner_text('#zone-messages'), 'retour en erreur : connexion interrompue, la page le dit')
    await contexte.close()

async def entrees(navigateur):
    """Trois entrées séparées : client, chauffeur (création de compte comprise), administration."""
    # Espace client : étiquette et liens vers les deux autres entrées
    contexte, page = await nouvelle_page(navigateur, 390, 844, True)
    await page.goto(SITE + 'connexion/')
    verifier((await page.text_content('#etape-email .etiquette-espace')).strip() == 'Espace client'
             and await page.evaluate("document.getElementById('vers-chauffeur').href") == SITE + 'chauffeur/connexion/'
             and await page.evaluate("document.getElementById('vers-admin').href") == SITE + 'admin/',
             'entrée client : « Espace client », liens vers l\'espace chauffeur et l\'administration')
    await contexte.close()

    # Espace chauffeur : connexion ou création de compte, nom obligatoire, puis l'espace chauffeur
    contexte, page = await nouvelle_page(navigateur, 390, 844, True)
    await contexte.route('http://localhost:8765/v2/chauffeur/', lambda route: route.fulfill(
        status=200, content_type='text/html', body='<!doctype html><title>Espace chauffeur</title><h1>Espace chauffeur</h1>'))
    await page.goto(SITE + 'chauffeur/connexion/')
    verifier(await page.inner_text('#etape-email h1') == 'Se connecter ou devenir chauffeur'
             and 'Pas encore chauffeur' in await page.inner_text('#etape-email')
             and await page.evaluate("document.getElementById('vers-client').href") == SITE + 'connexion/'
             and await page.evaluate("document.getElementById('vers-devenir').href") == SITE + 'devenir-chauffeur/',
             'entrée chauffeur : se connecter ou devenir chauffeur, liens vers l\'espace client et la présentation du métier')
    await page.screenshot(path=f'{CAPTURES}/connexion-chauffeur-1-email.png', full_page=True)
    await page.fill('#email', 'essai@exemple.test')
    await page.click('#bouton-email')
    await page.wait_for_selector('#etape-code:not([hidden])')
    await page.fill('#code', '12345678')
    await page.wait_for_selector('#etape-profil:not([hidden])')
    await page.fill('#nom', '')
    await page.click('#bouton-profil')
    verifier(await page.is_visible('#erreur-nom') and 'nom' in await page.inner_text('#erreur-nom'),
             'entrée chauffeur : le nom est demandé (feuilles de route)')
    await page.screenshot(path=f'{CAPTURES}/connexion-chauffeur-2-identite.png', full_page=True)
    await page.fill('#nom', 'Durand')
    await page.click('#bouton-profil')
    await page.wait_for_url(SITE + 'chauffeur/')
    verifier(modifications_profil[-1].get('nom') == 'Durand', 'entrée chauffeur : identité enregistrée, puis l\'espace chauffeur')
    # Lien de l'e-mail : il revient par la page du client, qui renvoie aussitôt vers l'entrée chauffeur
    await page.goto(SITE + 'connexion/?suite=chauffeur%2Fconnexion%2F')
    await page.wait_for_url(SITE + 'chauffeur/')
    verifier(True, 'lien de l\'e-mail d\'un chauffeur : retour dans l\'espace chauffeur, pas côté client')
    await contexte.close()

    # Administration : connexion par code propre, lien vers la connexion par mot de passe
    contexte, page = await nouvelle_page(navigateur, 390, 844, True)
    await page.goto(SITE + 'admin/connexion/')
    verifier((await page.text_content('#etape-email .etiquette-espace')).strip() == 'Administration'
             and await page.evaluate("document.getElementById('vers-porte').href") == SITE + 'admin/',
             'entrée administration : connexion par code propre, lien vers le mot de passe')
    await page.screenshot(path=f'{CAPTURES}/connexion-admin-email.png', full_page=True)
    await contexte.close()

def session_test():
    """Session déjà ouverte dans le navigateur pour le compte d'essai (profil_test)."""
    session = {'access_token': jeton(), 'token_type': 'bearer', 'expires_in': 3600, 'expires_at': int(time.time()) + 3600,
               'refresh_token': 'jeton-de-renouvellement',
               'user': {'id': ID_TEST, 'aud': 'authenticated', 'role': 'authenticated', 'email': 'essai@exemple.test'}}
    return ''.join(f"localStorage.setItem('{cle}', {json.dumps(json.dumps(session))});"
                   for cle in ('loc-reaction-v2-session-client', 'loc-reaction-v2-session-chauffeur', 'loc-reaction-v2-session-admin'))

async def devenir(navigateur):
    """Page publique « Devenir chauffeur » : candidature, conditions, étapes, identité légale ;
    personne connectée : son espace chauffeur directement."""
    contexte, page = await nouvelle_page(navigateur, 390, 844, True)
    await page.goto(SITE + 'devenir-chauffeur/')
    await page.wait_for_function("document.getElementById('pied-identite').textContent.includes('RCS')")
    verifier(await page.inner_text('h1') == 'Devenez chauffeur chez LOC RÉACTION'
             and await page.evaluate("document.getElementById('candidater').href") == SITE + 'chauffeur/connexion/'
             and await page.evaluate("document.getElementById('candidater-bas').href") == SITE + 'chauffeur/connexion/',
             'devenir chauffeur : « Déposer ma candidature » mène à l\'entrée de l\'espace chauffeur')
    texte = await page.inner_text('main')
    verifier('Carte professionnelle VTC' in texte and 'Permis de conduire B' in texte and 'justificatif de domicile' in texte,
             'devenir chauffeur : conditions et documents à fournir')
    verifier(await page.locator('.dc-etapes li').count() == 4 and await page.locator('.dc-questions details').count() == 5,
             'devenir chauffeur : quatre étapes et cinq questions')
    verifier(await page.locator('.dc-formule').count() == 2 and 'Partenaire indépendant' in await page.inner_text('#partenaire')
             and 'facturez les courses réalisées' in await page.inner_text('#partenaire')
             and 'registre des exploitants VTC' in texte and 'transport de personnes à titre onéreux' in texte,
             'devenir chauffeur : deux formules (salarié, partenaire indépendant avec son véhicule) et leurs conditions')
    verifier('RCS Pontoise' in await page.inner_text('#pied-identite'), 'devenir chauffeur : identité légale lue dans la base')
    verifier(await page.evaluate('document.documentElement.scrollWidth') <= 390, 'devenir chauffeur : rien ne déborde sur un téléphone')
    await page.click('.dc-questions summary >> text=Faut-il avoir son propre véhicule ?')
    verifier('flotte' in await page.inner_text('.dc-questions details[open]'), 'devenir chauffeur : une question s\'ouvre au toucher')
    await page.screenshot(path=f'{CAPTURES}/devenir-chauffeur-mobile.png', full_page=True)
    # Lien des publications vers la formule partenaire (#partenaire) : le titre de la carte s'affiche à l'écran
    await page.goto(SITE + 'devenir-chauffeur/#partenaire')
    await page.wait_for_function("document.getElementById('pied-identite').textContent.includes('RCS')")
    haut = await page.evaluate("document.getElementById('dc-partenaire-titre').getBoundingClientRect().top")
    verifier(0 <= haut <= 844, 'devenir chauffeur : le lien #partenaire ouvre la page sur la formule partenaire')
    await contexte.close()

    contexte, page = await nouvelle_page(navigateur, 1280, 900, False)
    await page.goto(SITE + 'devenir-chauffeur/')
    await page.wait_for_function("document.getElementById('pied-identite').textContent.includes('RCS')")
    await page.screenshot(path=f'{CAPTURES}/devenir-chauffeur-bureau.png', full_page=True)
    await contexte.close()

    # Personne déjà connectée (compte chauffeur) : son espace, directement
    contexte, page = await nouvelle_page(navigateur, 390, 844, True)
    await contexte.add_init_script(session_test())
    role_avant = profil_test['role']
    profil_test['role'] = 'chauffeur'
    try:
        await page.goto(SITE + 'devenir-chauffeur/')
        await page.wait_for_function("document.getElementById('candidater').textContent === 'Ouvrir mon espace chauffeur'")
        verifier(await page.evaluate("document.getElementById('candidater').href") == SITE + 'chauffeur/',
                 'devenir chauffeur, compte chauffeur connecté : « Ouvrir mon espace chauffeur »')
    finally:
        profil_test['role'] = role_avant
    await contexte.close()

async def anglais(navigateur):
    contexte, page = await nouvelle_page(navigateur, 1280, 900, False)
    await page.goto(SITE + '?lang=en')
    await page.wait_for_selector('#raccourcis .pastille')
    verifier((await page.inner_text('h1')).startswith('Your ride'), 'anglais : page traduite')
    verifier((await page.inner_text('#presentation-titre')).endswith('your private driver in Île-de-France'),
             'anglais : présentation de l\'entreprise traduite')
    verifier('lang=en' in (await page.get_attribute('#lien-connexion', 'href')), 'anglais : la langue suit dans les liens')
    await page.screenshot(path=f'{CAPTURES}/accueil-en-bureau.png', full_page=True)
    await contexte.close()

async def main():
    serveur = subprocess.Popen([sys.executable, '-m', 'http.server', '8765', '--directory', os.path.abspath(os.path.join(BANC, '..', '..', '..'))],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1)
    try:
        print('Référencement')
        referencement()
        async with async_playwright() as p:
            navigateur = await p.chromium.launch()
            print('Accueil, téléphone')
            await accueil(navigateur, 390, 844, True, 'mobile')
            print('Accueil, ordinateur')
            await accueil(navigateur, 1280, 900, False, 'bureau')
            print('Connexion')
            await connexion(navigateur)
            print('Invitation de parrainage')
            await invitation(navigateur)
            sauvegarde = dict(profil_test)          # profil attendu par les essais suivants
            print('Inscription en une fois (client)')
            await inscription_rapide(navigateur)
            print('Connexion avec Google (client)')
            await connexion_google(navigateur)
            profil_test.clear()
            profil_test.update(sauvegarde)
            print('Entrées client, chauffeur, administration')
            await entrees(navigateur)
            print('Devenir chauffeur')
            await devenir(navigateur)
            print('Anglais')
            await anglais(navigateur)
            await navigateur.close()
    finally:
        serveur.terminate()
    pertinentes = [e for e in erreurs_console if 'favicon' not in e and '404' not in e]
    print('Messages de la console :', pertinentes if pertinentes else 'aucun')

asyncio.run(main())
