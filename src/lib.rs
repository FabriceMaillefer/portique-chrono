//! Détecteur de passage pour le portique chrono.
//!
//! Le JavaScript découpe la zone de détection dans l'image de la caméra,
//! la réduit (≈200 px) et appelle `Detector::process` à chaque image.
//! Le détecteur :
//!  1. apprend l'image de fond (piste vide) et en déduit les pixels « qui bougent » ;
//!  2. classe ces pixels selon les couleurs de référence des voitures (HSV) ;
//!  3. suit le centre de chaque voiture et déclenche un passage quand il
//!     franchit la ligne médiane de la zone (temps interpolé entre 2 images) ;
//!  4. ignore tout nouveau passage d'une même voiture pendant `min_lap_ms`.

use wasm_bindgen::prelude::*;

pub const MAX_CARS: usize = 4;

/// Images utilisées pour apprendre le fond avant de détecter.
const LEARN_FRAMES: u32 = 15;
/// Images consécutives sans voiture avant de considérer qu'elle est sortie.
const GONE_FRAMES: u32 = 2;

#[derive(Clone, Copy, Default)]
struct CarRef {
    h: f32,
    s: f32,
    v: f32,
    active: bool,
}

#[derive(Clone, Copy)]
struct Track {
    present: bool,
    absent_frames: u32,
    prev_cx: f32,
    prev_cy: f32,
    first_cx: f32,
    first_cy: f32,
    prev_t: f64,
    prev_valid: bool,
    first_seen_t: f64,
    fired: bool,
    last_event: f64,
    count: u32,
    cx: f32,
    cy: f32,
    /// Boîte englobante (0‥1) : x0, y0, x1, y1
    bbox: [f32; 4],
    /// Pour chaque ligne candidate : côté de départ (-1 / +1, 0 = à cheval)
    start_side: [i8; 2],
    prev_lo: [f32; 2],
    prev_hi: [f32; 2],
}

impl Default for Track {
    fn default() -> Self {
        Track {
            present: false,
            absent_frames: 0,
            prev_cx: 0.0,
            prev_cy: 0.0,
            first_cx: 0.0,
            first_cy: 0.0,
            prev_t: 0.0,
            prev_valid: false,
            first_seen_t: 0.0,
            fired: false,
            last_event: f64::NEG_INFINITY,
            count: 0,
            cx: 0.0,
            cy: 0.0,
            bbox: [0.0; 4],
            start_side: [0; 2],
            prev_lo: [0.0; 2],
            prev_hi: [0.0; 2],
        }
    }
}

#[wasm_bindgen]
pub struct Detector {
    w: usize,
    h: usize,
    bg: Vec<f32>,
    learned: u32,
    mask: Vec<u8>,
    cars: [CarRef; MAX_CARS],
    tracks: [Track; MAX_CARS],
    // Réglages
    diff_thr: f32,
    min_px: u32,
    hue_tol: f32,
    sat_min: f32,
    val_min: f32,
    min_lap_ms: f64,
    /// 0 = automatique (selon le mouvement), 1 = gauche↔droite, 2 = haut↔bas
    axis: u8,
    last_axis: u8,
    /// Ligne d'arrivée tracée (ax, ay, bx, by) en coordonnées de zone 0‥1.
    line: Option<[f32; 4]>,
    /// Vrai : le passage est compté quand l'avant de la voiture touche la ligne ;
    /// faux : quand son centre la franchit.
    front: bool,
    col_hist: Vec<u32>,
    row_hist: Vec<u32>,
}

impl Default for Detector {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl Detector {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Detector {
        Detector {
            w: 0,
            h: 0,
            bg: Vec::new(),
            learned: 0,
            mask: Vec::new(),
            cars: [CarRef::default(); MAX_CARS],
            tracks: [Track::default(); MAX_CARS],
            diff_thr: 60.0,
            min_px: 25,
            hue_tol: 22.0,
            sat_min: 0.30,
            val_min: 0.15,
            min_lap_ms: 1000.0,
            axis: 0,
            last_axis: 0,
            line: None,
            front: true,
            col_hist: Vec::new(),
            row_hist: Vec::new(),
        }
    }

