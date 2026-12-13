import * as tf from '@tensorflow/tfjs';

// References
// https://js.tensorflow.org/api/latest/#class:LayersModel

export default class BlazeGaze {
    // private model: tf.GraphModel | null = null;
    private model: tf.LayersModel | null = null;  // Use LayersModel for tf.loadLayersModel

    constructor() {
        // Optionally trigger model load in constructor
    }

    async loadModel(baseUrl: string = self.location.origin): Promise<void> {
        const path = `${baseUrl.replace(/\/$/, '')}/web/model.json`;
        try {
            // Load model from local directory (adjust path if needed)
            this.model = await tf.loadLayersModel(path);
            console.log('✅ BlazeGaze model loaded successfully');
        } catch (error) {
            console.error('❌ Error loading BlazeGaze model from path:', path);
            console.error(error);
            throw error;
        }
        
        // Freeze the ``cnn_model`` layers but keep the gaze_MLP trainable
        this.model.getLayer('cnn_encoder').trainable = false;
    }

    /**
     * Image features of the (frozen) CNN encoder. Calibration caches these per
     * support point, so fine-tuning only runs the small gaze MLP.
     */
    encode(image: tf.Tensor): tf.Tensor {
        if (!this.model) throw new Error('Model not loaded. Call loadModel() first.');
        return (this.model.getLayer('cnn_encoder') as unknown as tf.LayersModel).predict(image) as tf.Tensor;
    }

    /** Runs the model and the encoder once on zeros (compiles their shaders). */
    async warmUp(): Promise<void> {
        if (!this.model) throw new Error('Model not loaded. Call loadModel() first.');
        const shape = (this.model.inputs[0].shape as number[]).slice(1);
        const outs = tf.tidy(() => {
            const image = tf.zeros([1, ...shape]).div(tf.scalar(255.0));
            return [this.predict(image, tf.zeros([1, 3]), tf.zeros([1, 3])), this.encode(image)];
        });
        await Promise.all(outs.map((t) => t.data()));
        tf.dispose(outs);
    }

    /** Trainable variables of the gaze MLP (the encoder is frozen). */
    mlpVariables(): tf.Variable[] {
        return this.mlp().trainableWeights.map((w) => w.read() as tf.Variable);
    }

    private mlp(): tf.LayersModel {
        return this.model!.getLayer('gaze_mlp') as unknown as tf.LayersModel;
    }

    predict(image: tf.Tensor, head_vector: tf.Tensor, face_origin_3d: tf.Tensor): tf.Tensor {
        if (!this.model) {
            throw new Error('Model not loaded. Call loadModel() first.');
        }

        const inputList: tf.Tensor[] = [image, head_vector, face_origin_3d];

        // Run inference
        const output = this.model.predict(inputList) as tf.Tensor | tf.Tensor[];  // GraphModel always returns Tensor or Tensor[]

        if (Array.isArray(output)) {
            return output[0];  // Return the first tensor if multiple
        }

        return output;
    }
}
