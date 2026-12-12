import type * as FaceApiTypes from "@vladmandic/face-api";

export type ProgressCallback = (step: string, progress: number) => void;

export type IndexedDescriptor = {
  profileId: string;
  profileName: string;
  photoPath: string;
  descriptor: Float32Array | null;
  status: "indexed" | "missing-face" | "loading";
};

export type LiveFace = FaceApiTypes.WithFaceDescriptor<
  FaceApiTypes.WithFaceLandmarks<
    FaceApiTypes.WithFaceDetection<{}>
  >
>;

let faceapi: typeof FaceApiTypes | null = null;
let initPromise: Promise<void> | null = null;
let descriptorBank: IndexedDescriptor[] = [];

export function euclideanDistance(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    sum += d * d;
  }
  return Math.sqrt(sum);
}

export function visualSimilarity(distance: number): number {
  if (distance <= 0.32) return 95 + ((0.32 - distance) / 0.32) * 4.8;
  if (distance <= 0.42) return 95 - ((distance - 0.32) / 0.1) * 10;
  if (distance <= 0.50) return 85 - ((distance - 0.42) / 0.08) * 10;
  if (distance <= 0.68) return 75 - ((distance - 0.50) / 0.18) * 35;
  return Math.max(0, 40 - ((distance - 0.68) / 0.32) * 40);
}

function openCacheDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("visiontrack-face-descriptors", 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("descriptors")) {
        request.result.createObjectStore("descriptors");
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readCachedDescriptor(photoPath: string): Promise<number[] | null> {
  try {
    const db = await openCacheDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("descriptors", "readonly");
      const request = tx.objectStore("descriptors").get(photoPath);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

async function writeCachedDescriptor(photoPath: string, descriptor: number[]) {
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("descriptors", "readwrite");
      tx.objectStore("descriptors").put(descriptor, photoPath);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // The in-memory descriptor bank remains fully usable without IndexedDB.
  }
}

export async function initializeVisionEngine(onProgress: ProgressCallback): Promise<void> {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    faceapi = await import("@vladmandic/face-api");
    const tfRuntime = faceapi.tf as unknown as {
      setBackend?: (backend: string) => Promise<boolean>;
      ready: () => Promise<void>;
    };
    try {
      await tfRuntime.setBackend?.("webgl");
    } catch {
      await tfRuntime.setBackend?.("cpu");
    }
    await tfRuntime.ready();

    onProgress("LOADING SSD_MOBILENETV1...", 20);
    await faceapi.nets.ssdMobilenetv1.loadFromUri("/models");
    onProgress("LOADING LANDMARK_68...", 55);
    await faceapi.nets.faceLandmark68Net.loadFromUri("/models");
    onProgress("LOADING RESNET_128D...", 85);
    await faceapi.nets.faceRecognitionNet.loadFromUri("/models");
    onProgress("WARMING UP WEBGL KERNEL...", 95);

    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 32;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.fillStyle = "#242424";
      ctx.fillRect(0, 0, 32, 32);
      await faceapi.detectAllFaces(canvas, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.28 }));
    }
    onProgress("VISION ENGINE READY", 100);
  })();
  return initPromise;
}

export function setDescriptorBank(bank: IndexedDescriptor[]) {
  descriptorBank = bank;
}

export function getDescriptorBank() {
  return descriptorBank;
}

export async function indexReferencePhoto(
  profileId: string,
  profileName: string,
  photoPath: string,
): Promise<IndexedDescriptor> {
  if (!faceapi) throw new Error("Vision engine not initialized");

  const cached = await readCachedDescriptor(photoPath);
  if (cached) {
    return {
      profileId,
      profileName,
      photoPath,
      descriptor: Float32Array.from(cached),
      status: "indexed",
    };
  }

  const image = await faceapi.fetchImage(photoPath);
  const face = await faceapi
    .detectSingleFace(image, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.28 }))
    .withFaceLandmarks()
    .withFaceDescriptor();

  if (!face) {
    return { profileId, profileName, photoPath, descriptor: null, status: "missing-face" };
  }
  const descriptor = face.descriptor;
  await writeCachedDescriptor(photoPath, Array.from(descriptor));
  return { profileId, profileName, photoPath, descriptor, status: "indexed" };
}

