import { ImageData as NodeImageData } from 'canvas';
global.ImageData = NodeImageData as any;

import { obtainEyePatch, obtainEyePatchDirect, eyePatchSourceRect } from './mathUtils';
import { Point } from '../types';

// Deterministic PRNG so failures are reproducible
function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomImage(w: number, h: number, rand: () => number): ImageData {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i++) data[i] = Math.floor(rand() * 256);
  return new NodeImageData(data, w, h) as unknown as ImageData;
}

// Places the landmarks the eye-patch code reads in a face-like layout,
// with a random position, scale, rotation and jitter.
function randomFace(w: number, h: number, rand: () => number, offFrame = false): Point[] {
  const template: Record<number, Point> = {
    4: [0, 0],        // nose tip (center)
    103: [-60, -60],  // left top
    150: [-50, 60],   // left bottom
    332: [60, -60],   // right top
    379: [50, 60],    // right bottom
    151: [0, -40],    // forehead (eye strip top)
    195: [0, 10],     // nose bridge (eye strip bottom)
  };
  const scale = 0.6 + rand() * 1.2;
  const angle = (rand() - 0.5) * 0.6;
  const cx = offFrame ? (rand() < 0.5 ? 10 : w - 10) : w * (0.3 + rand() * 0.4);
  const cy = offFrame ? (rand() < 0.5 ? 10 : h - 10) : h * (0.3 + rand() * 0.4);
  const landmarks: Point[] = Array.from({ length: 478 }, () => [cx, cy]);
  for (const [idx, [tx, ty]] of Object.entries(template)) {
    const jx = (rand() - 0.5) * 8;
    const jy = (rand() - 0.5) * 8;
    const x = (tx + jx) * scale;
    const y = (ty + jy) * scale;
    landmarks[Number(idx)] = [
      Math.floor(cx + x * Math.cos(angle) - y * Math.sin(angle)),
      Math.floor(cy + x * Math.sin(angle) + y * Math.cos(angle)),
    ];
  }
  return landmarks;
}

function expectIdentical(a: ImageData, b: ImageData) {
  expect(b.width).toBe(a.width);
  expect(b.height).toBe(a.height);
  expect(Buffer.from(b.data).equals(Buffer.from(a.data))).toBe(true);
}

test('direct eye-patch warp matches the two-pass warp exactly', () => {
  const rand = mulberry32(42);
  for (let i = 0; i < 25; i++) {
    const img = randomImage(640, 480, rand);
    const face = randomFace(640, 480, rand);
    expectIdentical(obtainEyePatch(img, face), obtainEyePatchDirect(img, face));
  }
});

test('direct eye-patch warp matches when the face is partly out of frame', () => {
  const rand = mulberry32(7);
  for (let i = 0; i < 10; i++) {
    const img = randomImage(640, 480, rand);
    const face = randomFace(640, 480, rand, true);
    expectIdentical(obtainEyePatch(img, face), obtainEyePatchDirect(img, face));
  }
});

function cropRegion(img: ImageData, x: number, y: number, w: number, h: number): ImageData {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let j = 0; j < h; j++) {
    out.set(img.data.subarray(((y + j) * img.width + x) * 4, ((y + j) * img.width + x + w) * 4), j * w * 4);
  }
  return new NodeImageData(out, w, h) as unknown as ImageData;
}

test('direct warp from a face-region readback matches the full-frame warp exactly', () => {
  const rand = mulberry32(99);
  for (let i = 0; i < 20; i++) {
    const img = randomImage(640, 480, rand);
    const face = randomFace(640, 480, rand, i % 4 === 0);
    const r = eyePatchSourceRect(face, 640, 480);
    const roi = cropRegion(img, r.x, r.y, r.width, r.height);
    const fromRoi = obtainEyePatchDirect(roi, face, undefined, undefined, undefined,
      { x: r.x, y: r.y, fullWidth: 640, fullHeight: 480 });
    expectIdentical(obtainEyePatch(img, face), fromRoi);
  }
});
