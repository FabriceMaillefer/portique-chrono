export class Detector {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        DetectorFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_detector_free(ptr, 0);
    }
    /**
     * @param {number} i
     */
    clear_car(i) {
        wasm.detector_clear_car(this.__wbg_ptr, i);
    }
    /**
     * Revient à la ligne médiane automatique.
     */
    clear_line() {
        wasm.detector_clear_line(this.__wbg_ptr);
    }
    /**
     * @returns {boolean}
     */
    is_learning() {
        const ret = wasm.detector_is_learning(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * Sens de passage utilisé lors du dernier passage : 0 = aucun, 1 = gauche↔droite, 2 = haut↔bas.
     * @returns {number}
     */
    last_axis() {
        const ret = wasm.detector_last_axis(this.__wbg_ptr);
        return ret;
    }
    /**
     * Masque de la dernière image : 0 = fond, 1‥4 = voiture, 255 = mouvement non reconnu.
     * @returns {Uint8Array}
     */
    mask() {
        const ret = wasm.detector_mask(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    constructor() {
        const ret = wasm.detector_new();
        this.__wbg_ptr = ret;
        DetectorFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Traite une image RGBA de `w`×`h` prise au temps `t_ms`.
     * Retourne les passages détectés : [voiture, temps_ms, voiture, temps_ms, …].
     * @param {Uint8Array | number[]} rgba
     * @param {number} w
     * @param {number} h
     * @param {number} t_ms
     * @returns {Float64Array}
     */
    process(rgba, w, h, t_ms) {
        const val2 = +w;
        const val3 = +h;
        const val4 = +t_ms;
        const ptr0 = passArray8ToWasm0(rgba, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.detector_process(this.__wbg_ptr, ptr0, len0, val2, val3, val4);
        var v5 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
        return v5;
    }
    /**
     * Réapprend le fond (piste vide) sur les prochaines images.
     */
    reset_background() {
        wasm.detector_reset_background(this.__wbg_ptr);
    }
    /**
     * Oublie l'état de passage (à appeler quand la course est remise à zéro).
     */
    reset_tracks() {
        wasm.detector_reset_tracks(this.__wbg_ptr);
    }
    /**
     * Définit la couleur de référence (HSV : h en degrés, s et v entre 0 et 1).
     * @param {number} i
     * @param {number} h
     * @param {number} s
     * @param {number} v
     */
    set_car(i, h, s, v) {
        wasm.detector_set_car(this.__wbg_ptr, i, h, s, v);
    }
    /**
     * Vrai = détection par l'avant de la voiture, faux = par son centre.
     * @param {boolean} front
     */
    set_front(front) {
        wasm.detector_set_front(this.__wbg_ptr, front);
    }
    /**
     * Ligne d'arrivée quelconque, de (ax, ay) à (bx, by), en coordonnées de zone (0‥1).
     * Remplace l'axe : un passage = le centre de la voiture change de côté de la ligne.
     * @param {number} ax
     * @param {number} ay
     * @param {number} bx
     * @param {number} by
     */
    set_line(ax, ay, bx, by) {
        wasm.detector_set_line(this.__wbg_ptr, ax, ay, bx, by);
    }
    /**
     * diff_thr : seuil de différence avec le fond (somme |ΔR|+|ΔG|+|ΔB|, 0‥765)
     * min_px   : nombre de pixels de la couleur pour dire « voiture présente »
     * hue_tol  : tolérance de teinte en degrés
     * sat_min / val_min : saturation / luminosité minimales (0‥1)
     * min_lap_ms : temps minimal entre deux passages d'une même voiture
     * axis : 0 = automatique (direction du mouvement), 1 = gauche↔droite, 2 = haut↔bas
     * @param {number} diff_thr
     * @param {number} min_px
     * @param {number} hue_tol
     * @param {number} sat_min
     * @param {number} val_min
     * @param {number} min_lap_ms
     * @param {number} axis
     */
    set_params(diff_thr, min_px, hue_tol, sat_min, val_min, min_lap_ms, axis) {
        wasm.detector_set_params(this.__wbg_ptr, diff_thr, min_px, hue_tol, sat_min, val_min, min_lap_ms, axis);
    }
    /**
     * Pour chaque voiture (7 valeurs) : [pixels, centre_x, centre_y, x0, y0, x1, y1], en 0‥1.
     * @returns {Float32Array}
     */
    stats() {
        const ret = wasm.detector_stats(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
}
if (Symbol.dispose) Detector.prototype[Symbol.dispose] = Detector.prototype.free;

/**
 * Moyenne HSV d'un carré de (2r+1)² pixels centré sur (x, y).
 * @param {Uint8Array | number[]} rgba
 * @param {number} w
 * @param {number} h
 * @param {number} x
 * @param {number} y
 * @param {number} r
 * @returns {Float32Array}
 */
export function sample_hsv(rgba, w, h, x, y, r) {
    const val2 = +w;
    const val3 = +h;
    const val4 = +x;
    const val5 = +y;
    const val6 = +r;
    const ptr0 = passArray8ToWasm0(rgba, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.sample_hsv(ptr0, len0, val2, val3, val4, val5, val6);
    var v7 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v7;
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg___wbindgen_throw_4c88d8bf264fd984: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            table.set(0, undefined);
            table.set(1024, undefined);
            table.set(1025, null);
            table.set(1026, true);
            table.set(1027, false);
        },
    };
    return {
        __proto__: null,
        "./portique_chrono_bg.js": import0,
    };
}

const DetectorFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_detector_free(ptr, 1));

function getArrayF32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayF64FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat64ArrayMemory0().subarray(ptr / 8, ptr / 8 + len);
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedFloat32ArrayMemory0 = null;
function getFloat32ArrayMemory0() {
    if (cachedFloat32ArrayMemory0 === null || cachedFloat32ArrayMemory0.byteLength === 0) {
        cachedFloat32ArrayMemory0 = new Float32Array(wasm.memory.buffer);
    }
    return cachedFloat32ArrayMemory0;
}

let cachedFloat64ArrayMemory0 = null;
function getFloat64ArrayMemory0() {
    if (cachedFloat64ArrayMemory0 === null || cachedFloat64ArrayMemory0.byteLength === 0) {
        cachedFloat64ArrayMemory0 = new Float64Array(wasm.memory.buffer);
    }
    return cachedFloat64ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return decodeText(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(bytes) {
    numBytesDecoded += bytes.length;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
        cachedTextDecoder.decode();
        numBytesDecoded = bytes.length;
    }
    return cachedTextDecoder.decode(bytes);
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedFloat32ArrayMemory0 = null;
    cachedFloat64ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (!module.ok) {
            throw new Error(`failed to fetch Wasm: ${module.status} ${module.statusText} fetching '${module.url}'`);
        }

        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

let __wbg_init_promise;
async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;
    if (__wbg_init_promise === undefined) {
        __wbg_init_promise = __wbg_init_once(module_or_path);
        __wbg_init_promise.catch(() => { __wbg_init_promise = undefined; });
    }
    return __wbg_init_promise;
}

async function __wbg_init_once(module_or_path) {

    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('portique_chrono_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
