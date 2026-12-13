import { convertVideoFrameToImageData } from './utils/misc';

export type FrameInput = ImageData | ImageBitmap;
export type FrameCallback = (frame: any, timestamp: number) => Promise<void> | void;

export interface CaptureStats {
    ticks: number;        // scheduler callbacks fired
    captures: number;     // frames actually captured (readback / bitmap)
    skipped: number;      // ticks where shouldCapture() said no
    gateMs: number;       // main-thread time spent in shouldCapture()
    captureMs: number;    // main-thread time spent capturing frames
    callbackMs: number;   // main-thread time spent in the frame callback
    readbackBytes: number; // pixels read back from the GPU on the main thread
}

export default class WebcamClient {
    private videoElement: HTMLVideoElement;
    private stream?: MediaStream;
    private frameCallback?: FrameCallback;
    private running = false;
    private rafId: number | null = null;
    private rvfcId: number | null = null;

    // Frame scheduling ('raf' is the original behaviour)
    public scheduler: 'raf' | 'rvfc' = 'raf';
    // How frames are captured ('imagedata' is the original behaviour)
    public transport: 'imagedata' | 'imagebitmap' = 'imagedata';
    // Optional gate checked before capturing; returning false skips the
    // (expensive) capture for this tick entirely.
    public shouldCapture?: () => boolean;

    public stats: CaptureStats = { ticks: 0, captures: 0, skipped: 0, gateMs: 0, captureMs: 0, callbackMs: 0, readbackBytes: 0 };

    constructor(videoElementId: string) {
        const videoElement = document.getElementById(videoElementId) as HTMLVideoElement;
        if (!videoElement) {
            throw new Error(`Video element with id '${videoElementId}' not found`);
        }
        this.videoElement = videoElement;
    }

    get video(): HTMLVideoElement {
        return this.videoElement;
    }

    async startWebcam(frameCallback?: FrameCallback): Promise<void> {
        try {
            const constraints: MediaStreamConstraints = {
                video: {
                    // width: { ideal: 1280 },
                    // height: { ideal: 720 },
                    width: { ideal: 640 },
                    height: { ideal: 480 },
                    facingMode: "user"
                },
                audio: false
            };

            // Request webcam access
            this.stream = await navigator.mediaDevices.getUserMedia(constraints);
            this.videoElement.srcObject = this.stream;

            // Set the callback if provided
            if (frameCallback) {
                this.frameCallback = frameCallback;
            }

            // Start video playback. Uses addEventListener (not
            // onloadedmetadata) so we don't clobber a handler a consumer may
            // have already assigned to the same video element.
            this.videoElement.addEventListener('loadedmetadata', () => {
                this.videoElement.play();
            }, { once: true });

            this.videoElement.addEventListener('loadeddata', () => {
                this._processFrames();
            }, { once: true });

        } catch (error) {
            console.error("Error accessing the webcam:", error);
        }
    }

    /**
     * Uses a video file instead of the webcam as the frame source (e.g. to
     * replay the same recording for reproducible benchmarks).
     */
    async startVideo(src: string, frameCallback?: FrameCallback, loop: boolean = true): Promise<void> {
        if (frameCallback) {
            this.frameCallback = frameCallback;
        }
        this.videoElement.srcObject = null;
        this.videoElement.muted = true;
        this.videoElement.playsInline = true;
        this.videoElement.loop = loop;
        this.videoElement.src = src;
        await new Promise<void>((resolve, reject) => {
            this.videoElement.addEventListener('loadeddata', () => resolve(), { once: true });
            this.videoElement.addEventListener('error', () => reject(new Error(`Could not load video ${src}`)), { once: true });
        });
        await this.videoElement.play();
        this._processFrames();
    }

    stopWebcam(): void {
        this.running = false;
        if (this.rafId !== null) cancelAnimationFrame(this.rafId);
        if (this.rvfcId !== null && 'cancelVideoFrameCallback' in this.videoElement) {
            (this.videoElement as any).cancelVideoFrameCallback(this.rvfcId);
        }
        this.rafId = null;
        this.rvfcId = null;
        if (this.stream) {
            this.stream.getTracks().forEach(track => track.stop());
            this.stream = undefined;
        }
        if (this.videoElement.src) {
            this.videoElement.pause();
        }
    }

    resetStats(): void {
        this.stats = { ticks: 0, captures: 0, skipped: 0, gateMs: 0, captureMs: 0, callbackMs: 0, readbackBytes: 0 };
    }

    private async _capture(): Promise<FrameInput> {
        if (this.transport === 'imagebitmap') {
            return await createImageBitmap(this.videoElement);
        }
        return convertVideoFrameToImageData(this.videoElement);
    }

    private _processFrames(): void {
        this.running = true;
        const useRvfc = this.scheduler === 'rvfc' && 'requestVideoFrameCallback' in this.videoElement;

        const schedule = () => {
            if (!this.running) return;
            if (useRvfc) {
                this.rvfcId = (this.videoElement as any).requestVideoFrameCallback(process);
            } else {
                this.rafId = requestAnimationFrame(process);
            }
        };

        const process = async () => {
            if (!this.running) return;
            if (!this.videoElement || this.videoElement.paused || this.videoElement.ended) return;
            this.stats.ticks++;

            if (this.shouldCapture) {
                const g0 = performance.now();
                const ok = this.shouldCapture();
                this.stats.gateMs += performance.now() - g0;
                if (!ok) {
                    this.stats.skipped++;
                    schedule();
                    return;
                }
            }

            // No decoded frame yet (e.g. just after a replayed video loops)
            if (this.videoElement.readyState < 2) {
                schedule();
                return;
            }

            // Capture the current video frame
            const t0 = performance.now();
            let frame: FrameInput;
            try {
                frame = await this._capture();
            } catch (e) {
                console.warn('[WebcamClient] frame capture failed, skipping frame', e);
                schedule();
                return;
            }
            const t1 = performance.now();
            this.stats.captures++;
            this.stats.captureMs += t1 - t0;
            if (this.transport === 'imagedata') {
                // getImageData copies the whole frame from the GPU
                this.stats.readbackBytes += this.videoElement.videoWidth * this.videoElement.videoHeight * 4;
            }

            // Call the frame callback if provided
            if (this.frameCallback) {
                await this.frameCallback(frame, this.videoElement.currentTime);
            }
            this.stats.callbackMs += performance.now() - t1;

            // Request the next frame
            schedule();
        };

        schedule();
    }
}
