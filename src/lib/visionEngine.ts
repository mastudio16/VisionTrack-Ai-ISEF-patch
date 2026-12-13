import type * as FaceApiTypes from "@vladmandic/face-api";
import { readCachedDescriptor, writeCachedDescriptor } from "@/lib/faceDescriptorCache";

type TensorFlowRuntime = typeof import("@tensorflow/tfjs");
type CocoSsdRuntime = typeof import("@tensorflow-models/coco-ssd");
type CocoSsdObjectDetection = Awaited<ReturnType<CocoSsdRuntime["load"]>>;
type CocoSsdDetectedObject = Awaited<ReturnType<CocoSsdObjectDetection["detect"]>>[number];
type VisionTasksRuntime = typeof import("@mediapipe/tasks-vision");

export type ProgressCallback = (step: string, progress: number) => void;

export type LiveFaceLandmarks = FaceApiTypes.WithFaceLandmarks<
  FaceApiTypes.WithFaceDetection<{}>
>;
export type IndexedDescriptor = {
  profileId: string;
  profileName: string;
  photoPath: string;
  descriptor: Float32Array | null;
  status: "indexed" | "missing-face" | "loading";
};

export type LiveFace = FaceApiTypes.WithFaceDescriptor<
  LiveFaceLandmarks
>;
export type LiveFaceBox = {
  detection: {
    box: { x: number; y: number; width: number; height: number };
    score: number;
  };
};

export type HandPoint = { x: number; y: number; z: number };
export type LiveHand = {
  landmarks: HandPoint[];
  handedness: string;
  confidence: number;
  gesture: string;
};
export type LiveObject = {
  bbox: { x: number; y: number; width: number; height: number };
  className: string;
  score: number;
};
export type VisionEngineStatus = {
  faceReady: boolean;
  handReady: boolean;
  objectReady: boolean;
  faceLoading: boolean;
  handLoading: boolean;
  objectLoading: boolean;
  backend: string;
  warnings: string[];
};

export type VisionInput = HTMLVideoElement | HTMLImageElement | HTMLCanvasElement;

function getInputDimensions(input: VisionInput | ImageData) {
  if (input instanceof ImageData) return { width: input.width, height: input.height };
  if (input instanceof HTMLVideoElement) return { width: input.videoWidth, height: input.videoHeight };
  if (input instanceof HTMLImageElement) return { width: input.naturalWidth, height: input.naturalHeight };
  return { width: input.width, height: input.height };
}

type HandWorkerResponse =
  | { type: "ready"; delegate: string }
  | { type: "init-error"; message: string }
  | { type: "hands"; id: number; delegate: string; hands: Array<Omit<LiveHand, "gesture">> }
  | { type: "frame-error"; id: number; message: string };
type ObjectWorkerResponse =
  | { type: "ready"; delegate: string }
  | { type: "init-error"; message: string }
  | { type: "objects"; id: number; objects: LiveObject[] }
  | { type: "frame-error"; id: number; message: string };

