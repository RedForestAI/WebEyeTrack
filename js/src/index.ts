import WebEyeTrack from './WebEyeTrack'
import WebEyeTrackProxy from './WebEyeTrackProxy'
import type { WebEyeTrackProxyOptions, ProxyStats, WorkerStats } from './WebEyeTrackProxy'
import { GazeResult } from './types'
import WebcamClient from './WebcamClient'
import type { CaptureStats } from './WebcamClient'
import FaceLandmarkerClient from './FaceLandmarkerClient'
import BlazeGaze from "./BlazeGaze"
import { BASELINE_OPTIONS, OPTIMIZED_OPTIONS, ADAPTIVE_OPTIONS, resolveOptions } from './config'
import { DEFAULT_ADAPTIVE } from './scheduler'
import type { AdaptiveRateOptions } from './scheduler'
import type { EfficiencyOptions } from './config'

export {
    WebEyeTrackProxy,
    WebEyeTrack,
    WebcamClient,
    FaceLandmarkerClient,
    BlazeGaze,
    GazeResult,
    BASELINE_OPTIONS,
    OPTIMIZED_OPTIONS,
    ADAPTIVE_OPTIONS,
    DEFAULT_ADAPTIVE,
    resolveOptions,
}

export type {
    EfficiencyOptions,
    WebEyeTrackProxyOptions,
    ProxyStats,
    WorkerStats,
    CaptureStats,
    AdaptiveRateOptions,
}
