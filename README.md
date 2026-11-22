<p align="center">
  <img src="src/assets/logo-full.png" alt="HexRegius" width="420">
</p>

<p align="center">
  Éditeur hexadécimal et outil de comparaison pour fichiers ECU.<br>
  Ouvrez un dump, repérez les cartographies, comparez avec l'original et modifiez directement.
</p>

---

## Présentation

HexRegius est une application de bureau pensée pour le travail sur les calculateurs moteur. Elle réunit dans une seule fenêtre ce qu'on fait d'habitude avec plusieurs outils : lecture hexadécimale, recherche de cartographies, comparaison ORI / MOD et visualisation des données en 2D et en 3D.

L'analyse tourne en Rust : un dump de plusieurs mégaoctets s'ouvre en quelques instants.

## Fonctionnalités

**Analyse d'un fichier**
- Détection des cartographies avec en-tête (format Bosch Kennfeld, 16 bits LoHi ou HiLo)
- Recherche des cartographies sans en-tête, classées en *detected* ou *potential* selon la régularité de la surface
- Identification du calculateur : type d'ECU, références matériel et logiciel (Bosch EDC17 / MED17 / MD1 / MG1, VAG, PSA, Renault), avec l'offset de chaque information pour la vérifier dans l'éditeur

**Comparaison de deux fichiers**
- Liste des zones modifiées, avec le nombre d'octets différents et le taux de similarité
- Navigation d'une différence à l'autre
- Cartographies modifiées affichées en F1, F2, superposition F1 + F2, écart absolu ou écart en %
- Alerte si les deux fichiers ne viennent pas du même calculateur
- Export d'un rapport de comparaison au format texte

**Édition**
- Éditeur hexadécimal et ASCII, adapté aux gros fichiers
- Rechercher, remplacer, remplir une zone
- Annuler / rétablir sans limite pendant la session
- Signets enregistrés par fichier
- Inspecteur de valeurs au curseur (8, 16 et 32 bits, LoHi et HiLo, binaire, ASCII)
- Ré-analyse du fichier après modification

**Visualisation**
- Vue 2D de tout le fichier, avec minimap pour s'y déplacer
- Vue 3D des cartographies : échelle verticale, maillage, valeurs affichées sur chaque point
- Plusieurs dispositions : onglets, côte à côte, 2D en bas, vue complète

> HexRegius ne recalcule pas les checksums. Les fichiers modifiés doivent passer par votre outil de flash, qui s'en charge avant l'écriture.

## Installation

Téléchargez l'installateur Windows de la dernière version dans l'onglet [Releases](../../releases), puis lancez-le.

## Prise en main

1. **File 1** : ouvrez le fichier à analyser, ou le fichier d'origine si vous comparez.
2. **File 2** (facultatif) : ouvrez le fichier modifié, puis cliquez sur **Compare Files**.
3. Choisissez une cartographie ou une différence dans le volet de gauche : l'éditeur hex, la vue 2D et la vue 3D se placent dessus.

Vous pouvez aussi glisser-déposer un ou deux fichiers dans la fenêtre. Un guide rapide s'affiche à la première ouverture ; il reste accessible depuis le bouton d'aide.

### Raccourcis clavier

| Raccourci | Action |
|---|---|
| `Ctrl + F` | Rechercher, remplacer, remplir |
| `Ctrl + G` | Aller à un offset |
| `Ctrl + Z` | Annuler |
| `Ctrl + Y` | Rétablir |
| `Ctrl + S` | Enregistrer le fichier modifié |

## Compiler depuis les sources

Prérequis : [Node.js](https://nodejs.org/) (LTS), [Rust](https://www.rust-lang.org/tools/install) et les [dépendances de Tauri](https://tauri.app/start/prerequisites/) pour votre système.

```bash
npm install
npm run tauri dev     # lancer en développement
npm run installer     # générer l'installateur
```

L'installateur est créé dans `src-tauri/target/release/bundle/`.

## Technologies

[Tauri 2](https://tauri.app/) · Rust · JavaScript · [Three.js](https://threejs.org/) · [Vite](https://vite.dev/)