let faceapi: typeof FaceApiTypes | null = null;
let faceApiImport: Promise<typeof FaceApiTypes> | null = null;
let tensorflowRuntime: TensorFlowRuntime | null = null;
let tensorflowImport: Promise<TensorFlowRuntime> | null = null;
let cocoSsdImport: Promise<CocoSsdRuntime> | null = null;
let visionTasksImport: Promise<VisionTasksRuntime> | null = null;
const backendInitializations = new WeakMap<object, Promise<string>>();
const tensorWarmups = new WeakMap<object, Promise<void>>();
const SMALL_OBJECT_CLASSES = new Set([
  "cell phone",
  "laptop",
  "remote",
  "keyboard",
  "mouse",
  "bottle",
  "cup",
  "book",
  "backpack",
]);
let initPromise: Promise<void> | null = null;
let faceInitializationPromise: Promise<void> | null = null;
let descriptorBank: IndexedDescriptor[] = [];
let cocoModel: CocoSsdObjectDetection | null = null;
let faceInputCanvas: HTMLCanvasElement | null = null;
let handInputCanvas: HTMLCanvasElement | null = null;
let objectInputCanvas: HTMLCanvasElement | null = null;
let handWorker: Worker | null = null;
let handWorkerPromise: Promise<void> | null = null;
let objectWorker: Worker | null = null;
let objectWorkerPromise: Promise<void> | null = null;
let handDelegate = "CPU";
let nextHandRequestId = 0;
let nextObjectRequestId = 0;
const pendingHandRequests = new Map<number, {
  resolve: (hands: Array<Omit<LiveHand, "gesture">>) => void;
  reject: (error: Error) => void;
}>();
const pendingObjectRequests = new Map<number, {
  resolve: (objects: LiveObject[]) => void;
  reject: (error: Error) => void;
}>();
const visionStatus: VisionEngineStatus = {
  faceReady: false,
  handReady: false,
  objectReady: false,
  faceLoading: true,
  handLoading: true,
  objectLoading: true,
  backend: "INITIALIZING",
  warnings: [],
};

function loadTensorFlow() {
  if (!tensorflowImport) {
    tensorflowImport = import("@tensorflow/tfjs")
      .then((runtime) => {
        tensorflowRuntime = runtime;
        return runtime;
      })
      .catch((error: unknown) => {
        tensorflowImport = null;
        throw error;
      });
  }
  return tensorflowImport;
}

function loadFaceApi() {
  if (!faceApiImport) {
    faceApiImport = import("@vladmandic/face-api").catch((error: unknown) => {
      faceApiImport = null;
      throw error;
    });
  }
  return faceApiImport;
}

function loadCocoSsd() {
  if (!cocoSsdImport) {
    cocoSsdImport = import("@tensorflow-models/coco-ssd").catch((error: unknown) => {
      cocoSsdImport = null;
      throw error;
    });
  }
  return cocoSsdImport;
}

function loadVisionTasks() {
  if (!visionTasksImport) {
    visionTasksImport = import("@mediapipe/tasks-vision").catch((error: unknown) => {
      visionTasksImport = null;
      throw error;
    });
  }
  return visionTasksImport;
}

export function prefetchVisionRuntime() {
  const loaders: Array<() => Promise<unknown>> = [
    loadTensorFlow,
    loadFaceApi,
    loadCocoSsd,
    loadVisionTasks,
  ];
  void (async () => {
    for (const load of loaders) {
      try {
        await runWhenIdle(load);
      } catch {
        // Prefetch is best-effort; normal route initialization reports model failures.
      }
    }
  })();
}

function setBackend(runtime: { setBackend: (name: string) => Promise<boolean>; ready: () => Promise<void> }) {
  return runtime.setBackend("webgl")
    .catch(() => false)
    .then(async (webglReady) => {
      if (!webglReady && !(await runtime.setBackend("cpu"))) {
        throw new Error("TensorFlow.js could not initialize WebGL or CPU backends");
      }
      await runtime.ready();
      return webglReady ? "WEBGL" : "CPU";
    });
}

function initializeBackend(runtime: TensorFlowRuntime | {
  setBackend: (name: string) => Promise<boolean>;
  ready: () => Promise<void>;
}) {
  const key = runtime as object;
  const initialized = backendInitializations.get(key);
  if (initialized) return initialized;
  const pending = setBackend(runtime).catch((error: unknown) => {
    backendInitializations.delete(key);
    throw error;
  });
  backendInitializations.set(key, pending);
  return pending;
}

function yieldToMainThread() {
  return new Promise<void>((resolve) => {
    window.requestAnimationFrame(() => window.setTimeout(resolve, 150));
  });
}

function runWhenIdle<T>(operation: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const requestIdle = Reflect.get(window, "requestIdleCallback") as
      ((callback: () => void, options?: { timeout: number }) => number) | undefined;
    const run = () => { void operation().then(resolve, reject); };
    if (requestIdle) requestIdle.call(window, run, { timeout: 1000 });
    else window.setTimeout(run, 250);
  });
}

