import { FilesetResolver, HandLandmarker } from "@mediapipe/tasks-vision";

let handLandmarker;
let delegate = "CPU";

const scope = self;

async function initialize() {
  const wasmModuleUrl = new URL(
    "/models/mediapipe/wasm/vision_wasm_module_internal.js",
    scope.location.origin,
  ).href;
  await import(/* @vite-ignore */ wasmModuleUrl);
  const fileset = await FilesetResolver.forVisionTasks("/models/mediapipe/wasm", true);
  const options = (selectedDelegate) => ({
    baseOptions: {
      modelAssetPath: "/models/hand_landmarker.task",
      delegate: selectedDelegate,
    },
    runningMode: "VIDEO",
    numHands: 2,
    minHandDetectionConfidence: 0.5,
    minHandPresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });

  try {
    handLandmarker = await HandLandmarker.createFromOptions(fileset, options("GPU"));
    delegate = "GPU";
  } catch {
    handLandmarker?.close();
    handLandmarker = await HandLandmarker.createFromOptions(fileset, options("CPU"));
    delegate = "CPU";
  }

  if (typeof OffscreenCanvas !== "undefined") {
    handLandmarker.detectForVideo(new OffscreenCanvas(224, 224), performance.now());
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
