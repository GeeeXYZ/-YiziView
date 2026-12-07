import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { createGLTFLoader, disposeObject3D, normalizeModel } from './gltfLoaderFactory';

const MAX_MEMORY_CACHE = 200;

/**
 * Singleton offscreen 3D thumbnail renderer.
 * Uses a single shared WebGLRenderer and serial queue to prevent WebGL context exhaustion
 * when browsing folders containing many GLB/GLTF assets.
 */
class ModelThumbnailGenerator {
    constructor() {
        this.renderer = null;
        this.pmremGenerator = null;
        this.envRT = null;
        this.scene = null;
        this.camera = null;
        this.loader = null;

        this.queue = [];
        this.isProcessing = false;
        this.inFlight = new Map(); // cacheKey -> Promise<string>
        this.memoryCache = new Map(); // cacheKey -> dataUrl (LRU order)
    }

    _ensureContext(size) {
        if (this.renderer) {
            const cur = this.renderer.getSize(new THREE.Vector2());
            if (cur.x !== size || cur.y !== size) {
                this.renderer.setSize(size, size, false);
            }
            return;
        }

        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;

        const renderer = new THREE.WebGLRenderer({
            canvas,
            antialias: true,
            alpha: false,
            powerPreference: 'default',
            preserveDrawingBuffer: true,
        });
        renderer.setPixelRatio(1);
        renderer.setSize(size, size, false);
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.05;

        canvas.addEventListener('webglcontextlost', (e) => {
            e.preventDefault();
            this._teardownContext();
        });

        const pmremGenerator = new THREE.PMREMGenerator(renderer);
        const envRT = pmremGenerator.fromScene(new RoomEnvironment(), 0.04);

        const scene = new THREE.Scene();
        scene.background = new THREE.Color('#1c1e24');
        scene.environment = envRT.texture;

        // Soft 3-point studio lighting to complement IBL
        const hemiLight = new THREE.HemisphereLight(0xffffff, 0x262934, 0.7);
        scene.add(hemiLight);

        const keyLight = new THREE.DirectionalLight(0xffffff, 1.35);
        keyLight.position.set(3.5, 5.0, 4.0);
        scene.add(keyLight);

        const fillLight = new THREE.DirectionalLight(0xb8d0ff, 0.55);
        fillLight.position.set(-4.0, 2.0, -3.0);
        scene.add(fillLight);

        const camera = new THREE.PerspectiveCamera(36, 1, 0.01, 100);

        this.renderer = renderer;
        this.pmremGenerator = pmremGenerator;
        this.envRT = envRT;
        this.scene = scene;
        this.camera = camera;
        this.loader = createGLTFLoader();
    }

    _teardownContext() {
        if (this.envRT) {
            this.envRT.dispose();
            this.envRT = null;
        }
        if (this.pmremGenerator) {
            this.pmremGenerator.dispose();
            this.pmremGenerator = null;
        }
        if (this.renderer) {
            this.renderer.dispose();
            this.renderer = null;
        }
        this.scene = null;
        this.camera = null;
    }

    _setMemoryCache(key, value) {
        if (this.memoryCache.has(key)) {
            this.memoryCache.delete(key);
        }
        this.memoryCache.set(key, value);
        if (this.memoryCache.size > MAX_MEMORY_CACHE) {
            const oldestKey = this.memoryCache.keys().next().value;
            this.memoryCache.delete(oldestKey);
        }
    }

    /**
     * Invalidate in-memory cached thumbnails (e.g. on refresh or folder cache clear).
     * @param {string} [pathPrefix]
     */
    invalidate(pathPrefix) {
        if (!pathPrefix) {
            this.memoryCache.clear();
            return;
        }
        for (const key of Array.from(this.memoryCache.keys())) {
            if (key.startsWith(pathPrefix)) {
                this.memoryCache.delete(key);
            }
        }
    }