function warmTensorFlowOnce(runtime: TensorFlowRuntime) {
  const key = runtime as object;
  const existing = tensorWarmups.get(key);
  if (existing) return existing;
  const pending = yieldToMainThread().then(() => {
    runtime.tidy(() => {
      runtime.zeros([1, 128, 128, 3]).dataSync();
    });
  });
  tensorWarmups.set(key, pending);
  return pending;
}

async function localFaceModelIsComplete(modelName: string) {
  try {
    const manifestResponse = await fetch(`/models/${modelName}-weights_manifest.json`, { cache: "no-store" });
    if (!manifestResponse.ok) return false;
    const manifest = await manifestResponse.json() as Array<{ paths?: unknown }>;
    const shards = manifest.flatMap((group) =>
      Array.isArray(group.paths) ? group.paths.filter((path): path is string => typeof path === "string") : [],
    );
    if (!shards.length) return false;
    const checks = await Promise.all(shards.map((path) =>
      fetch(`/models/${path}`, { method: "HEAD", cache: "no-store" }),
    ));
    return checks.every((response) => response.ok);
  } catch {
    return false;
  }
}

async function withTimeout<T>(
  label: string,
  operation: () => Promise<T>,
  timeoutMs = 10_000,
): Promise<T> {
  let timeoutId = 0;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise<never>((_, reject) => {
        timeoutId = window.setTimeout(
          () => reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)} seconds`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    window.clearTimeout(timeoutId);
  }
}

async function loadFaceNetwork(
  modelName: string,
  load: (baseUrl: string) => Promise<void>,
) {
  const localAvailable = await localFaceModelIsComplete(modelName);
  const sources = localAvailable
    ? [
      "/models",
      "https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.14/model",
      "https://justadudewhohacks.github.io/face-api.js/models",
    ]
    : [
      "https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.14/model",
      "https://justadudewhohacks.github.io/face-api.js/models",
    ];
  if (!localAvailable) {
    visionStatus.warnings.push(`${modelName}: local manifest or shard is missing; using a model CDN.`);
  }

  const failures: string[] = [];
  for (const source of sources) {
    try {
      await withTimeout(
        `${modelName} from ${source}`,
        () => load(source),
      );
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${source}: ${message}`);
      if (source === "/models") visionStatus.warnings.push(`${modelName}: local weight load failed; trying CDN fallback.`);
    }
  }
  throw new Error(`${modelName} failed from all configured sources (${failures.join(" | ")})`);
}

function initHandWorker() {
  if (handWorkerPromise) return handWorkerPromise;
  handWorker = new Worker(new URL("./visionWorker.js", import.meta.url), { type: "module", name: "vision-hand-landmarker" });
  const activeWorker = handWorker;
  handWorkerPromise = new Promise<void>((resolve, reject) => {
    const initializationTimeout = window.setTimeout(() => {
      activeWorker.terminate();
      if (handWorker === activeWorker) handWorker = null;
      reject(new Error("Hand landmark worker initialization timed out"));
    }, 30_000);
    activeWorker.onmessage = (event: MessageEvent<HandWorkerResponse>) => {
      const message = event.data;
      if (message.type === "ready") {
        window.clearTimeout(initializationTimeout);
        handDelegate = message.delegate;
        visionStatus.handReady = true;
        resolve();
      } else if (message.type === "init-error") {
        window.clearTimeout(initializationTimeout);
        visionStatus.warnings.push(message.message);
        reject(new Error(message.message));
      } else if (message.type === "hands" || message.type === "frame-error") {
        const pending = pendingHandRequests.get(message.id);
        if (!pending) return;
        pendingHandRequests.delete(message.id);
        if (message.type === "hands") pending.resolve(message.hands);
        else pending.reject(new Error(message.message));
      }
    };
    activeWorker.onerror = (event) => {
      window.clearTimeout(initializationTimeout);
      const error = new Error(event.message || "Hand detection worker failed");
      visionStatus.warnings.push(error.message);
      pendingHandRequests.forEach((request) => request.reject(error));
      pendingHandRequests.clear();
      reject(error);
    };
    activeWorker.postMessage({ type: "initialize" });
  }).catch((error: unknown) => {
    visionStatus.handReady = false;
    visionStatus.handLoading = false;
    visionStatus.warnings.push(error instanceof Error ? error.message : "Hand detector is unavailable");
    if (handWorker === activeWorker) {
      activeWorker.terminate();
      handWorker = null;
    }
    handWorkerPromise = null;
    throw error;
  });
  return handWorkerPromise;
}

