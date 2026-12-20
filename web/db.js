// Stockage local (IndexedDB) des courses et des images clés.
//  races : { id, date, mode, target, cars:[{name,color}], results:[…], falseStarts:[…], shots }
//  shots : { id, raceId, car, lap, lapTime, t, frames:[Blob, …], hit }

const DB_NAME = 'portique-chrono';
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('races', { keyPath: 'id' });
      const shots = db.createObjectStore('shots', { keyPath: 'id', autoIncrement: true });
      shots.createIndex('raceId', 'raceId');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

const done = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

async function store(name, mode = 'readonly') {
  return (await open()).transaction(name, mode).objectStore(name);
}

export async function putRace(race) { return done((await store('races', 'readwrite')).put(race)); }
export async function getRace(id) { return done((await store('races')).get(id)); }
export async function listRaces() {
  const all = await done((await store('races')).getAll());
  return all.sort((a, b) => b.id - a.id);
}
export async function addShot(shot) { return done((await store('shots', 'readwrite')).add(shot)); }
export async function shotsOf(raceId) {
  const s = await store('shots');
  const all = await done(s.index('raceId').getAll(raceId));
  return all.sort((a, b) => a.t - b.t);
}
export async function deleteRace(id) {
  const db = await open();
  const tx = db.transaction(['races', 'shots'], 'readwrite');
  tx.objectStore('races').delete(id);
  const idx = tx.objectStore('shots').index('raceId');
  const keys = await done(idx.getAllKeys(id));
  keys.forEach((k) => tx.objectStore('shots').delete(k));
  return new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}
export async function clearAll() {
  const db = await open();
  const tx = db.transaction(['races', 'shots'], 'readwrite');
  tx.objectStore('races').clear();
  tx.objectStore('shots').clear();
  return new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}
export async function usage() {
  try { return await navigator.storage.estimate(); } catch { return null; }
}
export async function persist() {
  try { return await navigator.storage.persist(); } catch { return false; }
}
