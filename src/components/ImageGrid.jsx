import React, { useState, useEffect, useRef, useMemo, useCallback, memo } from 'react';
import { FileSystem } from '@/managers/FileSystem';
import { PluginEngine } from '@/managers/PluginEngine';
import ContextMenu from '@/components/ui/ContextMenu';
import {
    Image as ImageIcon,
    Copy,
    Truck,
    Trash2,
    Folder,
    FileText,
    Check,
    Scissors,
    Clipboard,
    Heart,
    Edit2,
    RefreshCw,
    Wand2
} from 'lucide-react';
import Thumbnail from './Thumbnail';
import InputModal from '@/components/ui/InputModal';
import { metadataStore, useFavoritesSet, useImageColors, useShowColorTag } from '@/stores/metadataStore';
import { executeFileTransfer, pasteToFolder, notifyFolderTreeRefresh } from '@/utils/fileTransfer';
import { thumbnailScheduler } from '@/utils/thumbnailScheduler';
import { modelThumbnailGenerator } from '@/utils/ModelThumbnailGenerator';

const GRID_GAP = 16;
const CONTAINER_PADDING = 16;
const OVERSCAN_ROWS = 2;
// Stay safely below Chromium's ~16.7M px CSS layout height ceiling for 100k+ file folders
const MAX_PHYSICAL_SCROLL_HEIGHT = 12_000_000;

const GridCard = memo(({
    img,
    realIndex,
    aspectRatioCss,
    isSelected,
    isActive,
    isFav,
    colorHex,
    onImageClick,
    onImageDoubleClick,
    onContextMenu,
    onDragStart,
    onToggleFavorite,
}) => (
    <div
        data-grid-item="true"
        data-original-index={realIndex}
        onClick={(e) => onImageClick(realIndex, e)}
        onDoubleClick={() => onImageDoubleClick(realIndex)}
        onContextMenu={(e) => onContextMenu(e, img.path)}
        draggable="true"
        onDragStart={(e) => onDragStart(e, realIndex)}
        className={`
            relative group cursor-pointer bg-neutral-800 rounded-lg overflow-hidden border-2 transition-colors duration-150 image-card
            ${isSelected
                ? (isActive
                    ? 'border-blue-500 shadow-[0_0_0_2px_rgba(59,130,246,0.3)]'
                    : 'border-neutral-500 shadow-[0_0_0_2px_rgba(115,115,115,0.3)]')
                : 'border-transparent hover:border-neutral-600'}
        `}
        style={{ aspectRatio: aspectRatioCss }}
    >
        <div className="w-full h-full bg-neutral-900 flex items-center justify-center">
            <Thumbnail
                src={img.url}
                path={img.path}
                alt={img.name}
                className="transition-transform duration-300 group-hover:scale-105"
                draggable="false"
            />
        </div>
        <div className="absolute bottom-0 left-0 right-0 bg-black/60 p-1 text-xs text-white truncate opacity-0 group-hover:opacity-100 transition-opacity z-20 pointer-events-none">
            {img.name}
        </div>

        <div className="absolute top-2 left-2 flex items-center gap-2 z-30 pointer-events-none">
            {colorHex && (
                <div
                    className="w-4 h-4 rounded-full pointer-events-none shadow-[inset_0_2px_4px_rgba(0,0,0,0.15)] border-[1.5px] border-white/90"
                    style={{ backgroundColor: colorHex }}
                />
            )}

            <button
                onClick={(e) => onToggleFavorite(e, img.path)}
                className={`pointer-events-auto transition-all drop-shadow-md ${isFav ? 'text-[#A61616] opacity-100' : 'text-white/70 opacity-0 group-hover:opacity-100 hover:text-white'}`}
                title={isFav ? 'Unfavorite' : 'Favorite'}
            >
                <Heart size={18} fill={isFav ? 'currentColor' : 'none'} strokeWidth={1.5} />
            </button>
        </div>

        {isSelected && (
            <div className={`absolute top-2 right-2 rounded-full p-0.5 shadow-sm z-20 ${isActive ? 'bg-blue-500' : 'bg-neutral-500'}`}>
                <Check size={12} className={isActive ? 'text-white' : 'text-neutral-200'} strokeWidth={3} />
            </div>
        )}
    </div>
));
GridCard.displayName = 'GridCard';

