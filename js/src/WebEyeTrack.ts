import { FaceLandmarkerResult, NormalizedLandmark, Matrix as MediaPipeMatrix } from "@mediapipe/tasks-vision";
import * as tf from '@tensorflow/tfjs';
import { Matrix } from 'ml-matrix';

import { Point, GazeResult } from "./types";
import BlazeGaze from "./BlazeGaze";
import { CpuGazeMlp } from "./cpuGazeMlp";
import FaceLandmarkerClient from "./FaceLandmarkerClient";
import { 
  computeFaceOrigin3D, 
  createIntrinsicsMatrix, 
  createPerspectiveMatrix, 
  translateMatrix, 
  faceReconstruction, 
  estimateFaceWidth, 
  getHeadVector, 
  obtainEyePatch, 
  obtainEyePatchDirect,
  eyePatchSourceRect,
  FrameRegion,
  computeEAR,
  computeAffineMatrixML,
} from "./utils/mathUtils";
import { KalmanFilter2D } from "./utils/filter";
import { EfficiencyOptions, resolveOptions } from "./config";

// Reference
// https://mediapipe-studio.webapps.google.com/demo/face_landmarker

interface SupportX {
  // Encoder features of the eye patches. The CNN encoder is frozen during
  // calibration, so its features are computed once per support point and
  // fine-tuning only runs the small gaze MLP (identical result, ~1000x less
  // work). Kept on the CPU: the padded batch is then built without any GPU op
  // whose shape depends on the number of points (each new shape compiles shaders).
  features: Float32Array;  // [rows * dim]
  rows: number;
  dim: number;
  headVectors: number[][];
  faceOrigins3D: number[][];
}

// Mean-of-samples grey thumbnail (outW x outH) of a rectangle of an image.
function regionThumb(img: ImageData, x: number, y: number, w: number, h: number, outW = 16, outH = 8): Float32Array {
  const out = new Float32Array(outW * outH);
  const d = img.data;
  const S = 3; // samples per cell side
  for (let j = 0; j < outH; j++) {
    for (let i = 0; i < outW; i++) {
      let sum = 0;
      for (let b = 0; b < S; b++) {
        const py = Math.min(img.height - 1, Math.max(0, Math.floor(y + ((j + (b + 0.5) / S) * h) / outH)));
        for (let a = 0; a < S; a++) {
          const px = Math.min(img.width - 1, Math.max(0, Math.floor(x + ((i + (a + 0.5) / S) * w) / outW)));
          const k = (py * img.width + px) * 4;
          sum += 0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2];
        }
      }
      out[j * outW + i] = sum / (S * S);
    }
  }
  return out;
}