    /**
     * Request a rendered thumbnail data URL for a GLB/GLTF asset.
     *
     * @param {string} url - media:// URL of the model
     * @param {string} filePath - filesystem path used as cache key
     * @param {number} [size=400] - output pixel size (capped at 512 for fast grid rendering)
     * @param {AbortSignal} [signal] - optional abort signal when scrolled out of view
     * @returns {Promise<string>} JPEG data URL
     */
    renderThumbnail(url, filePath, size = 400, signal) {
        const clampedSize = Math.max(192, Math.min(512, Math.round(size || 400)));
        const cacheKey = `${filePath}::${clampedSize}`;

        if (this.memoryCache.has(cacheKey)) {
            const cached = this.memoryCache.get(cacheKey);
            this._setMemoryCache(cacheKey, cached);
            return Promise.resolve(cached);
        }

        if (this.inFlight.has(cacheKey)) {
            const existingTask = this.inFlight.get(cacheKey);
            return new Promise((resolve, reject) => {
                existingTask.attachWaiter(signal, resolve, reject);
            });
        }

        const task = {
            url,
            cacheKey,
            size: clampedSize,
            waiters: new Set(),
        };

        const attachWaiter = (wSignal, wResolve, wReject) => {
            const waiter = { resolve: wResolve, reject: wReject, signal: wSignal };
            task.waiters.add(waiter);

            if (wSignal) {
                const onAbort = () => {
                    task.waiters.delete(waiter);
                    wReject(new DOMException('Thumbnail render aborted', 'AbortError'));
                    // Only drop queued task if ALL waiters have aborted
                    if (task.waiters.size === 0) {
                        const idx = this.queue.indexOf(task);
                        if (idx !== -1) {
                            this.queue.splice(idx, 1);
                            this.inFlight.delete(cacheKey);
                        }
                    }
                };
                if (wSignal.aborted) {
                    task.waiters.delete(waiter);
                    wReject(new DOMException('Thumbnail render aborted', 'AbortError'));
                    return;
                }
                wSignal.addEventListener('abort', onAbort, { once: true });
                waiter.cleanup = () => wSignal.removeEventListener('abort', onAbort);
            }
        };

        task.attachWaiter = attachWaiter;

        const promise = new Promise((resolve, reject) => {
            attachWaiter(signal, resolve, reject);
        });

        if (task.waiters.size > 0) {
            this.inFlight.set(cacheKey, task);
            this.queue.push(task);
            this._processNext();
        }

        return promise;
    }

    async _processNext() {
        if (this.isProcessing || this.queue.length === 0) return;
        this.isProcessing = true;

        // LIFO: prioritize the most recently scrolled-in 3D models
        const task = this.queue.pop();
        if (!task || task.waiters.size === 0) {
            this.isProcessing = false;
            this._processNext();
            return;
        }

        const settleAll = (fn) => {
            this.inFlight.delete(task.cacheKey);
            for (const w of task.waiters) {
                if (w.cleanup) w.cleanup();
                fn(w);
            }
            task.waiters.clear();
        };

        let pivot = null;
        try {
            this._ensureContext(task.size);

            const gltf = await new Promise((resolve, reject) => {
                this.loader.load(task.url, resolve, undefined, reject);
            });

            if (task.waiters.size === 0) {
                this.inFlight.delete(task.cacheKey);
                disposeObject3D(gltf.scene);
                return;
            }

            const normalized = normalizeModel(gltf.scene, 2.0);
            pivot = normalized.pivot;
            this.scene.add(pivot);

            // Frame the normalized model from a balanced 3/4 hero angle
            const { center, radius } = normalized;
            const fovRad = THREE.MathUtils.degToRad(this.camera.fov);
            const distance = (radius / Math.sin(fovRad / 2)) * 1.18;

            const azimuth = THREE.MathUtils.degToRad(32);
            const elevation = THREE.MathUtils.degToRad(18);
            const camX = center.x + distance * Math.cos(elevation) * Math.sin(azimuth);
            const camY = center.y + distance * Math.sin(elevation);
            const camZ = center.z + distance * Math.cos(elevation) * Math.cos(azimuth);

            this.camera.near = Math.max(0.01, distance - radius * 3);
            this.camera.far = distance + radius * 4;
            this.camera.position.set(camX, camY, camZ);
            this.camera.lookAt(center);
            this.camera.updateProjectionMatrix();

            this.renderer.render(this.scene, this.camera);
            const dataUrl = this.renderer.domElement.toDataURL('image/jpeg', 0.88);

            this._setMemoryCache(task.cacheKey, dataUrl);
            settleAll((w) => w.resolve(dataUrl));
        } catch (err) {
            settleAll((w) => w.reject(err));
        } finally {
            if (pivot && this.scene) {
                this.scene.remove(pivot);
                disposeObject3D(pivot);
            }
            this.isProcessing = false;
            // Yield a macrotask between renders so UI scrolling stays silky smooth
            if (this.queue.length > 0) {
                setTimeout(() => this._processNext(), 0);
            }
        }
    }
}

export const modelThumbnailGenerator = new ModelThumbnailGenerator();
