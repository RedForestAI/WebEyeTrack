import WebEyeTrack from './WebEyeTrack'
import WebEyeTrackProxy from './WebEyeTrackProxy'
import type { WebEyeTrackProxyOptions, ProxyStats, WorkerStats } from './WebEyeTrackProxy'
import { GazeResult } from './types'
import WebcamClient from './WebcamClient'
import type { CaptureStats } from './WebcamClient'
import FaceLandmarkerClient from './FaceLandmarkerClient'
import BlazeGaze from "./BlazeGaze"
import { BASELINE_OPTIONS, OPTIMIZED_OPTIONS, resolveOptions } from './config'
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
    resolveOptions,
}

export type {
    EfficiencyOptions,
    WebEyeTrackProxyOptions,
    ProxyStats,
    WorkerStats,
    CaptureStats,
}