function meanAbsDiff(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

export default class WebEyeTrack {
  
  // Instance variables
  private blazeGaze: BlazeGaze;
  private faceLandmarkerClient: FaceLandmarkerClient;
  private faceWidthComputed: boolean = false;
  private faceWidthCm: number = -1;
  private perspectiveMatrixSet: boolean = false;
  private perspectiveMatrix: Matrix = new Matrix(4, 4);
  private intrinsicsMatrixSet: boolean = false;
  private intrinsicsMatrix: Matrix = new Matrix(3, 3);
  // Affine calibration correction [[a, b, c], [d, e, f]], applied to the
  // gaze output on the CPU after readback (no GPU ops, no shader compiles)
  private affine: number[][] | null = null;
  private cpuMlp: CpuGazeMlp | null = null;
  private kalmanFilter: KalmanFilter2D;
  private roiCanvas: OffscreenCanvas | null = null;
  private roiCtx: OffscreenCanvasRenderingContext2D | null = null;

  // Landmark reuse (options.landmarkHz > 0)
  private cachedLandmarks: FaceLandmarkerResult | null = null;
  private lastLandmarkTime = -Infinity;
  private guardRef: Float32Array | null = null;

  // Public variables
  public loaded: boolean = false;
  public latestMouseClick: { x: number, y: number, timestamp: number } | null = null;
  public latestGazeResult: GazeResult | null = null;
  public calibData: {
    supportX: SupportX[],
    supportY: number[][][],
    timestamps: number[],
    ptType: ('calib' | 'click')[]
  } = {
    supportX: [],
    supportY: [],
    timestamps: [],
    ptType: []
  };

  // Configuration
  public maxPoints: number = 5;
  public clickTTL: number = 60; // Time-to-live for click points in seconds
  public clickDebounceMs: number = 300;
  public readonly options: EfficiencyOptions;

  // Hardware-independent work counters (for benchmarking)
  public work = {
    faceLandmarkerCalls: 0,  // MediaPipe FaceLandmarker invocations
    gazeModelCalls: 0,       // BlazeGaze forward passes (inference only)
    readbackBytes: 0,        // pixels read back from the GPU in the worker
    warpPixels: 0,           // pixels written by the CPU eye-patch warp/crop
    landmarkReuses: 0,       // frames that reused earlier landmarks
    landmarkGuardTriggers: 0 // early landmark runs forced by the guard
  };

  constructor(
      maxPoints: number = 5,
      clickTTL: number = 60, // Time-to-live for click points in seconds
      options?: Partial<EfficiencyOptions>
    ) {
    this.options = resolveOptions(options);

    // Initialize services
    this.blazeGaze = new BlazeGaze();
    this.faceLandmarkerClient = new FaceLandmarkerClient();
    this.kalmanFilter = new KalmanFilter2D();
    
    // Storing configs
    this.maxPoints = maxPoints;
    this.clickTTL = clickTTL;
  }

  async initialize(baseUrl?: string, calibrationWarmUp: boolean = true): Promise<void> {
    await this.faceLandmarkerClient.initialize({
      runningMode: this.options.mediapipeRunningMode,
      outputFaceBlendshapes: this.options.mediapipeBlendshapes,
    });
    await this.blazeGaze.loadModel(baseUrl);
    if (calibrationWarmUp) await this.warmUpCalibration();
    this.loaded = true;
  }

  pruneCalibData() {
    // Keep the last maxPoints points, and drop 'click' points older than the TTL.
    const n = this.calibData.timestamps.length;
    const now = Date.now();
    const ttl = this.clickTTL * 1000;
    const keep = this.calibData.timestamps.map((t, i) =>
      i >= n - this.maxPoints && (now - t <= ttl || this.calibData.ptType[i] !== 'click'));
    this.calibData.supportX = this.calibData.supportX.filter((_, i) => keep[i]);
    this.calibData.supportY = this.calibData.supportY.filter((_, i) => keep[i]);
    this.calibData.timestamps = this.calibData.timestamps.filter((_, i) => keep[i]);
    this.calibData.ptType = this.calibData.ptType.filter((_, i) => keep[i]);
  }

  async handleClick(x: number, y: number): Promise<void> {
    console.log(`🖱️ Global click at: (${x}, ${y}), ${this.loaded}`);

    // Debounce clicks (calibration updates are cheap, so a click stream works).
    // Ignored clicks do not restart the debounce window.
    if (this.latestMouseClick && (Date.now() - this.latestMouseClick.timestamp < this.clickDebounceMs)) {
      console.log("🖱️ Click ignored due to debounce");
      return;
    }

    // Avoid pts that are too close to the last click
    if (this.latestMouseClick &&
        Math.abs(x - this.latestMouseClick.x) < 0.05 &&
        Math.abs(y - this.latestMouseClick.y) < 0.05) {
      console.log("🖱️ Click ignored due to proximity to last click");
      return;
    }

    this.latestMouseClick = { x, y, timestamp: Date.now() };

    if (this.loaded && this.latestGazeResult) {
      // Adapt the model based on the click position
      await this.adapt(
        [this.latestGazeResult?.eyePatch as ImageData],
        [this.latestGazeResult?.headVector as number[]],
        [this.latestGazeResult?.faceOrigin3D as number[]],
        [[x, y]]
      );
    }
  }

  computeFaceOrigin3D(frame: ImageData, normFaceLandmarks: Point[], faceLandmarks: Point[], faceRT: Matrix): number[] {

    // Estimate the face width in centimeters if not set
    if (this.faceWidthComputed === false) {
      this.faceWidthCm = estimateFaceWidth(faceLandmarks);
      this.faceWidthComputed = true;
    }

    // Perform 3D face reconstruction and determine the pose in 3d cm space
    const [metricTransform, metricFace] = faceReconstruction(
      this.perspectiveMatrix,
      normFaceLandmarks as [number, number][],
      faceRT,
      this.intrinsicsMatrix,
      this.faceWidthCm,
      frame.width,
      frame.height,
      this.latestGazeResult?.faceOrigin3D?.[2] ?? 60
    );

    // Lastly, compute the gaze origins in 3D space using the metric face
    const faceOrigin3D = computeFaceOrigin3D(
      metricFace
    );

    // return faceOrigin3D;
    return faceOrigin3D;
  }

  prepareInput(
    frame: ImageData,
    result: FaceLandmarkerResult,
    region?: FrameRegion
  ):  [ImageData, number[], number[]] {

    // Get the dimensions of the video frame (the full frame, even when only a
    // region of it was read back)
    const width = region ? region.fullWidth : frame.width;
    const height = region ? region.fullHeight : frame.height;

    // If perspective matrix is not set, initialize it
    if (!this.perspectiveMatrixSet) {
      const aspectRatio = width / height;
      this.perspectiveMatrix = createPerspectiveMatrix(aspectRatio);
      this.perspectiveMatrixSet = true;
    }

    // If intrinsics matrix is not set, initialize it
    if (!this.intrinsicsMatrixSet) {
      this.intrinsicsMatrix = createIntrinsicsMatrix(width, height);
    }

    // Convert the normalized landmarks to non-normalized coordinates
    const landmarks = result.faceLandmarks[0];
    const landmarks2d: Point[] = landmarks.map((landmark: NormalizedLandmark) => {
      return [
        Math.floor(landmark.x * width),
        Math.floor(landmark.y * height),
      ];
    });

    // Convert from MediaPipeMatrix to ml-matrix Matrix
    const faceRT = translateMatrix(result.facialTransformationMatrixes[0]);

    // First, extract the eye patch
    const direct = this.options.eyePatchWarp === 'direct' || !!region;
    // two-pass: 512x512 warp + strip crop + 512x128 resize; direct: 512x128
    this.work.warpPixels += direct ? 512 * 128 : 512 * 512 + 512 * 128 + 512 * 128;
    const eyePatch = direct
      ? obtainEyePatchDirect(frame, landmarks2d, undefined, undefined, undefined, region)
      : obtainEyePatch(
        frame,
        landmarks2d,
      );

    // Second, compute the face origin in 3D space
    const face_origin_3d = this.computeFaceOrigin3D(
      { width, height } as ImageData,
      landmarks.map((l: NormalizedLandmark) => [l.x, l.y]),
      landmarks2d,
      faceRT
    )

    // Third, compute the head vector
    const head_vector = getHeadVector(
      faceRT
    );

    return [
      eyePatch,
      head_vector,
      face_origin_3d
    ];
  }

  async adapt(
    eyePatches: ImageData[],
    headVectors: number[][],
    faceOrigins3D: number[][],
    normPogs: number[][],
    stepsInner: number = 1,
    innerLR: number = 1e-5,
    ptType: 'calib' | 'click' = 'calib'
  ): Promise<void> {
    // Calibration runs on a CPU copy of the gaze MLP (see cpuGazeMlp.ts); the
    // GPU only encodes the new eye patch(es), with the same ops as a frame.
    if (!this.cpuMlp) this.cpuMlp = await CpuGazeMlp.fromVariables(this.blazeGaze.mlpVariables());

    // New support point(s): frozen-encoder features, read back asynchronously
    const features: Float32Array[] = [];
    for (const patch of eyePatches) features.push(await this.encodePatch(patch));
    const dim = features[0].length;
    const flat = new Float32Array(features.length * dim);
    features.forEach((f, i) => flat.set(f, i * dim));
    this.pruneCalibData();  // before appending, as before: up to maxPoints + 1 points
    this.calibData.supportX.push({ features: flat, rows: features.length, dim, headVectors, faceOrigins3D });
    this.calibData.supportY.push(normPogs);
    this.calibData.timestamps.push(Date.now());
    this.calibData.ptType.push(ptType);

    // MLP inputs: concat[features, head vector, face origin], as in the model
    const xs: Float32Array[] = [];
    for (const p of this.calibData.supportX) {
      for (let j = 0; j < p.rows; j++) {
        const x = new Float32Array(p.dim + 6);
        x.set(p.features.subarray(j * p.dim, (j + 1) * p.dim), 0);
        x.set(p.headVectors[j], p.dim);
        x.set(p.faceOrigins3D[j], p.dim + 3);
        xs.push(x);
      }
    }
    const ys = this.calibData.supportY.flat();

    // Affine correction from the current predictions to the click positions
    if (xs.length > 3) {
      this.affine = computeAffineMatrixML(this.cpuMlp.predict(xs), ys);
    }

    // Fine-tune the gaze MLP (the encoder is frozen), then upload the weights
    const loss = this.cpuMlp.fit(xs, ys, this.affine, stepsInner, innerLR);
    this.cpuMlp.writeTo(this.blazeGaze.mlpVariables());
    console.log(`Loss = ${loss.toFixed(4)}`);
  }

  // Does once, while loading, what the first calibration click would do for
  // the first time on the GPU: upload MLP weights (unchanged values) and run
  // the model and the encoder, so their shaders are compiled before tracking.
  private async warmUpCalibration(): Promise<void> {
    const vars = this.blazeGaze.mlpVariables();
    this.cpuMlp = await CpuGazeMlp.fromVariables(vars);
    this.cpuMlp.writeTo(vars);
    await this.blazeGaze.warmUp();
  }

  // Frozen-encoder features of one eye patch. Uses the same preprocessing ops
  // and shapes as a frame, so no new GPU shaders are compiled.
  private async encodePatch(patch: ImageData): Promise<Float32Array> {
    const feats = tf.tidy(() => {
      const input = tf.browser.fromPixels(patch).toFloat().expandDims(0);
      return this.blazeGaze.encode(input.div(tf.scalar(255.0)));
    });
    const data = (await feats.data()) as Float32Array;
    feats.dispose();
    return data;
  }

  // Reads back only the part of an ImageBitmap frame the eye-patch warp needs.
  private readFaceRegion(bitmap: ImageBitmap, result: FaceLandmarkerResult): [ImageData, FrameRegion] {
    const w = bitmap.width;
    const h = bitmap.height;
    const landmarks2d: Point[] = result.faceLandmarks[0].map((l: NormalizedLandmark) => [
      Math.floor(l.x * w),
      Math.floor(l.y * h),
    ]);
    const r = eyePatchSourceRect(landmarks2d, w, h);
    if (!this.roiCanvas || !this.roiCtx) {
      this.roiCanvas = new OffscreenCanvas(r.width, r.height);
      this.roiCtx = this.roiCanvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
    }
    if (this.roiCanvas.width < r.width || this.roiCanvas.height < r.height) {
      this.roiCanvas.width = Math.max(this.roiCanvas.width, r.width);
      this.roiCanvas.height = Math.max(this.roiCanvas.height, r.height);
    }
    this.roiCtx.drawImage(bitmap, r.x, r.y, r.width, r.height, 0, 0, r.width, r.height);
    const pixels = this.roiCtx.getImageData(0, 0, r.width, r.height);
    this.work.readbackBytes += r.width * r.height * 4;
    return [pixels, { x: r.x, y: r.y, fullWidth: w, fullHeight: h }];
  }

  async step(input: ImageData | ImageBitmap, timestamp: number): Promise<GazeResult> {
    const isBitmap = typeof ImageBitmap !== 'undefined' && input instanceof ImageBitmap;
    try {
      return await this.stepInner(input, isBitmap, timestamp);
    } finally {
      if (isBitmap) (input as ImageBitmap).close();
    }
  }

  // Runs the face-landmark model, or reuses the latest landmarks when
  // options.landmarkHz says it is not due yet.
  private async landmarks(input: ImageData | ImageBitmap, isBitmap: boolean, now: number):
      Promise<{ result: FaceLandmarkerResult | null, pixels?: ImageData, region?: FrameRegion, ran: boolean }> {
    const hz = this.options.landmarkHz;
    const cached = this.cachedLandmarks;
    if (hz > 0 && cached && now - this.lastLandmarkTime < 1000 / hz) {
      // Read the eye region of the current frame using the cached landmarks
      const [pixels, region] = isBitmap
        ? this.readFaceRegion(input as ImageBitmap, cached)
        : [input as ImageData, undefined];
      if (!this.options.landmarkGuard || !this.guardRef) {
        this.work.landmarkReuses++;
        return { result: cached, pixels, region, ran: false };
      }
      const thumb = this.guardThumb(pixels, region, cached);
      const diff = meanAbsDiff(thumb, this.guardRef);
      if (diff <= (this.options.landmarkGuardThreshold ?? 10)) {
        this.work.landmarkReuses++;
        return { result: cached, pixels, region, ran: false };
      }
      this.work.landmarkGuardTriggers++;
    }

    this.work.faceLandmarkerCalls++;
    const result = await this.faceLandmarkerClient.processFrame(input) as FaceLandmarkerResult | null;
    const found = !!result?.faceLandmarks?.length;
    this.cachedLandmarks = found ? result : null;
    this.lastLandmarkTime = now;
    this.guardRef = null;
    if (!found) return { result, ran: true };
    let pixels: ImageData | undefined, region: FrameRegion | undefined;
    if (isBitmap) [pixels, region] = this.readFaceRegion(input as ImageBitmap, result!);
    if (hz > 0 && this.options.landmarkGuard) {
      this.guardRef = this.guardThumb(pixels ?? (input as ImageData), region, result!);
    }
    return { result, pixels, region, ran: true };
  }

  // 16x8 grey thumbnail of the eye-patch source rectangle (frame coordinates
  // taken from the given landmarks; the image may be a region of the frame).
  private guardThumb(img: ImageData, region: FrameRegion | undefined, result: FaceLandmarkerResult): Float32Array {
    const fw = region ? region.fullWidth : img.width;
    const fh = region ? region.fullHeight : img.height;
    const ox = region ? region.x : 0;
    const oy = region ? region.y : 0;
    const lm: Point[] = result.faceLandmarks[0].map((l: NormalizedLandmark) => [Math.floor(l.x * fw), Math.floor(l.y * fh)]);
    const r = eyePatchSourceRect(lm, fw, fh);
    return regionThumb(img, r.x - ox, r.y - oy, r.width, r.height);
  }

  private async stepInner(input: ImageData | ImageBitmap, isBitmap: boolean, timestamp: number): Promise<GazeResult> {
    const tic1 = performance.now();
    const lm = await this.landmarks(input, isBitmap, tic1);
    let result = lm.result;
    const tic2 = performance.now();
    // result = null; // For testing purposes, we can set result to null to simulate no face detected
    if (!result || !result.faceLandmarks || result.faceLandmarks.length === 0) {
      return {
        facialLandmarks: [],
        faceRt: {rows: 0, columns: 0, data: []}, // Placeholder for face transformation matrix
        faceBlendshapes: [],
        eyePatch: new ImageData(1, 1), // Placeholder for eye patch
        headVector: [0, 0, 0], // Placeholder for head vector
        faceOrigin3D: [0, 0, 0], // Placeholder for face
        metric_transform: {rows: 3, columns: 3, data: [1, 0, 0, 1, 0, 0, 1, 0, 0]}, // Placeholder for metric transform
        gazeState: 'closed', // Default to closed state if no landmarks
        normPog: [0, 0], // Placeholder for normalized point of gaze
        durations: {
          faceLandmarker: tic2 - tic1,
          prepareInput: 0,
          blazeGaze: 0,
          kalmanFilter: 0,
          total: tic2 - tic1
        },
        timestamp: timestamp // Include the timestamp
      };
    }

    // Perform preprocessing to obtain the eye patch, head_vector, and face_origin_3d
    let eyePatch: ImageData, headVector: number[], faceOrigin3D: number[];
    if (isBitmap) {
      [eyePatch, headVector, faceOrigin3D] = this.prepareInput(lm.pixels!, result, lm.region);
    } else {
      [eyePatch, headVector, faceOrigin3D] = this.prepareInput(input as ImageData, result);
    }
    const tic3 = performance.now();

    // Compute the EAR ratio to determine if the eyes are open or closed
    let gaze_state: 'open' | 'closed' = 'open';
    const leftEAR = computeEAR(result.faceLandmarks[0], 'left');
    const rightEAR = computeEAR(result.faceLandmarks[0], 'right');
    if ( leftEAR < 0.2 || rightEAR < 0.2) {
      gaze_state = 'closed';
    }
    // gaze_state = 'closed';

    // If 'closed' return (0, 0) 
    if (gaze_state === 'closed') {
      return {
        facialLandmarks: result.faceLandmarks[0],
        faceRt: result.facialTransformationMatrixes[0],
        faceBlendshapes: result.faceBlendshapes,
        eyePatch: eyePatch,
        headVector: headVector,
        faceOrigin3D: faceOrigin3D,
        metric_transform: {rows: 3, columns: 3, data: [1, 0, 0, 1, 0, 0, 1, 0, 0]}, // Placeholder, should be computed
        gazeState: gaze_state,
        normPog: [0, 0],
        durations: {
          faceLandmarker: tic2 - tic1,
          prepareInput: tic3 - tic2,
          blazeGaze: 0, // No BlazeGaze inference if eyes are closed
          kalmanFilter: 0, // No Kalman filter step if eyes are closed
          total: tic3 - tic1
        },
        timestamp: timestamp // Include the timestamp
      };
    }

    const [predNormPog, tic4] = tf.tidy(() => {

      // Perform the gaze estimation via BlazeGaze Model (tensorflow.js)
      const inputTensor = tf.browser.fromPixels(eyePatch).toFloat().expandDims(0);

      // Divide the inputTensor by 255 to normalize pixel values
      const normalizedInputTensor = inputTensor.div(tf.scalar(255.0));
      const headVectorTensor = tf.tensor2d(headVector, [1, 3]);
      const faceOriginTensor = tf.tensor2d(faceOrigin3D, [1, 3]);
      this.work.gazeModelCalls++;
      let outputTensor = this.blazeGaze.predict(normalizedInputTensor, headVectorTensor, faceOriginTensor);
      tf.dispose([inputTensor, normalizedInputTensor, headVectorTensor, faceOriginTensor]);
      const tic4 = performance.now();

      // Extract the 2D gaze point data from the output tensor
      if (!outputTensor || outputTensor.shape.length === 0) {
        throw new Error("BlazeGaze model did not return valid output");
      }
      return [outputTensor, tic4];
    });

    let normPog: number[][];
    if (this.options.gpuReadback === 'async') {
      const flat = await predNormPog.data();
      normPog = [[flat[0], flat[1]]];
    } else {
      normPog = predNormPog.arraySync() as number[][];
    }
    tf.dispose(predNormPog);
    if (this.affine) {
      const [x, y] = normPog[0], A = this.affine;
      normPog = [[A[0][0] * x + A[0][1] * y + A[0][2], A[1][0] * x + A[1][1] * y + A[1][2]]];
    }
    const ticReadback = performance.now();

    // Apply Kalman filter to smooth the gaze point
    const kalmanOutput = this.kalmanFilter.step(normPog[0]);
    const tic5 = performance.now();

    // Clip the output to the range of [-0.5, 0.5]
    kalmanOutput[0] = Math.max(-0.5, Math.min(0.5, kalmanOutput[0]));
    kalmanOutput[1] = Math.max(-0.5, Math.min(0.5, kalmanOutput[1]));

    // Log the timings
    const durations = {
      faceLandmarker: tic2 - tic1,
      prepareInput: tic3 - tic2,
      blazeGaze: tic4 - tic3,
      gpuReadback: ticReadback - tic4,
      kalmanFilter: tic5 - ticReadback,
      total: tic5 - tic1
    };

    // Return GazeResult
    let gaze_result: GazeResult = {
      facialLandmarks: result.faceLandmarks[0],
      faceRt: result.facialTransformationMatrixes[0],
      faceBlendshapes: result.faceBlendshapes,
      eyePatch: eyePatch,
      headVector: headVector,
      faceOrigin3D: faceOrigin3D,
      metric_transform: {rows: 3, columns: 3, data: [1, 0, 0, 1, 0, 0, 1, 0, 0]}, // Placeholder, should be computed
      gazeState: gaze_state,
      normPog: kalmanOutput,
      durations: durations,
      timestamp: timestamp
    };

    // Debug: Printout the tf.Memory
    // console.log(`[WebEyeTrack] tf.Memory: ${JSON.stringify(tf.memory().numTensors)} tensors, ${JSON.stringify(tf.memory().unreliable)} unreliable, ${JSON.stringify(tf.memory().numBytes)} bytes`);

    // Update the latest gaze result
    this.latestGazeResult = gaze_result;
    return gaze_result;
  }
}