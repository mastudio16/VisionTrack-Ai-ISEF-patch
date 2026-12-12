type ManifestProfile = { id: string; photos: string[] };

const DB_NAME = "visiontrack-face-descriptors";
const STORE_NAME = "descriptors";
const MANIFEST_HASH_KEY = "visiontrack.referenceManifestHash";
let dbPromise: Promise<IDBDatabase> | null = null;

function openCacheDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

export async function readCachedDescriptor(photoPath: string): Promise<number[] | null> {
  try {
    const db = await openCacheDb();
    return await new Promise((resolve, reject) => {
      const request = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(photoPath);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

export async function writeCachedDescriptor(photoPath: string, descriptor: number[]) {
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(descriptor, photoPath);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Descriptors remain available in memory when IndexedDB is unavailable.
  }
}

export async function getCachedDescriptorPaths(photoPaths: string[]): Promise<Set<string>> {
  if (!photoPaths.length) return new Set();
  try {
    const db = await openCacheDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const cachedPaths = new Set<string>();
      for (const photoPath of photoPaths) {
        const request = store.get(photoPath);
        request.onsuccess = () => {
          if (request.result) cachedPaths.add(photoPath);
        };
        request.onerror = () => reject(request.error);
      }
      tx.oncomplete = () => resolve(cachedPaths);
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    return new Set();
  }
}

export function updateDescriptorManifestHash(profiles: ManifestProfile[]): string {
  const manifest = profiles
    .map((profile) => `${profile.id}:${[...profile.photos].sort().join(",")}`)
    .sort()
    .join("|");
  let hash = 2166136261;
  for (let index = 0; index < manifest.length; index += 1) {
    hash = Math.imul(hash ^ manifest.charCodeAt(index), 16777619);
  }
  const value = (hash >>> 0).toString(16).padStart(8, "0");
  try {
    localStorage.setItem(MANIFEST_HASH_KEY, value);
  } catch {
    // Path-based descriptor cache keys remain valid when localStorage is unavailable.
  }
  return value;
}