function initObjectWorker() {
  if (objectWorkerPromise) return objectWorkerPromise;
  objectWorker = new Worker(new URL("./objectVisionWorker.js", import.meta.url), {
    type: "module",
    name: "vision-object-detector",
  });
  const activeWorker = objectWorker;
  objectWorkerPromise = new Promise<void>((resolve, reject) => {
    const initializationTimeout = window.setTimeout(() => {
      activeWorker.terminate();
      if (objectWorker === activeWorker) objectWorker = null;
      reject(new Error("EfficientDet object worker initialization timed out"));
    }, 35_000);
    activeWorker.onmessage = (event: MessageEvent<ObjectWorkerResponse>) => {
      const message = event.data;
      if (message.type === "ready") {
        window.clearTimeout(initializationTimeout);
        visionStatus.backend = `MEDIAPIPE ${message.delegate}`;
        resolve();
      } else if (message.type === "init-error") {
        window.clearTimeout(initializationTimeout);
        visionStatus.warnings.push(message.message);
        reject(new Error(message.message));
      } else if (message.type === "objects" || message.type === "frame-error") {
        const pending = pendingObjectRequests.get(message.id);
        if (!pending) return;
        pendingObjectRequests.delete(message.id);
        if (message.type === "objects") pending.resolve(message.objects);
        else pending.reject(new Error(message.message));
      }
    };
    activeWorker.onerror = (event) => {
      window.clearTimeout(initializationTimeout);
      const error = new Error(event.message || "Object detection worker failed");
      visionStatus.warnings.push(error.message);
      pendingObjectRequests.forEach((request) => request.reject(error));
      pendingObjectRequests.clear();
      reject(error);
    };
    activeWorker.postMessage({ type: "initialize" });
  }).catch((error: unknown) => {
    visionStatus.objectReady = false;
    if (objectWorker === activeWorker) {
      activeWorker.terminate();
      objectWorker = null;
    }
    objectWorkerPromise = null;
    throw error;
  });
  return objectWorkerPromise;
}

export function getVisionEngineStatus(): VisionEngineStatus {
  return { ...visionStatus, warnings: [...visionStatus.warnings] };
}

export function getTensorCount() {
  return tensorflowRuntime?.memory().numTensors ?? 0;
}

export function isTensorFlowObjectModelActive() {
  return cocoModel !== null;
}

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

