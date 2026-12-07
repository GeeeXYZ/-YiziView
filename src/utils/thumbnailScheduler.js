import { FileSystem } from '../managers/FileSystem';

const MAX_LRU_ENTRIES = 2500;
const MAX_CONCURRENT_IPC = 8;

/**
 * Viewport-first thumbnail scheduler for 10,000+ file grids.
 *
 * First-principles guarantees:
 * 1. O(1) LRU memory cache prevents redundant IPC + fs.stat calls on scroll jitter.
 * 2. Bounded in-flight IPC concurrency (8) + LIFO pending stack guarantees newly scrolled-in
 *    viewport items are resolved immediately without being starved by scrolled-past rows.
 * 3. Unmounted cards abort cleanly, removing pending work from both renderer & main process queues.
 * 4. Single global listener handles cache invalidation events (zero per-card window listeners).
 */
class ThumbnailScheduler {
    constructor() {
        this.lru = new Map(); // cacheKey -> url
        this.inFlight = new Map(); // cacheKey -> Promise<string | null>
        this.pendingStack = []; // LIFO stack of { cacheKey, path, size, resolve, reject, refCount }
        this.activeCount = 0;

        this.timestamps = new Map(); // path -> timestamp (cache buster)
        this.pathListeners = new Map(); // path -> Set<() => void>
        this.globalVersion = 0;
        this.globalListeners = new Set();

        this._pendingCancelPaths = new Set();
        this._cancelFlushTimer = null;

        if (typeof window !== 'undefined') {
            window.imageTimestamps = window.imageTimestamps || {};

            window.addEventListener('image-updated', (e) => {
                const detail = e.detail;
                if (detail?.path) {
                    this.invalidatePaths([detail.path], detail.timestamp || Date.now());
                }
            });

            window.addEventListener('folder-thumbnails-cleared', (e) => {
                const detail = e.detail;
                if (detail?.folder) {
                    this.invalidateFolder(detail.folder, detail.timestamp || Date.now());
                }
            });
        }
    }

    _cacheKey(filePath, size) {
        return `${filePath}::${size}`;
    }

    _touchLRU(key, url) {
        if (this.lru.has(key)) this.lru.delete(key);
        this.lru.set(key, url);
        if (this.lru.size > MAX_LRU_ENTRIES) {
            const oldest = this.lru.keys().next().value;
            this.lru.delete(oldest);
        }
    }

    _withTimestamp(filePath, url) {
        if (!url) return url;
        const ts = this.timestamps.get(filePath) || window.imageTimestamps?.[filePath];
        if (!ts) return url;
        const base = url.split('?')[0];
        return `${base}?t=${ts}`;
    }

    getCached(filePath, size) {
        const key = this._cacheKey(filePath, size);
        if (!this.lru.has(key)) return null;
        const val = this.lru.get(key);
        this._touchLRU(key, val);
        return this._withTimestamp(filePath, val);
    }

    setCached(filePath, size, url) {
        if (!filePath || !url) return;
        const key = this._cacheKey(filePath, size);
        this._touchLRU(key, url);
    }

    subscribePath(filePath, callback) {
        if (!this.pathListeners.has(filePath)) {
            this.pathListeners.set(filePath, new Set());
        }
        const set = this.pathListeners.get(filePath);
        set.add(callback);
        return () => {
            set.delete(callback);
            if (set.size === 0) this.pathListeners.delete(filePath);
        };
    }

    subscribeGlobal(callback) {
        this.globalListeners.add(callback);
        return () => this.globalListeners.delete(callback);
    }

    invalidatePaths(paths, timestamp = Date.now()) {
        if (!paths || paths.length === 0) return;
        const pathSet = new Set(paths.filter(Boolean));
        if (pathSet.size === 0) return;

        for (const p of pathSet) {
            this.timestamps.set(p, timestamp);
            if (typeof window !== 'undefined') {
                window.imageTimestamps = window.imageTimestamps || {};
                window.imageTimestamps[p] = timestamp;
            }
        }

        for (const key of Array.from(this.lru.keys())) {
            const sepIdx = key.lastIndexOf('::');
            const p = sepIdx !== -1 ? key.slice(0, sepIdx) : key;
            if (pathSet.has(p)) this.lru.delete(key);
        }

        for (const p of pathSet) {
            const listeners = this.pathListeners.get(p);
            if (listeners) listeners.forEach((cb) => cb(timestamp));
        }
    }

