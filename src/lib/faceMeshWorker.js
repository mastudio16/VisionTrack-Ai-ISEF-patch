import { FaceLandmarker, FilesetResolver } from "@mediapipe/tasks-vision";

const scope = self;
const wasmBase = new URL(
  `${import.meta.env.BASE_URL}models/face-mesh/`,
  scope.location.origin,
).href;
const modelAssetPath = new URL(
  `${import.meta.env.BASE_URL}models/face-mesh/face_landmarker.task`,
  scope.location.origin,
).href;

let faceLandmarker;
let delegate = "CPU";
let initializing;

async function initialize() {
  if (initializing) return initializing;
  initializing = (async () => {
    const wasmModuleUrl = new URL("vision_wasm_module_internal.js", wasmBase).href;
    await import(/* @vite-ignore */ wasmModuleUrl);
    const fileset = await FilesetResolver.forVisionTasks(wasmBase, true);
    const failures = [];

    for (const selectedDelegate of ["GPU", "CPU"]) {
      try {
        faceLandmarker = await FaceLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath, delegate: selectedDelegate },
          runningMode: "VIDEO",
          numFaces: 2,
          outputFaceBlendshapes: false,
        });
        delegate = selectedDelegate;
        scope.postMessage({ type: "ready", delegate });
        return;
      } catch (error) {
        faceLandmarker?.close();
        faceLandmarker = undefined;
        failures.push(`${selectedDelegate}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    throw new Error(`Local FaceLandmarker initialization failed (${failures.join(" | ")})`);
  })();
  return initializing;
}

scope.onmessage = async (event) => {
  const message = event.data;
  if (message.type === "initialize") {
    try {
      await initialize();
    } catch (error) {
      scope.postMessage({
        type: "init-error",
        message: error instanceof Error ? error.message : "Face mesh initialization failed",
      });
    }
    return;
  }

  if (message.type === "close") {
    faceLandmarker?.close();
    faceLandmarker = undefined;
    initializing = undefined;
    return;
  }

  if (message.type !== "frame") return;
  const { id, bitmap, timestamp } = message;
  try {
    if (!faceLandmarker) throw new Error("FaceLandmarker is not initialized");
    const result = faceLandmarker.detectForVideo(bitmap, timestamp);
    scope.postMessage({
      type: "landmarks",
      id,
      delegate,
      faces: result.faceLandmarks.map((landmarks) =>
        landmarks.map(({ x, y, z }) => ({ x, y, z })),
      ),
    });
  } catch (error) {
    scope.postMessage({
      type: "frame-error",
      id,
      message: error instanceof Error ? error.message : "Face mesh inference failed",
    });
  } finally {
    bitmap.close();
  }
};
