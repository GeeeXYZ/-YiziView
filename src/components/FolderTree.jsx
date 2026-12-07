import React, { useState, useEffect, useRef, useCallback, memo } from 'react';
import { FileSystem } from '@/managers/FileSystem';
import ContextMenu from '@/components/ui/ContextMenu';
import InputModal from '@/components/ui/InputModal';
import { useExpandedFolders } from '../contexts/ExpandedFoldersContext';
import { metadataStore, useFolderColor, useIsPathCut } from '@/stores/metadataStore';
import { executeFileTransfer, pasteToFolder, notifyFolderTreeRefresh } from '@/utils/fileTransfer';
import { thumbnailScheduler } from '@/utils/thumbnailScheduler';
import { modelThumbnailGenerator } from '@/utils/ModelThumbnailGenerator';
import {
    ChevronRight,
    Folder,
    FolderOpen,
    Plus,
    Edit2,
    Trash2,
    Copy,
    Scissors,
    Clipboard,
    FileInput,
    RefreshCw,
    Palette,
    XCircle
} from 'lucide-react';

const FOLDER_COLORS = [
    { name: 'none', color: 'bg-transparent', hex: '' },
    { name: 'red', color: 'bg-red-500', hex: '#ef4444' },
    { name: 'yellow', color: 'bg-yellow-500', hex: '#eab308' },
    { name: 'green', color: 'bg-green-500', hex: '#22c55e' },
    { name: 'blue', color: 'bg-blue-500', hex: '#3b82f6' },
    { name: 'purple', color: 'bg-purple-500', hex: '#a855f7' },
];

const normalizeDir = (p) => (p ? p.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase() : '');

