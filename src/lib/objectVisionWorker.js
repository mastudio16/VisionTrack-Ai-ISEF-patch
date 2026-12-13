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
const SMALL_OBJECT_CLASSES = new Set([
  "cell phone",
  "cup",
  "bottle",
  "book",
  "laptop",
  "backpack",
  "keyboard",
  "mouse",
  "remote",
]);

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
      scoreThreshold: 0.25,
      maxResults: 20,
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

function intersectionOverUnion(a, b) {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  const union = a.width * a.height + b.width * b.height - intersection;
  return union > 0 ? intersection / union : 0;
}

function mapDetections(
  detections,
  offsetX,
  offsetY,
  frameWidth,
  frameHeight,
  inputWidth,
  inputHeight,
) {
  return detections.flatMap((detection) => {
    const box = detection.boundingBox;
    const category = detection.categories[0];
    if (!box || !category) return [];
    const className = category.categoryName || category.displayName || "object";
    const minimumScore = SMALL_OBJECT_CLASSES.has(className.toLowerCase()) ? 0.26 : 0.25;
    if (category.score < minimumScore) return [];
    const scaleX = frameWidth / inputWidth;
    const scaleY = frameHeight / inputHeight;
    return [{
      bbox: {
        x: (box.originX + offsetX) * scaleX,
        y: (box.originY + offsetY) * scaleY,
        width: box.width * scaleX,
        height: box.height * scaleY,
      },
      className,
      score: category.score,
    }];
  });
}

function suppressDuplicates(objects) {
  const kept = [];
  for (const object of [...objects].sort((a, b) => b.score - a.score)) {
    if (kept.some((candidate) =>
      candidate.className === object.className
      && intersectionOverUnion(candidate.bbox, object.bbox) > 0.45,
    )) continue;
    kept.push(object);
  }
  return kept;
}

scope.onmessage = async (event) => {
  const message = event.data;
  if (message.type === "initialize") {
    await initialize();
    return;
  }

  if (message.type !== "frame") return;
  const { id, bitmap, timestamp, includeCenterCrop, frameWidth, frameHeight } = message;
  try {
    if (!objectDetector) throw new Error("EfficientDet object model is not initialized");
    const objects = mapDetections(
      objectDetector.detectForVideo(bitmap, timestamp).detections,
      0,
      0,
      frameWidth,
      frameHeight,
      bitmap.width,
      bitmap.height,
    );
    if (includeCenterCrop) {
      const cropWidth = Math.max(1, Math.round(bitmap.width * 0.55));
      const cropHeight = Math.max(1, Math.round(bitmap.height * 0.55));
      const cropX = Math.round((bitmap.width - cropWidth) / 2);
      const cropY = Math.round((bitmap.height - cropHeight) / 2);
      let crop;
      try {
        crop = await createImageBitmap(bitmap, cropX, cropY, cropWidth, cropHeight);
        const cropDetections = objectDetector.detectForVideo(crop, timestamp + 0.01).detections;
        objects.push(...mapDetections(
          cropDetections,
          cropX,
          cropY,
          frameWidth,
          frameHeight,
          bitmap.width,
          bitmap.height,
        ));
      } catch (error) {
        console.warn(`[EfficientDet] Center-crop pass failed; retaining full-frame detections: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        crop?.close();
      }
    }
    scope.postMessage({ type: "objects", id, objects: suppressDuplicates(objects) });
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