export async function initializeVisionEngine(
  onProgress: ProgressCallback,
  onModelStatus?: (status: VisionEngineStatus) => void,
): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      visionStatus.faceReady = false;
      visionStatus.handReady = false;
      visionStatus.objectReady = false;
      visionStatus.faceLoading = true;
      visionStatus.handLoading = true;
      visionStatus.objectLoading = true;
      visionStatus.backend = "INITIALIZING";
      visionStatus.warnings = [];
      faceInitializationPromise = null;
      const warmupCanvas = document.createElement("canvas");
      warmupCanvas.width = 128;
      warmupCanvas.height = 128;
      warmupCanvas.getContext("2d")?.fillRect(0, 0, warmupCanvas.width, warmupCanvas.height);
      const notifyStatus = () => onModelStatus?.(getVisionEngineStatus());

      const handTask = (async () => {
        await yieldToMainThread();
        await withTimeout("MediaPipe HandLandmarker", initHandWorker, 35_000);
      })().then(() => {
        visionStatus.handLoading = false;
        notifyStatus();
      }).catch((error: unknown) => {
        visionStatus.handLoading = false;
        visionStatus.warnings.push(error instanceof Error ? error.message : "Hand landmark detector is unavailable");
        notifyStatus();
        throw error;
      });

      const faceTask = (async () => {
        await yieldToMainThread();
        await yieldToMainThread();
        onProgress("LOADING FACE RUNTIME", 8);
        const [runtime, faceRuntimeModule] = await Promise.all([
          loadTensorFlow(),
          loadFaceApi(),
        ]);
        faceapi = faceRuntimeModule;
        const sharedBackend = await withTimeout("TensorFlow.js backend", () => initializeBackend(runtime));
        const faceRuntime = faceapi.tf as unknown as {
          setBackend: (backend: string) => Promise<boolean>;
          ready: () => Promise<void>;
        };
        const faceBackend = faceRuntime === (runtime as unknown as object)
          ? sharedBackend
          : await withTimeout("Face API TensorFlow.js backend", () => initializeBackend(faceRuntime));
        visionStatus.backend = faceRuntime === (runtime as unknown as object)
          ? `TFJS ${sharedBackend}`
          : `TFJS ${sharedBackend} · FACE ${faceBackend}`;
        await warmTensorFlowOnce(runtime);
        onProgress("LOADING SSD_MOBILENETV1 · LANDMARK_68 · RESNET_128D", 18);
        const api = faceapi;
        if (!api) throw new Error("Face API failed to initialize");
        await loadFaceNetwork("ssd_mobilenetv1_model", (baseUrl) => api.nets.ssdMobilenetv1.loadFromUri(baseUrl));
        await yieldToMainThread();
        await loadFaceNetwork("face_landmark_68_model", (baseUrl) => api.nets.faceLandmark68Net.loadFromUri(baseUrl));
        await yieldToMainThread();
        await loadFaceNetwork("face_recognition_model", (baseUrl) => api.nets.faceRecognitionNet.loadFromUri(baseUrl));
        onProgress("WARMING UP FACE PIPELINE", 55);
        await runWhenIdle(async () => {
          await withTimeout("Face pipeline warm-up", async () => {
            await api.detectAllFaces(
              warmupCanvas,
              new api.SsdMobilenetv1Options({ minConfidence: 0.28 }),
            ).withFaceLandmarks().withFaceDescriptors();
          });
        });
        visionStatus.faceReady = true;
        visionStatus.faceLoading = false;
        notifyStatus();
      })().catch((error: unknown) => {
        visionStatus.faceLoading = false;
        visionStatus.warnings.push(error instanceof Error ? error.message : "Face detector is unavailable");
        notifyStatus();
        throw error;
      });
      faceInitializationPromise = faceTask;

      const objectTask = (async () => {
        await yieldToMainThread();
        await yieldToMainThread();
        await yieldToMainThread();
        onProgress("LOADING EFFICIENTDET LITE0", 62);
        let detectorError: unknown;
        try {
          await withTimeout("MediaPipe EfficientDet Lite0 worker", initObjectWorker, 36_000);
        } catch (error) {
          detectorError = error;
          visionStatus.warnings.push(
            `Local EfficientDet Lite0 initialization failed: ${error instanceof Error ? error.message : String(error)}; falling back to local COCO-SSD.`,
          );
        }

        if (!visionStatus.objectReady) {
          const runtime = await loadTensorFlow();
          const backend = await withTimeout("TensorFlow.js backend", () => initializeBackend(runtime));
          visionStatus.backend = `TFJS ${backend}`;
          await runtime.ready();
          const cocoSsd = await loadCocoSsd();
          const loadedModel = await withTimeout(
            "Local COCO-SSD lite_mobilenet_v2",
            () => cocoSsd.load({
              base: "lite_mobilenet_v2",
              modelUrl: `${import.meta.env.BASE_URL}models/coco-ssd/model.json`,
            }),
            60_000,
          );
          await warmTensorFlowOnce(runtime);
          await runWhenIdle(() => withTimeout("COCO-SSD warm-up", () => loadedModel.detect(warmupCanvas, 20, 0.25), 30_000));
          cocoModel = loadedModel;
          if (detectorError) {
            visionStatus.warnings.push(
              `Local COCO-SSD is active after EfficientDet failed: ${detectorError instanceof Error ? detectorError.message : String(detectorError)}`,
            );
          }
        }
        visionStatus.objectReady = true;
        visionStatus.objectLoading = false;
        notifyStatus();
      })().catch((error: unknown) => {
        visionStatus.objectLoading = false;
        visionStatus.warnings.push(error instanceof Error ? error.message : "COCO-SSD object detector is unavailable");
        notifyStatus();
        throw error;
      });

      const tasks = [handTask, faceTask, objectTask];
      const allSettled = Promise.allSettled(tasks);
      const firstReady = Promise.race(tasks.map((task) => task.then(
        () => undefined,
        () => new Promise<never>(() => undefined),
      )));
      await Promise.race([
        firstReady,
        allSettled.then((results) => {
          if (!results.some((result) => result.status === "fulfilled")) {
            throw new Error("No local vision model became ready. Check the local model assets and retry.");
          }
        }),
      ]);
      onProgress("VISION ENGINE READY · OPTIONAL MODELS CONTINUE LOADING", 100);
    })();
  }
  try {
    await initPromise;
  } catch (error) {
    initPromise = null;
    throw error;
  }
}

