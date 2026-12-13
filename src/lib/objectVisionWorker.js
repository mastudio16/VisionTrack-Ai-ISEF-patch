import { FilesetResolver, ObjectDetector } from "@mediapipe/tasks-vision";

let objectDetector;
let delegate = "CPU";

const scope = self;
const wasmBase = new URL(
  `${import.meta.env.BASE_URL}models/object-detector/`,
  scope.location.origin,
).href;
const modelAssetPath = new URL(
  `${import.meta.env.BASE_URL}models/object-detector/efficientdet_lite0.tflite`,
  scope.location.origin,
).href;

async function loadFileset() {
  const wasmModuleUrl = new URL("vision_wasm_module_internal.js", wasmBase).href;
  await import(/* @vite-ignore */ wasmModuleUrl);
  return FilesetResolver.forVisionTasks(wasmBase, true);
}

async function initialize() {
  try {
    const fileset = await loadFileset();
    const options = {
      runningMode: "VIDEO",
      scoreThreshold: 0.38,
      maxResults: 15,
    };

    try {
      if (typeof OffscreenCanvas === "undefined") throw new Error("OffscreenCanvas is unavailable");
      objectDetector = await ObjectDetector.createFromOptions(fileset, {
        ...options,
        baseOptions: { modelAssetPath, delegate: "GPU" },
        canvas: new OffscreenCanvas(1, 1),
      });
      delegate = "GPU";
    } catch (gpuError) {
      console.error(
        `[EfficientDet] GPU initialization failed: ${gpuError instanceof Error ? gpuError.message : String(gpuError)}; retrying on CPU.`,
      );
      objectDetector?.close();
      objectDetector = await ObjectDetector.createFromOptions(fileset, {
        ...options,
        baseOptions: { modelAssetPath, delegate: "CPU" },
      });
      delegate = "CPU";
    }

    if (typeof OffscreenCanvas !== "undefined") {
      objectDetector.detectForVideo(new OffscreenCanvas(128, 128), performance.now());
    }
    scope.postMessage({ type: "ready", delegate });
  } catch (error) {
    objectDetector?.close();
    objectDetector = undefined;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[EfficientDet] Local initialization failed: ${message}`);
    scope.postMessage({ type: "init-error", message });
  }
}

scope.onmessage = async (event) => {
  const message = event.data;
  if (message.type === "initialize") {
    await initialize();
    return;
  }

  if (message.type !== "frame") return;
  const { id, bitmap, timestamp } = message;
  try {
    if (!objectDetector) throw new Error("EfficientDet object model is not initialized");
    const result = objectDetector.detectForVideo(bitmap, timestamp);
    const objects = result.detections.flatMap((detection) => {
      const box = detection.boundingBox;
      const category = detection.categories[0];
      if (!box || !category || category.score < 0.38) return [];
      return [{
        bbox: {
          x: box.originX,
          y: box.originY,
          width: box.width,
          height: box.height,
        },
        className: category.categoryName || category.displayName || "object",
        score: category.score,
      }];
    });
    scope.postMessage({ type: "objects", id, objects });
  } catch (error) {
    scope.postMessage({
      type: "frame-error",
      id,
      message: error instanceof Error ? error.message : "Object detection failed",
    });
  } finally {
    bitmap.close();
  }
};