    /// diff_thr : seuil de différence avec le fond (somme |ΔR|+|ΔG|+|ΔB|, 0‥765)
    /// min_px   : nombre de pixels de la couleur pour dire « voiture présente »
    /// hue_tol  : tolérance de teinte en degrés
    /// sat_min / val_min : saturation / luminosité minimales (0‥1)
    /// min_lap_ms : temps minimal entre deux passages d'une même voiture
    /// axis : 0 = automatique (direction du mouvement), 1 = gauche↔droite, 2 = haut↔bas
    #[allow(clippy::too_many_arguments)]
    pub fn set_params(
        &mut self,
        diff_thr: f32,
        min_px: u32,
        hue_tol: f32,
        sat_min: f32,
        val_min: f32,
        min_lap_ms: f64,
        axis: u8,
    ) {
        self.diff_thr = diff_thr;
        self.min_px = min_px.max(1);
        self.hue_tol = hue_tol;
        self.sat_min = sat_min;
        self.val_min = val_min;
        self.min_lap_ms = min_lap_ms;
        if axis != self.axis {
            self.axis = axis.min(2);
            self.restart_passes();
        }
    }

    /// Définit la couleur de référence (HSV : h en degrés, s et v entre 0 et 1).
    pub fn set_car(&mut self, i: usize, h: f32, s: f32, v: f32) {
        if i < MAX_CARS {
            self.cars[i] = CarRef { h, s, v, active: true };
            self.tracks[i] = Track::default();
        }
    }

    pub fn clear_car(&mut self, i: usize) {
        if i < MAX_CARS {
            self.cars[i].active = false;
            self.tracks[i] = Track::default();
        }
    }

    /// Réapprend le fond (piste vide) sur les prochaines images.
    pub fn reset_background(&mut self) {
        self.learned = 0;
        self.reset_tracks();
    }

    /// Oublie l'état de passage (à appeler quand la course est remise à zéro).
    pub fn reset_tracks(&mut self) {
        self.tracks = [Track::default(); MAX_CARS];
    }

    /// Recommence le suivi en cours sans oublier l'heure du dernier passage
    /// (changer la ligne pendant un passage ne doit pas compter un tour de plus).
    fn restart_passes(&mut self) {
        for t in self.tracks.iter_mut() {
            *t = Track { last_event: t.last_event, ..Track::default() };
        }
    }

    /// Ligne d'arrivée quelconque, de (ax, ay) à (bx, by), en coordonnées de zone (0‥1).
    /// Remplace l'axe : un passage = le centre de la voiture change de côté de la ligne.
    pub fn set_line(&mut self, ax: f32, ay: f32, bx: f32, by: f32) {
        if (bx - ax).abs() + (by - ay).abs() > 1e-4 {
            let l = Some([ax, ay, bx, by]);
            if l != self.line {
                self.line = l;
                self.restart_passes();
            }
        }
    }

    /// Vrai = détection par l'avant de la voiture, faux = par son centre.
    pub fn set_front(&mut self, front: bool) {
        if front != self.front {
            self.front = front;
            self.restart_passes();
        }
    }

    /// Revient à la ligne médiane automatique.
    pub fn clear_line(&mut self) {
        if self.line.is_some() {
            self.line = None;
            self.restart_passes();
        }
    }

    /// Sens de passage utilisé lors du dernier passage : 0 = aucun, 1 = gauche↔droite, 2 = haut↔bas.
    pub fn last_axis(&self) -> u8 {
        self.last_axis
    }

    pub fn is_learning(&self) -> bool {
        self.learned < LEARN_FRAMES
    }