export async function waitForFaceModel(): Promise<void> {
  if (visionStatus.faceReady) return;
  if (!faceInitializationPromise) throw new Error("Face model initialization has not started");
  await faceInitializationPromise;
}

export function setDescriptorBank(bank: IndexedDescriptor[]) {
  descriptorBank = bank;
}

export function getDescriptorBank() {
  return descriptorBank;
}

export function inferHandGesture(landmarks: HandPoint[]) {
  const pointDistance = (a: number, b: number) => {
    const first = landmarks[a];
    const second = landmarks[b];
    return first && second ? Math.hypot(first.x - second.x, first.y - second.y, first.z - second.z) : 0;
  };
  const wrist = 0;
  const extended = [
    pointDistance(4, 5) > pointDistance(2, 5) * 1.15,
    pointDistance(wrist, 8) > pointDistance(wrist, 6) * 1.12,
    pointDistance(wrist, 12) > pointDistance(wrist, 10) * 1.12,
    pointDistance(wrist, 16) > pointDistance(wrist, 14) * 1.12,
    pointDistance(wrist, 20) > pointDistance(wrist, 18) * 1.12,
  ];
  const count = extended.filter(Boolean).length;
  if (count === 0) return "FIST";
  if (count === 5) return "OPEN PALM";
  if (extended[1] && !extended[0] && !extended[2] && !extended[3] && !extended[4]) return "INDEX POINT";
  if (extended[1] && extended[2] && count === 2) return "PEACE";
  return `${count} FINGERS EXTENDED`;
}

