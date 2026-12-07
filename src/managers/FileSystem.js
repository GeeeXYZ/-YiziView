import { metadataStore } from '../stores/metadataStore';

/**
 * FileSystem Manager
 * Handles communication with the Electron Main process for file operations.
 */
export const FileSystem = {
    selectFolder: async () => {
        return await window.electron.selectFolder();
    },

    scanFolder: async (folderPath, panelId, isRecursive = false) => {
        if (!folderPath) return [];
        try {
            return await window.electron.scanFolder(folderPath, panelId, isRecursive);
        } catch (e) {
            console.error(e);
            return [];
        }
    },

    unwatchFolder: async (panelId) => {
        if (!window.electron?.unwatchFolder) return true;
        return await window.electron.unwatchFolder(panelId);
    },

    deleteFile: async (filePath) => {
        const result = await window.electron.trashFile(filePath);
        if (result !== false) {
            metadataStore.syncDeletePaths([filePath]);
        }
        return result;
    },

    deleteFiles: async (filePaths) => {
        if (!Array.isArray(filePaths) || filePaths.length === 0) return [];
        if (window.electron?.trashFiles) {
            const deleted = await window.electron.trashFiles(filePaths);
            if (deleted.length > 0) {
                metadataStore.syncDeletePaths(deleted);
            }
            return deleted;
        }
        const deleted = [];
        for (const p of filePaths) {
            const ok = await window.electron.trashFile(p);
            if (ok !== false) deleted.push(p);
        }
        if (deleted.length > 0) {
            metadataStore.syncDeletePaths(deleted);
        }
        return deleted;
    },

    showInFolder: (filePath) => {
        window.electron.showItemInFolder(filePath);
    },

    getSubdirectories: async (folderPath) => {
        return await window.electron.getSubdirectories(folderPath);
    },

    checkHasSubdirectories: async (folderPath) => {
        return await window.electron.checkHasSubdirectories(folderPath);
    },

    searchFolders: async (roots, query) => {
        return await window.electron.searchFolders(roots, query);
    },

    getFavorites: async () => {
        return await window.electron.getFavorites();
    },

    saveFavorites: async (favorites) => {
        return await window.electron.saveFavorites(favorites);
    },

    createFolder: async (parentPath, folderName) => {
        return await window.electron.createFolder(parentPath, folderName);
    },

    renameItem: async (oldPath, newName) => {
        const result = await window.electron.renameItem(oldPath, newName);
        if (result !== false) {
            const sep = oldPath.lastIndexOf('\\') !== -1 ? '\\' : '/';
            const oldDir = oldPath.substring(0, oldPath.lastIndexOf(sep));
            const newPath = oldDir + sep + newName;
            metadataStore.syncMovePairs([{ oldPath, newPath }]);
        }
        return result;
    },

    moveItems: async (sourcePaths, targetPath) => {
        const result = await window.electron.moveItems(sourcePaths, targetPath);
        if (result > 0 && Array.isArray(sourcePaths)) {
            const targetSep = targetPath.includes('\\') ? '\\' : '/';
            const pairs = sourcePaths.map((oldPath) => {
                const sep = oldPath.lastIndexOf('\\') !== -1 ? '\\' : '/';
                const filename = oldPath.substring(oldPath.lastIndexOf(sep) + 1);
                const newPath = targetPath.endsWith(targetSep)
                    ? targetPath + filename
                    : targetPath + targetSep + filename;
                return { oldPath, newPath };
            });
            metadataStore.syncMovePairs(pairs);
        }
        return result;
    },

    // Internal Clipboard State (backed by reactive metadataStore)
    get _clipboardState() {
        return metadataStore.getClipboardState();
    },

    _updateClipboard: (action, paths) => {
        metadataStore.setClipboardState(action, paths);
    },

    copyItems: async (sourcePaths, targetPath, overwrite = false) => {
        return await window.electron.copyItems(sourcePaths, targetPath, overwrite);
    },

    checkCollisions: async (sourcePaths, targetPath) => {
        return await window.electron.checkCollisions(sourcePaths, targetPath);
    },

    clearThumbnailsForFolder: async (folderPath) => {
        return await window.electron.clearThumbnailsForFolder(folderPath);
    },

    invalidateThumbnails: async (filePaths) => {
        if (!window.electron?.invalidateThumbnails) return { success: true, count: 0 };
        return await window.electron.invalidateThumbnails(filePaths);
    },

    cancelThumbnails: async (filePaths) => {
        if (!window.electron?.cancelThumbnails) return 0;
        return await window.electron.cancelThumbnails(filePaths);
    },

    copyToClipboard: async (paths) => {
        FileSystem._updateClipboard('copy', paths);
        return await window.electron.copyToClipboard(paths);
    },

    cutToClipboard: async (paths) => {
        FileSystem._updateClipboard('cut', paths);
        return await window.electron.copyToClipboard(paths);
    },

    readClipboard: async () => {
        const result = await window.electron.readClipboard();
        if (typeof result === 'string' && result) {
            return result.split('\n').map(p => p.trim()).filter(p => p);
        }
        return Array.isArray(result) ? result : [];
    },

    getTags: async () => {
        return await window.electron.getTags();
    },

    createTag: async (tagName) => {
        return await window.electron.createTag(tagName);
    },

    renameTag: async (oldName, newName) => {
        return await window.electron.renameTag(oldName, newName);
    },

    deleteTag: async (tagName) => {
        return await window.electron.deleteTag(tagName);
    },

    addFilesToTag: async (files, tagName) => {
        return await window.electron.addFilesToTag(files, tagName);
    },

    removeFilesFromTag: async (files, tagName) => {
        return await window.electron.removeFilesFromTag(files, tagName);
    },

    getFilesByTag: async (tagNames, mode = 'union') => {
        return await window.electron.getFilesByTag({ tagNames, mode });
    },

    getTagsForFiles: async (filePaths) => {
        return await window.electron.getTagsForFiles(filePaths);
    },

    readImageMetadata: async (filePath) => {
        return await window.electron.readImageMetadata(filePath);
    },

    getImageDimensions: async (filePath) => {
        if (!window.electron?.getImageDimensions) return null;
        return await window.electron.getImageDimensions(filePath);
    },

    getThumbnail: async (filePath, size) => {
        return await window.electron.getThumbnail(filePath, size);
    },

    saveThumbnailCache: async (filePath, size, dataUrl) => {
        if (!window.electron?.saveThumbnailCache) return null;
        return await window.electron.saveThumbnailCache(filePath, size, dataUrl);
    },

    startDrag: (paths) => {
        window.electron.startDrag(paths);
    },

    getSession: async () => {
        return await window.electron.getSession();
    },

    saveSession: async (session) => {
        return await window.electron.saveSession(session);
    }
};
