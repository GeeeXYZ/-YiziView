import React, { useState, useRef, useEffect } from 'react';
import { Copy, Check, Crosshair, Layers, ChevronLeft } from 'lucide-react';
import Sidebar from './Sidebar';
import ImageGrid from './ImageGrid';
import ImageViewer from './ImageViewer';
import BottomPanel from './BottomPanel';
import SortControl from './SortControl';
import { FileSystem } from '@/managers/FileSystem';
import { useTranslation } from '../hooks/useTranslation';
import { isVirtualViewPath } from '../hooks/usePanelState';

const CopyButton = ({ path }) => {
    const [copied, setCopied] = useState(false);
    return (
        <button
            onClick={(e) => {
                e.stopPropagation();
                navigator.clipboard.writeText(path);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
            }}
            className="text-gray-500 hover:text-white p-1 rounded transition-colors"
            title="Copy Path"
        >
            {copied ? <Check size={14} className="text-blue-400" /> : <Copy size={14} />}
        </button>
    );
};

/**
 * Panel component - represents a single view panel in split view.
 */
const Panel = ({
    panelId,
    isActive,
    panelState,
    onActivate,
    setConfirmModal,
    hasCloseButton,
}) => {
    const [locateTrigger, setLocateTrigger] = useState(0);
    const [isPanelMaximized, setIsPanelMaximized] = useState(false);
    const [remoteImage, setRemoteImage] = useState(null);
    const panelContainerRef = useRef(null);
    const { t } = useTranslation();

    const {
        currentFolder,
        images,
        loading,
        selectedIndices,
        viewingIndex,
        aspectRatio,
        setImages,
        setSelectedIndices,
        setLastSelectedIndex,
        setViewingIndex,
        setAspectRatio,
        handleNext,
        handlePrev,
        handleImageClick,
        handleSelectionChange,
        handleImageDoubleClick,
        handleTagSelect,
        handleFolderSelect,
        refreshCurrentView,
    } = panelState;

    const isRealFolder = !isVirtualViewPath(currentFolder);

    // Handle delete in viewer (safely skips recursive HeaderCard items)
    const handleViewerDelete = () => {
        if (viewingIndex === null || !images[viewingIndex] || images[viewingIndex].isHeaderCard) return;

        const pathToDelete = images[viewingIndex].path;

        const executeDelete = async () => {
            const success = await FileSystem.deleteFile(pathToDelete);
            if (!success) return;

            const newImages = images.filter((_, i) => i !== viewingIndex);
            setImages(newImages);

            // Find nearest non-header item forward, then backward
            let nextIdx = -1;
            for (let i = Math.min(viewingIndex, newImages.length - 1); i < newImages.length && i >= 0; i++) {
                if (!newImages[i].isHeaderCard) {
                    nextIdx = i;
                    break;
                }
            }
            if (nextIdx === -1) {
                for (let i = Math.min(viewingIndex - 1, newImages.length - 1); i >= 0; i--) {
                    if (!newImages[i].isHeaderCard) {
                        nextIdx = i;
                        break;
                    }
                }
            }

            if (nextIdx === -1) {
                setViewingIndex(null);
                setSelectedIndices(new Set());
                setLastSelectedIndex(null);
            } else {
                setViewingIndex(nextIdx);
                setSelectedIndices(new Set([nextIdx]));
                setLastSelectedIndex(nextIdx);
            }
        };

        if (localStorage.getItem('settings_confirm_delete') === 'false') {
            executeDelete();
        } else {
            setConfirmModal({
                title: t('deleteImage'),
                message: t('deleteImageConfirm', { name: images[viewingIndex].name }),
                confirmText: t('moveToBin'),
                confirmKind: 'danger',
                onConfirm: async () => {
                    setConfirmModal(null);
                    await executeDelete();
                },
                onCancel: () => setConfirmModal(null)
            });
        }
    };

    const [sidebarWidth, setSidebarWidth] = useState(() => {
        const savedWidth = localStorage.getItem(`sidebar_width_${panelId}`);
        return savedWidth ? parseInt(savedWidth, 10) : 224;
    });

    const isResizingRef = useRef(false);

    const handleSidebarMouseDown = (e) => {
        e.preventDefault();
        isResizingRef.current = true;
        document.body.style.cursor = 'col-resize';

        const handleMouseMove = (mouseMoveEvent) => {
            if (!isResizingRef.current || !panelContainerRef.current) return;
            const panelRect = panelContainerRef.current.getBoundingClientRect();
            const newWidth = Math.max(150, Math.min(600, mouseMoveEvent.clientX - panelRect.left));
            setSidebarWidth(newWidth);
        };

        const handleMouseUp = () => {
            isResizingRef.current = false;
            document.body.style.cursor = 'default';
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
        };

        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
    };

    useEffect(() => {
        localStorage.setItem(`sidebar_width_${panelId}`, sidebarWidth.toString());
    }, [sidebarWidth, panelId]);

    // Keyboard shortcuts: Enter = fullscreen, Ctrl+Enter = panel-maximized
    useEffect(() => {
        if (!isActive) return;

        const handleKeyDown = (e) => {
            if (viewingIndex !== null) return;
            if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
            if (selectedIndices.size !== 1) return;

            if (e.key === 'Enter') {
                e.preventDefault();
                const index = Array.from(selectedIndices)[0];
                if (!images[index] || images[index].isHeaderCard) return;
                setIsPanelMaximized(Boolean(e.ctrlKey || e.metaKey));
                setViewingIndex(index);
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isActive, selectedIndices, viewingIndex, images, setViewingIndex]);

    // Cross-panel protocol: Only the active panel (or panel-1 if target matches local path) responds
    useEffect(() => {
        const handleRemoteMaximize = (e) => {
            const { path, url, label } = e.detail || {};
            if (url) {
                if (!isActive) return;
                setRemoteImage({ path: url, url, name: label || 'Remote Image' });
                setIsPanelMaximized(true);
                return;
            }
            if (!path || !images) return;
            const index = images.findIndex((img) => img.path === path);
            if (index !== -1 && isActive) {
                setViewingIndex(index);
                setIsPanelMaximized(true);
                setSelectedIndices(new Set([index]));
                setLastSelectedIndex(index);
            }
        };
        window.addEventListener('maximize-in-panel', handleRemoteMaximize);
        return () => window.removeEventListener('maximize-in-panel', handleRemoteMaximize);
    }, [isActive, images, setViewingIndex, setSelectedIndices, setLastSelectedIndex]);

    return (
        <div
            ref={panelContainerRef}
            id={`panel-container-${panelId}`}
            className="flex h-full overflow-hidden"
            onClick={onActivate}
        >
            {/* Sidebar */}
            <div
                className="h-full flex flex-col bg-neutral-900/50 shrink-0 relative border-r border-neutral-800"
                style={{ width: `${sidebarWidth}px` }}
                onMouseDown={onActivate}
            >
                <Sidebar
                    onFolderSelect={handleFolderSelect}
                    currentPath={currentFolder}
                    onTagSelect={handleTagSelect}
                    setConfirmModal={setConfirmModal}
                    locateTrigger={locateTrigger}
                />

                <div
                    className="absolute right-0 top-0 bottom-0 w-[10px] translate-x-1/2 z-20 cursor-col-resize hover:bg-blue-500/20 transition-colors"
                    onMouseDown={handleSidebarMouseDown}
                    onDoubleClick={() => setSidebarWidth(224)}
                    title="Double click to reset width"
                />
            </div>

            {/* Main Content Area */}
            <div className="flex-1 flex flex-col h-full overflow-hidden min-w-0">
                {/* Panel Top Bar */}
                <div
                    className={`h-12 border-b border-neutral-800 flex items-center px-4 shrink-0 transition-colors duration-200 ${isActive ? 'bg-blue-900/20 backdrop-blur' : 'bg-neutral-900/90 backdrop-blur'}`}
                    onMouseDown={onActivate}
                >
                    <div className="flex items-center gap-1.5 mr-2 -ml-2">
                        <button
                            onClick={(e) => {
                                e.stopPropagation();
                                panelState.handleBack();
                            }}
                            disabled={!panelState.canGoBack}
                            className={`px-2 rounded h-8 transition-colors flex items-center justify-center ${panelState.canGoBack ? 'text-gray-400 hover:bg-neutral-700/50 cursor-pointer' : 'text-neutral-700/50 cursor-not-allowed'}`}
                            title={t('goBack')}
                        >
                            <ChevronLeft size={20} strokeWidth={2.5} />
                        </button>
                    </div>

                    <div className={`flex-1 font-medium text-sm truncate text-center flex items-center justify-center gap-2 ${isActive ? 'text-blue-400' : 'text-gray-400'}`}>
                        {isRealFolder && (
                            <button
                                onClick={(e) => {
                                    e.stopPropagation();
                                    setLocateTrigger((prev) => prev + 1);
                                }}
                                className="text-gray-500 hover:text-white p-1 rounded transition-colors"
                                title={t('locateTree')}
                            >
                                <Crosshair size={14} />
                            </button>
                        )}
                        <span>{currentFolder ? (currentFolder.length > 60 ? '...' + currentFolder.slice(-60) : currentFolder) : `${t('panel')} ${panelId}`}</span>
                        {isRealFolder && <CopyButton path={currentFolder} />}
                    </div>

                    <div className={`flex items-center gap-1 ml-2 ${hasCloseButton ? 'mr-8' : ''}`}>
                        <button
                            onClick={() => panelState.setIsRecursive((prev) => !prev)}
                            className={`px-2 rounded h-8 transition-colors flex items-center justify-center ${panelState.isRecursive ? 'bg-blue-500/20 text-blue-400' : 'hover:bg-neutral-700/50 text-gray-400'}`}
                            title={t('penetrationBrowse')}
                        >
                            <Layers size={16} />
                        </button>
                        <SortControl
                            sortConfig={panelState.sortConfig}
                            onSortChange={panelState.handleSortChange}
                        />
                    </div>
                </div>

                {/* Content Area (single scroll container owned by ImageGrid) */}
                <div className="flex-1 flex flex-col overflow-hidden relative" onMouseDown={onActivate}>
                    {loading ? (
                        <div className="flex items-center justify-center h-full text-gray-500">
                            {t('loading')}
                        </div>
                    ) : (
                        <div className="absolute inset-0 flex flex-col min-w-0 bg-black/40 overflow-hidden">
                            <ImageGrid
                                images={images}
                                selectedIndices={selectedIndices}
                                onImageClick={handleImageClick}
                                onImageDoubleClick={handleImageDoubleClick}
                                onBatchSelect={handleSelectionChange}
                                currentFolder={currentFolder}
                                aspectRatio={aspectRatio}
                                isActive={isActive}
                                onRefresh={refreshCurrentView}
                                setConfirmModal={setConfirmModal}
                            />
                        </div>
                    )}

                    {/* Bottom Panel */}
                    {!loading && !isPanelMaximized && viewingIndex === null && (
                        <BottomPanel
                            isActive={isActive}
                            selectedIndices={selectedIndices}
                            images={images}
                            aspectRatio={aspectRatio}
                            setAspectRatio={setAspectRatio}
                            onTagsChange={() => {
                                if (currentFolder && (currentFolder.startsWith('Tag: ') || currentFolder.startsWith('Tags ('))) {
                                    refreshCurrentView();
                                }
                            }}
                            onPanelMaximize={(index) => {
                                setIsPanelMaximized(true);
                                setViewingIndex(index);
                            }}
                        />
                    )}

                    {/* Viewer: Fullscreen */}
                    {viewingIndex !== null && !isPanelMaximized && !remoteImage && (
                        <div className="fixed inset-0 bg-black z-[200] flex flex-col items-center justify-center">
                            <ImageViewer
                                image={images[viewingIndex]}
                                onClose={() => setViewingIndex(null)}
                                onNext={handleNext}
                                onPrev={handlePrev}
                                onDelete={handleViewerDelete}
                                contained={false}
                            />
                        </div>
                    )}

                    {/* Viewer: Panel-contained */}
                    {(viewingIndex !== null || remoteImage) && isPanelMaximized && (
                        <ImageViewer
                            image={remoteImage || images[viewingIndex]}
                            onClose={() => {
                                setViewingIndex(null);
                                setRemoteImage(null);
                                setIsPanelMaximized(false);
                            }}
                            onNext={remoteImage ? undefined : handleNext}
                            onPrev={remoteImage ? undefined : handlePrev}
                            onDelete={remoteImage ? undefined : handleViewerDelete}
                            contained={true}
                        />
                    )}
                </div>
            </div>
        </div>
    );
};

export default Panel;
