import * as tf from '@tensorflow/tfjs';
import WebEyeTrack from './WebEyeTrack';
import { GazeResult } from './types';
import { eyeRectFromLandmarks } from './scheduler';

let tracker: WebEyeTrack;

const ctx: Worker = self as any;
let status: 'idle' | 'inference' | 'calib' = 'idle';
let lastTimestamp: number | null = null;
let slimResults = false;

// Worker-side counters for benchmarking
const stats = {
  received: 0,   // step messages received
  processed: 0,  // frames run through the pipeline
  dropped: 0,    // frames dropped because the worker was busy
  busyMs: 0,     // time spent in tracker.step
};

function slim(result: GazeResult) {
  return {
    gazeState: result.gazeState,
    normPog: result.normPog,
    durations: result.durations,
    timestamp: result.timestamp,
    faceDetected: (result.facialLandmarks?.length ?? 0) > 0,
    eyeRect: eyeRectFromLandmarks(result.facialLandmarks),
  };
}

self.onmessage = async (e) => {
  const { type, payload } = e.data;

  switch (type) {
    case 'init':
      tracker = new WebEyeTrack(undefined, undefined, payload?.options);
      slimResults = tracker.options.slimResults;
      await tracker.initialize(payload?.baseUrl);
      self.postMessage({ type: 'ready' });
      status = 'idle';
      break;

    case 'step':
      stats.received++;
      if (status === 'idle') {

        status = 'inference';
        self.postMessage({ type: 'statusUpdate', status: status});

        const t0 = performance.now();
        const result = await tracker.step(payload.frame, payload.timestamp);
        stats.busyMs += performance.now() - t0;
        stats.processed++;
        lastTimestamp = payload.timestamp;
        self.postMessage({
          type: 'stepResult',
          result: slimResults ? slim(result) : result
        });

        status = 'idle';
        self.postMessage({ type: 'statusUpdate', status: status});
      } else {
        stats.dropped++;
        // A transferred ImageBitmap must be released even if unused
        if (typeof ImageBitmap !== 'undefined' && payload.frame instanceof ImageBitmap) {
          payload.frame.close();
        }
      }
      break;

    case 'click':
      // Handle click event for re-calibration
      status = 'calib';
      self.postMessage({ type: 'statusUpdate', status: status});

      await tracker.handleClick(payload.x, payload.y);

      status = 'idle';
      self.postMessage({ type: 'statusUpdate', status: status});
      break;

    case 'stats': {
      const mem = tf.memory();
      self.postMessage({
        type: 'stats',
        id: payload?.id,
        stats: {
          ...stats,
          ...(tracker ? tracker.work : {}),
          numTensors: mem.numTensors,
          numBytes: mem.numBytes,
          backend: tf.getBackend(),
        }
      });
      break;
    }

    case 'resetStats':
      stats.received = 0;
      stats.processed = 0;
      stats.dropped = 0;
      stats.busyMs = 0;
      if (tracker) {
        for (const k of Object.keys(tracker.work) as (keyof typeof tracker.work)[]) tracker.work[k] = 0;
      }
      break;

    default:
      console.warn(`[WebEyeTrackWorker] Unknown message type: ${type}`);
      break;
  }
};

export {}; // for TS module mode
