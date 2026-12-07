import React, { useState, useEffect, useRef } from 'react';
import { FileSystem } from '@/managers/FileSystem';
import { ConfigManager } from '@/managers/ConfigManager';
import FolderTree from './FolderTree';
import { useExpandedFolders } from '../contexts/ExpandedFoldersContext';
import { useTranslation } from '../hooks/useTranslation';
import {
    FolderOpen,
    Tag,
    Tags,
    X,
    Search,
    Plus,
    Minus,
    Heart,
    GripVertical,
    FolderMinus
} from 'lucide-react';

const getBasename = (path) => {
    if (!path) return '';
    const separator = path.includes('\\') ? '\\' : '/';
    return path.split(separator).pop();
};

const FoldersTitleBar = () => {
    const { collapseAll } = useExpandedFolders() || {};
    const { t } = useTranslation();
    return (
        <div className="mb-2 px-2 text-xs font-bold text-gray-500 uppercase tracking-wider flex justify-between group items-center">
            <span className="flex items-center gap-1"><FolderOpen size={12} className="text-yellow-500" /> {t('folders')}</span>
            <button
                onClick={() => collapseAll && collapseAll()}
                className="p-0.5 hover:bg-neutral-700 rounded transition-all text-gray-400 hover:text-white"
                title={t('collapseAll')}
            >
                <FolderMinus size={14} />
            </button>
        </div>
    );
};

