# Portique Chrono

Chronométrage de voitures miniatures avec un smartphone Android posé sur un portique.
La webapp filme la piste, reconnaît chaque voiture à sa couleur et compte les tours.

**Page :** https://fabricemaillefer.github.io/portique-chrono/

## Utilisation

1. Pose le téléphone sur le portique, caméra arrière vers la piste, branché sur secteur.
2. Ouvre la page dans Chrome et appuie sur **Démarrer la caméra** (piste vide le temps d'apprendre le fond).
3. Onglet **🎥 Caméra** : choisis la couleur de chaque voiture (🎯 puis touche la voiture, ❄ Figer aide),
   et si besoin la **Zone** analysée et la **Ligne** d'arrivée (tracée au doigt).
4. Onglet **🏁 Course** :
   - **Libre** : chaque passage compte un tour, sans départ.
   - **Course** : choisis le nombre de tours, **▶ Départ** → 5 feux rouges puis extinction (attente aléatoire).
     Une voiture qui bouge pendant les feux = **faux départ** (course arrêtée, à relancer).
     La première voiture à faire tous ses tours gagne ; classement et écarts à la fin.
5. **🗂 Historique** : chaque passage est enregistré en 3 images (avant / passage / après) sur le téléphone.
   Glisser = passage suivant, toucher = image suivante.

## Fonctionnement

- `src/lib.rs` : détecteur en Rust compilé en WebAssembly (fond appris, pixels en
  mouvement classés par teinte HSV, franchissement de la ligne médiane avec temps
  interpolé entre deux images, anti-rebond).
- `web/` : page, caméra (`getUserMedia` + `requestVideoFrameCallback`), affichage.
- `.github/workflows/deploy.yml` : tests, compilation `wasm-pack`, publication sur `gh-pages`.

## Développement

```sh
cargo test
wasm-pack build --release --target web --out-dir web/pkg
python3 -m http.server -d web 8000   # http://localhost:8000 (la caméra marche sur localhost)
```
