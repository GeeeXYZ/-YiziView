import React, { useState, useEffect, useRef, useCallback } from 'react';
import Panel from './components/Panel';
import SplitViewContainer from './components/SplitViewContainer';
import ConfirmModal from './components/ui/ConfirmModal';
import SettingsModal from './components/SettingsModal';
import { usePanelState, isVirtualViewPath } from './hooks/usePanelState';
import { PluginEngine } from './managers/PluginEngine';
import { FileSystem } from './managers/FileSystem';
import { ConfigManager } from './managers/ConfigManager';
import { ExpandedFoldersProvider } from './contexts/ExpandedFoldersContext';
import { metadataStore } from './stores/metadataStore';
import { pasteToFolder, notifyFolderTreeRefresh } from './utils/fileTransfer';
import DynamicBottomDock from './components/DynamicBottomDock';
import DynamicRightDock from './components/DynamicRightDock';
import ImageViewer from './components/ImageViewer';
import { Columns, Rows, Plus, FolderPlus } from 'lucide-react';
import logo from './assets/logo.svg';
import ExtensionSlot from './components/ExtensionSlot';
import PluginMenuDropdown from './components/PluginMenuDropdown';
import { useTranslation } from './hooks/useTranslation';

function formatEventShortcut(e) {
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return null;
    const keys = [];
    if (e.ctrlKey || e.metaKey) keys.push('Ctrl');
    if (e.shiftKey) keys.push('Shift');
    if (e.altKey) keys.push('Alt');

    let keyName = e.key;
    if (keyName === ' ') keyName = 'Space';
    else if (keyName.length === 1) keyName = keyName.toUpperCase();
    keys.push(keyName);
    return keys.join('+');
}

