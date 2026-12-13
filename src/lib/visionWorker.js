import { FilesetResolver, HandLandmarker } from "@mediapipe/tasks-vision";

let handLandmarker;
let delegate = "CPU";

const scope = self;
const localWasmBase = new URL(
  `${import.meta.env.BASE_URL}models/hands/`,
  scope.location.origin,
).href;
const fallbackWasmBase = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.4.0/wasm/";
const modelAssetPath = new URL(
  `${import.meta.env.BASE_URL}models/hands/hand_landmarker.task`,
  scope.location.origin,
).href;
const fallbackModelAssetPath = "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

async function loadFileset(basePath) {
  const wasmModuleUrl = new URL("vision_wasm_module_internal.js", basePath).href;
  await import(/* @vite-ignore */ wasmModuleUrl);
  return FilesetResolver.forVisionTasks(basePath, true);
}

async function createLandmarker(fileset, selectedDelegate, selectedModelPath) {
  const landmarker = await HandLandmarker.createFromOptions(fileset, {
    baseOptions: {
      modelAssetPath: selectedModelPath,
      delegate: selectedDelegate,
    },
    runningMode: "VIDEO",
    numHands: 2,
    minHandDetectionConfidence: 0.45,
    minHandPresenceConfidence: 0.5,
    minTrackingConfidence: 0.45,
  });
  if (typeof OffscreenCanvas !== "undefined") {
    landmarker.detectForVideo(new OffscreenCanvas(160, 120), performance.now());
  }
  return landmarker;
}

async function initialize() {
  const errors = [];
  for (const wasmBase of [localWasmBase, fallbackWasmBase]) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const fileset = await loadFileset(wasmBase);
        for (const modelPath of [modelAssetPath, fallbackModelAssetPath]) {
          let gpuError;
          try {
            handLandmarker = await createLandmarker(fileset, "GPU", modelPath);
            delegate = "GPU";
            scope.postMessage({ type: "ready", delegate });
            return;
          } catch (error) {
            gpuError = error;
            handLandmarker?.close();
            handLandmarker = undefined;
          }
          try {
            handLandmarker = await createLandmarker(fileset, "CPU", modelPath);
            delegate = "CPU";
            scope.postMessage({ type: "ready", delegate });
            return;
          } catch (cpuError) {
            handLandmarker?.close();
            handLandmarker = undefined;
            const gpuMessage = gpuError instanceof Error ? gpuError.message : String(gpuError);
            const cpuMessage = cpuError instanceof Error ? cpuError.message : String(cpuError);
            const detail = `${wasmBase} · ${modelPath}: GPU (${gpuMessage}); CPU (${cpuMessage})`;
            errors.push(detail);
            console.error(`[MediaPipe Hands] Initialization attempt ${attempt} failed: ${detail}`);
          }
        }
      } catch (error) {
        const detail = `${wasmBase}: ${error instanceof Error ? error.message : String(error)}`;
        errors.push(detail);
        console.error(`[MediaPipe Hands] WASM attempt ${attempt} failed: ${detail}`);
      }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  throw new Error(`Hand Landmarker local and CDN initialization failed (${errors.join(" | ")})`);
}

scope.onmessage = async (event) => {
  const message = event.data;
  if (message.type === "initialize") {
    try {
      await initialize();
    } catch (error) {
      scope.postMessage({
        type: "init-error",
        message: error instanceof Error ? error.message : "Hand model initialization failed",
      });
    }
    return;
  }

  if (message.type === "frame") {
    const { id, bitmap, timestamp } = message;
    try {
      if (!handLandmarker) throw new Error("Hand landmark model is not initialized");
      const result = handLandmarker.detectForVideo(bitmap, timestamp);
      scope.postMessage({
        type: "hands",
        id,
        delegate,
        hands: result.landmarks.map((landmarks, index) => ({
          landmarks,
          handedness: result.handedness[index]?.[0]?.categoryName ?? "Unknown",
          confidence: result.handedness[index]?.[0]?.score ?? 0,
        })),
      });
    } catch (error) {
      scope.postMessage({
        type: "frame-error",
        id,
        message: error instanceof Error ? error.message : "Hand detection failed",
      });
    } finally {
      bitmap.close();
    }
  }
};
