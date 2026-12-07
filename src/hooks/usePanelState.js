import { useState, useEffect, useCallback, useRef } from 'react';
import { FileSystem } from '@/managers/FileSystem';
import { metadataStore, toLocalMediaUrl } from '@/stores/metadataStore';

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const normalizePath = (p) => (p ? p.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase() : '');

export function isVirtualViewPath(folderPath) {
    if (!folderPath) return true;
    return (
        folderPath === 'Favorites' ||
        folderPath.startsWith('Tag: ') ||
        folderPath.startsWith('Tags (')
    );
}

export function parseTagViewPath(viewPath) {
    if (!viewPath) return null;
    if (viewPath.startsWith('Tag: ')) {
        const tag = viewPath.substring(5).trim();
        return tag ? { tags: [tag], mode: 'union' } : null;
    }
    const match = viewPath.match(/^Tags \((AND|OR)\): (.+)$/);
    if (match) {
        const mode = match[1] === 'AND' ? 'intersection' : 'union';
        const tags = match[2].split(', ').map((t) => t.trim()).filter(Boolean);
        return tags.length > 0 ? { tags, mode } : null;
    }
    return null;
}

function buildFavoriteItems() {
    const favPaths = metadataStore.getFavoritesList();
    return favPaths.map((p) => ({
        name: p.split(/[\\/]/).pop() || p,
        path: p,
        url: toLocalMediaUrl(p),
        size: 0,
        mtimeMs: 0,
        subDir: ''
    }));
}

/**
 * Custom hook to manage state for a single panel.
 * Guarantees race-free async navigation, O(N) selection sync, natural sorting,
 * and complete lifecycle closure across real folders, recursive mode, tags, and favorites.
 */
