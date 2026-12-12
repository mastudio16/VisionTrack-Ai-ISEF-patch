import { FilesetResolver, HandLandmarker } from "@mediapipe/tasks-vision";

let handLandmarker;
let delegate = "CPU";

const scope = self;
const localWasmBase = new URL(
  `${import.meta.env.BASE_URL}models/mediapipe/wasm/`,
  scope.location.origin,
).href;
const fallbackWasmBase = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm/";
const modelAssetPath = new URL(
  `${import.meta.env.BASE_URL}models/hand_landmarker.task`,
  scope.location.origin,
).href;

async function loadFileset(basePath) {
  const wasmModuleUrl = new URL("vision_wasm_module_internal.js", basePath).href;
  await import(/* @vite-ignore */ wasmModuleUrl);
  return FilesetResolver.forVisionTasks(basePath, true);
}

async function createLandmarker(fileset, selectedDelegate) {
  const landmarker = await HandLandmarker.createFromOptions(fileset, {
    baseOptions: {
      modelAssetPath,
      delegate: selectedDelegate,
    },
    runningMode: "VIDEO",
    numHands: 2,
    minHandDetectionConfidence: 0.5,
    minHandPresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
  if (typeof OffscreenCanvas !== "undefined") {
    landmarker.detectForVideo(new OffscreenCanvas(224, 224), performance.now());
  }
  return landmarker;
}

async function initialize() {
  let fileset;
  try {
    fileset = await loadFileset(localWasmBase);
  } catch (localError) {
    try {
      fileset = await loadFileset(fallbackWasmBase);
    } catch (fallbackError) {
      const localMessage = localError instanceof Error ? localError.message : String(localError);
      const fallbackMessage = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      throw new Error(`Local MediaPipe WASM failed (${localMessage}); CDN fallback failed (${fallbackMessage})`);
    }
  }

  const options = (selectedDelegate) => ({
    baseOptions: {
      modelAssetPath,
      delegate: selectedDelegate,
    },
    runningMode: "VIDEO",
    numHands: 2,
    minHandDetectionConfidence: 0.5,
    minHandPresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });

  try {
    handLandmarker = await createLandmarker(fileset, "GPU");
    delegate = "GPU";
  } catch (gpuError) {
    handLandmarker?.close();
    try {
      handLandmarker = await createLandmarker(fileset, "CPU");
    } catch (cpuError) {
      const gpuMessage = gpuError instanceof Error ? gpuError.message : String(gpuError);
      const cpuMessage = cpuError instanceof Error ? cpuError.message : String(cpuError);
      throw new Error(`Hand Landmarker GPU and CPU initialization failed (${gpuMessage}; ${cpuMessage})`);
    }
    delegate = "CPU";
  }

  scope.postMessage({ type: "ready", delegate });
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
