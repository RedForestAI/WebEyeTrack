import * as tf from '@tensorflow/tfjs';

// CPU copy of BlazeGaze's gaze MLP (concat[features, head vector, face origin]
// -> Dense 16 relu -> Dense 16 relu -> Dense 2), used for calibration. The MLP
// has ~8.6k weights, so fine-tuning it in plain JavaScript takes well under a
// millisecond and never touches the GPU: no kernels, no shader compilation and
// no synchronous readback stall the tracker. After an update the new weights
// are uploaded to the model's variables (a small upload, no compute).

interface Dense { W: Float32Array; b: Float32Array; inDim: number; outDim: number; relu: boolean }

export class CpuGazeMlp {
  private constructor(private layers: Dense[]) {}

  /** Reads the MLP variables [kernel, bias] x 3 (kernel layout [in, out]). */
  static async fromVariables(vars: tf.Variable[]): Promise<CpuGazeMlp> {
    if (vars.length !== 6) throw new Error(`expected 3 dense layers, got ${vars.length} variables`);
    const layers: Dense[] = [];
    for (let i = 0; i < 6; i += 2) {
      const [inDim, outDim] = vars[i].shape as number[];
      const W = new Float32Array(await vars[i].data());
      const b = new Float32Array(await vars[i + 1].data());
      layers.push({ W, b, inDim, outDim, relu: i < 4 });
    }
    return new CpuGazeMlp(layers);
  }

  private forward(x: Float32Array): Float32Array[] {
    const acts = [x];
    for (const L of this.layers) {
      const a = acts[acts.length - 1];
      const z = new Float32Array(L.outDim);
      for (let j = 0; j < L.outDim; j++) z[j] = L.b[j];
      for (let i = 0; i < L.inDim; i++) {
        const ai = a[i];
        if (ai === 0) continue;
        const row = i * L.outDim;
        for (let j = 0; j < L.outDim; j++) z[j] += ai * L.W[row + j];
      }
      if (L.relu) for (let j = 0; j < L.outDim; j++) if (z[j] < 0) z[j] = 0;
      acts.push(z);
    }
    return acts;
  }

  predict(xs: Float32Array[]): number[][] {
    return xs.map((x) => Array.from(this.forward(x)[this.layers.length]));
  }

  /**
   * Adam on the mean squared error between affine(MLP(x)) and y, with a fresh
   * optimizer state per call (as tf.train.adam created per update did).
   * Returns the loss before the last step.
   */
  fit(xs: Float32Array[], ys: number[][], affine: number[][] | null, steps: number, lr: number,
      beta1 = 0.85, beta2 = 0.9, eps = 1e-8): number {
    const m = this.layers.map((L) => ({ W: new Float64Array(L.W.length), b: new Float64Array(L.b.length) }));
    const v = this.layers.map((L) => ({ W: new Float64Array(L.W.length), b: new Float64Array(L.b.length) }));
    const nOut = xs.length * 2;
    let loss = 0;
    for (let t = 1; t <= steps; t++) {
      const gW = this.layers.map((L) => new Float64Array(L.W.length));
      const gb = this.layers.map((L) => new Float64Array(L.b.length));
      loss = 0;
      xs.forEach((x, s) => {
        const acts = this.forward(x);
        const out = acts[this.layers.length];
        const p = affine
          ? [affine[0][0] * out[0] + affine[0][1] * out[1] + affine[0][2], affine[1][0] * out[0] + affine[1][1] * out[1] + affine[1][2]]
          : [out[0], out[1]];
        const dp = [2 * (p[0] - ys[s][0]) / nOut, 2 * (p[1] - ys[s][1]) / nOut];
        loss += ((p[0] - ys[s][0]) ** 2 + (p[1] - ys[s][1]) ** 2) / nOut;
        // d loss / d out
        let delta: Float64Array = affine
          ? Float64Array.from([dp[0] * affine[0][0] + dp[1] * affine[1][0], dp[0] * affine[0][1] + dp[1] * affine[1][1]])
          : Float64Array.from(dp);
        for (let l = this.layers.length - 1; l >= 0; l--) {
          const L = this.layers[l], a = acts[l], z = acts[l + 1];
          if (L.relu) for (let j = 0; j < L.outDim; j++) if (z[j] <= 0) delta[j] = 0;
          for (let j = 0; j < L.outDim; j++) gb[l][j] += delta[j];
          const prev = new Float64Array(L.inDim);
          for (let i = 0; i < L.inDim; i++) {
            const row = i * L.outDim;
            let acc = 0;
            for (let j = 0; j < L.outDim; j++) {
              gW[l][row + j] += a[i] * delta[j];
              acc += L.W[row + j] * delta[j];
            }
            prev[i] = acc;
          }
          delta = prev;
        }
      });
      const c1 = 1 - beta1 ** t, c2 = 1 - beta2 ** t;
      const update = (w: Float32Array, g: Float64Array, mm: Float64Array, vv: Float64Array) => {
        for (let i = 0; i < w.length; i++) {
          mm[i] = beta1 * mm[i] + (1 - beta1) * g[i];
          vv[i] = beta2 * vv[i] + (1 - beta2) * g[i] * g[i];
          w[i] -= lr * (mm[i] / c1) / (Math.sqrt(vv[i] / c2) + eps);
        }
      };
      this.layers.forEach((L, l) => { update(L.W, gW[l], m[l].W, v[l].W); update(L.b, gb[l], m[l].b, v[l].b); });
    }
    return loss;
  }

  /** Uploads the weights to the model's variables (same order as fromVariables). */
  writeTo(vars: tf.Variable[]): void {
    this.layers.forEach((L, l) => {
      tf.tidy(() => {
        vars[2 * l].assign(tf.tensor(L.W, vars[2 * l].shape));
        vars[2 * l + 1].assign(tf.tensor(L.b, vars[2 * l + 1].shape));
      });
    });
  }
}