const ImageGrid = ({
    images = [],
    onImageClick,
    onImageDoubleClick,
    selectedIndices = new Set(),
    onBatchSelect,
    currentFolder,
    aspectRatio = '1:1',
    isActive = false,
    onRefresh,
    setConfirmModal
}) => {
    const [isDragSelecting, setIsDragSelecting] = useState(false);
    const [selectionBox, setSelectionBox] = useState(null);
    const [contextMenu, setContextMenu] = useState(null);
    const [renameModal, setRenameModal] = useState({ isOpen: false, filePath: '', initialName: '', ext: '' });

    const containerRef = useRef(null);
    const dragStartPos = useRef(null);
    const selectionBoxRef = useRef(null);
    const scrollRafRef = useRef(null);

    const favSet = useFavoritesSet();
    const imageColors = useImageColors();
    const showColorTag = useShowColorTag();

    const isRealPath = Boolean(
        currentFolder &&
        !currentFolder.startsWith('Tag: ') &&
        !currentFolder.startsWith('Tags (') &&
        currentFolder !== 'Favorites'
    );

    const [gridItemSize, setGridItemSize] = useState(200);
    const gridItemSizeRef = useRef(gridItemSize);
    gridItemSizeRef.current = gridItemSize;

    const selectedIndicesRef = useRef(selectedIndices);
    selectedIndicesRef.current = selectedIndices;

    const imagesRef = useRef(images);
    imagesRef.current = images;

    const [scrollTop, setScrollTop] = useState(0);
    const [containerHeight, setContainerHeight] = useState(0);
    const [containerWidth, setContainerWidth] = useState(0);

    // Reset scroll position cleanly when switching folders/views
    useEffect(() => {
        if (containerRef.current) {
            containerRef.current.scrollTop = 0;
        }
        setScrollTop(0);
    }, [currentFolder]);

    // Observe container geometry (single ResizeObserver, zero MutationObserver overhead)
    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;

        const updateMetrics = () => {
            setContainerWidth(Math.max(0, container.clientWidth - CONTAINER_PADDING * 2));
            setContainerHeight(container.clientHeight);
        };

        const ro = new ResizeObserver(updateMetrics);
        ro.observe(container);
        updateMetrics();

        return () => ro.disconnect();
    }, []);

    // Exact mathematical columns locked 1:1 with CSS gridTemplateColumns
    const columns = useMemo(() => {
        if (containerWidth <= 0) return 1;
        return Math.max(1, Math.floor((containerWidth + GRID_GAP) / (gridItemSize + GRID_GAP)));
    }, [containerWidth, gridItemSize]);

    const aspectRatioCss = useMemo(() => aspectRatio.replace(':', '/'), [aspectRatio]);
    const hRatio = useMemo(() => {
        const [w, h] = aspectRatio.split(':').map(Number);
        return w > 0 && h > 0 ? h / w : 1;
    }, [aspectRatio]);

    const actualItemWidth = useMemo(() => {
        if (containerWidth <= 0) return gridItemSize;
        return (containerWidth - (columns - 1) * GRID_GAP) / columns;
    }, [containerWidth, columns, gridItemSize]);

    const itemHeight = actualItemWidth * hRatio;
    const rowStride = itemHeight + GRID_GAP;

    // Pad groups for recursive view so each subdirectory starts on a fresh row
    const paddedImages = useMemo(() => {
        if (!images || images.length === 0) return [];
        const hasHeaders = images.some((img) => img.isHeaderCard);
        if (!hasHeaders) {
            return images.map((img, idx) => ({ ...img, originalIndex: idx }));
        }

        const result = [];
        let currentGroup = [];
        for (let i = 0; i < images.length; i++) {
            if (images[i].isHeaderCard && currentGroup.length > 0) {
                result.push(...currentGroup);
                const remainder = result.length % columns;
                if (remainder !== 0) {
                    const padCount = columns - remainder;
                    for (let p = 0; p < padCount; p++) {
                        result.push({ isSpacer: true, path: `spacer_${images[i].subDir}_${p}` });
                    }
                }
                currentGroup = [];
            }
            currentGroup.push({ ...images[i], originalIndex: i });
        }
        if (currentGroup.length > 0) {
            result.push(...currentGroup);
        }
        return result;
    }, [images, columns]);

    // Virtual height compression for ultra-large directories (>100k images)
    const totalRows = Math.ceil(paddedImages.length / columns);
    const logicalTotalHeight = totalRows * rowStride;
    const physicalTotalHeight = Math.min(logicalTotalHeight, MAX_PHYSICAL_SCROLL_HEIGHT);

    const maxLogicalScroll = Math.max(0, logicalTotalHeight - containerHeight);
    const maxPhysicalScroll = Math.max(0, physicalTotalHeight - containerHeight);
    const logicalScrollTop = maxPhysicalScroll > 0 && logicalTotalHeight > MAX_PHYSICAL_SCROLL_HEIGHT
        ? (scrollTop / maxPhysicalScroll) * maxLogicalScroll
        : scrollTop;

    const firstVisibleRow = rowStride > 0 ? Math.floor(logicalScrollTop / rowStride) : 0;
    const lastVisibleRow = rowStride > 0 ? Math.ceil((logicalScrollTop + containerHeight) / rowStride) : 0;

    const startRow = Math.max(0, firstVisibleRow - OVERSCAN_ROWS);
    const endRow = Math.min(totalRows, lastVisibleRow + OVERSCAN_ROWS);

    const startIndex = startRow * columns;
    const endIndex = Math.min(paddedImages.length, endRow * columns);
    const visibleImages = useMemo(
        () => paddedImages.slice(startIndex, endIndex),
        [paddedImages, startIndex, endIndex]
    );

    // Physical translateY maps logical row position cleanly onto viewport
    const offsetY = logicalTotalHeight > MAX_PHYSICAL_SCROLL_HEIGHT
        ? scrollTop + (startRow * rowStride - logicalScrollTop)
        : startRow * rowStride;

    // Group background boxes (only compute visible ones to keep DOM small even with 1,000+ subdirs)
    const visibleGroups = useMemo(() => {
        if (!paddedImages || paddedImages.length === 0) return [];
        const groups = [];
        let currentGroup = null;

        for (let i = 0; i < paddedImages.length; i++) {
            const item = paddedImages[i];
            if (item.isHeaderCard) {
                if (currentGroup) {
                    currentGroup.end = i - 1;
                    groups.push(currentGroup);
                }
                currentGroup = { subDir: item.subDir, start: i, end: i };
            } else if (currentGroup && item.subDir !== currentGroup.subDir && !item.isSpacer) {
                currentGroup.end = i - 1;
                groups.push(currentGroup);
                currentGroup = null;
            }
        }
        if (currentGroup) {
            currentGroup.end = paddedImages.length - 1;
            groups.push(currentGroup);
        }

        const viewportTop = startRow * rowStride;
        const viewportBottom = endRow * rowStride;
        const scrollShift = logicalTotalHeight > MAX_PHYSICAL_SCROLL_HEIGHT
            ? scrollTop - logicalScrollTop
            : 0;

        return groups
            .map((g) => {
                const gStartRow = Math.floor(g.start / columns);
                const gEndRow = Math.floor(g.end / columns);
                const logicalTop = gStartRow * rowStride;
                const height = (gEndRow - gStartRow + 1) * rowStride;
                return {
                    ...g,
                    logicalTop,
                    top: logicalTop + scrollShift,
                    height,
                };
            })
            .filter((g) => g.logicalTop + g.height >= viewportTop && g.logicalTop <= viewportBottom);
    }, [paddedImages, columns, rowStride, startRow, endRow, logicalTotalHeight, scrollTop, logicalScrollTop]);

    // --- Ctrl + Wheel Grid Zoom ---
    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;

        const wheelHandler = (e) => {
            if (!e.ctrlKey) return;
            e.preventDefault();
            const delta = e.deltaY * -0.5;
            const current = gridItemSizeRef.current;
            const newSize = Math.max(100, Math.min(600, Math.round(current + delta)));

            if (newSize !== current) {
                gridItemSizeRef.current = newSize;
                setGridItemSize(newSize);

                const currentSelection = selectedIndicesRef.current;
                if (currentSelection && currentSelection.size > 0) {
                    const targetIndex = Array.from(currentSelection).pop();
                    const width = Math.max(1, container.clientWidth - CONTAINER_PADDING * 2);
                    const nextCols = Math.max(1, Math.floor((width + GRID_GAP) / (newSize + GRID_GAP)));
                    const nextItemW = (width - (nextCols - 1) * GRID_GAP) / nextCols;
                    const nextRowStride = nextItemW * hRatio + GRID_GAP;
                    const row = Math.floor(targetIndex / nextCols);
                    const targetY = row * nextRowStride;
                    container.scrollTop = Math.max(0, targetY - container.clientHeight / 2 + nextRowStride / 2);
                }
            }
        };

        container.addEventListener('wheel', wheelHandler, { passive: false });
        return () => container.removeEventListener('wheel', wheelHandler);
    }, [hRatio]);

    // rAF-throttled scroll handler
    const handleScroll = useCallback((e) => {
        const nextTop = e.currentTarget.scrollTop;
        if (scrollRafRef.current) return;
        scrollRafRef.current = requestAnimationFrame(() => {
            scrollRafRef.current = null;
            setScrollTop(nextTop);
        });
    }, []);

    useEffect(() => {
        return () => {
            if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
        };
    }, []);

    const toggleFavorite = useCallback((e, path) => {
        e.stopPropagation();
        metadataStore.toggleFavorite(path);
    }, []);

    // --- Native Drag (Output) ---
    const handleDragStart = useCallback((e, index) => {
        const curImages = imagesRef.current;
        const curSel = selectedIndicesRef.current;
        const paths = [];
        if (curSel.has(index)) {
            curSel.forEach((idx) => {
                if (curImages[idx] && !curImages[idx].isHeaderCard) paths.push(curImages[idx].path);
            });
        } else if (curImages[index] && !curImages[index].isHeaderCard) {
            paths.push(curImages[index].path);
        }

        if (paths.length > 0) {
            e.preventDefault();
            FileSystem.startDrag(paths);
        }
    }, []);

    // --- Drop Handling (Input) ---
    const handleDragOver = (e) => {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
    };

    const handleDrop = async (e) => {
        e.preventDefault();
        e.stopPropagation();

        if (!isRealPath) return;

        let files = [];
        if (e.dataTransfer.files.length > 0) {
            files = Array.from(e.dataTransfer.files)
                .map((f) => window.electron.getFilePath(f))
                .filter(Boolean);
        }

        if (files.length === 0) return;

        // Prevent accidental self-drop within the same grid
        const existingSet = new Set(images.map((img) => img.path));
        if (files.every((p) => existingSet.has(p))) return;

        await executeFileTransfer({
            sources: files,
            targetFolder: currentFolder,
            isCut: !e.ctrlKey,
            clearClipboardOnMove: false,
            setConfirmModal,
            onComplete: () => {
                if (onRefresh) onRefresh();
            },
        });
    };

    const handleContextMenu = useCallback((e, filePath) => {
        e.preventDefault();
        e.stopPropagation();

        const curImages = imagesRef.current;
        const curSel = selectedIndicesRef.current;

        let affectedPaths = [];
        if (filePath) {
            const imgIndex = curImages.findIndex((img) => img.path === filePath);
            const isSelected = imgIndex !== -1 && curSel.has(imgIndex);

            if (isSelected && curSel.size > 0) {
                curSel.forEach((idx) => {
                    if (curImages[idx] && !curImages[idx].isHeaderCard) affectedPaths.push(curImages[idx].path);
                });
            } else {
                affectedPaths = [filePath];
                if (imgIndex !== -1) {
                    onImageClick(imgIndex, { ctrlKey: false, shiftKey: false, metaKey: false });
                }
            }
        }

        setContextMenu({
            x: e.clientX,
            y: e.clientY,
            filePath,
            affectedPaths,
        });
    }, [onImageClick]);

    const handleContextOption = async (action) => {
        const targetPath = contextMenu.filePath;
        const affectedPaths = contextMenu.affectedPaths || (targetPath ? [targetPath] : []);
        setContextMenu(null);

        if (action === 'cut') {
            await FileSystem.cutToClipboard(affectedPaths.length > 0 ? affectedPaths : [targetPath]);
        } else if (action === 'paste') {
            await pasteToFolder({
                targetFolder: currentFolder,
                setConfirmModal,
                onComplete: () => {
                    if (onRefresh) onRefresh();
                },
            });
        } else if (action === 'copy') {
            await FileSystem.copyToClipboard(affectedPaths.length > 0 ? affectedPaths : [targetPath]);
        } else if (action === 'move_to' || action === 'copy_to') {
            const paths = affectedPaths.length > 0 ? affectedPaths : [targetPath];
            const destPath = await FileSystem.selectFolder();
            if (!destPath) return;

            await executeFileTransfer({
                sources: paths,
                targetFolder: destPath,
                isCut: action === 'move_to',
                clearClipboardOnMove: false,
                setConfirmModal,
                onComplete: () => {
                    if (onRefresh) onRefresh();
                },
            });
        } else if (action === 'delete') {
            const pathsToDelete = affectedPaths.length > 0 ? affectedPaths : (targetPath ? [targetPath] : []);
            if (pathsToDelete.length === 0) return;

            const executeDelete = async () => {
                await FileSystem.deleteFiles(pathsToDelete);
                if (onRefresh) onRefresh();
            };

            if (setConfirmModal && localStorage.getItem('settings_confirm_delete') !== 'false') {
                setConfirmModal({
                    title: 'Delete Items',
                    message: `Are you sure you want to move ${pathsToDelete.length} item(s) to the Recycle Bin?`,
                    confirmText: 'Move to Recycle Bin',
                    confirmKind: 'danger',
                    onConfirm: async () => {
                        setConfirmModal(null);
                        await executeDelete();
                    },
                    onCancel: () => setConfirmModal(null)
                });
            } else {
                await executeDelete();
            }
        } else if (action === 'refresh') {
            if (isRealPath) {
                await FileSystem.clearThumbnailsForFolder(currentFolder);
                thumbnailScheduler.invalidateFolder(currentFolder);
                modelThumbnailGenerator.invalidate(currentFolder);
            }
            if (onRefresh) onRefresh();
        } else if (action === 'rename') {
            const fileName = targetPath.split(/[/\\]/).pop();
            const lastDotIndex = fileName.lastIndexOf('.');
            const baseName = lastDotIndex !== -1 ? fileName.substring(0, lastDotIndex) : fileName;
            const ext = lastDotIndex !== -1 ? fileName.substring(lastDotIndex) : '';
            setRenameModal({ isOpen: true, filePath: targetPath, initialName: baseName, ext });
        } else if (action === 'reveal') {
            FileSystem.showInFolder(targetPath || currentFolder);
        }
    };

    // --- Pure Mathematical Drag Selection (O(intersected rows), supports off-screen virtual items) ---
    const geometryRef = useRef({
        columns,
        actualItemWidth,
        itemHeight,
        rowStride,
        paddedImages,
        logicalTotalHeight,
        physicalTotalHeight,
        containerHeight,
    });
    geometryRef.current = {
        columns,
        actualItemWidth,
        itemHeight,
        rowStride,
        paddedImages,
        logicalTotalHeight,
        physicalTotalHeight,
        containerHeight,
    };

    const handleMouseDown = (e) => {
        if (e.button !== 0) return;
        if (e.target.closest('.image-card')) return;
        if (contextMenu || e.target.closest('[class*="z-[1000]"]') || e.target.closest('[role="dialog"]')) return;

        const container = containerRef.current;
        if (!container) return;

        // Allow empty-area click to clear selection if no drag movement occurs
        const rect = container.getBoundingClientRect();
        const startX = e.clientX - rect.left + container.scrollLeft;
        const startY = e.clientY - rect.top + container.scrollTop;

        dragStartPos.current = { x: startX, y: startY };
        const initialBox = { startX, startY, endX: startX, endY: startY };
        selectionBoxRef.current = initialBox;
        setSelectionBox(initialBox);
        setIsDragSelecting(true);
    };

    useEffect(() => {
        if (!isDragSelecting) return;

        const onMouseMove = (e) => {
            const container = containerRef.current;
            if (!container || !dragStartPos.current) return;
            const rect = container.getBoundingClientRect();
            const currentX = e.clientX - rect.left + container.scrollLeft;
            const currentY = e.clientY - rect.top + container.scrollTop;

            const nextBox = {
                startX: dragStartPos.current.x,
                startY: dragStartPos.current.y,
                endX: currentX,
                endY: currentY,
            };
            selectionBoxRef.current = nextBox;
            setSelectionBox(nextBox);
        };

        const onMouseUp = (e) => {
            const boxRaw = selectionBoxRef.current;
            const geom = geometryRef.current;

            if (boxRaw && onBatchSelect) {
                const bx1 = Math.min(boxRaw.startX, boxRaw.endX);
                const by1 = Math.min(boxRaw.startY, boxRaw.endY);
                const bx2 = Math.max(boxRaw.startX, boxRaw.endX);
                const by2 = Math.max(boxRaw.startY, boxRaw.endY);
                const movedEnough = (bx2 - bx1) > 4 || (by2 - by1) > 4;

                if (!movedEnough) {
                    if (!e.ctrlKey && !e.metaKey) {
                        onBatchSelect(new Set());
                    }
                } else {
                    const newSelected = new Set(e.ctrlKey || e.metaKey ? selectedIndicesRef.current : []);
                    const colStride = geom.actualItemWidth + GRID_GAP;

                    // Map physical Y coordinates back to logical Y if scroll compression is active
                    const mapY = (py) => {
                        const contentY = Math.max(0, py - CONTAINER_PADDING);
                        if (geom.logicalTotalHeight > MAX_PHYSICAL_SCROLL_HEIGHT && geom.physicalTotalHeight > 0) {
                            return (contentY / geom.physicalTotalHeight) * geom.logicalTotalHeight;
                        }
                        return contentY;
                    };

                    const ly1 = mapY(by1);
                    const ly2 = mapY(by2);
                    const lx1 = bx1 - CONTAINER_PADDING;
                    const lx2 = bx2 - CONTAINER_PADDING;

                    const rStart = Math.max(0, Math.floor(ly1 / geom.rowStride));
                    const rEnd = Math.min(
                        Math.ceil(geom.paddedImages.length / geom.columns) - 1,
                        Math.floor(ly2 / geom.rowStride)
                    );
                    const cStart = Math.max(0, Math.floor(lx1 / colStride));
                    const cEnd = Math.min(geom.columns - 1, Math.floor(lx2 / colStride));

                    for (let r = rStart; r <= rEnd; r++) {
                        const itemTop = r * geom.rowStride;
                        const itemBottom = itemTop + geom.itemHeight;
                        if (itemBottom < ly1 || itemTop > ly2) continue;

                        for (let c = cStart; c <= cEnd; c++) {
                            const itemLeft = c * colStride;
                            const itemRight = itemLeft + geom.actualItemWidth;
                            if (itemRight < lx1 || itemLeft > lx2) continue;

                            const paddedIdx = r * geom.columns + c;
                            const item = geom.paddedImages[paddedIdx];
                            if (item && !item.isSpacer && !item.isHeaderCard && item.originalIndex !== undefined) {
                                newSelected.add(item.originalIndex);
                            }
                        }
                    }

                    onBatchSelect(newSelected);
                }
            }

            selectionBoxRef.current = null;
            dragStartPos.current = null;
            setIsDragSelecting(false);
            setSelectionBox(null);
        };

        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
        return () => {
            window.removeEventListener('mousemove', onMouseMove);
            window.removeEventListener('mouseup', onMouseUp);
        };
    }, [isDragSelecting, onBatchSelect]);

    const boxStyle = selectionBox ? {
        left: Math.min(selectionBox.startX, selectionBox.endX),
        top: Math.min(selectionBox.startY, selectionBox.endY),
        width: Math.abs(selectionBox.endX - selectionBox.startX),
        height: Math.abs(selectionBox.endY - selectionBox.startY),
        opacity: 1
    } : {};

    return (
        <div
            ref={containerRef}
            className="flex-1 bg-neutral-900 overflow-y-auto relative select-none image-grid-container"
            onMouseDown={handleMouseDown}
            onContextMenu={(e) => handleContextMenu(e, null)}
            onDragOver={handleDragOver}
            onDrop={handleDrop}
            onScroll={handleScroll}
        >
            <div className="p-4 relative" style={{ height: Math.max(physicalTotalHeight + CONTAINER_PADDING * 2, containerHeight) }}>
                {/* Visible Group Background Layers */}
                {visibleGroups.length > 0 && (
                    <div className="absolute top-4 left-4 right-4 pointer-events-none z-0">
                        {visibleGroups.map((g) => (
                            <div
                                key={g.subDir}
                                className="absolute bg-white/[0.02] border border-white/5 rounded-xl"
                                style={{
                                    top: g.top - 6,
                                    left: -6,
                                    right: -6,
                                    height: g.height - GRID_GAP + 12
                                }}
                            />
                        ))}
                    </div>
                )}

                {/* Selection Box */}
                {isDragSelecting && (
                    <div
                        className="absolute bg-blue-500/30 border border-blue-400 z-50 pointer-events-none"
                        style={boxStyle}
                    />
                )}

                {paddedImages.length === 0 ? (
                    <div className="flex flex-col items-center justify-center h-full text-gray-500">
                        <ImageIcon size={64} className="mb-4 opacity-20" />
                        <p>Select a folder to view images</p>
                    </div>
                ) : (
                    <div
                        className="grid gap-4"
                        style={{
                            gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                            transform: `translate3d(0, ${offsetY}px, 0)`,
                            willChange: 'transform',
                        }}
                    >
                        {visibleImages.map((img) => {
                            const realIndex = img.originalIndex;

                            if (img.isSpacer) {
                                return <div key={img.path} className="pointer-events-none" />;
                            }

                            if (img.isHeaderCard) {
                                return (
                                    <div
                                        key={img.path}
                                        data-grid-item="true"
                                        data-original-index={realIndex}
                                        className="relative rounded-lg flex flex-col items-center justify-center p-4 transition-all select-none z-10 group bg-transparent"
                                        style={{ aspectRatio: aspectRatioCss }}
                                    >
                                        <div className="absolute inset-[4px] rounded-[calc(0.5rem-4px)] border-2 border-dashed border-neutral-700/40 pointer-events-none transition-colors group-hover:border-neutral-600/50"></div>
                                        <div className="bg-neutral-950/20 p-4 rounded-full border border-neutral-800 mb-3 shadow-[0_4px_12px_rgba(0,0,0,0.4)] text-neutral-400 z-10">
                                            <Folder size={28} strokeWidth={1} />
                                        </div>
                                        <span className="text-xs font-medium text-center uppercase tracking-[0.2em] break-all w-full leading-relaxed text-neutral-500 z-10">{img.name}</span>
                                    </div>
                                );
                            }

                            return (
                                <GridCard
                                    key={img.path}
                                    img={img}
                                    realIndex={realIndex}
                                    aspectRatioCss={aspectRatioCss}
                                    isSelected={selectedIndices.has(realIndex)}
                                    isActive={isActive}
                                    isFav={favSet.has(img.path)}
                                    colorHex={showColorTag ? imageColors[img.path] || null : null}
                                    onImageClick={onImageClick}
                                    onImageDoubleClick={onImageDoubleClick}
                                    onContextMenu={handleContextMenu}
                                    onDragStart={handleDragStart}
                                    onToggleFavorite={toggleFavorite}
                                />
                            );
                        })}
                    </div>
                )}
            </div>

            {contextMenu && (() => {
                const pluginContextActions = PluginEngine.getActions()
                    .filter((a) => a.showInContextMenu)
                    .map((a) => {
                        const opt = {
                            label: a.name,
                            icon: <Wand2 size={14} className="text-blue-400" />,
                            onClick: () => {
                                const targetPath = contextMenu.filePath;
                                const affectedPaths = contextMenu.affectedPaths || (targetPath ? [targetPath] : []);
                                setContextMenu(null);
                                if (a.onExecute) a.onExecute(affectedPaths);
                            },
                            disabled: !contextMenu.filePath
                        };
                        if (a.submenu) {
                            opt.submenu = a.submenu.map((sub) => ({
                                label: sub.label,
                                icon: sub.icon,
                                onClick: () => {
                                    const targetPath = contextMenu.filePath;
                                    const affectedPaths = contextMenu.affectedPaths || (targetPath ? [targetPath] : []);
                                    setContextMenu(null);
                                    if (sub.onClick) sub.onClick(affectedPaths);
                                }
                            }));
                        }
                        return opt;
                    });

                const baseOptions = [
                    { label: 'Cut', icon: <Scissors size={14} />, onClick: () => handleContextOption('cut'), disabled: !contextMenu.filePath },
                    { label: 'Copy', icon: <Copy size={14} />, onClick: () => handleContextOption('copy'), disabled: !contextMenu.filePath },
                    { label: 'Paste', icon: <Clipboard size={14} />, onClick: () => handleContextOption('paste'), disabled: !isRealPath },
                    { type: 'divider' },
                    { label: 'Rename', icon: <Edit2 size={14} />, onClick: () => handleContextOption('rename'), disabled: !contextMenu.filePath },
                    { type: 'divider' },
                    { label: 'Copy File Path', icon: <FileText size={14} />, onClick: () => { navigator.clipboard.writeText(contextMenu.filePath); setContextMenu(null); }, disabled: !contextMenu.filePath },
                    { label: 'Copy to...', icon: <Copy size={14} />, onClick: () => handleContextOption('copy_to'), disabled: !contextMenu.filePath },
                    { label: 'Move to...', icon: <Truck size={14} />, onClick: () => handleContextOption('move_to'), disabled: !contextMenu.filePath },
                    { label: 'Refresh', icon: <RefreshCw size={14} />, onClick: () => handleContextOption('refresh') },
                    { label: 'Show in Explorer', icon: <Folder size={14} />, onClick: () => handleContextOption('reveal'), disabled: !contextMenu.filePath && !isRealPath },
                    { type: 'divider' },
                    { label: 'Delete', icon: <Trash2 size={14} />, onClick: () => handleContextOption('delete'), danger: true, disabled: !contextMenu.filePath }
                ];

                const finalOptions = pluginContextActions.length > 0
                    ? [...pluginContextActions, { type: 'divider' }, ...baseOptions]
                    : baseOptions;

                return (
                    <ContextMenu
                        x={contextMenu.x}
                        y={contextMenu.y}
                        onClose={() => setContextMenu(null)}
                        options={finalOptions}
                    />
                );
            })()}

            {renameModal.isOpen && (
                <InputModal
                    isOpen={true}
                    title="Rename File"
                    initialValue={renameModal.initialName}
                    placeholder="Enter new file name"
                    onConfirm={async (newName) => {
                        if (newName && newName !== renameModal.initialName) {
                            const fullNewName = newName + renameModal.ext;
                            const success = await FileSystem.renameItem(renameModal.filePath, fullNewName);
                            if (success !== false) {
                                thumbnailScheduler.invalidatePaths([renameModal.filePath]);
                                modelThumbnailGenerator.invalidate(renameModal.filePath);
                                notifyFolderTreeRefresh([currentFolder]);
                                if (onRefresh) onRefresh();
                            }
                        }
                        setRenameModal({ isOpen: false, filePath: '', initialName: '', ext: '' });
                    }}
                    onCancel={() => setRenameModal({ isOpen: false, filePath: '', initialName: '', ext: '' })}
                />
            )}
        </div>
    );
};

export default ImageGrid;
