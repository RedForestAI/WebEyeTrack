import WebcamClient from "./WebcamClient";
import { GazeResult } from "./types";
import { EfficiencyOptions, resolveOptions } from "./config";
import { AdaptiveScheduler, eyeRectFromLandmarks } from "./scheduler";

// @ts-ignore
import WebEyeTrackWorker from "worker-loader?inline=no-fallback!./WebEyeTrackWorker.ts";

export interface WebEyeTrackProxyOptions {
  // Compute/energy options; omitted fields keep the original behaviour.
  efficiency?: Partial<EfficiencyOptions>;
  // Recalibrate on every click on the page (the original behaviour).
  clickCalibration?: boolean;
  // Frame source: the webcam (default) or a video file to replay.
  source?: { type: 'webcam' } | { type: 'video', src: string, loop?: boolean };
  // URL of the folder that contains web/model.json. Defaults to the page's
  // own folder.
  modelBaseUrl?: string;
  // Prepare calibration while loading (default true), so the first
  // calibration click does not stall tracking. Benchmarks that never
  // calibrate can turn it off to keep the measured inference path unchanged.
  calibrationWarmUp?: boolean;
}

export interface ProxyStats {
  posted: number;        // frames sent to the worker
  results: number;       // gaze results received
  gatedBusy: number;     // captures skipped because the worker was busy
  gatedFps: number;      // captures skipped by the maxFps cap
  gatedAdaptive: number; // captures skipped by the adaptive scheduler
  motionTriggers: number;
  motionChecks: number;
  motionBytes: number;   // bytes read back by the adaptive motion check
}

export interface WorkerStats {
  received: number;
  processed: number;
  dropped: number;
  busyMs: number;
  faceLandmarkerCalls: number;
  gazeModelCalls: number;
  readbackBytes: number;
  warpPixels: number;
  landmarkReuses?: number;
  landmarkGuardTriggers?: number;
  numTensors: number;
  numBytes: number;
  backend: string;
}

export default class WebEyeTrackProxy {
  private worker: Worker;
  private webcamClient: WebcamClient;
  private clickHandler: ((e: MouseEvent) => void) | null = null;
  private inFlight = false;
  private inFlightSince = 0;
  private lastPostTime = 0;
  private statsRequests = new Map<number, (s: WorkerStats) => void>();
  private nextStatsId = 1;
  private scheduler: AdaptiveScheduler | null = null;

  public status: 'idle' | 'inference' | 'calib' = 'idle';
  public readonly options: EfficiencyOptions;
  public stats: ProxyStats = this.emptyStats();
  // Resolves once the models are loaded and frames start flowing
  public ready: Promise<void>;

  constructor(webcamClient: WebcamClient, proxyOptions: WebEyeTrackProxyOptions = {}) {
    this.options = resolveOptions(proxyOptions.efficiency);
    this.webcamClient = webcamClient;
    const source = proxyOptions.source ?? { type: 'webcam' };

    // Configure frame capture on the main thread
    webcamClient.scheduler = this.options.frameScheduler;
    webcamClient.transport = this.options.frameTransport;
    if (this.options.adaptiveRate) {
      this.scheduler = new AdaptiveScheduler(this.options.adaptive);
    }
    if (this.options.skipCaptureWhenBusy || this.options.maxFps > 0 || this.scheduler) {
      webcamClient.shouldCapture = () => this.shouldCapture();
    }

    // Initialize the WebEyeTrackWorker
    this.worker = new WebEyeTrackWorker();
    console.log('WebEyeTrackProxy worker initialized');

    let resolveReady: () => void;
    this.ready = new Promise<void>((resolve) => { resolveReady = resolve; });

    const onFrame = async (frame: ImageData | ImageBitmap, timestamp: number) => {
      // Send the frame to the worker for processing. The pixel buffer (or
      // bitmap) is transferred, not structurally cloned, so posting a frame
      // doesn't block the main thread copying ~1MB per frame.
      const isBitmap = typeof ImageBitmap !== 'undefined' && frame instanceof ImageBitmap;
      if (this.status === 'idle' || this.options.skipCaptureWhenBusy) {
        this.inFlight = true;
        this.inFlightSince = performance.now();
        this.lastPostTime = this.inFlightSince;
        this.stats.posted++;
        this.worker.postMessage(
          {
            type: 'step',
            payload: { frame, timestamp }
          },
          [isBitmap ? (frame as ImageBitmap) : (frame as ImageData).data.buffer]
        );
      } else if (isBitmap) {
        (frame as ImageBitmap).close();
      }
    };

    this.worker.onmessage = (mess) =>{
      // Switch state based on message type
      switch (mess.data.type) {
        case 'ready':
          console.log('[WebEyeTrackProxy] Worker is ready');

          // Start the frame source and set up the frame callback
          if (source.type === 'video') {
            webcamClient.startVideo(source.src, onFrame, source.loop ?? true).then(() => resolveReady());
          } else {
            webcamClient.startWebcam(onFrame).then(() => resolveReady());
          }
          break;

        case 'stepResult':
          // Handle gaze results
          this.inFlight = false;
          this.stats.results++;
          const gazeResult: GazeResult = mess.data.result;
          if (this.scheduler) {
            const r = gazeResult as GazeResult & { eyeRect?: any };
            this.scheduler.onResult(
              r.normPog[0], r.normPog[1], r.gazeState === 'open',
              r.eyeRect ?? eyeRectFromLandmarks(r.facialLandmarks),
              performance.now()
            );
          }
          this.onGazeResults(gazeResult);
          break;

        case 'statusUpdate':
          this.status = mess.data.status;
          break;

        case 'stats': {
          const cb = this.statsRequests.get(mess.data.id);
          if (cb) {
            this.statsRequests.delete(mess.data.id);
            cb(mess.data.stats);
          }
          break;
        }

        default:
          console.warn(`[WebEyeTrackProxy] Unknown message type: ${mess.data.type}`);
          break;
      }
    }

    // Initialize the worker, passing along the page's base URL so the
    // BlazeGaze model is fetched relative to the app's deployment path
    // (e.g. GitHub Pages project sites served from a subpath) rather than
    // always assuming the domain root.
    const baseUrl = proxyOptions.modelBaseUrl
      ? new URL(proxyOptions.modelBaseUrl, document.baseURI).toString()
      : new URL('.', document.baseURI).toString();
    this.worker.postMessage({ type: 'init', payload: { baseUrl, options: this.options, calibrationWarmUp: proxyOptions.calibrationWarmUp ?? true } });

    // Add mouse handler for re-calibration
    if (proxyOptions.clickCalibration ?? true) {
      this.clickHandler = (e: MouseEvent) => {
        // Convert px to normalized coordinates
        const normX = (e.clientX / window.innerWidth) - 0.5;
        const normY = (e.clientY / window.innerHeight) - 0.5;
        console.log(`[WebEyeTrackProxy] Click at (${normX}, ${normY})`);
        this.addCalibrationPoint(normX, normY);
      };
      window.addEventListener('click', this.clickHandler);
    }
  }