    /// Traite une image RGBA de `w`×`h` prise au temps `t_ms`.
    /// Retourne les passages détectés : [voiture, temps_ms, voiture, temps_ms, …].
    pub fn process(&mut self, rgba: &[u8], w: usize, h: usize, t_ms: f64) -> Vec<f64> {
        let n = w * h;
        if rgba.len() < n * 4 || n == 0 {
            return Vec::new();
        }
        if w != self.w || h != self.h {
            self.w = w;
            self.h = h;
            self.bg = vec![0.0; n * 3];
            self.mask = vec![0; n];
            self.col_hist = vec![0; MAX_CARS * w];
            self.row_hist = vec![0; MAX_CARS * h];
            self.learned = 0;
            self.reset_tracks();
        }

        // 1. Apprentissage du fond
        if self.learned < LEARN_FRAMES {
            let k = 1.0 / (self.learned as f32 + 1.0);
            for p in 0..n {
                for c in 0..3 {
                    let b = &mut self.bg[p * 3 + c];
                    *b += (rgba[p * 4 + c] as f32 - *b) * k;
                }
            }
            self.learned += 1;
            self.mask.iter_mut().for_each(|m| *m = 0);
            return Vec::new();
        }

        // 2. Pixels en mouvement + classement par couleur
        let mut count = [0u32; MAX_CARS];
        let mut sx = [0f32; MAX_CARS];
        let mut sy = [0f32; MAX_CARS];
        self.col_hist.iter_mut().for_each(|v| *v = 0);
        self.row_hist.iter_mut().for_each(|v| *v = 0);
        for y in 0..h {
            for x in 0..w {
                let p = y * w + x;
                let r = rgba[p * 4] as f32;
                let g = rgba[p * 4 + 1] as f32;
                let b = rgba[p * 4 + 2] as f32;
                let bg = &mut self.bg[p * 3..p * 3 + 3];
                let diff = (r - bg[0]).abs() + (g - bg[1]).abs() + (b - bg[2]).abs();
                let fg = diff > self.diff_thr;
                if !fg {
                    // Le fond suit lentement les changements de lumière.
                    for c in 0..3 {
                        bg[c] += ([r, g, b][c] - bg[c]) * 0.05;
                    }
                    self.mask[p] = 0;
                    continue;
                }
                let (hh, ss, vv) = rgb_to_hsv(r, g, b);
                let mut best: Option<(usize, f32)> = None;
                for (i, car) in self.cars.iter().enumerate() {
                    if !car.active {
                        continue;
                    }
                    if let Some(score) = self.match_score(car, hh, ss, vv) {
                        if best.map_or(true, |(_, s)| score < s) {
                            best = Some((i, score));
                        }
                    }
                }
                match best {
                    Some((i, _)) => {
                        count[i] += 1;
                        sx[i] += x as f32;
                        sy[i] += y as f32;
                        self.col_hist[i * w + x] += 1;
                        self.row_hist[i * h + y] += 1;
                        self.mask[p] = i as u8 + 1;
                    }
                    None => {
                        // Objet inconnu immobile : absorbé dans le fond en ~15 s.
                        // Sous une voiture reconnue, le fond n'est pas modifié (voiture
                        // arrêtée sur la grille de départ).
                        let bg = &mut self.bg[p * 3..p * 3 + 3];
                        for c in 0..3 {
                            bg[c] += ([r, g, b][c] - bg[c]) * 0.002;
                        }
                        self.mask[p] = 255;
                    }
                }
            }
        }

        // 3. Suivi et franchissement de la ligne
        // Lignes candidates : la ligne tracée, ou les deux médianes (pour un passage
        // gauche↔droite puis haut↔bas). side() > 0 d'un côté, < 0 de l'autre.
        let lines: [[f32; 4]; 2] = match self.line {
            Some(l) => [l, l],
            None => [[0.5, 0.0, 0.5, 1.0], [0.0, 0.5, 1.0, 0.5]],
        };
        let side = |l: &[f32; 4], x: f32, y: f32| (l[2] - l[0]) * (y - l[1]) - (l[3] - l[1]) * (x - l[0]);
        let mut events = Vec::new();
        for i in 0..MAX_CARS {
            let bbox = trimmed_bbox(&self.col_hist[i * w..(i + 1) * w], &self.row_hist[i * h..(i + 1) * h], count[i]);
            let tr = &mut self.tracks[i];
            tr.count = count[i];
            if count[i] > 0 {
                tr.cx = sx[i] / count[i] as f32 / w as f32;
                tr.cy = sy[i] / count[i] as f32 / h as f32;
                tr.bbox = bbox;
            }
            if !self.cars[i].active {
                continue;
            }
            let present = count[i] >= self.min_px;
            let mut fire_at: Option<f64> = None;
            if present {
                if !tr.present {
                    tr.present = true;
                    tr.first_seen_t = t_ms;
                    tr.fired = false;
                    tr.prev_valid = false;
                    tr.first_cx = tr.cx;
                    tr.first_cy = tr.cy;
                }
                tr.absent_frames = 0;
                // Axe de passage : imposé, ou celui où la voiture s'est le plus déplacée.
                let horizontal = match self.axis {
                    1 => true,
                    2 => false,
                    _ => (tr.cx - tr.first_cx).abs() >= (tr.cy - tr.first_cy).abs(),
                };
                // Étendue de la voiture de part et d'autre de chaque ligne (lo ≤ hi).
                let mut lo = [0f32; 2];
                let mut hi = [0f32; 2];
                for k in 0..2 {
                    if self.front {
                        let [x0, y0, x1, y1] = tr.bbox;
                        let c = [side(&lines[k], x0, y0), side(&lines[k], x1, y0), side(&lines[k], x0, y1), side(&lines[k], x1, y1)];
                        lo[k] = c.iter().copied().fold(f32::INFINITY, f32::min);
                        hi[k] = c.iter().copied().fold(f32::NEG_INFINITY, f32::max);
                    } else {
                        let c = side(&lines[k], tr.cx, tr.cy);
                        lo[k] = c;
                        hi[k] = c;
                    }
                    if !tr.prev_valid {
                        tr.start_side[k] = if hi[k] < 0.0 { -1 } else if lo[k] > 0.0 { 1 } else { 0 };
                    }
                }
                let k = if self.line.is_some() || horizontal { 0 } else { 1 };
                let axis_known = tr.prev_valid || self.line.is_some() || self.axis != 0;
                if !tr.fired {
                    let interp = |a: f32, b: f32| {
                        let (a, b) = (a.abs() as f64, b.abs() as f64);
                        if a + b > 0.0 {
                            tr.prev_t + (t_ms - tr.prev_t) * a / (a + b)
                        } else {
                            t_ms
                        }
                    };
                    fire_at = match tr.start_side[k] {
                        // Arrive du côté négatif : passage quand la partie la plus avancée atteint 0.
                        -1 if tr.prev_valid && hi[k] >= 0.0 => Some(interp(tr.prev_hi[k], hi[k])),
                        1 if tr.prev_valid && lo[k] <= 0.0 => Some(interp(tr.prev_lo[k], lo[k])),
                        // Déjà à cheval sur la ligne en entrant dans la zone.
                        0 if axis_known => Some(tr.first_seen_t),
                        _ => None,
                    };
                    if fire_at.is_some() && self.line.is_none() {
                        self.last_axis = if horizontal { 1 } else { 2 };
                    }
                }
                tr.prev_lo = lo;
                tr.prev_hi = hi;
                tr.prev_cx = tr.cx;
                tr.prev_cy = tr.cy;
                tr.prev_t = t_ms;
                tr.prev_valid = true;
            } else if tr.present {
                tr.absent_frames += 1;
                if tr.absent_frames >= GONE_FRAMES {
                    // Voiture trop rapide : vue d'un seul côté de la ligne.
                    if !tr.fired {
                        fire_at = Some(tr.first_seen_t);
                    }
                    tr.present = false;
                    tr.prev_valid = false;
                }
            }
            if let Some(te) = fire_at {
                tr.fired = true;
                if te - tr.last_event >= self.min_lap_ms {
                    tr.last_event = te;
                    events.push(i as f64);
                    events.push(te);
                }
            }
        }
        events
    }

