import { useSyncExternalStore } from 'react';

const STORAGE_KEYS = {
    FAV_IMAGES: 'yizi_fav_images',
    IMAGE_COLORS: 'yizi_image_colors',
    SHOW_COLOR_TAG: 'yizi_show_color_tag',
    FOLDER_COLORS: 'yizi_folder_colors',
    THUMB_FIT: 'settings_thumb_fit',
    THUMB_SIZE: 'settings_thumb_size',
    GRADING_INTENSITY: 'settings_grading_intensity',
};

function safeParseJSON(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
    } catch {
        return fallback;
    }
}

function normalizePathKey(p) {
    return p ? p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : '';
}

export function toLocalMediaUrl(filePath) {
    if (!filePath) return '';
    const cleanPath = filePath.replace(/\\/g, '/');
    const encoded = cleanPath
        .split('/')
        .map((seg, idx) => (idx === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
        .join('/');
    return encoded.startsWith('/') ? `media://local${encoded}` : `media://local/${encoded}`;
}

// --- Channel Subscription Helper ---
const channels = new Map();
function subscribeChannel(channel, listener) {
    if (!channels.has(channel)) channels.set(channel, new Set());
    const set = channels.get(channel);
    set.add(listener);
    return () => set.delete(listener);
}

function emitChannel(channel) {
    const set = channels.get(channel);
    if (set) set.forEach((fn) => fn());
}

// --- In-Memory State (Single Source of Truth) ---
let favList = safeParseJSON(STORAGE_KEYS.FAV_IMAGES, []);
if (!Array.isArray(favList)) favList = [];
let favSet = new Set(favList);

let imageColors = safeParseJSON(STORAGE_KEYS.IMAGE_COLORS, {});
if (!imageColors || typeof imageColors !== 'object' || Array.isArray(imageColors)) imageColors = {};

let showColorTag = localStorage.getItem(STORAGE_KEYS.SHOW_COLOR_TAG) === 'true';

let folderColors = safeParseJSON(STORAGE_KEYS.FOLDER_COLORS, {});
if (!folderColors || typeof folderColors !== 'object' || Array.isArray(folderColors)) folderColors = {};

let thumbFit = localStorage.getItem(STORAGE_KEYS.THUMB_FIT) || 'cover';
let thumbSize = parseInt(localStorage.getItem(STORAGE_KEYS.THUMB_SIZE), 10) || 600;
let gradingIntensity = localStorage.getItem(STORAGE_KEYS.GRADING_INTENSITY) || '36';

let clipboardState = { action: 'copy', paths: [] };

// Keep compatibility if external plugins dispatch legacy window events
if (typeof window !== 'undefined') {
    window.addEventListener('settings-updated', () => {
        const nextFit = localStorage.getItem(STORAGE_KEYS.THUMB_FIT) || 'cover';
        const nextSize = parseInt(localStorage.getItem(STORAGE_KEYS.THUMB_SIZE), 10) || 600;
        const nextIntensity = localStorage.getItem(STORAGE_KEYS.GRADING_INTENSITY) || '36';

        if (nextFit !== thumbFit) {
            thumbFit = nextFit;
            emitChannel('thumbFit');
        }
        if (nextSize !== thumbSize) {
            thumbSize = nextSize;
            emitChannel('thumbSize');
        }
        if (nextIntensity !== gradingIntensity) {
            gradingIntensity = nextIntensity;
            emitChannel('gradingIntensity');
        }
    });
}

function persistFavorites(nextList) {
    favList = nextList;
    favSet = new Set(nextList);
    localStorage.setItem(STORAGE_KEYS.FAV_IMAGES, JSON.stringify(nextList));
    emitChannel('favorites');
    window.dispatchEvent(new Event('fav-images-updated'));
}

function persistImageColors(nextColors) {
    imageColors = nextColors;
    localStorage.setItem(STORAGE_KEYS.IMAGE_COLORS, JSON.stringify(nextColors));
    emitChannel('imageColors');
    window.dispatchEvent(new Event('image-colors-updated'));
}

function persistFolderColors(nextColors) {
    folderColors = nextColors;
    localStorage.setItem(STORAGE_KEYS.FOLDER_COLORS, JSON.stringify(nextColors));
    emitChannel('folderColors');
    window.dispatchEvent(new Event('folder-colors-updated'));
}

export const metadataStore = {
    // --- Favorites ---
    getFavoritesList: () => favList,
    getFavoritesSet: () => favSet,
    toggleFavorite: (path) => {
        if (!path) return false;
        const next = favSet.has(path)
            ? favList.filter((p) => p !== path)
            : [...favList, path];
        persistFavorites(next);
        return !favSet.has(path);
    },
    toggleFavoritesBatch: (paths) => {
        const valid = paths.filter(Boolean);
        if (valid.length === 0) return;
        const allFav = valid.every((p) => favSet.has(p));
        if (allFav) {
            const removeSet = new Set(valid);
            persistFavorites(favList.filter((p) => !removeSet.has(p)));
        } else {
            const next = [...favList];
            for (const p of valid) {
                if (!favSet.has(p)) next.push(p);
            }
            persistFavorites(next);
        }
    },

    // --- Image Colors ---
    getImageColors: () => imageColors,
    getShowColorTag: () => showColorTag,
    toggleShowColorTag: () => {
        showColorTag = !showColorTag;
        localStorage.setItem(STORAGE_KEYS.SHOW_COLOR_TAG, String(showColorTag));
        emitChannel('showColorTag');
        window.dispatchEvent(new Event('color-tag-toggled'));
    },
    setImagesColor: (paths, hex) => {
        if (!paths || paths.length === 0) return;
        const next = { ...imageColors };
        let changed = false;
        for (const p of paths) {
            if (!p) continue;
            if (hex) {
                if (next[p] !== hex) {
                    next[p] = hex;
                    changed = true;
                }
            } else if (next[p]) {
                delete next[p];
                changed = true;
            }
        }
        if (changed) persistImageColors(next);
    },

    // --- Folder Colors ---
    getFolderColors: () => folderColors,
    setFolderColor: (path, hex) => {
        if (!path) return;
        const next = { ...folderColors };
        if (!hex) {
            if (!(path in next)) return;
            delete next[path];
        } else {
            if (next[path] === hex) return;
            next[path] = hex;
        }
        persistFolderColors(next);
    },

    // --- Clipboard ---
    getClipboardState: () => clipboardState,
    setClipboardState: (action, paths) => {
        clipboardState = { action, paths: Array.isArray(paths) ? paths : [] };
        emitChannel('clipboard');
        window.dispatchEvent(new CustomEvent('clipboard-changed', { detail: clipboardState }));
    },

    // --- Display Settings ---
    getThumbFit: () => thumbFit,
    getThumbSize: () => thumbSize,
    getGradingIntensity: () => gradingIntensity,

    // --- File Lifecycle Metadata Sync (supports batch delete & directory moves) ---
    syncDeletePaths: (deletedPaths) => {
        if (!deletedPaths || deletedPaths.length === 0) return;
        const normSet = new Set(deletedPaths.map(normalizePathKey));
        const normPrefixes = deletedPaths.map((p) => `${normalizePathKey(p)}/`);
        const matches = (p) => {
            const norm = normalizePathKey(p);
            return normSet.has(norm) || normPrefixes.some((pre) => norm.startsWith(pre));
        };

        // 1. Image Colors
        let colorsChanged = false;
        const nextColors = { ...imageColors };
        for (const key of Object.keys(nextColors)) {
            if (matches(key)) {
                delete nextColors[key];
                colorsChanged = true;
            }
        }
        if (colorsChanged) persistImageColors(nextColors);

        // 2. Favorites
        const nextFavs = favList.filter((p) => !matches(p));
        if (nextFavs.length !== favList.length) {
            persistFavorites(nextFavs);
        }

        // 3. Folder Colors
        let folderColorsChanged = false;
        const nextFolderColors = { ...folderColors };
        for (const key of Object.keys(nextFolderColors)) {
            if (matches(key)) {
                delete nextFolderColors[key];
                folderColorsChanged = true;
            }
        }
        if (folderColorsChanged) persistFolderColors(nextFolderColors);
    },

    syncMovePairs: (pairs) => {
        if (!pairs || pairs.length === 0) return;

        const remapPath = (p) => {
            const normP = normalizePathKey(p);
            for (const { oldPath, newPath } of pairs) {
                const normOld = normalizePathKey(oldPath);
                if (normP === normOld) return newPath;
                if (normP.startsWith(`${normOld}/`)) {
                    const sep = newPath.includes('\\') ? '\\' : '/';
                    const suffix = p.replace(/\\/g, '/').slice(normOld.length + 1).replace(/\//g, sep);
                    return newPath.endsWith(sep) ? `${newPath}${suffix}` : `${newPath}${sep}${suffix}`;
                }
            }
            return null;
        };

        // 1. Image Colors
        let colorsChanged = false;
        const nextColors = { ...imageColors };
        for (const key of Object.keys(imageColors)) {
            const mapped = remapPath(key);
            if (mapped && mapped !== key) {
                nextColors[mapped] = imageColors[key];
                delete nextColors[key];
                colorsChanged = true;
            }
        }
        if (colorsChanged) persistImageColors(nextColors);

        // 2. Favorites
        let favsChanged = false;
        const seen = new Set();
        const nextFavs = [];
        for (const p of favList) {
            const mapped = remapPath(p);
            const finalPath = mapped || p;
            if (mapped && mapped !== p) favsChanged = true;
            if (!seen.has(finalPath)) {
                seen.add(finalPath);
                nextFavs.push(finalPath);
            }
        }
        if (favsChanged) persistFavorites(nextFavs);

        // 3. Folder Colors
        let folderColorsChanged = false;
        const nextFolderColors = { ...folderColors };
        for (const key of Object.keys(folderColors)) {
            const mapped = remapPath(key);
            if (mapped && mapped !== key) {
                nextFolderColors[mapped] = folderColors[key];
                delete nextFolderColors[key];
                folderColorsChanged = true;
            }
        }
        if (folderColorsChanged) persistFolderColors(nextFolderColors);
    },
};

// --- React Hooks (Zero-Boilerplate Fine-Grained Subscriptions) ---
export function useFavoritesSet() {
    return useSyncExternalStore(
        (cb) => subscribeChannel('favorites', cb),
        metadataStore.getFavoritesSet
    );
}

export function useImageColors() {
    return useSyncExternalStore(
        (cb) => subscribeChannel('imageColors', cb),
        metadataStore.getImageColors
    );
}

export function useShowColorTag() {
    return useSyncExternalStore(
        (cb) => subscribeChannel('showColorTag', cb),
        metadataStore.getShowColorTag
    );
}

export function useFolderColor(path) {
    return useSyncExternalStore(
        (cb) => subscribeChannel('folderColors', cb),
        () => folderColors[path] || null
    );
}

export function useIsPathCut(path) {
    return useSyncExternalStore(
        (cb) => subscribeChannel('clipboard', cb),
        () => clipboardState.action === 'cut' && clipboardState.paths.includes(path)
    );
}

export function useThumbFit() {
    return useSyncExternalStore(
        (cb) => subscribeChannel('thumbFit', cb),
        metadataStore.getThumbFit
    );
}

export function useThumbSize() {
    return useSyncExternalStore(
        (cb) => subscribeChannel('thumbSize', cb),
        metadataStore.getThumbSize
    );
}

export function useGradingIntensity() {
    return useSyncExternalStore(
        (cb) => subscribeChannel('gradingIntensity', cb),
        metadataStore.getGradingIntensity
    );
}