  private shouldCapture(): boolean {
    const now = performance.now();
    if (this.options.skipCaptureWhenBusy && this.inFlight) {
      // Safety valve in case a result never comes back
      if (now - this.inFlightSince < 2000) {
        this.stats.gatedBusy++;
        return false;
      }
    }
    if (this.options.maxFps > 0 && now - this.lastPostTime < 1000 / this.options.maxFps) {
      this.stats.gatedFps++;
      return false;
    }
    if (this.scheduler && !this.scheduler.shouldRun(this.webcamClient.video, now)) {
      this.stats.gatedAdaptive++;
      return false;
    }
    return true;
  }

  private emptyStats(): ProxyStats {
    return { posted: 0, results: 0, gatedBusy: 0, gatedFps: 0, gatedAdaptive: 0, motionTriggers: 0, motionChecks: 0, motionBytes: 0 };
  }

  /** Counters, including the adaptive scheduler's. */
  getStats(): ProxyStats {
    if (this.scheduler) {
      this.stats.motionTriggers = this.scheduler.stats.motionTriggers;
      this.stats.motionChecks = this.scheduler.stats.motionChecks;
      this.stats.motionBytes = this.scheduler.stats.motionChecks * 32 * 12 * 4;
    }
    return { ...this.stats };
  }

  /** Adds a calibration sample: the user is looking at (x, y), normalized to [-0.5, 0.5]. */
  addCalibrationPoint(normX: number, normY: number): void {
    this.worker.postMessage({ type: 'click', payload: { x: normX, y: normY }});
  }

  /** Worker-side counters and TF.js memory, for benchmarking. */
  getWorkerStats(): Promise<WorkerStats> {
    const id = this.nextStatsId++;
    return new Promise((resolve) => {
      this.statsRequests.set(id, resolve);
      this.worker.postMessage({ type: 'stats', payload: { id } });
    });
  }

  resetStats(): void {
    this.stats = this.emptyStats();
    if (this.scheduler) {
      this.scheduler.stats = { inferences: 0, motionTriggers: 0, velocityHigh: 0, motionChecks: 0, motionMs: 0 };
    }
    this.webcamClient.resetStats();
    this.worker.postMessage({ type: 'resetStats' });
  }

  /** Stops the frame source, removes listeners and terminates the worker. */
  dispose(): void {
    this.webcamClient.stopWebcam();
    if (this.clickHandler) {
      window.removeEventListener('click', this.clickHandler);
      this.clickHandler = null;
    }
    this.worker.terminate();
  }

  // Callback for gaze results
  onGazeResults: (gazeResult: GazeResult) => void = () => {
    console.warn('onGazeResults callback not set');
  }
}