    /// Masque de la dernière image : 0 = fond, 1‥4 = voiture, 255 = mouvement non reconnu.
    pub fn mask(&self) -> Vec<u8> {
        self.mask.clone()
    }

    /// Pour chaque voiture (7 valeurs) : [pixels, centre_x, centre_y, x0, y0, x1, y1], en 0‥1.
    pub fn stats(&self) -> Vec<f32> {
        let mut v = Vec::with_capacity(MAX_CARS * 7);
        for t in &self.tracks {
            v.push(t.count as f32);
            v.push(t.cx);
            v.push(t.cy);
            v.extend_from_slice(&t.bbox);
        }
        v
    }
}

impl Detector {
    fn match_score(&self, car: &CarRef, h: f32, s: f32, v: f32) -> Option<f32> {
        if car.s < 0.25 {
            // Voiture blanche / grise / noire : on compare la luminosité.
            let dv = (v - car.v).abs();
            if s < 0.3 && dv < 0.2 {
                Some(100.0 + dv * 100.0)
            } else {
                None
            }
        } else {
            if s < self.sat_min.max(car.s * 0.5) || v < self.val_min {
                return None;
            }
            let d = hue_dist(h, car.h);
            if d <= self.hue_tol {
                Some(d)
            } else {
                None
            }
        }
    }
}

/// Boîte englobante (0‥1) qui ignore les 2 % de pixels les plus excentrés
/// de chaque côté, pour ne pas être étirée par quelques pixels parasites.
fn trimmed_bbox(cols: &[u32], rows: &[u32], n: u32) -> [f32; 4] {
    if n == 0 {
        return [0.0; 4];
    }
    let thr = (n / 50).max(1);
    let edge = |h: &[u32], rev: bool| -> usize {
        let mut acc = 0;
        let len = h.len();
        for j in 0..len {
            let idx = if rev { len - 1 - j } else { j };
            acc += h[idx];
            if acc >= thr {
                return idx;
            }
        }
        0
    };
    let (w, h) = (cols.len() as f32, rows.len() as f32);
    [
        edge(cols, false) as f32 / w,
        edge(rows, false) as f32 / h,
        (edge(cols, true) + 1) as f32 / w,
        (edge(rows, true) + 1) as f32 / h,
    ]
}

/// Moyenne HSV d'un carré de (2r+1)² pixels centré sur (x, y).
#[wasm_bindgen]
pub fn sample_hsv(rgba: &[u8], w: usize, h: usize, x: usize, y: usize, r: usize) -> Vec<f32> {
    let (mut sr, mut sg, mut sb, mut n) = (0f32, 0f32, 0f32, 0f32);
    let y0 = y.saturating_sub(r);
    let y1 = (y + r).min(h.saturating_sub(1));
    let x0 = x.saturating_sub(r);
    let x1 = (x + r).min(w.saturating_sub(1));
    for yy in y0..=y1 {
        for xx in x0..=x1 {
            let p = (yy * w + xx) * 4;
            if p + 2 < rgba.len() {
                sr += rgba[p] as f32;
                sg += rgba[p + 1] as f32;
                sb += rgba[p + 2] as f32;
                n += 1.0;
            }
        }
    }
    if n == 0.0 {
        return vec![0.0, 0.0, 0.0];
    }
    let (hh, ss, vv) = rgb_to_hsv(sr / n, sg / n, sb / n);
    vec![hh, ss, vv]
}

/// r, g, b entre 0 et 255 → (teinte 0‥360, saturation 0‥1, valeur 0‥1)
pub fn rgb_to_hsv(r: f32, g: f32, b: f32) -> (f32, f32, f32) {
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let d = max - min;
    let v = max / 255.0;
    let s = if max > 0.0 { d / max } else { 0.0 };
    let h = if d == 0.0 {
        0.0
    } else if max == r {
        60.0 * (((g - b) / d) % 6.0)
    } else if max == g {
        60.0 * ((b - r) / d + 2.0)
    } else {
        60.0 * ((r - g) / d + 4.0)
    };
    (if h < 0.0 { h + 360.0 } else { h }, s, v)
}

fn hue_dist(a: f32, b: f32) -> f32 {
    let d = (a - b).abs() % 360.0;
    if d > 180.0 {
        360.0 - d
    } else {
        d
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: usize = 160;
    const H: usize = 90;

    /// Fond gris bruité + rectangles colorés (x, y, couleur).
    fn frame(cars: &[(f32, f32, [u8; 3])], seed: u32) -> Vec<u8> {
        let mut img = vec![0u8; W * H * 4];
        let mut s = seed.wrapping_mul(2654435761).wrapping_add(1);
        for p in 0..W * H {
            s ^= s << 13;
            s ^= s >> 17;
            s ^= s << 5;
            let n = (s % 9) as u8;
            img[p * 4] = 96 + n;
            img[p * 4 + 1] = 100 + n;
            img[p * 4 + 2] = 92 + n;
            img[p * 4 + 3] = 255;
        }
        for &(cx, cy, col) in cars {
            // voiture ≈ 24×12 px
            for y in 0..H {
                for x in 0..W {
                    if (x as f32 - cx).abs() < 12.0 && (y as f32 - cy).abs() < 6.0 {
                        let p = (y * W + x) * 4;
                        img[p..p + 3].copy_from_slice(&col);
                    }
                }
            }
        }
        img
    }

    const RED: [u8; 3] = [210, 30, 35];
    const BLUE: [u8; 3] = [30, 60, 220];

    fn setup() -> Detector {
        let mut d = Detector::new();
        d.set_params(60.0, 25, 22.0, 0.3, 0.15, 1000.0, 0);
        let (h, s, v) = rgb_to_hsv(RED[0] as f32, RED[1] as f32, RED[2] as f32);
        d.set_car(0, h, s, v);
        let (h, s, v) = rgb_to_hsv(BLUE[0] as f32, BLUE[1] as f32, BLUE[2] as f32);
        d.set_car(1, h, s, v);
        let mut t = 0.0;
        for i in 0..LEARN_FRAMES {
            d.process(&frame(&[], i), W, H, t);
            t += 33.0;
        }
        d
    }

    /// Fait rouler une voiture de gauche à droite à `px_per_frame`, à partir de t0.
    fn drive(d: &mut Detector, t0: f64, dt: f64, px_per_frame: f32, col: [u8; 3]) -> Vec<f64> {
        let mut ev = Vec::new();
        let mut x = -20.0;
        let mut t = t0;
        let mut k = 100;
        while x < W as f32 + 40.0 {
            ev.extend(d.process(&frame(&[(x, 45.0, col)], k), W, H, t));
            x += px_per_frame;
            t += dt;
            k += 1;
        }
        // quelques images vides pour la sortie
        for _ in 0..4 {
            ev.extend(d.process(&frame(&[], k), W, H, t));
            t += dt;
            k += 1;
        }
        ev
    }

    #[test]
    fn hsv_basics() {
        let (h, s, v) = rgb_to_hsv(255.0, 0.0, 0.0);
        assert!(h.abs() < 0.01 && (s - 1.0).abs() < 0.01 && (v - 1.0).abs() < 0.01);
        let (h, _, _) = rgb_to_hsv(0.0, 0.0, 255.0);
        assert!((h - 240.0).abs() < 0.01);
        assert!((hue_dist(350.0, 10.0) - 20.0).abs() < 0.01);
    }

    #[test]
    fn one_pass_one_event_with_interpolated_time() {
        let mut d = setup();
        // 10 px/image à 33 ms : le centre (x=80) est atteint quand x part de -20 → 10 images = 330 ms
        d.set_front(false);
        let ev = drive(&mut d, 10_000.0, 33.0, 10.0, RED);
        assert_eq!(ev.len(), 2, "{ev:?}");
        assert_eq!(ev[0], 0.0);
        // centroïde ≈ centre du rectangle (rogné au bord) ; on tolère ±1 image
        assert!((ev[1] - 10_330.0).abs() < 40.0, "t = {}", ev[1]);
    }

    #[test]
    fn front_of_car_triggers_earlier() {
        // Voiture de 24 px : l'avant (x + 12) atteint 80 quand x = 68,
        // soit 8,8 images après le départ (x = -20) → ≈ 290 ms.
        let mut d = setup();
        let ev = drive(&mut d, 0.0, 33.0, 10.0, RED);
        assert_eq!(ev.len(), 2, "{ev:?}");
        assert!((ev[1] - 290.0).abs() < 20.0, "t = {}", ev[1]);
        // Dans l'autre sens : l'avant est à gauche (x - 12) → atteint 80 quand x = 92.
        let mut d = setup();
        let mut ev = Vec::new();
        let (mut x, mut t, mut k) = (180.0f32, 0.0f64, 900u32);
        while x > -40.0 {
            ev.extend(d.process(&frame(&[(x, 45.0, RED)], k), W, H, t));
            x -= 10.0;
            t += 33.0;
            k += 1;
        }
        assert_eq!(ev.len(), 2, "{ev:?}");
        // de 180 à 92 = 8,8 images
        assert!((ev[1] - 290.0).abs() < 20.0, "t = {}", ev[1]);
    }

    #[test]
    fn fast_car_seen_once_still_counts() {
        let mut d = setup();
        // 70 px/image : la voiture n'est visible que 1 à 2 fois
        let ev = drive(&mut d, 5_000.0, 33.0, 70.0, BLUE);
        assert_eq!(ev.len(), 2, "{ev:?}");
        assert_eq!(ev[0], 1.0);
    }

    #[test]
    fn two_colors_are_separated() {
        let mut d = setup();
        let mut ev = drive(&mut d, 0.0, 16.7, 8.0, RED);
        ev.extend(drive(&mut d, 2_000.0, 16.7, 8.0, BLUE));
        ev.extend(drive(&mut d, 4_000.0, 16.7, 8.0, RED));
        let cars: Vec<f64> = ev.iter().step_by(2).copied().collect();
        assert_eq!(cars, vec![0.0, 1.0, 0.0]);
    }

    #[test]
    fn min_lap_time_debounces() {
        let mut d = setup();
        let mut ev = drive(&mut d, 0.0, 16.7, 8.0, RED);
        // repasse 0,5 s plus tard (< 1 s) → ignorée
        ev.extend(drive(&mut d, 500.0, 16.7, 8.0, RED));
        assert_eq!(ev.len(), 2, "{ev:?}");
    }

    #[test]
    fn vertical_motion_detected_automatically() {
        let mut d = setup();
        let mut ev = Vec::new();
        let (mut y, mut t, mut k) = (-10.0f32, 0.0f64, 500u32);
        while y < H as f32 + 20.0 {
            ev.extend(d.process(&frame(&[(80.0, y, BLUE)], k), W, H, t));
            y += 5.0;
            t += 20.0;
            k += 1;
        }
        assert_eq!(ev.len(), 2, "{ev:?}");
        assert_eq!(d.last_axis(), 2);
        // avant (y + 6) atteint 45 quand y = 39 : 9,8 images = 196 ms
        assert!((ev[1] - 196.0).abs() < 25.0, "t = {}", ev[1]);
    }

    #[test]
    fn diagonal_line() {
        let mut d = setup();
        // ligne diagonale de (0,1) à (1,0) : x + y = 1 en coordonnées de zone
        d.set_front(false);
        d.set_line(0.0, 1.0, 1.0, 0.0);
        let mut ev = Vec::new();
        let (mut x, mut t, mut k) = (-20.0f32, 0.0f64, 700u32);
        while x < W as f32 + 20.0 {
            // voiture à y = 45 px (0,5) : franchit la ligne en x = 0,5 → 80 px
            ev.extend(d.process(&frame(&[(x, 45.0, RED)], k), W, H, t));
            x += 10.0;
            t += 33.0;
            k += 1;
        }
        assert_eq!(ev.len(), 2, "{ev:?}");
        assert!((ev[1] - 330.0).abs() < 40.0, "t = {}", ev[1]);

        // ligne horizontale (y = 0,5) : une voiture qui roule de gauche à droite ne la franchit pas,
        // un seul événement « sortie sans franchissement » au maximum
        let mut d = setup();
        d.set_line(0.0, 0.3, 1.0, 0.3);
        let ev = drive(&mut d, 0.0, 16.7, 8.0, RED);
        assert!(ev.len() <= 2);
    }

    #[test]
    fn parked_car_stays_detected() {
        let mut d = setup();
        // voiture arrêtée 3 minutes à 30 i/s
        for k in 0..5400u32 {
            d.process(&frame(&[(40.0, 45.0, RED)], k), W, H, k as f64 * 33.0);
        }
        assert!(d.stats()[0] > 200.0, "voiture perdue : {}", d.stats()[0]);
    }

    #[test]
    fn unknown_colour_is_ignored() {
        let mut d = setup();
        let ev = drive(&mut d, 0.0, 16.7, 8.0, [40, 200, 40]);
        assert!(ev.is_empty());
    }
}