    invalidateFolder(folderPath, timestamp = Date.now()) {
        if (!folderPath) return;
        const normFolder = folderPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        const prefix = `${normFolder}/`;

        const affected = new Set();
        for (const key of Array.from(this.lru.keys())) {
            const sepIdx = key.lastIndexOf('::');
            const p = sepIdx !== -1 ? key.slice(0, sepIdx) : key;
            const normP = p.replace(/\\/g, '/').toLowerCase();
            if (normP.startsWith(prefix)) {
                this.lru.delete(key);
                affected.add(p);
            }
        }

        for (const [p, listeners] of this.pathListeners.entries()) {
            const normP = p.replace(/\\/g, '/').toLowerCase();
            if (normP.startsWith(prefix)) {
                this.timestamps.set(p, timestamp);
                if (typeof window !== 'undefined') {
                    window.imageTimestamps = window.imageTimestamps || {};
                    window.imageTimestamps[p] = timestamp;
                }
                affected.add(p);
                listeners.forEach((cb) => cb(timestamp));
            }
        }
    }

    clearAll() {
        this.lru.clear();
        this.timestamps.clear();
        this.globalVersion += 1;
        this.globalListeners.forEach((cb) => cb(this.globalVersion));
    }

    _scheduleMainCancel(filePath) {
        this._pendingCancelPaths.add(filePath);
        if (!this._cancelFlushTimer) {
            this._cancelFlushTimer = setTimeout(() => {
                this._cancelFlushTimer = null;
                if (this._pendingCancelPaths.size > 0) {
                    const batch = Array.from(this._pendingCancelPaths);
                    this._pendingCancelPaths.clear();
                    FileSystem.cancelThumbnails(batch).catch(() => {});
                }
            }, 32);
        }
    }

    /**
     * Request a thumbnail URL with optional AbortSignal.
     * Returns null if aborted/cancelled before completion.
     */
    request(filePath, size = 600, signal) {
        if (!filePath) return Promise.resolve(null);
        const key = this._cacheKey(filePath, size);

        const cached = this.getCached(filePath, size);
        if (cached) return Promise.resolve(cached);

        if (signal?.aborted) return Promise.resolve(null);

        // If already waiting in renderer stack, bump to top (LIFO) and attach caller
        const existingPendingIdx = this.pendingStack.findIndex((t) => t.key === key);
        if (existingPendingIdx !== -1) {
            const [task] = this.pendingStack.splice(existingPendingIdx, 1);
            this.pendingStack.push(task);
            return this._attachToTask(task, signal);
        }

        // If already in-flight over IPC, share the promise
        if (this.inFlight.has(key)) {
            return this.inFlight.get(key).then((url) => (signal?.aborted ? null : this._withTimestamp(filePath, url)));
        }

        const task = {
            key,
            filePath,
            size,
            waiters: new Set(),
        };

        this.pendingStack.push(task);
        const promise = this._attachToTask(task, signal);
        this._drain();
        return promise;
    }

    _attachToTask(task, signal) {
        return new Promise((resolve, reject) => {
            const waiter = { resolve, reject, signal };
            task.waiters.add(waiter);

            if (signal) {
                const onAbort = () => {
                    task.waiters.delete(waiter);
                    resolve(null);
                    // Only cancel queued task if ALL waiters aborted
                    if (task.waiters.size === 0) {
                        const idx = this.pendingStack.indexOf(task);
                        if (idx !== -1) {
                            this.pendingStack.splice(idx, 1);
                        } else {
                            // Already sent to main process: tell main to cancel if still queued there
                            this._scheduleMainCancel(task.filePath);
                        }
                    }
                };
                waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
                signal.addEventListener('abort', onAbort, { once: true });
            }
        });
    }

    _drain() {
        while (this.activeCount < MAX_CONCURRENT_IPC && this.pendingStack.length > 0) {
            const task = this.pendingStack.pop();
            if (!task || task.waiters.size === 0) continue;

            this.activeCount++;
            const ipcPromise = FileSystem.getThumbnail(task.filePath, task.size);
            this.inFlight.set(task.key, ipcPromise);

            ipcPromise
                .then((url) => {
                    if (url) {
                        this._touchLRU(task.key, url);
                    }
                    const finalUrl = url ? this._withTimestamp(task.filePath, url) : null;
                    for (const w of task.waiters) {
                        if (w.cleanup) w.cleanup();
                        w.resolve(w.signal?.aborted ? null : finalUrl);
                    }
                })
                .catch((err) => {
                    for (const w of task.waiters) {
                        if (w.cleanup) w.cleanup();
                        if (w.signal?.aborted) w.resolve(null);
                        else w.reject(err);
                    }
                })
                .finally(() => {
                    task.waiters.clear();
                    this.inFlight.delete(task.key);
                    this.activeCount--;
                    this._drain();
                });
        }
    }
}

export const thumbnailScheduler = new ThumbnailScheduler();
