import { access, copyFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const taskWasm = resolve(root, "node_modules/@mediapipe/tasks-vision/wasm");
const requiredAssets = [
  ["vision_wasm_module_internal.js", "public/models/hands/vision_wasm_module_internal.js"],
  ["vision_wasm_module_internal.wasm", "public/models/hands/vision_wasm_module_internal.wasm"],
  ["vision_wasm_module_internal.js", "public/models/object-detector/vision_wasm_module_internal.js"],
  ["vision_wasm_module_internal.wasm", "public/models/object-detector/vision_wasm_module_internal.wasm"],
  ["vision_wasm_module_internal.js", "public/models/face-mesh/vision_wasm_module_internal.js"],
  ["vision_wasm_module_internal.wasm", "public/models/face-mesh/vision_wasm_module_internal.wasm"],
];

for (const [sourceName, targetPath] of requiredAssets) {
  const source = resolve(taskWasm, sourceName);
  const target = resolve(root, targetPath);
  await access(source);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target);
}

for (const [sourcePath, targetPath] of [
  ["public/models/hand_landmarker.task", "public/models/hands/hand_landmarker.task"],
  ["public/models/efficientdet_lite0.tflite", "public/models/object-detector/efficientdet_lite0.tflite"],
]) {
  const source = resolve(root, sourcePath);
  const target = resolve(root, targetPath);
  await access(source);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target);
}

await access(resolve(root, "public/models/face-mesh/face_landmarker.task"));

console.log("Verified bundled MediaPipe Hands, Object Detector, and FaceLandmarker assets.");