export async function detectLiveHands(input: VisionInput, timestamp: number, maxWidth = 480): Promise<LiveHand[]> {
  const { width, height } = getInputDimensions(input);
  if (!handWorker || !visionStatus.handReady || width <= 0 || height <= 0) return [];
  const resizeScale = Math.min(1, maxWidth / width);
  const resizeWidth = Math.max(1, Math.round(width * resizeScale));
  const resizeHeight = Math.max(1, Math.round(height * resizeScale));
  if (!handInputCanvas) handInputCanvas = document.createElement("canvas");
  if (handInputCanvas.width !== resizeWidth || handInputCanvas.height !== resizeHeight) {
    handInputCanvas.width = resizeWidth;
    handInputCanvas.height = resizeHeight;
  }
  const handContext = handInputCanvas.getContext("2d", { willReadFrequently: false, desynchronized: true });
  if (!handContext) throw new Error("Could not create the hand inference canvas");
  handContext.drawImage(input, 0, 0, resizeWidth, resizeHeight);
  const bitmap = await createImageBitmap(handInputCanvas);
  const id = ++nextHandRequestId;
  const hands = await new Promise<Array<Omit<LiveHand, "gesture">>>((resolve, reject) => {
    pendingHandRequests.set(id, { resolve, reject });
    handWorker?.postMessage({ type: "frame", id, bitmap, timestamp }, [bitmap]);
  });
  return hands.map((hand) => ({ ...hand, gesture: inferHandGesture(hand.landmarks) }));
}

export async function detectLiveFaceBoxes(input: VisionInput, maxWidth = 320): Promise<LiveFaceBox[]> {
  if (!faceapi) return [];
  const { width: inputWidth, height: inputHeight } = getInputDimensions(input);
  if (!inputWidth || !inputHeight) return [];

  let inferenceInput: VisionInput = input;
  let scale = 1;
  if (input instanceof HTMLVideoElement || input instanceof HTMLImageElement || maxWidth > 0) {
    scale = Math.min(1, maxWidth > 0 ? maxWidth / inputWidth : 1);
    if (!faceInputCanvas) faceInputCanvas = document.createElement("canvas");
    const canvas = faceInputCanvas;
    canvas.width = Math.max(1, Math.round(inputWidth * scale));
    canvas.height = Math.max(1, Math.round(inputHeight * scale));
    const ctx = canvas.getContext("2d", { willReadFrequently: false, desynchronized: true });
    if (ctx) {
      ctx.drawImage(input, 0, 0, canvas.width, canvas.height);
      inferenceInput = canvas;
    } else {
      scale = 1;
    }
  }

  const detections = await faceapi.detectAllFaces(
    inferenceInput as unknown as HTMLCanvasElement,
    new faceapi.SsdMobilenetv1Options({ minConfidence: 0.28, maxResults: 5 }),
  );
  return detections.map((face) => {
    const detection = scale === 1
      ? face
      : face.forSize(inputWidth, inputHeight);
    return {
      detection: {
        box: {
          x: detection.box.x,
          y: detection.box.y,
          width: detection.box.width,
          height: detection.box.height,
        },
        score: detection.score,
      },
    };
  });
}

export async function detectLiveObjects(
  input: VisionInput,
  _maxWidth = 416,
  timestamp = performance.now(),
  includeCenterCrop = false,
): Promise<LiveObject[]> {
  const dimensions = getInputDimensions(input);
  if (dimensions.width <= 0 || dimensions.height <= 0) return [];
  const scale = Math.min(1, 416 / dimensions.width, 312 / dimensions.height);
  const inputWidth = Math.max(1, Math.round(dimensions.width * scale));
  const inputHeight = Math.max(1, Math.round(dimensions.height * scale));
  if (!objectInputCanvas) objectInputCanvas = document.createElement("canvas");
  if (objectInputCanvas.width !== inputWidth || objectInputCanvas.height !== inputHeight) {
    objectInputCanvas.width = inputWidth;
    objectInputCanvas.height = inputHeight;
  }
  const context = objectInputCanvas.getContext("2d", { willReadFrequently: false, desynchronized: true });
  if (!context) throw new Error("Could not create the object inference canvas");
  context.drawImage(input, 0, 0, inputWidth, inputHeight);
  if (objectWorker && visionStatus.objectReady && !cocoModel) {
    const bitmap = await createImageBitmap(objectInputCanvas);
    const id = ++nextObjectRequestId;
    return new Promise<LiveObject[]>((resolve, reject) => {
      pendingObjectRequests.set(id, { resolve, reject });
      objectWorker?.postMessage({
        type: "frame",
        id,
        bitmap,
        timestamp,
        includeCenterCrop,
        frameWidth: dimensions.width,
        frameHeight: dimensions.height,
      }, [bitmap]);
    });
  }
  if (!cocoModel) return [];
  const detections: CocoSsdDetectedObject[] = await cocoModel.detect(objectInputCanvas, 20, 0.25);
  return detections.map(({ bbox, class: className, score }) => ({
    bbox: {
      x: bbox[0] * dimensions.width / inputWidth,
      y: bbox[1] * dimensions.height / inputHeight,
      width: bbox[2] * dimensions.width / inputWidth,
      height: bbox[3] * dimensions.height / inputHeight,
    },
    className,
    score,
  })).filter((object) => object.score >= (
    SMALL_OBJECT_CLASSES.has(object.className.toLowerCase()) ? 0.26 : 0.25
  ));
}