function App() {
    const { t } = useTranslation();
    const [panels, setPanels] = useState([{ id: 'panel-1' }]);
    const [layout, setLayout] = useState('horizontal'); // 'horizontal' | 'vertical'
    const [activePanelId, setActivePanelId] = useState('panel-1');
    const [confirmModal, setConfirmModal] = useState(null);
    const [isSettingsOpen, setIsSettingsOpen] = useState(false);
    const [hasUpdate, setHasUpdate] = useState(false);
    const [globalViewerImage, setGlobalViewerImage] = useState(null);

    const sessionRestoredRef = useRef(false);

    // Auto-updater status
    useEffect(() => {
        if (!window.electron?.onUpdateStateChange) return;

        window.electron.getUpdateState?.().then((initialState) => {
            if (initialState && (initialState.state === 'update-available' || initialState.state === 'update-downloaded')) {
                setHasUpdate(true);
            }
        });

        const unsubscribe = window.electron.onUpdateStateChange((payload) => {
            if (payload?.state === 'update-available' || payload?.state === 'update-downloaded') {
                setHasUpdate(true);
            }
        });
        return () => unsubscribe();
    }, []);

    // Initialize system proxy mode on boot
    useEffect(() => {
        if (window.electron?.setNetworkMode) {
            const proxyMode = localStorage.getItem('settings_network_mode') || 'direct';
            window.electron.setNetworkMode(proxyMode);
        }
    }, []);

    // Panel state hooks (up to 3 split panels)
    const panel1State = usePanelState('panel-1');
    const panel2State = usePanelState('panel-2');
    const panel3State = usePanelState('panel-3');

    const panelStates = {
        'panel-1': panel1State,
        'panel-2': panel2State,
        'panel-3': panel3State,
    };

    const stateRef = useRef({ panels, activePanelId, panelStates, t });
    stateRef.current = { panels, activePanelId, panelStates, t };

    // Plugin Engine registration & initialization
    useEffect(() => {
        PluginEngine.setAppHooks({
            addCustomPanel: (id, Component, title) => {
                const { panels: currentPanels } = stateRef.current;
                if (currentPanels.length >= 3) return;

                let finalId = id;
                let counter = 1;
                while (currentPanels.some((p) => p.id === finalId)) {
                    finalId = `${id}-${counter}`;
                    counter++;
                }

                setPanels((prev) => [...prev, { id: finalId, type: 'custom', component: Component, title }]);
                setActivePanelId(finalId);
            },
            getCurrentFolder: () => {
                const { activePanelId: activeId, panelStates: states } = stateRef.current;
                const activeState = states[activeId];
                return activeState ? activeState.currentFolder : null;
            }
        });

        PluginEngine.initialize();
    }, []);

    // Global plugin events & hot reload
    useEffect(() => {
        const handlePluginChanged = () => {
            console.log('[Plugin HotReload] Plugin code changed. Reloading app...');
            window.location.reload();
        };

        const handleOpenGlobalViewer = (e) => {
            if (e.detail?.image) {
                setGlobalViewerImage(e.detail.image);
            }
        };

        const handlePluginOpenFolder = (e) => {
            if (e.detail?.path) {
                const targetState = stateRef.current.panelStates['panel-1'];
                if (targetState) {
                    targetState.handleFolderSelect(e.detail.path);
                }
            }
        };

        window.addEventListener('open-global-viewer', handleOpenGlobalViewer);
        window.addEventListener('plugin-open-folder', handlePluginOpenFolder);

        const stopPluginWatcher = window.electron?.onPluginChanged?.(handlePluginChanged);

        return () => {
            window.removeEventListener('open-global-viewer', handleOpenGlobalViewer);
            window.removeEventListener('plugin-open-folder', handlePluginOpenFolder);
            if (stopPluginWatcher) stopPluginWatcher();
        };
    }, []);

    // Lock UI zoom against Ctrl + Wheel
    useEffect(() => {
        const handleWheel = (e) => {
            if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
            }
        };
        window.addEventListener('wheel', handleWheel, { passive: false });
        return () => window.removeEventListener('wheel', handleWheel);
    }, []);

    const handleAddPanel = useCallback(() => {
        setPanels((prev) => {
            if (prev.length >= 3) return prev;
            const usedIds = new Set(prev.map((p) => p.id));
            let newPanelId = 'panel-1';
            for (let i = 1; i <= 3; i++) {
                if (!usedIds.has(`panel-${i}`)) {
                    newPanelId = `panel-${i}`;
                    break;
                }
            }
            setActivePanelId(newPanelId);
            return [...prev, { id: newPanelId }];
        });
    }, []);

    const handleRemovePanel = useCallback((panelId) => {
        FileSystem.unwatchFolder(panelId).catch(() => {});
        setPanels((prev) => {
            if (prev.length <= 1) return prev;
            const next = prev.filter((p) => p.id !== panelId);
            setActivePanelId((curActive) => (curActive === panelId ? next[0].id : curActive));
            return next;
        });
    }, []);

    const handleAddFolder = async () => {
        const activeState = stateRef.current.panelStates[stateRef.current.activePanelId] || stateRef.current.panelStates['panel-1'];
        if (activeState) {
            const folder = await FileSystem.selectFolder();
            if (folder) {
                activeState.handleFolderSelect(folder);
                await ConfigManager.addFavorite(folder);
            }
        }
    };

    // Restore session once on mount
    useEffect(() => {
        const loadSavedSession = async () => {
            try {
                const session = await ConfigManager.getSession();
                if (session) {
                    if (session.layout) setLayout(session.layout);
                    if (Array.isArray(session.panels)) {
                        const uniquePanels = [];
                        const seen = new Set();
                        session.panels.forEach((p) => {
                            // Never restore non-serializable custom plugin panels from disk
                            if (p && p.id && p.type !== 'custom' && !seen.has(p.id) && stateRef.current.panelStates[p.id]) {
                                seen.add(p.id);
                                uniquePanels.push({ id: p.id });
                            }
                        });
                        if (uniquePanels.length > 0) setPanels(uniquePanels);
                    }
                    if (session.activePanelId && stateRef.current.panelStates[session.activePanelId]) {
                        setActivePanelId(session.activePanelId);
                    }

                    if (session.panelPaths) {
                        Object.entries(session.panelPaths).forEach(([pId, folderPath]) => {
                            const targetState = stateRef.current.panelStates[pId];
                            if (folderPath && targetState) {
                                targetState.handleFolderSelect(folderPath, undefined, true);
                            }
                        });
                    }
                }
            } finally {
                sessionRestoredRef.current = true;
            }
        };

        loadSavedSession();
    }, []);

    // Persist session on state changes (guarded until initial restore finishes)
    useEffect(() => {
        if (!sessionRestoredRef.current) return;

        const timer = setTimeout(async () => {
            const serializablePanels = panels.filter((p) => p.type !== 'custom').map((p) => ({ id: p.id }));
            const session = {
                panels: serializablePanels.length > 0 ? serializablePanels : [{ id: 'panel-1' }],
                layout,
                activePanelId: serializablePanels.some((p) => p.id === activePanelId)
                    ? activePanelId
                    : (serializablePanels[0]?.id || 'panel-1'),
                panelPaths: {}
            };

            serializablePanels.forEach((p) => {
                const st = stateRef.current.panelStates[p.id];
                if (st) session.panelPaths[p.id] = st.currentFolder;
            });

            await ConfigManager.saveSession(session);
        }, 1000);

        return () => clearTimeout(timer);
    }, [panels, layout, activePanelId, panel1State.currentFolder, panel2State.currentFolder, panel3State.currentFolder]);

    // Stable global keyboard shortcuts (reads latest state via stateRef — zero rebind churn)
    useEffect(() => {
        const handleKeyDown = async (e) => {
            const activeElement = document.activeElement;
            if (activeElement && (
                activeElement.tagName === 'INPUT' ||
                activeElement.tagName === 'TEXTAREA' ||
                activeElement.isContentEditable
            )) {
                return;
            }

            const { panels: curPanels, activePanelId: curActiveId, panelStates: states, t: translate } = stateRef.current;
            const activeState = states[curActiveId];

            // 1. Plugin registered custom shortcuts
            const combo = formatEventShortcut(e);
            if (combo) {
                let customMap = {};
                try {
                    customMap = JSON.parse(localStorage.getItem('yizi_plugin_shortcuts') || '{}');
                } catch { /* ignore invalid JSON */ }
                const actions = PluginEngine.getActions();
                const matchedAction = actions.find((a) => {
                    const bound = customMap[a.id] !== undefined ? customMap[a.id] : a.defaultShortcut;
                    return bound && bound.toUpperCase() === combo.toUpperCase();
                });
                if (matchedAction && typeof matchedAction.onExecute === 'function') {
                    e.preventDefault();
                    const selectedPaths = [];
                    if (activeState) {
                        activeState.selectedIndices.forEach((idx) => {
                            const item = activeState.images[idx];
                            if (item && !item.isHeaderCard) selectedPaths.push(item.path);
                        });
                    }
                    matchedAction.onExecute(selectedPaths);
                    return;
                }
            }

            // Ctrl+Shift+\ : Add panel (check BEFORE Ctrl+\, using e.code for layout independence)
            if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.code === 'Backslash' || e.key === '|' || e.key === '\\')) {
                e.preventDefault();
                handleAddPanel();
                return;
            }

            // Ctrl+\ : Toggle layout
            if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.code === 'Backslash' || e.key === '\\')) {
                e.preventDefault();
                setLayout((prev) => (prev === 'horizontal' ? 'vertical' : 'horizontal'));
                return;
            }

            // Ctrl+1/2/3 : Switch to panel
            if ((e.ctrlKey || e.metaKey) && ['1', '2', '3'].includes(e.key)) {
                e.preventDefault();
                const panelIndex = parseInt(e.key, 10) - 1;
                if (curPanels[panelIndex]) {
                    setActivePanelId(curPanels[panelIndex].id);
                }
                return;
            }

            // Ctrl+W : Close active panel (if more than 1)
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'w' && curPanels.length > 1) {
                e.preventDefault();
                handleRemovePanel(curActiveId);
                return;
            }

            if (!activeState) return;

            // Ctrl+X / Ctrl+C : Cut / Copy
            if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'x' || e.key.toLowerCase() === 'c')) {
                if (activeState.selectedIndices.size > 0 && activeState.viewingIndex === null) {
                    e.preventDefault();
                    const paths = [];
                    activeState.selectedIndices.forEach((idx) => {
                        const item = activeState.images[idx];
                        if (item && !item.isHeaderCard) paths.push(item.path);
                    });

                    if (paths.length > 0) {
                        if (e.key.toLowerCase() === 'x') FileSystem.cutToClipboard(paths);
                        else FileSystem.copyToClipboard(paths);
                    }
                }
                return;
            }

            // Ctrl+V : Paste
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
                if (activeState.currentFolder && !isVirtualViewPath(activeState.currentFolder)) {
                    e.preventDefault();
                    await pasteToFolder({
                        targetFolder: activeState.currentFolder,
                        setConfirmModal,
                        onComplete: () => activeState.refreshCurrentView(),
                    });
                }
                return;
            }

            // Ctrl+A : Select All (strictly excludes virtual HeaderCards)
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
                if (activeState.viewingIndex !== null) return;
                e.preventDefault();
                const allIndices = new Set();
                let lastValid = null;
                activeState.images.forEach((img, idx) => {
                    if (img && !img.isHeaderCard) {
                        allIndices.add(idx);
                        lastValid = idx;
                    }
                });
                activeState.setSelectedIndices(allIndices);
                activeState.setLastSelectedIndex(lastValid);
                return;
            }

            // Delete / Backspace (outside ImageViewer)
            if (e.key === 'Delete' || e.key === 'Backspace') {
                if (activeState.viewingIndex !== null) return;
                if (activeState.selectedIndices.size === 0) return;

                const pathsToDelete = [];
                activeState.selectedIndices.forEach((idx) => {
                    const item = activeState.images[idx];
                    if (item && !item.isHeaderCard) pathsToDelete.push(item.path);
                });
                if (pathsToDelete.length === 0) return;

                const executeDeleteFiles = async () => {
                    const deleted = await FileSystem.deleteFiles(pathsToDelete);
                    if (deleted.length > 0) {
                        const deletedSet = new Set(deleted);
                        activeState.setImages((prev) => prev.filter((img) => !deletedSet.has(img.path)));
                        activeState.setSelectedIndices(new Set());
                        activeState.setLastSelectedIndex(null);
                        if (!isVirtualViewPath(activeState.currentFolder)) {
                            notifyFolderTreeRefresh([activeState.currentFolder]);
                        }
                    }
                };

                if (localStorage.getItem('settings_confirm_delete') === 'false') {
                    executeDeleteFiles();
                } else {
                    setConfirmModal({
                        title: translate('deleteItems'),
                        message: translate('deleteItemsMsg', { count: pathsToDelete.length }),
                        confirmText: translate('moveToBin'),
                        confirmKind: 'danger',
                        onConfirm: async () => {
                            setConfirmModal(null);
                            await executeDeleteFiles();
                        },
                        onCancel: () => setConfirmModal(null)
                    });
                }
                return;
            }

            // F : Toggle Favorite
            if (e.key.toLowerCase() === 'f' && !e.ctrlKey && !e.metaKey && !e.altKey) {
                if (activeState.viewingIndex !== null) return;
                if (activeState.selectedIndices.size === 0) return;

                e.preventDefault();
                const pathsToToggle = [];
                activeState.selectedIndices.forEach((idx) => {
                    const item = activeState.images[idx];
                    if (item && !item.isHeaderCard) pathsToToggle.push(item.path);
                });
                if (pathsToToggle.length > 0) {
                    metadataStore.toggleFavoritesBatch(pathsToToggle);
                }
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [handleAddPanel, handleRemovePanel]);

    const renderPanel = (panel) => {
        if (panel.type === 'custom' && panel.component) {
            const CustomComp = panel.component;
            return (
                <div
                    key={panel.id}
                    className="h-full w-full flex flex-col bg-neutral-900 overflow-hidden"
                    onClick={() => setActivePanelId(panel.id)}
                >
                    <CustomComp panelId={panel.id} title={panel.title} />
                </div>
            );
        }

        const panelState = panelStates[panel.id];
        if (!panelState) return null;

        return (
            <Panel
                key={panel.id}
                panelId={panel.id}
                isActive={activePanelId === panel.id}
                panelState={panelState}
                onActivate={() => setActivePanelId(panel.id)}
                setConfirmModal={setConfirmModal}
                hasCloseButton={panels.length > 1}
            />
        );
    };

    return (
        <ExpandedFoldersProvider>
            <div className="h-screen flex flex-col bg-neutral-900 text-white overflow-hidden">
                {/* Global Top Bar */}
                <div className="h-12 border-b border-neutral-800 flex items-center justify-between px-4 bg-neutral-900/50 shrink-0 titlebar-drag-region">
                    <div className="flex items-center gap-3 no-drag">
                        <div className="relative cursor-pointer" onClick={() => setIsSettingsOpen(true)} title="Settings">
                            <img
                                src={logo}
                                alt="YiziView"
                                className="h-7 w-auto opacity-90 hover:opacity-100 transition-opacity"
                            />
                            {hasUpdate && (
                                <span className="absolute top-0 -right-1 flex h-2.5 w-2.5">
                                    <span className="relative inline-flex rounded-full h-full w-full bg-red-500 border border-neutral-900 shadow-sm"></span>
                                </span>
                            )}
                        </div>
                        <div className="h-6 w-px bg-neutral-700"></div>
                        <button
                            onClick={handleAddFolder}
                            className="bg-neutral-800 hover:bg-neutral-700 text-gray-300 hover:text-white text-xs py-1.5 px-3 rounded flex items-center gap-1.5 border border-neutral-700 transition-colors h-7"
                            title={t('addFolder')}
                        >
                            <FolderPlus size={14} /> {t('addFolder')}
                        </button>
                    </div>

                    <div className="flex items-center gap-3 no-drag">
                        <div className="flex items-center gap-2">
                            <span className="text-xs text-gray-500 font-medium">{t('layout')}:</span>
                            <div className="flex bg-neutral-900 rounded border border-neutral-700 p-1 gap-1">
                                <button
                                    onClick={() => setLayout('horizontal')}
                                    className={`p-1.5 rounded transition-colors ${layout === 'horizontal'
                                        ? 'bg-neutral-700 text-white'
                                        : 'text-gray-500 hover:text-gray-300'
                                        }`}
                                    title="Horizontal Split"
                                >
                                    <Columns size={14} />
                                </button>
                                <button
                                    onClick={() => setLayout('vertical')}
                                    className={`p-1.5 rounded transition-colors ${layout === 'vertical'
                                        ? 'bg-neutral-700 text-white'
                                        : 'text-gray-500 hover:text-gray-300'
                                        }`}
                                    title="Vertical Split"
                                >
                                    <Rows size={14} />
                                </button>
                            </div>
                        </div>

                        <div className="h-6 w-px bg-neutral-700"></div>

                        <div className="flex items-center gap-2">
                            <span className="text-xs text-gray-500 font-medium">{t('panels')}:</span>
                            <div className="flex items-center gap-2 bg-neutral-900 rounded border border-neutral-700 px-2 py-1">
                                <span className="text-xs text-gray-400">{panels.length}</span>
                                {panels.length < 3 && (
                                    <>
                                        <div className="h-3 w-px bg-neutral-700"></div>
                                        <button
                                            onClick={handleAddPanel}
                                            className="p-0.5 rounded hover:bg-neutral-700 text-blue-400 hover:text-blue-300 transition-colors"
                                            title={t('addPanel')}
                                        >
                                            <Plus size={14} />
                                        </button>
                                    </>
                                )}
                            </div>
                        </div>
                    </div>

                    <div className="flex items-center justify-end h-full">
                        <div className="flex items-center gap-2 no-drag pr-2">
                            <ExtensionSlot name="topbar-actions" />
                            <PluginMenuDropdown />
                        </div>
                        <div className="w-[138px] shrink-0" />
                    </div>
                </div>

                {/* Main Content */}
                <div className="flex flex-1 overflow-hidden relative">
                    <div className="flex-1 flex flex-col relative overflow-hidden">
                        <SplitViewContainer
                            panels={panels}
                            layout={layout}
                            onRemovePanel={handleRemovePanel}
                            renderPanel={renderPanel}
                        />
                        <DynamicBottomDock />
                        <ExtensionSlot name="global-overlay" className="absolute top-4 right-4 z-[100] flex flex-col gap-2 pointer-events-none" />
                    </div>
                    <DynamicRightDock />
                </div>

                <ConfirmModal isOpen={!!confirmModal} {...confirmModal} />

                <SettingsModal
                    isOpen={isSettingsOpen}
                    onClose={() => setIsSettingsOpen(false)}
                />

                {globalViewerImage && (
                    <div className="fixed inset-0 bg-black z-[300] flex flex-col items-center justify-center">
                        <ImageViewer
                            image={globalViewerImage}
                            onClose={() => setGlobalViewerImage(null)}
                            contained={false}
                        />
                    </div>
                )}
            </div>
        </ExpandedFoldersProvider>
    );
}

export default App;