const Sidebar = ({ onFolderSelect, currentPath, onTagSelect, setConfirmModal, locateTrigger }) => {
    const { t } = useTranslation();
    const [tags, setTags] = useState([]);
    const [favorites, setFavorites] = useState([]);
    const [selectedTags, setSelectedTags] = useState(() => new Set());
    const [filterMode, setFilterMode] = useState('union');
    const [tagSearch, setTagSearch] = useState('');
    const [folderSearch, setFolderSearch] = useState('');
    const [searchResults, setSearchResults] = useState(null);
    const [isSearchingFolders, setIsSearchingFolders] = useState(false);
    const [editingTag, setEditingTag] = useState(null);
    const [dragOverTag, setDragOverTag] = useState(null);
    const [dragOverFavIndex, setDragOverFavIndex] = useState(null);
    const [refreshSignal, setRefreshSignal] = useState({ version: 0, dirs: [] });

    const searchSeqRef = useRef(0);

    // Debounced folder search with stale-request guard
    useEffect(() => {
        const query = folderSearch.trim();
        if (!query) {
            searchSeqRef.current += 1;
            setSearchResults(null);
            setIsSearchingFolders(false);
            return;
        }

        const seq = ++searchSeqRef.current;
        setIsSearchingFolders(true);
        const timer = setTimeout(async () => {
            try {
                if (favorites.length === 0) {
                    if (searchSeqRef.current === seq) setSearchResults([]);
                    return;
                }
                const results = await FileSystem.searchFolders(favorites, query);
                if (searchSeqRef.current === seq) {
                    setSearchResults(results);
                }
            } catch (e) {
                console.error('Search failed', e);
                if (searchSeqRef.current === seq) setSearchResults([]);
            } finally {
                if (searchSeqRef.current === seq) setIsSearchingFolders(false);
            }
        }, 400);

        return () => clearTimeout(timer);
    }, [folderSearch, favorites]);

    const loadFavorites = async () => {
        const favs = await ConfigManager.loadFavorites();
        setFavorites(Array.isArray(favs) ? favs : []);
    };

    const loadTags = async () => {
        try {
            const loaded = await ConfigManager.getTags();
            setTags(Array.isArray(loaded) ? loaded : []);
        } catch (e) {
            console.error('Failed to load tags:', e);
            setTags([]);
        }
    };

    useEffect(() => {
        loadFavorites();
        loadTags();

        const handleFavoritesUpdate = (e) => {
            if (Array.isArray(e.detail)) setFavorites(e.detail);
            else loadFavorites();
        };

        const handleTagsUpdate = (e) => {
            if (Array.isArray(e.detail)) setTags(e.detail);
            else loadTags();
        };

        const handleFolderTreeRefresh = (e) => {
            const dirs = Array.isArray(e.detail?.dirs) ? e.detail.dirs : [];
            setRefreshSignal((prev) => ({ version: prev.version + 1, dirs }));
        };

        const handleFolderDeleted = async (e) => {
            const deletedPath = e.detail;
            const favs = await ConfigManager.loadFavorites();
            if (favs.includes(deletedPath)) {
                const newFavs = await ConfigManager.removeFavorite(deletedPath);
                setFavorites(newFavs);
            }
        };

        window.addEventListener('favorites-updated', handleFavoritesUpdate);
        window.addEventListener('tags-updated', handleTagsUpdate);
        window.addEventListener('folder-tree-refresh', handleFolderTreeRefresh);
        window.addEventListener('folder-deleted', handleFolderDeleted);

        return () => {
            window.removeEventListener('favorites-updated', handleFavoritesUpdate);
            window.removeEventListener('tags-updated', handleTagsUpdate);
            window.removeEventListener('folder-tree-refresh', handleFolderTreeRefresh);
            window.removeEventListener('folder-deleted', handleFolderDeleted);
        };
    }, []);

    const handleRemoveFavorite = (e, path) => {
        e.preventDefault();
        e.stopPropagation();
        setConfirmModal({
            title: t('removeFromQA'),
            message: t('removeFromQAMsg', { name: getBasename(path) }),
            confirmText: t('remove'),
            confirmKind: 'primary',
            onConfirm: async () => {
                setConfirmModal(null);
                const newFavs = await ConfigManager.removeFavorite(path);
                setFavorites(newFavs);
            },
            onCancel: () => setConfirmModal(null)
        });
    };

    const handleTagInputKeyDown = async (e) => {
        if (e.key === 'Enter' && tagSearch.trim()) {
            const newTagName = tagSearch.trim();
            if (Array.isArray(tags) && tags.some((tag) => tag.name.toLowerCase() === newTagName.toLowerCase())) {
                setTagSearch('');
                return;
            }
            try {
                const newTags = await ConfigManager.createTag(newTagName);
                if (Array.isArray(newTags)) setTags(newTags);
                setTagSearch('');
            } catch (err) {
                console.error('Failed to create tag:', err);
            }
        }
    };

    const handleDeleteTag = (e, tagName) => {
        e.preventDefault();
        e.stopPropagation();
        setConfirmModal({
            title: t('deleteTag'),
            message: t('deleteTagMsg', { name: tagName }),
            confirmText: t('delete'),
            confirmKind: 'danger',
            onConfirm: async () => {
                setConfirmModal(null);
                try {
                    const newTags = await ConfigManager.deleteTag(tagName);
                    if (Array.isArray(newTags)) setTags(newTags);
                    if (selectedTags.has(tagName)) {
                        const next = new Set(selectedTags);
                        next.delete(tagName);
                        setSelectedTags(next);
                        if (onTagSelect) onTagSelect(Array.from(next), filterMode);
                    }
                } catch (err) {
                    console.error('Failed to delete tag:', err);
                }
            },
            onCancel: () => setConfirmModal(null)
        });
    };

    const handleTagClick = (tagName, e) => {
        const newSelection = new Set(e.ctrlKey || e.metaKey ? selectedTags : []);
        if (newSelection.has(tagName)) newSelection.delete(tagName);
        else newSelection.add(tagName);

        setSelectedTags(newSelection);
        if (onTagSelect) onTagSelect(Array.from(newSelection), filterMode);
    };

    const handleStartRename = (e, tag) => {
        e.preventDefault();
        e.stopPropagation();
        setEditingTag({ name: tag.name, newName: tag.name });
    };

    const handleRenameKeyDown = async (e) => {
        if (e.key === 'Enter') await handleRenameSubmit();
        else if (e.key === 'Escape') setEditingTag(null);
    };

    const handleRenameSubmit = async () => {
        if (!editingTag) return;
        const { name, newName } = editingTag;
        const trimmedNewName = newName.trim();
        if (!trimmedNewName || name === trimmedNewName) {
            setEditingTag(null);
            return;
        }

        try {
            const newTags = await ConfigManager.renameTag(name, trimmedNewName);
            if (Array.isArray(newTags)) {
                setTags(newTags);
                if (selectedTags.has(name)) {
                    const newSelected = new Set(selectedTags);
                    newSelected.delete(name);
                    newSelected.add(trimmedNewName);
                    setSelectedTags(newSelected);
                    if (onTagSelect) onTagSelect(Array.from(newSelected), filterMode);
                }
            }
        } catch (err) {
            console.error('Failed to rename tag:', err);
        } finally {
            setEditingTag(null);
        }
    };

    const handleModeChange = (mode) => {
        setFilterMode(mode);
        if (onTagSelect) onTagSelect(Array.from(selectedTags), mode);
    };

    const handleTagDrop = async (e, tagName) => {
        e.preventDefault();
        e.stopPropagation();
        setDragOverTag(null);

        try {
            const yiziData = e.dataTransfer.getData('yizi/files');
            let files = [];

            if (yiziData) {
                files = JSON.parse(yiziData);
            } else if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                files = Array.from(e.dataTransfer.files)
                    .map((f) => window.electron.getFilePath(f))
                    .filter(Boolean);
            }

            if (Array.isArray(files) && files.length > 0) {
                await ConfigManager.addFilesToTag(files, tagName);
            }
        } catch (err) {
            console.error('Tag Drop Error:', err);
        }
    };

    const handleDragOver = (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
    };

    const filteredTags = Array.isArray(tags)
        ? tags
            .filter((tag) => tag.name.toLowerCase().includes(tagSearch.toLowerCase()))
            .sort((a, b) => a.name.localeCompare(b.name))
        : [];

    return (
        <div className="flex flex-col h-full bg-neutral-800">
            <div className="flex-1 flex flex-col min-h-0">
                {/* Top Section: Folders (Quick Access) */}
                <div
                    className="overflow-y-auto px-2 scrollbar-thin scrollbar-thumb-neutral-700 shrink transition-all duration-300 min-h-0"
                    style={{ flex: '0 1 auto', maxHeight: '60%' }}
                >
                    <div className="relative mt-4 mb-3">
                        <input
                            type="text"
                            placeholder={t('searchFolders')}
                            className="w-full bg-neutral-900 border border-neutral-700 rounded px-2 py-1.5 pl-7 text-xs text-gray-300 focus:border-blue-500 focus:outline-none transition-colors"
                            value={folderSearch}
                            onChange={(e) => setFolderSearch(e.target.value)}
                        />
                        <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-500" />
                    </div>

                    <FoldersTitleBar />

                    <div className="space-y-0.5 pb-2">
                        {searchResults !== null ? (
                            <div className="mt-2">
                                {isSearchingFolders ? (
                                    <div className="px-4 py-4 text-center text-gray-500 text-xs italic">
                                        {t('searching')}
                                    </div>
                                ) : searchResults.length > 0 ? (
                                    searchResults.map((result) => (
                                        <div
                                            key={result.path}
                                            className={`flex items-center py-1.5 px-3 cursor-pointer transition-all text-sm group
                                                ${currentPath === result.path ? 'bg-blue-600/30 text-blue-300 border-l-[3px] border-blue-500' : 'text-gray-300 hover:bg-neutral-800 border-l-[3px] border-transparent'}`}
                                            onClick={() => {
                                                setSelectedTags(new Set());
                                                onFolderSelect(result.path);
                                            }}
                                        >
                                            <FolderOpen size={14} className={`mr-2 shrink-0 ${currentPath === result.path ? 'text-blue-400' : 'text-yellow-500/80 group-hover:text-yellow-400'}`} />
                                            <div className="flex-1 min-w-0" title={result.path}>
                                                <div className="truncate text-[13px]">{result.name}</div>
                                                <div className="truncate text-[9.5px] text-gray-500 mt-0.5">{result.path}</div>
                                            </div>
                                        </div>
                                    ))
                                ) : (
                                    <div className="px-4 py-4 text-center text-gray-500 text-xs italic">
                                        {t('noFoldersMatch', { search: folderSearch })}
                                    </div>
                                )}
                            </div>
                        ) : (
                            <>
                                {favorites.map((path, index) => (
                                    <div
                                        key={path}
                                        className="group flex items-stretch border-t-2 transition-colors duration-200"
                                        style={{ borderColor: dragOverFavIndex === index ? '#3b82f6' : 'transparent' }}
                                        onDragOver={(e) => {
                                            if (e.dataTransfer.types.includes('application/x-yizi-fav')) {
                                                e.preventDefault();
                                                e.stopPropagation();
                                                e.dataTransfer.dropEffect = 'move';
                                                setDragOverFavIndex(index);
                                            }
                                        }}
                                        onDragLeave={(e) => {
                                            if (e.dataTransfer.types.includes('application/x-yizi-fav')) {
                                                setDragOverFavIndex(null);
                                            }
                                        }}
                                        onDrop={async (e) => {
                                            if (e.dataTransfer.types.includes('application/x-yizi-fav')) {
                                                e.preventDefault();
                                                e.stopPropagation();
                                                setDragOverFavIndex(null);
                                                const srcIdx = parseInt(e.dataTransfer.getData('application/x-yizi-fav'), 10);
                                                if (!isNaN(srcIdx) && srcIdx !== index) {
                                                    const newFavs = [...favorites];
                                                    const [moved] = newFavs.splice(srcIdx, 1);
                                                    newFavs.splice(index, 0, moved);
                                                    setFavorites(newFavs);
                                                    await ConfigManager.saveFavorites(newFavs);
                                                    window.dispatchEvent(new CustomEvent('favorites-updated', { detail: newFavs }));
                                                }
                                            }
                                        }}
                                    >
                                        <div
                                            className="w-4 shrink-0 -ml-2 flex items-center justify-center opacity-0 group-hover:opacity-100 hover:bg-neutral-700/50 cursor-grab z-10 transition-opacity"
                                            draggable="true"
                                            onDragStart={(e) => {
                                                e.dataTransfer.effectAllowed = 'move';
                                                e.dataTransfer.setData('application/x-yizi-fav', index.toString());
                                            }}
                                            onDragEnd={() => setDragOverFavIndex(null)}
                                            title="Drag to reorder"
                                        >
                                            <GripVertical size={12} className="text-gray-500" />
                                        </div>

                                        <div className="flex-1 min-w-0 relative -ml-2">
                                            <FolderTree
                                                name={getBasename(path)}
                                                path={path}
                                                onSelect={(p) => {
                                                    setSelectedTags(new Set());
                                                    onFolderSelect(p);
                                                }}
                                                currentPath={currentPath}
                                                refreshSignal={refreshSignal}
                                                searchQuery=""
                                                setConfirmModal={setConfirmModal}
                                                locatePath={locateTrigger > 0 ? currentPath : null}
                                                locateTrigger={locateTrigger}
                                            />
                                            <button
                                                onClick={(e) => handleRemoveFavorite(e, path)}
                                                className="absolute right-1 top-1.5 opacity-0 group-hover:opacity-100 text-gray-500 hover:text-red-400 p-0.5 rounded transition-opacity bg-neutral-800/80"
                                                title="Remove from Quick Access"
                                            >
                                                <X size={12} />
                                            </button>
                                        </div>
                                    </div>
                                ))}
                                {favorites.length === 0 && (
                                    <div className="px-4 py-8 text-center text-gray-600 text-sm italic">
                                        {t('noFoldersPinned')}
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                </div>

                {/* Fav Images Button */}
                <div className="shrink-0 border-b border-t border-neutral-700/50 bg-neutral-800">
                    <div
                        className={`group flex items-center justify-between px-4 py-3 cursor-pointer transition-all ${currentPath === 'Favorites' ? 'bg-blue-600 shadow-md text-white' : 'text-gray-500 hover:bg-neutral-700 hover:text-gray-300'}`}
                        onClick={() => {
                            setSelectedTags(new Set());
                            onFolderSelect('Favorites');
                        }}
                    >
                        <div className="text-xs font-bold uppercase tracking-wider flex items-center gap-1 truncate flex-1 min-w-0">
                            <Heart size={12} className="shrink-0" />
                            <span className="truncate">{t('favImages')}</span>
                        </div>
                    </div>
                </div>

                {/* Bottom Section: Tags */}
                <div className="flex-1 overflow-y-auto px-2 pt-2 scrollbar-thin scrollbar-thumb-neutral-700 min-h-0 bg-neutral-800/50">
                    <div className="px-2 mb-2">
                        <div className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-2 flex justify-between items-center h-6">
                            <span className="flex items-center gap-1"><Tags size={12} /> {t('tags')}</span>

                            {selectedTags.size > 1 && (
                                <div className="flex bg-neutral-900 rounded border border-neutral-700 p-1 gap-1">
                                    <button
                                        onClick={() => handleModeChange('union')}
                                        className={`p-1.5 rounded transition-colors ${filterMode === 'union' ? 'bg-neutral-700 text-white' : 'text-gray-500 hover:text-gray-300'}`}
                                        title={t('unionMode')}
                                    >
                                        <Plus size={14} />
                                    </button>
                                    <button
                                        onClick={() => handleModeChange('intersection')}
                                        className={`p-1.5 rounded transition-colors ${filterMode === 'intersection' ? 'bg-neutral-700 text-white' : 'text-gray-500 hover:text-gray-300'}`}
                                        title={t('intersectionMode')}
                                    >
                                        <Minus size={14} />
                                    </button>
                                </div>
                            )}
                        </div>

                        <div className="relative mb-2">
                            <input
                                type="text"
                                placeholder={t('searchCreateTag')}
                                className="w-full bg-neutral-900 border border-neutral-700 rounded px-2 py-1.5 pl-7 text-xs text-gray-300 focus:border-blue-500 focus:outline-none transition-colors"
                                value={tagSearch}
                                onChange={(e) => setTagSearch(e.target.value)}
                                onKeyDown={handleTagInputKeyDown}
                            />
                            <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-500" />
                        </div>

                        <div className="space-y-1 pb-4">
                            {filteredTags.length === 0 && tagSearch && (
                                <div className="text-gray-500 text-xs px-2 py-1 italic flex items-center gap-1">
                                    <Plus size={10} /> {t('pressEnterCreate', { search: tagSearch })}
                                </div>
                            )}
                            {filteredTags.length === 0 && !tagSearch && (
                                <div className="text-gray-500 text-xs px-2 py-1 italic">
                                    {t('noTags')}
                                </div>
                            )}

                            {filteredTags.map((tag) => (
                                <div
                                    key={tag.name}
                                    onClick={(e) => handleTagClick(tag.name, e)}
                                    onDoubleClick={(e) => handleStartRename(e, tag)}
                                    onDrop={(e) => handleTagDrop(e, tag.name)}
                                    onDragOver={handleDragOver}
                                    onDragEnter={() => setDragOverTag(tag.name)}
                                    onDragLeave={(e) => {
                                        if (!e.currentTarget.contains(e.relatedTarget)) {
                                            setDragOverTag(null);
                                        }
                                    }}
                                    className={`
                                        group flex items-center justify-between px-3 py-1.5 rounded-md cursor-pointer transition-all text-xs border border-transparent
                                        ${selectedTags.has(tag.name) ? 'bg-blue-600 text-white shadow-md' : 'text-gray-400 hover:bg-neutral-700 hover:text-gray-200'}
                                        ${dragOverTag === tag.name ? '!border-blue-500 !bg-blue-900/40' : ''}
                                    `}
                                >
                                    <div className="flex items-center gap-2 truncate flex-1 min-w-0">
                                        <Tag size={13} className="shrink-0" />
                                        {editingTag?.name === tag.name ? (
                                            <input
                                                autoFocus
                                                type="text"
                                                className="bg-neutral-900 border border-blue-500 rounded px-1 py-0 w-full text-xs text-white focus:outline-none"
                                                value={editingTag.newName}
                                                onChange={(e) => setEditingTag({ ...editingTag, newName: e.target.value })}
                                                onKeyDown={handleRenameKeyDown}
                                                onBlur={handleRenameSubmit}
                                                onClick={(e) => e.stopPropagation()}
                                            />
                                        ) : (
                                            <span className="truncate" title={tag.name}>{tag.name}</span>
                                        )}
                                    </div>
                                    <button
                                        onClick={(e) => handleDeleteTag(e, tag.name)}
                                        className={`opacity-0 group-hover:opacity-100 transition-opacity p-0.5 ${selectedTags.has(tag.name) ? 'text-white hover:text-red-200' : 'text-gray-600 hover:text-red-400'}`}
                                        title="Delete Tag"
                                    >
                                        <X size={12} />
                                    </button>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default Sidebar;
