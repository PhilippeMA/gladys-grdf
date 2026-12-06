# GRDF Gazpar

Cette intégration lit la consommation de gaz mesurée par votre compteur
**Gazpar** et la transforme en appareils Gladys : votre gaz apparaît alors à côté
du reste des données de votre maison — courbes quotidiennes, scènes et écran
énergie.

GRDF ne propose pas d'API publique pour les particuliers. L'intégration se
connecte donc à votre compte client comme le ferait un navigateur, sur
[monespace.grdf.fr](https://monespace.grdf.fr), et lit exactement les relevés
quotidiens que le site vous affiche.

## Ce qu'il vous faut

- un compte client GRDF (celui de monespace.grdf.fr), avec votre compteur déjà
  rattaché ;
- un compteur communicant **Gazpar** : les relevés quotidiens n'existent que
  pour ceux-là. Avec un ancien compteur relevé deux fois par an par un
  technicien, GRDF ne publie qu'un relevé global par période, et c'est tout ce
  que l'intégration pourra afficher ;
- un compte qui ne demande **pas** d'étape de vérification supplémentaire à la
  connexion (code à usage unique par SMS ou e-mail, captcha) : l'intégration ne
  sait répondre qu'à l'étape du mot de passe.

## Configuration

1. Ouvrez l'onglet **Configuration** de l'intégration.
2. Saisissez l'**e-mail** et le **mot de passe** de votre compte GRDF. Une fois
   enregistré, le mot de passe n'est jamais renvoyé à votre navigateur, et il
   n'est transmis qu'à GRDF — voir [Vie privée](#vie-privée) pour son stockage.
3. Laissez **PCE à suivre** vide pour suivre tous les compteurs du compte. Si
   votre compte comporte plusieurs points de comptage et que vous n'en voulez
   qu'une partie, listez leurs numéros de PCE à 14 chiffres, séparés par des
   virgules. Un PCE figure sur votre facture de gaz et dans Mon Espace GRDF.
4. Choisissez l'**historique à importer** : le nombre de jours passés récupérés
   lors de la première synchronisation. GRDF conserve environ trois ans, vous
   pouvez donc importer plusieurs mois d'un coup pour obtenir des courbes qui
   ont déjà un passé. Cela ne concerne que la première synchronisation ; ensuite,
   l'intégration ne récupère que les nouveautés. Importer un long historique
   prend quelques minutes : Gladys n'accepte qu'un nombre limité de mesures par
   minute, l'intégration les injecte donc en douceur — comptez environ une
   minute par deux mois importés.
5. Cliquez sur **Tester la connexion GRDF** : elle se connecte et liste les
   points de comptage trouvés. C'est le moyen le plus rapide de vérifier vos
   identifiants.
6. Enregistrez, puis ouvrez l'onglet **Découverte** et **ajoutez votre compteur
   à votre maison**. C'est cette étape qui déclenche la collecte : tant qu'un
   compteur n'est pas ajouté, ce n'est qu'une proposition, et Gladys n'a nulle
   part où ranger ses mesures. L'historique est importé dès que vous l'ajoutez.

## Les appareils obtenus

Un appareil par point de comptage, nommé d'après l'alias que vous lui avez donné
dans Mon Espace, portant six capteurs en lecture seule :

| Capteur                            | Unité | Ce que c'est                                                    |
| ---------------------------------- | ----- | --------------------------------------------------------------- |
| Consommation quotidienne           | kWh   | Énergie consommée pendant la journée gazière (facturée)         |
| Volume quotidien                   | m³    | Volume brut de gaz consommé pendant la journée gazière          |
| Index compteur                     | m³    | Index du compteur à la fin de la journée gazière                |
| Température extérieure moyenne     | °C    | Température extérieure moyenne associée au jour par GRDF        |
| Coefficient de conversion (kWh/m³) | –     | Coefficient appliqué par GRDF pour passer du m³ au kWh          |
| Relevé estimé                      | –     | Activé quand GRDF a estimé le relevé, désactivé s'il est mesuré |

Chaque valeur est enregistrée à la date du jour auquel elle correspond : c'est la
date du relevé, il n'y a donc pas de capteur dédié. Le coefficient et le relevé
estimé changent rarement : ils ne sont enregistrés que lorsqu'ils changent (et au
dernier jour), ce qui garde un historique exact sans dépenser une valeur par jour.

**Vous utilisiez déjà l'intégration ?** Ces deux capteurs apparaissent après la
mise à jour : ouvrez **Découverte** et mettez à jour le compteur pour les ajouter.
Ils se remplissent à partir des relevés suivants ; pour les obtenir sur les jours
déjà importés, supprimez le compteur puis ajoutez-le de nouveau — l'historique est
réimporté.

Gladys ajoute lui-même un capteur de plus, **le coût**, dérivé de la
consommation quotidienne — voir ci-dessous.

## Suivi du coût

La consommation quotidienne n'est pas publiée comme une simple mesure : elle
passe par le mécanisme de consommation datée de Gladys, celui prévu pour les
fournisseurs dont les relevés arrivent après coup. Gladys en tire un capteur de
coût rattaché au compteur et le calcule d'après votre contrat d'énergie.

Pour obtenir des euros, il reste une chose à faire, une seule fois :

1. ouvrez **Énergie** dans Gladys ;
2. créez un contrat pour votre compteur Gazpar, avec votre prix du kWh et votre
   abonnement.

Deux points à connaître. D'abord, le prix du gaz vient de votre **fournisseur**
(Engie, TotalEnergies…), pas de GRDF qui n'est que le distributeur : c'est à
vous de le saisir, l'intégration ne peut pas le deviner. Ensuite, tant qu'aucun
contrat n'est rattaché à ce compteur, Gladys le range sous votre compteur
principal — en général l'électricité — et votre gaz serait alors valorisé au
tarif de l'électricité. Le contrat dédié évite cela.

Le coût de l'historique déjà importé est recalculé automatiquement dès que le
contrat ou son prix change.

Chaque valeur est enregistrée à la date du jour qu'elle concerne, et non à la
date de son téléchargement : vos courbes restent justes malgré le retard de
publication.

## Quand arrivent les données

GRDF publie un relevé avec **un à deux jours de retard**, généralement dans la
journée qui suit la mesure. Rien n'est temps réel ici : la consommation du lundi
arrive typiquement le mardi ou le mercredi. C'est une limite du réseau Gazpar
lui-même (le compteur n'émet qu'une fois par jour), pas de l'intégration.

L'intégration interroge GRDF selon son propre calendrier — toutes les six heures
par défaut, ce qui est largement suffisant pour une valeur quotidienne. L'action
**Rafraîchir les données maintenant** force une récupération immédiate si vous
ne voulez pas attendre.

## En cas de problème

**« Tester la connexion GRDF » échoue.** Essayez de vous connecter sur
[monespace.grdf.fr](https://monespace.grdf.fr) avec les mêmes identifiants dans
une fenêtre de navigation privée. Si GRDF vous y demande un code ou un captcha,
l'intégration ne passera pas non plus.

**Les capteurs existent mais restent vides.** Vérifiez que le compteur est bien
**ajouté à votre maison**, et pas seulement listé dans l'onglet **Découverte** :
Gladys ne conserve les mesures que des appareils que vous avez ajoutés. Une fois
ajouté, l'historique est importé en quelques secondes, et au pire dans la minute
— ou utilisez **Rafraîchir les données maintenant**. Un long historique met
quelques minutes à s'afficher entièrement : il est injecté en douceur (voir
ci-dessus), du jour le plus ancien au plus récent.

**Mon compteur n'a pas de capteur de coût.** Gladys ne met pas à jour les
capteurs d'un appareil déjà créé : un compteur ajouté avant la version qui a
introduit le suivi du coût garde ses anciens capteurs. Supprimez l'appareil puis
rajoutez-le depuis l'onglet **Découverte** pour obtenir la nouvelle définition —
son historique sera réimporté sur la fenêtre configurée dans **Historique à
importer**.

**« Could not reach GRDF » / « Impossible de joindre GRDF ».** La requête n'est
jamais arrivée : rien n'a été refusé, la connexion elle-même a échoué. Ce n'est
donc pas un problème de mot de passe. Les causes habituelles, dans l'ordre où
les vérifier : GRDF est indisponible (testez monespace.grdf.fr depuis un
navigateur), votre serveur Gladys a perdu son accès à Internet, ou sa
résolution DNS est en panne. Depuis la machine qui héberge Gladys :

```
curl -sS -o /dev/null -w '%{http_code}\n' https://monespace.grdf.fr
```

L'intégration réessaie quelques fois dans la même passe, puis abandonne et
retente au rafraîchissement suivant : une panne de quelques heures se résorbe
toute seule, l'historique manquant est rattrapé au premier passage qui aboutit.

**« No login token in the page GRDF served ».** GRDF a servi autre chose que
son formulaire de connexion. Le message précise ce qui a été reçu — un
captcha, une page « trop de tentatives », une maintenance, ou une page
inattendue. Les trois premiers cas se résolvent d'eux-mêmes en patientant
quelques heures ; le dernier signifie probablement que GRDF a modifié son site
et que l'intégration doit être adaptée. Dans tous les cas, essayez d'abord de
vous connecter sur monespace.grdf.fr depuis un navigateur : vous verrez la même
page que l'intégration.

**« GRDF served its HTML app shell » ou « the session was not accepted ».** GRDF
a répondu par une page web au lieu de données. Son site fait cela quand il
n'accepte pas la session, mais aussi quand il traverse simplement un mauvais
moment — il ne dit jamais lequel des deux. L'intégration se reconnecte et
réessaie seule plusieurs fois ; si cela échoue encore, patientez quelques
minutes puis utilisez **Rafraîchir les données maintenant**. Si cela persiste,
vérifiez que monespace.grdf.fr fonctionne dans votre navigateur : GRDF freine
parfois un compte qui s'est connecté de nombreuses fois d'affilée.

**Aucune donnée nouvelle depuis plusieurs jours.** Vérifiez sur le site GRDF que
les relevés sont bien publiés pour votre compteur : un Gazpar qui a perdu sa
liaison radio n'alimente plus GRDF, et l'intégration ne peut montrer que ce que
GRDF possède.

**Les valeurs semblent fausses ou dupliquées.** L'intégration mémorise le dernier
jour publié pour chaque compteur : elle ne réimporte jamais deux fois le même
jour. Si vous supprimez un appareil puis le recréez, son historique repart de la
fenêtre d'import configurée.

Pour le détail de ce qui se passe, consultez les logs de l'intégration depuis
l'interface Gladys (ou `docker logs` sur l'hôte) ; passez `LOG_LEVEL=debug` pour
la version bavarde.

## Vie privée

Vos identifiants GRDF et vos données de consommation restent entre votre serveur
Gladys et GRDF. Rien n'est envoyé ailleurs, aucun service tiers n'intervient.

**Comment votre mot de passe est stocké.** Gladys le marque comme secret, ce qui
signifie qu'il n'est jamais renvoyé au navigateur une fois enregistré : l'écran
de configuration sait seulement qu'un mot de passe est défini, jamais sa valeur.
En revanche il est stocké **tel quel** dans la base de données de Gladys — un
simple fichier SQLite, sans chiffrement au repos. Toute personne ayant accès à ce
serveur, ou à une sauvegarde, peut le lire, exactement comme pour n'importe quel
autre identifiant saisi dans Gladys.

GRDF n'offre aucune autre porte d'entrée aux particuliers : ni clé d'API, ni
jeton, ni mot de passe applicatif. Se connecter avec le mot de passe du compte
est la seule option — raison de plus pour savoir où il atterrit.
