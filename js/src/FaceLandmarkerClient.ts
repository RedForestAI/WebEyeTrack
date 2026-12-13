import { FaceLandmarker, FilesetResolver, FaceLandmarkerResult } from "@mediapipe/tasks-vision";

// References
// https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker/web_js#video

export interface FaceLandmarkerClientOptions {
  // 'IMAGE' runs face detection + landmarks on every frame. 'VIDEO' tracks the
  // face across frames and only re-runs detection when tracking is lost.
  runningMode?: 'IMAGE' | 'VIDEO';
  // Run the blendshape model too (not needed for gaze estimation).
  outputFaceBlendshapes?: boolean;
}

export default class FaceLandmarkerClient {
  private faceLandmarker: any;
  private runningMode: 'IMAGE' | 'VIDEO' = 'IMAGE';
  private lastVideoTimestamp = -1;

  constructor() {
  }

  async initialize(options: FaceLandmarkerClientOptions = {}) {
    this.runningMode = options.runningMode ?? 'IMAGE';
    const filesetResolver = await FilesetResolver.forVisionTasks(
      "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/wasm"
    );
    this.faceLandmarker = await FaceLandmarker.createFromOptions(filesetResolver, {
      baseOptions: {
        modelAssetPath: `https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task`,
        delegate: "GPU",
      },
      outputFaceBlendshapes: options.outputFaceBlendshapes ?? true,
      outputFacialTransformationMatrixes: true,
      runningMode: this.runningMode,
      numFaces: 1,
    });
  }

  async processFrame(frame: ImageData | ImageBitmap): Promise<FaceLandmarkerResult | null> {
    if (!this.faceLandmarker) {
      console.error("FaceLandmarker is not loaded yet.");
      return null;
    }

    let result: FaceLandmarkerResult;
    if (this.runningMode === 'VIDEO') {
      // VIDEO mode needs strictly increasing timestamps; use the worker's own
      // clock so looping/replayed video sources stay valid.
      let ts = performance.now();
      if (ts <= this.lastVideoTimestamp) ts = this.lastVideoTimestamp + 1;
      this.lastVideoTimestamp = ts;
      result = this.faceLandmarker.detectForVideo(frame, ts);
    } else {
      result = await this.faceLandmarker.detect(frame);
    }
    return result;
  }

  close() {
    this.faceLandmarker?.close?.();
    this.faceLandmarker = null;
  }
}