export async function detectLiveFaces(input: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement | ImageData): Promise<LiveFace[]> {
  if (!faceapi) return [];
  let inferenceInput: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement | ImageData = input;
  if (input instanceof HTMLVideoElement) {
    const canvas = document.createElement("canvas");
    canvas.width = input.videoWidth;
    canvas.height = input.videoHeight;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (ctx) {
      ctx.drawImage(input, 0, 0, canvas.width, canvas.height);
      const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let luminance = 0;
      for (let i = 0; i < image.data.length; i += 160) {
        luminance += ((image.data[i] ?? 0) * 0.299 + (image.data[i + 1] ?? 0) * 0.587 + (image.data[i + 2] ?? 0) * 0.114);
      }
      luminance /= Math.max(1, image.data.length / 160);
      if (luminance < 72) {
        const gain = 1.28;
        for (let i = 0; i < image.data.length; i += 4) {
          image.data[i] = Math.min(255, ((image.data[i] ?? 0) - 128) * gain + 128);
          image.data[i + 1] = Math.min(255, ((image.data[i + 1] ?? 0) - 128) * gain + 128);
          image.data[i + 2] = Math.min(255, ((image.data[i + 2] ?? 0) - 128) * gain + 128);
        }
        ctx.putImageData(image, 0, 0);
      }
      inferenceInput = canvas;
    }
  }
  return faceapi
    .detectAllFaces(inferenceInput as unknown as HTMLCanvasElement, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.28, maxResults: 5 }))
    .withFaceLandmarks()
    .withFaceDescriptors();
}

export type MatchResult = {
  profileId: string;
  profileName: string;
  photoPath: string;
  distance: number;
  bestDistance: number;
  blendDistance: number;
  cosine: number;
  angleMatch: number;
  percentage: number;
};

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB) || 1);
}

export function matchDescriptor(liveDescriptor: Float32Array): MatchResult | null {
  const grouped = new Map<string, { profileName: string; distances: Array<{ photoPath: string; distance: number; cosine: number }> }>();
  for (const item of descriptorBank) {
    if (!item.descriptor) continue;
    const distance = euclideanDistance(liveDescriptor, item.descriptor);
    const cosine = cosineSimilarity(liveDescriptor, item.descriptor);
    const group = grouped.get(item.profileId) ?? { profileName: item.profileName, distances: [] };
    group.distances.push({ photoPath: item.photoPath, distance, cosine });
    grouped.set(item.profileId, group);
  }

  let best: MatchResult | null = null;
  grouped.forEach((group, profileId) => {
    group.distances.sort((a, b) => a.distance - b.distance);
    const min = group.distances[0];
    if (!min) return;
    const top2 = group.distances[1]?.distance ?? min.distance;
    const top3 = group.distances[2]?.distance ?? top2;
    const blend = 0.65 * min.distance + 0.25 * top2 + 0.10 * top3;
    const cosine = Math.max(...group.distances.slice(0, 3).map((item) => item.cosine));
    const cosineScore = Math.max(0, Math.min(99.8, ((cosine - 0.35) / 0.65) * 99.8));
    const percentage = Math.max(0, Math.min(99.8, visualSimilarity(blend) * 0.72 + cosineScore * 0.28));
    if (!best || percentage > best.percentage) {
      best = {
        profileId,
        profileName: group.profileName,
        photoPath: min.photoPath,
        distance: blend,
        bestDistance: min.distance,
        blendDistance: blend,
        cosine,
        angleMatch: Math.max(0, Math.min(99.8, cosine * 100)),
        percentage,
      };
    }
  });
  return best;
}
