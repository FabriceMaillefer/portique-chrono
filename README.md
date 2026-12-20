# Portique Chrono

Chronométrage de voitures miniatures avec un smartphone Android posé sur un portique.
La webapp filme la piste, reconnaît chaque voiture à sa couleur et compte les tours.

**Page :** https://fabricemaillefer.github.io/portique-chrono/

## Utilisation

1. Pose le téléphone sur le portique, caméra arrière vers la piste, branché sur secteur.
2. Ouvre la page dans Chrome et appuie sur **Démarrer la caméra**.
3. Laisse la piste vide 1 s : le fond est appris (bouton **⟳ Fond** pour recommencer).
4. **▭ Zone** : trace au doigt la zone de passage (ligne d'arrivée = pointillés jaunes).
5. Pour chaque voiture, **🎯 Couleur** puis touche la voiture sur l'image (**❄ Figer** aide).
6. Le premier passage lance le chrono, chaque passage suivant compte un tour.

Réglages ⚙ : choix de l'objectif, lampe, blocage exposition / balance des blancs,
temps de tour minimum, sensibilité, affichage du masque de détection.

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