const FolderTree = memo(({
    name,
    path,
    onSelect,
    level = 0,
    currentPath,
    initialHasChildren = null,
    onRefresh,
    setConfirmModal,
    refreshSignal,
    searchQuery = '',
    locatePath,
    locateTrigger
}) => {
    const { expandedSet, setFolderExpanded } = useExpandedFolders() || {};
    const isExpanded = searchQuery ? false : Boolean(expandedSet?.has(path));

    const [subfolders, setSubfolders] = useState([]);
    const [isLoading, setIsLoading] = useState(false);
    const [hasLoaded, setHasLoaded] = useState(false);
    const [hasChildren, setHasChildren] = useState(initialHasChildren);

    const [contextMenu, setContextMenu] = useState(null);
    const [modalConfig, setModalConfig] = useState(null);
    const [isDragOver, setIsDragOver] = useState(false);

    // Fine-grained store subscriptions (zero per-node window listeners / localStorage JSON.parse)
    const folderColor = useFolderColor(path);
    const isCut = useIsPathCut(path);

    const itemRef = useRef(null);
    const lastLocateTriggerRef = useRef(0);
    const lastRefreshVersionRef = useRef(refreshSignal?.version || 0);

    const checkChildren = useCallback(async () => {
        const has = await FileSystem.checkHasSubdirectories(path);
        setHasChildren(has);
    }, [path]);

    const refreshSubfolders = useCallback(async () => {
        setIsLoading(true);
        try {
            const folders = await FileSystem.getSubdirectories(path);
            setSubfolders(folders);
            setHasLoaded(true);
            setHasChildren(folders.length > 0);
        } finally {
            setIsLoading(false);
        }
    }, [path]);

    // Check children on mount if not pre-supplied by parent
    useEffect(() => {
        if (initialHasChildren === null) {
            checkChildren();
        }
    }, [initialHasChildren, checkChildren]);

    // Lazy-load children whenever node becomes expanded without having loaded yet
    useEffect(() => {
        if (isExpanded && !hasLoaded && !isLoading) {
            refreshSubfolders();
        }
    }, [isExpanded, hasLoaded, isLoading, refreshSubfolders]);

    // Surgical tree refresh: only refresh THIS node if its path is affected (or wildcard refresh)
    useEffect(() => {
        const version = refreshSignal?.version || 0;
        if (version === 0 || version === lastRefreshVersionRef.current) return;
        lastRefreshVersionRef.current = version;

        const targetDirs = refreshSignal?.dirs || [];
        const normSelf = normalizeDir(path);
        const isTargeted = targetDirs.length === 0 || targetDirs.some((d) => normalizeDir(d) === normSelf);

        if (!isTargeted) return;
        if (isExpanded || hasLoaded) {
            refreshSubfolders();
        } else {
            checkChildren();
        }
    }, [refreshSignal, path, isExpanded, hasLoaded, refreshSubfolders, checkChildren]);

    // Auto expand & scroll into view for Locate in Tree
    useEffect(() => {
        if (locatePath && locateTrigger > 0 && locateTrigger !== lastLocateTriggerRef.current) {
            const normPath = normalizeDir(path);
            const normLocate = normalizeDir(locatePath);
            const isAncestor = normLocate.startsWith(`${normPath}/`);
            const isTarget = normPath === normLocate;

            if (isAncestor || isTarget) {
                lastLocateTriggerRef.current = locateTrigger;
                if (!isExpanded && setFolderExpanded) {
                    setFolderExpanded(path, true);
                }
                if (isTarget && itemRef.current) {
                    setTimeout(() => {
                        itemRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    }, 100);
                }
            }
        }
    }, [locatePath, locateTrigger, path, isExpanded, setFolderExpanded]);

    const handleSetColor = (colorHex) => {
        metadataStore.setFolderColor(path, colorHex);
        setContextMenu(null);
    };

    const handleToggle = (e) => {
        if (e) e.stopPropagation();
        if (!searchQuery && setFolderExpanded) {
            setFolderExpanded(path, !isExpanded);
        }
    };

    const handleSelect = (e) => {
        e.stopPropagation();
        onSelect(path);

        if (hasChildren !== false && !isExpanded && !searchQuery && setFolderExpanded) {
            setFolderExpanded(path, true);
        }
    };

    const handleRightClick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        setContextMenu({ x: e.clientX, y: e.clientY });
    };

    const getParentDir = (p) => {
        const idx = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
        return idx > 0 ? p.slice(0, idx) : null;
    };

    const handleMenuOption = async (action) => {
        setContextMenu(null);
        if (action === 'create') {
            setModalConfig({ type: 'create', title: 'New Folder', initialValue: 'New Folder' });
        } else if (action === 'rename') {
            setModalConfig({ type: 'rename', title: 'Rename Folder', initialValue: name });
        } else if (action === 'delete') {
            const performDelete = async () => {
                const success = await FileSystem.deleteFile(path);
                if (success) {
                    if (onRefresh) onRefresh();
                    notifyFolderTreeRefresh([getParentDir(path)]);
                    window.dispatchEvent(new CustomEvent('folder-deleted', { detail: path }));
                }
            };

            if (setConfirmModal) {
                setConfirmModal({
                    title: 'Delete Folder',
                    message: `Are you sure you want to move "${name}" to the Recycle Bin?`,
                    confirmText: 'Delete',
                    confirmKind: 'danger',
                    onConfirm: async () => {
                        setConfirmModal(null);
                        await performDelete();
                    },
                    onCancel: () => setConfirmModal(null)
                });
            } else if (confirm(`Are you sure you want to delete "${name}"? This will move it to trash.`)) {
                await performDelete();
            }
        } else if (action === 'cut') {
            FileSystem.cutToClipboard([path]);
        } else if (action === 'copy') {
            FileSystem.copyToClipboard([path]);
        } else if (action === 'paste') {
            await pasteToFolder({
                targetFolder: path,
                setConfirmModal,
                onComplete: () => {
                    if (isExpanded) refreshSubfolders();
                    if (onRefresh) onRefresh();
                },
            });
        } else if (action === 'refresh') {
            await FileSystem.clearThumbnailsForFolder(path);
            thumbnailScheduler.invalidateFolder(path);
            modelThumbnailGenerator.invalidate(path);
            if (isExpanded) refreshSubfolders();
            else checkChildren();
        }
    };

    const handleKeyDown = (e) => {
        if (modalConfig) return;

        // Plain Delete / Backspace works without Ctrl
        if (e.key === 'Delete' || e.key === 'Backspace') {
            e.preventDefault();
            e.stopPropagation();
            handleMenuOption('delete');
            return;
        }

        if (!e.ctrlKey && !e.metaKey) return;

        const key = e.key.toLowerCase();
        if (key === 'x') {
            e.preventDefault();
            FileSystem.cutToClipboard([path]);
        } else if (key === 'c') {
            e.preventDefault();
            FileSystem.copyToClipboard([path]);
        } else if (key === 'v') {
            e.preventDefault();
            handleMenuOption('paste');
        }
    };

    const handleModalConfirm = async (val) => {
        const trimmed = val.trim();
        if (!trimmed) return;

        if (modalConfig.type === 'create') {
            const success = await FileSystem.createFolder(path, trimmed);
            if (success) {
                if (!isExpanded && setFolderExpanded) setFolderExpanded(path, true);
                await refreshSubfolders();
                notifyFolderTreeRefresh([path]);
            }
        } else if (modalConfig.type === 'rename') {
            const success = await FileSystem.renameItem(path, trimmed);
            if (success) {
                if (onRefresh) onRefresh();
                notifyFolderTreeRefresh([getParentDir(path)]);
            }
        }
        setModalConfig(null);
    };

    const handleDragStart = (e) => {
        e.preventDefault();
        FileSystem.startDrag([path]);
    };

    const handleDragEnter = (e) => {
        if (e.dataTransfer.types.includes('application/x-yizi-fav')) return;
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(true);
    };

    const handleDragOver = (e) => {
        if (e.dataTransfer.types.includes('application/x-yizi-fav')) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
        setIsDragOver(true);
    };

    const handleDragLeave = (e) => {
        if (e.dataTransfer.types.includes('application/x-yizi-fav')) return;
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(false);
    };

    const handleDrop = async (e) => {
        if (e.dataTransfer.types.includes('application/x-yizi-fav')) return;
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(false);

        let files = [];
        if (e.dataTransfer.files.length > 0) {
            files = Array.from(e.dataTransfer.files)
                .map((f) => window.electron.getFilePath(f))
                .filter(Boolean);
        }
        if (files.length === 0) return;

        // Guard against dropping a folder into itself or its own descendant
        const normTarget = normalizeDir(path);
        if (files.some((f) => {
            const normSrc = normalizeDir(f);
            return normTarget === normSrc || normTarget.startsWith(`${normSrc}/`);
        })) {
            console.warn('Cannot move a folder into itself or its own subdirectories');
            return;
        }

        await executeFileTransfer({
            sources: files,
            targetFolder: path,
            isCut: !e.ctrlKey,
            clearClipboardOnMove: false,
            setConfirmModal,
            onComplete: () => {
                if (isExpanded) refreshSubfolders();
            },
        });
    };

    const isSelected = currentPath === path;
    const paddingLeft = `${level * 12 + 8}px`;

    return (
        <div className="select-none relative">
            <div
                ref={itemRef}
                tabIndex={0}
                className={`flex items-center py-1 pr-2 cursor-pointer transition-all text-sm border border-transparent outline-none ${isSelected ? 'bg-blue-600/30 text-blue-300 focus:bg-blue-600/40' : 'hover:bg-neutral-800 text-gray-300 focus:bg-neutral-800'
                    } ${isDragOver ? '!border-blue-500 !bg-blue-900/40' : ''} ${isCut ? 'opacity-40 grayscale-[0.5]' : ''}`}
                style={{ paddingLeft }}
                onClick={handleSelect}
                onKeyDown={handleKeyDown}
                onContextMenu={handleRightClick}
                draggable="true"
                onDragStart={handleDragStart}
                onDragEnter={handleDragEnter}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
            >
                <div
                    onClick={hasChildren ? handleToggle : undefined}
                    className={`p-0.5 mr-1 rounded hover:bg-white/10 text-gray-400 group flex items-center justify-center ${!hasChildren ? 'invisible pointer-events-none' : 'cursor-pointer'}`}
                >
                    <ChevronRight
                        size={14}
                        className={`transition-transform duration-200 ${isExpanded ? 'rotate-90' : ''}`}
                    />
                </div>

                <span className={`mr-1.5 ${isSelected ? 'text-blue-400' : 'text-yellow-500/80'}`}>
                    {isExpanded ? <FolderOpen size={16} fill="currentColor" fillOpacity={0.2} /> : <Folder size={16} fill="currentColor" fillOpacity={0.2} />}
                </span>

                <div
                    className={`flex items-center truncate flex-1 min-w-0 ${folderColor ? 'px-1.5 py-0.5 rounded shadow-sm border' : ''}`}
                    style={folderColor ? {
                        backgroundColor: `${folderColor}25`,
                        borderColor: `${folderColor}40`,
                        color: '#e5e7eb'
                    } : undefined}
                >
                    <span className="truncate" title={name}>{name}</span>
                </div>
            </div>

            {isExpanded && (
                <div>
                    {isLoading && subfolders.length === 0 ? (
                        <div className="text-xs text-gray-600 py-1" style={{ paddingLeft: `${(level + 1) * 12 + 24}px` }}>
                            Loading...
                        </div>
                    ) : (
                        subfolders.map((folder) => (
                            <FolderTree
                                key={folder.path}
                                name={folder.name}
                                path={folder.path}
                                onSelect={onSelect}
                                level={level + 1}
                                currentPath={currentPath}
                                initialHasChildren={folder.hasChildren}
                                onRefresh={refreshSubfolders}
                                setConfirmModal={setConfirmModal}
                                refreshSignal={refreshSignal}
                                searchQuery={searchQuery}
                                locatePath={locatePath}
                                locateTrigger={locateTrigger}
                            />
                        ))
                    )}
                </div>
            )}

            {contextMenu && (
                <ContextMenu
                    x={contextMenu.x}
                    y={contextMenu.y}
                    onClose={() => setContextMenu(null)}
                    options={[
                        {
                            type: 'custom',
                            render: () => (
                                <div className="px-3 py-2">
                                    <div className="text-xs text-gray-500 mb-2 px-1 font-medium flex items-center gap-1"><Palette size={12} /> Color Tag</div>
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                        {FOLDER_COLORS.map((color) => (
                                            <button
                                                key={color.name}
                                                onClick={(e) => { e.stopPropagation(); handleSetColor(color.hex); }}
                                                title={color.name}
                                                className={`w-5 h-5 rounded-full border flex items-center justify-center transition-transform hover:scale-110 shrink-0 ${color.color} ${!color.hex ? 'border-neutral-600 bg-neutral-800' : 'border-transparent'} ${folderColor === color.hex ? 'ring-2 ring-white scale-110' : ''}`}
                                            >
                                                {!color.hex && <XCircle size={14} className="text-gray-400" />}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            )
                        },
                        { type: 'divider' },
                        { label: 'Refresh', icon: <RefreshCw size={14} />, onClick: () => handleMenuOption('refresh') },
                        { label: 'New Subfolder', icon: <Plus size={14} />, onClick: () => handleMenuOption('create') },
                        { label: 'Cut', icon: <Scissors size={14} />, onClick: () => handleMenuOption('cut') },
                        { label: 'Copy', icon: <Copy size={14} />, onClick: () => handleMenuOption('copy') },
                        { label: 'Paste', icon: <Clipboard size={14} />, onClick: () => handleMenuOption('paste') },
                        { type: 'divider' },
                        { label: 'Copy Folder Path', icon: <FileInput size={14} />, onClick: () => { navigator.clipboard.writeText(path); setContextMenu(null); } },
                        { label: 'Rename', icon: <Edit2 size={14} />, onClick: () => handleMenuOption('rename') },
                        { label: 'Delete', icon: <Trash2 size={14} />, onClick: () => handleMenuOption('delete'), danger: true },
                    ]}
                />
            )}

            <InputModal
                isOpen={!!modalConfig}
                title={modalConfig?.title}
                initialValue={modalConfig?.initialValue}
                placeholder="Folder Name"
                onConfirm={handleModalConfirm}
                onCancel={() => setModalConfig(null)}
            />
        </div>
    );
});

FolderTree.displayName = 'FolderTree';

export default FolderTree;
