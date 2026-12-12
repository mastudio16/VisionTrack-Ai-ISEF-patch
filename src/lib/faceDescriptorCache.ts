type ManifestProfile = {
  id: string;
  photos: string[];
  activePhotos?: string[];
  custom?: boolean;
  consentGranted?: boolean;
};

const DB_NAME = "visiontrack-face-descriptors";
const STORE_NAME = "descriptors";
const MANIFEST_HASH_KEY = "visiontrack.referenceManifestHash";
const LOCAL_DESCRIPTOR_PREFIX = "visiontrack.faceDescriptor.v1:";
const PRIMARY_PROFILE_IDS = new Set(["VT-OPT-MN01", "VT-OPT-AW02"]);
export const MAX_ACTIVE_REFERENCE_PHOTOS = 3;
let dbPromise: Promise<IDBDatabase> | null = null;
let activeManifestHash = "";

function hashString(value: string) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function descriptorCacheKey(photoPath: string) {
  let manifestHash = activeManifestHash;
  if (!manifestHash) {
    try {
      manifestHash = localStorage.getItem(MANIFEST_HASH_KEY) ?? "uninitialized";
    } catch {
      manifestHash = "uninitialized";
    }
  }
  return `${LOCAL_DESCRIPTOR_PREFIX}${manifestHash}:${hashString(photoPath)}`;
}

function isDescriptor(value: unknown): value is number[] {
  return Array.isArray(value) && value.length === 128 && value.every(Number.isFinite);
}

export function getActiveReferencePhotos(profile: ManifestProfile): string[] {
  if (profile.consentGranted === false) return [];
  const isPinnedProfile = profile.id === "VT-OPT-MN01" || profile.id === "VT-OPT-AW02";
  if (!isPinnedProfile && !profile.custom) return [];
  const selectedPhotos = profile.activePhotos?.filter((photo) => profile.photos.includes(photo)) ?? profile.photos;
  return selectedPhotos.slice(0, MAX_ACTIVE_REFERENCE_PHOTOS);
}

export function getPrimaryReferenceProfiles<T extends ManifestProfile>(profiles: readonly T[]): T[] {
  return profiles.filter((profile) => PRIMARY_PROFILE_IDS.has(profile.id));
}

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
  const key = descriptorCacheKey(photoPath);
  try {
    const stored = localStorage.getItem(key);
    if (stored) {
      const parsed: unknown = JSON.parse(stored);
      if (isDescriptor(parsed)) return parsed;
    }
  } catch {
    // Continue to the IndexedDB cache when localStorage is unavailable or invalid.
  }
  try {
    const db = await openCacheDb();
    const cached = await new Promise<unknown>((resolve, reject) => {
      const request = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(photoPath);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(request.error);
    });
    if (!isDescriptor(cached)) return null;
    try {
      localStorage.setItem(key, JSON.stringify(cached));
    } catch {
      // The IndexedDB entry remains available when localStorage is full or disabled.
    }
    return cached;
  } catch {
    return null;
  }
}

export async function writeCachedDescriptor(photoPath: string, descriptor: number[]) {
  if (isDescriptor(descriptor)) {
    try {
      localStorage.setItem(descriptorCacheKey(photoPath), JSON.stringify(descriptor));
    } catch {
      // Keep the IndexedDB cache as a fallback when localStorage is unavailable.
    }
  }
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
  const cachedPaths = new Set<string>();
  const uncachedPaths: string[] = [];
  for (const photoPath of photoPaths) {
    try {
      const stored = localStorage.getItem(descriptorCacheKey(photoPath));
      if (stored && isDescriptor(JSON.parse(stored))) {
        cachedPaths.add(photoPath);
        continue;
      }
    } catch {
      // Check IndexedDB below.
    }
    uncachedPaths.push(photoPath);
  }
  if (!uncachedPaths.length) return cachedPaths;
  try {
    const db = await openCacheDb();
    const idbPaths = await new Promise<Set<string>>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const found = new Set<string>();
      for (const photoPath of uncachedPaths) {
        const request = store.get(photoPath);
        request.onsuccess = () => {
          if (isDescriptor(request.result)) {
            found.add(photoPath);
            try {
              localStorage.setItem(descriptorCacheKey(photoPath), JSON.stringify(request.result));
            } catch {
              // Keep the IndexedDB entry as the fallback.
            }
          }
        };
        request.onerror = () => reject(request.error);
      }
      tx.oncomplete = () => resolve(found);
      tx.onerror = () => reject(tx.error);
    });
    idbPaths.forEach((photoPath) => cachedPaths.add(photoPath));
    return cachedPaths;
  } catch {
    return cachedPaths;
  }
}

export function updateDescriptorManifestHash(profiles: ManifestProfile[]): string {
  const manifest = profiles
    .map((profile) => `${profile.id}:${[...profile.photos].sort().join(",")}:active:${[...(profile.activePhotos ?? [])].sort().join(",")}`)
    .sort()
    .join("|");
  const value = hashString(manifest);
  activeManifestHash = value;
  try {
    localStorage.setItem(MANIFEST_HASH_KEY, value);
  } catch {
    // Path-based descriptor cache keys remain valid when localStorage is unavailable.
  }
  return value;
}