export function disposeVisionEngine() {
  handWorker?.terminate();
  handWorker = null;
  handWorkerPromise = null;
  pendingHandRequests.forEach((request) => request.reject(new Error("Vision engine disposed")));
  pendingHandRequests.clear();
  objectWorker?.terminate();
  objectWorker = null;
  objectWorkerPromise = null;
  pendingObjectRequests.forEach((request) => request.reject(new Error("Vision engine disposed")));
  pendingObjectRequests.clear();
  cocoModel?.dispose();
  cocoModel = null;
  faceInputCanvas = null;
  handInputCanvas = null;
  objectInputCanvas = null;
  faceInitializationPromise = null;
  visionStatus.faceReady = false;
  visionStatus.faceLoading = false;
  visionStatus.handReady = false;
  visionStatus.handLoading = false;
  visionStatus.objectReady = false;
  visionStatus.objectLoading = false;
  initPromise = null;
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

export function detectLiveFaces(
  input: VisionInput | ImageData,
  includeDescriptors?: true,
  maxWidth?: number,
): Promise<LiveFace[]>;
export function detectLiveFaces(
  input: VisionInput | ImageData,
  includeDescriptors: false,
  maxWidth?: number,
): Promise<LiveFaceLandmarks[]>;
export function detectLiveFaces(
  input: VisionInput | ImageData,
  includeDescriptors: boolean,
  maxWidth?: number,
): Promise<Array<LiveFace | LiveFaceLandmarks>>;
export async function detectLiveFaces(
  input: VisionInput | ImageData,
  includeDescriptors = true,
  maxWidth = 0,
): Promise<LiveFace[] | LiveFaceLandmarks[]> {
  if (!faceapi) return [];
  const { width: inputWidth, height: inputHeight } = getInputDimensions(input);
  if (!inputWidth || !inputHeight) return [];
  let inferenceInput: VisionInput | ImageData = input;
  let scale = 1;
  if (!(input instanceof ImageData) && (input instanceof HTMLVideoElement || input instanceof HTMLImageElement || maxWidth > 0)) {
    scale = Math.min(1, maxWidth > 0 ? maxWidth / inputWidth : 1);
    if (!faceInputCanvas) faceInputCanvas = document.createElement("canvas");
    const canvas = faceInputCanvas;
    canvas.width = Math.max(1, Math.round(inputWidth * scale));
    canvas.height = Math.max(1, Math.round(inputHeight * scale));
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
  const detections = faceapi
    .detectAllFaces(inferenceInput as unknown as HTMLCanvasElement, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.28, maxResults: 5 }))
    .withFaceLandmarks();
  const results = includeDescriptors ? await detections.withFaceDescriptors() : await detections;
  if (scale === 1) return results;
  return results.map((face) => ({
    ...face,
    detection: face.detection.forSize(inputWidth, inputHeight),
    landmarks: face.landmarks.forSize(inputWidth, inputHeight),
  }));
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