export const usePanelState = (panelId) => {
    const [currentFolder, setCurrentFolder] = useState(null);
    const [images, setImages] = useState([]);
    const [loading, setLoading] = useState(false);
    const [selectedIndices, setSelectedIndices] = useState(() => new Set());
    const [lastSelectedIndex, setLastSelectedIndex] = useState(null);
    const [viewingIndex, setViewingIndex] = useState(null);
    const [aspectRatio, setAspectRatio] = useState(() => localStorage.getItem(`yizi_grid_aspect_ratio_${panelId}`) || '1:1');
    const [isRecursive, setIsRecursive] = useState(() => localStorage.getItem(`yizi_panel_recursive_${panelId}`) === 'true');
    const [history, setHistory] = useState([]);
    const [sortConfig, setSortConfig] = useState({ type: 'date', direction: 'desc' });

    const requestSeqRef = useRef(0);
    const prevRecursiveRef = useRef(isRecursive);

    useEffect(() => {
        localStorage.setItem(`yizi_grid_aspect_ratio_${panelId}`, aspectRatio);
    }, [aspectRatio, panelId]);

    useEffect(() => {
        localStorage.setItem(`yizi_panel_recursive_${panelId}`, String(isRecursive));
    }, [isRecursive, panelId]);

    const stateRef = useRef({
        images,
        viewingIndex,
        selectedIndices,
        currentFolder,
        sortConfig,
        isRecursive,
    });
    stateRef.current = {
        images,
        viewingIndex,
        selectedIndices,
        currentFolder,
        sortConfig,
        isRecursive,
    };

    const applySort = useCallback((imgs, config = stateRef.current.sortConfig, currentRecursive = stateRef.current.isRecursive) => {
        const { type, direction } = config;
        const processedImages = imgs.filter((img) => !img.isHeaderCard);
        const dirSign = direction === 'asc' ? 1 : -1;

        const compareItems = (a, b) => {
            if (type === 'name') {
                return dirSign * naturalCollator.compare(a.name || '', b.name || '');
            }
            if (type === 'date') {
                const diff = (a.mtimeMs || 0) - (b.mtimeMs || 0);
                if (diff !== 0) return dirSign * diff;
                return naturalCollator.compare(a.name || '', b.name || '');
            }
            return 0;
        };

        if (currentRecursive) {
            processedImages.sort((a, b) => {
                const subA = a.subDir || '';
                const subB = b.subDir || '';
                if (subA !== subB) {
                    if (subA !== '' && subB === '') return -1;
                    if (subA === '' && subB !== '') return 1;
                    return naturalCollator.compare(subA, subB);
                }
                return compareItems(a, b);
            });

            const finalImages = [];
            let currentGroup = null;

            for (const img of processedImages) {
                const group = img.subDir || '';
                if (group !== currentGroup) {
                    currentGroup = group;
                    if (group !== '') {
                        finalImages.push({
                            path: `__header__${group}`,
                            isHeaderCard: true,
                            subDir: group,
                            name: group.split('/').pop() || group
                        });
                    }
                }
                finalImages.push(img);
            }
            return finalImages;
        }

        return processedImages.sort(compareItems);
    }, []);

    // O(N) preservation of viewing & selection state after an in-place refresh
    const applyPreservedRefresh = useCallback((sortedImages) => {
        const state = stateRef.current;
        const pathToIndex = new Map();
        for (let i = 0; i < sortedImages.length; i++) {
            pathToIndex.set(sortedImages[i].path, i);
        }

        let newViewingIndex = state.viewingIndex;
        let newSelectedIndices = new Set();
        let newLastSelectedIndex = null;

        if (state.viewingIndex !== null && state.images[state.viewingIndex]) {
            const currentPath = state.images[state.viewingIndex].path;
            const foundIdx = pathToIndex.get(currentPath);
            if (foundIdx === undefined) {
                newViewingIndex = null;
            } else {
                newViewingIndex = foundIdx;
                newSelectedIndices = new Set([foundIdx]);
                newLastSelectedIndex = foundIdx;
            }
        }

        if (newViewingIndex === null) {
            state.selectedIndices.forEach((idx) => {
                const item = state.images[idx];
                if (item && !item.isHeaderCard) {
                    const nIdx = pathToIndex.get(item.path);
                    if (nIdx !== undefined) {
                        newSelectedIndices.add(nIdx);
                        newLastSelectedIndex = nIdx;
                    }
                }
            });
        }

        setImages(sortedImages);
        setViewingIndex(newViewingIndex);
        setSelectedIndices(newSelectedIndices);
        setLastSelectedIndex(newLastSelectedIndex);
    }, []);

    // Folder change listener (supports both flat and recursive modes + isolates by panelId)
    useEffect(() => {
        if (isVirtualViewPath(currentFolder)) return;

        let debounceTimer = null;
        let cancelled = false;
        const normCurrent = normalizePath(currentFolder);

        const handleFolderChange = async ({ path: changedPath, panelId: eventPanelId }) => {
            if (eventPanelId && eventPanelId !== panelId) return;
            if (!changedPath) return;

            const normChanged = normalizePath(changedPath);
            let isMatch = false;
            if (isRecursive) {
                isMatch = normChanged.startsWith(`${normCurrent}/`);
            } else {
                const changedDir = await window.electron.getDirname(changedPath);
                isMatch = normalizePath(changedDir) === normCurrent;
            }

            if (!isMatch || cancelled) return;

            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(async () => {
                debounceTimer = null;
                const reqSeq = requestSeqRef.current;
                const updatedImages = await FileSystem.scanFolder(currentFolder, panelId, isRecursive);
                if (cancelled || requestSeqRef.current !== reqSeq) return;
                const sortedImages = applySort(updatedImages, stateRef.current.sortConfig, isRecursive);
                applyPreservedRefresh(sortedImages);
            }, 250);
        };

        const removeListener = window.electron.onFolderChange((event, data) => handleFolderChange(data));
        return () => {
            cancelled = true;
            if (removeListener) removeListener();
            if (debounceTimer) clearTimeout(debounceTimer);
        };
    }, [currentFolder, panelId, isRecursive, applySort, applyPreservedRefresh]);

    // Keep Favorites view reactively synchronized when user unfavorites items
    useEffect(() => {
        if (currentFolder !== 'Favorites') return;
        const onFavsUpdated = () => {
            const sorted = applySort(buildFavoriteItems(), stateRef.current.sortConfig, false);
            applyPreservedRefresh(sorted);
        };
        window.addEventListener('fav-images-updated', onFavsUpdated);
        return () => window.removeEventListener('fav-images-updated', onFavsUpdated);
    }, [currentFolder, applySort, applyPreservedRefresh]);

    // Handle tag selection (with request sequence guard & watcher release)
    const handleTagSelect = useCallback(async (tags, mode = 'union', isBackNavigation = false) => {
        const tagList = Array.isArray(tags) ? tags : [tags];
        const prevFolder = stateRef.current.currentFolder;

        if (tagList.length === 0) {
            requestSeqRef.current += 1;
            FileSystem.unwatchFolder(panelId).catch(() => {});
            setImages([]);
            setCurrentFolder(null);
            setSelectedIndices(new Set());
            setLastSelectedIndex(null);
            setViewingIndex(null);
            return;
        }

        const modeStr = mode === 'intersection' ? 'AND' : 'OR';
        const displayStr = tagList.length === 1 ? `Tag: ${tagList[0]}` : `Tags (${modeStr}): ${tagList.join(', ')}`;

        if (!isBackNavigation && prevFolder && prevFolder !== displayStr) {
            setHistory((prev) => [...prev, prevFolder]);
        }

        const seq = ++requestSeqRef.current;
        FileSystem.unwatchFolder(panelId).catch(() => {});
        setCurrentFolder(displayStr);
        setLoading(true);

        const files = await FileSystem.getFilesByTag(tagList, mode);
        if (requestSeqRef.current !== seq) return;

        setImages(applySort(files, stateRef.current.sortConfig, false));
        setLoading(false);
        setSelectedIndices(new Set());
        setLastSelectedIndex(null);
        setViewingIndex(null);
    }, [panelId, applySort]);

    // Handle folder or virtual path selection (race-free)
    const handleFolderSelect = useCallback(async (folderPath, forcedRecursive = stateRef.current.isRecursive, isBackNavigation = false) => {
        if (!folderPath) return;

        // Seamlessly route tag view strings (e.g. from back history or session restore)
        const parsedTagView = parseTagViewPath(folderPath);
        if (parsedTagView) {
            await handleTagSelect(parsedTagView.tags, parsedTagView.mode, isBackNavigation);
            return;
        }

        const prevFolder = stateRef.current.currentFolder;
        if (!isBackNavigation && prevFolder && folderPath !== prevFolder) {
            setHistory((prev) => [...prev, prevFolder]);
        }

        const seq = ++requestSeqRef.current;
        setCurrentFolder(folderPath);
        setLoading(true);

        let imgs = [];
        const useRecursive = folderPath === 'Favorites' ? false : forcedRecursive;

        if (folderPath === 'Favorites') {
            FileSystem.unwatchFolder(panelId).catch(() => {});
            imgs = buildFavoriteItems();
        } else {
            imgs = await FileSystem.scanFolder(folderPath, panelId, useRecursive);
        }

        if (requestSeqRef.current !== seq) return;

        setImages(applySort(imgs, stateRef.current.sortConfig, useRecursive));
        setLoading(false);
        setSelectedIndices(new Set());
        setLastSelectedIndex(null);
        setViewingIndex(null);
    }, [panelId, applySort, handleTagSelect]);

    // Unified refresh for ANY view type (Folder / Recursive / Tag / Tags / Favorites)
    const refreshCurrentView = useCallback(async () => {
        const folder = stateRef.current.currentFolder;
        if (!folder) return;

        const seq = ++requestSeqRef.current;
        const parsedTagView = parseTagViewPath(folder);

        if (parsedTagView) {
            const files = await FileSystem.getFilesByTag(parsedTagView.tags, parsedTagView.mode);
            if (requestSeqRef.current !== seq) return;
            applyPreservedRefresh(applySort(files, stateRef.current.sortConfig, false));
            return;
        }

        if (folder === 'Favorites') {
            applyPreservedRefresh(applySort(buildFavoriteItems(), stateRef.current.sortConfig, false));
            return;
        }

        const imgs = await FileSystem.scanFolder(folder, panelId, stateRef.current.isRecursive);
        if (requestSeqRef.current !== seq) return;
        applyPreservedRefresh(applySort(imgs, stateRef.current.sortConfig, stateRef.current.isRecursive));
    }, [panelId, applySort, applyPreservedRefresh]);

    const handleBack = useCallback(() => {
        setHistory((prev) => {
            if (prev.length === 0) return prev;
            const prevFolder = prev[prev.length - 1];
            handleFolderSelect(prevFolder, stateRef.current.isRecursive, true);
            return prev.slice(0, -1);
        });
    }, [handleFolderSelect]);

    // Trigger re-scan ONLY when isRecursive actually toggles on a real directory
    useEffect(() => {
        if (prevRecursiveRef.current === isRecursive) return;
        prevRecursiveRef.current = isRecursive;

        const folder = stateRef.current.currentFolder;
        if (folder && !isVirtualViewPath(folder)) {
            handleFolderSelect(folder, isRecursive, true);
        }
    }, [isRecursive, handleFolderSelect]);

    const handleSortChange = useCallback((type, direction) => {
        const newConfig = { type, direction };
        setSortConfig(newConfig);
        const isRec = isVirtualViewPath(stateRef.current.currentFolder) ? false : stateRef.current.isRecursive;
        setImages((prev) => applySort(prev, newConfig, isRec));
    }, [applySort]);

    const handleNext = useCallback(() => {
        const { viewingIndex: curIdx, images: curImages } = stateRef.current;
        if (curIdx !== null && curIdx < curImages.length - 1) {
            let nextIdx = curIdx + 1;
            while (nextIdx < curImages.length && curImages[nextIdx].isHeaderCard) {
                nextIdx++;
            }
            if (nextIdx < curImages.length) {
                setViewingIndex(nextIdx);
                setSelectedIndices(new Set([nextIdx]));
                setLastSelectedIndex(nextIdx);
            }
        }
    }, []);

    const handlePrev = useCallback(() => {
        const { viewingIndex: curIdx, images: curImages } = stateRef.current;
        if (curIdx !== null && curIdx > 0) {
            let prevIdx = curIdx - 1;
            while (prevIdx >= 0 && curImages[prevIdx].isHeaderCard) {
                prevIdx--;
            }
            if (prevIdx >= 0) {
                setViewingIndex(prevIdx);
                setSelectedIndices(new Set([prevIdx]));
                setLastSelectedIndex(prevIdx);
            }
        }
    }, []);

    const handleImageClick = useCallback((index, e) => {
        const { images: curImages, selectedIndices: curSel } = stateRef.current;
        let newSelection = new Set(curSel);

        setLastSelectedIndex((prevLast) => {
            if (e.shiftKey && prevLast !== null) {
                const start = Math.min(prevLast, index);
                const end = Math.max(prevLast, index);

                if (!e.ctrlKey && !e.metaKey) {
                    newSelection = new Set();
                }

                for (let i = start; i <= end; i++) {
                    if (curImages[i] && !curImages[i].isHeaderCard) {
                        newSelection.add(i);
                    }
                }
                setSelectedIndices(newSelection);
                return prevLast;
            }

            if (e.metaKey || e.ctrlKey) {
                if (newSelection.has(index)) {
                    newSelection.delete(index);
                } else if (curImages[index] && !curImages[index].isHeaderCard) {
                    newSelection.add(index);
                }
                setSelectedIndices(newSelection);
                return curImages[index] && !curImages[index].isHeaderCard ? index : prevLast;
            }

            if (curImages[index] && !curImages[index].isHeaderCard) {
                setSelectedIndices(new Set([index]));
                return index;
            }

            setSelectedIndices(new Set());
            return null;
        });
    }, []);

    const handleSelectionChange = useCallback((newSelection) => {
        setSelectedIndices(newSelection);
    }, []);

    const handleImageDoubleClick = useCallback((index) => {
        const curImages = stateRef.current.images;
        if (!curImages[index] || curImages[index].isHeaderCard) return;
        setViewingIndex(index);
        setSelectedIndices(new Set([index]));
        setLastSelectedIndex(index);
    }, []);

    return {
        currentFolder,
        images,
        loading,
        selectedIndices,
        lastSelectedIndex,
        viewingIndex,
        aspectRatio,
        sortConfig,
        isRecursive,

        setImages,
        setSelectedIndices,
        setLastSelectedIndex,
        setViewingIndex,
        setAspectRatio,
        setCurrentFolder,
        setIsRecursive,
        history,
        canGoBack: history.length > 0,
        handleBack,

        handleFolderSelect,
        handleTagSelect,
        refreshCurrentView,
        handleNext,
        handlePrev,
        handleImageClick,
        handleSelectionChange,
        handleImageDoubleClick,
        handleSortChange,
    };
};
