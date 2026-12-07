import { FileSystem } from '@/managers/FileSystem';
import { thumbnailScheduler } from './thumbnailScheduler';
import { modelThumbnailGenerator } from './ModelThumbnailGenerator';

function joinDestPath(targetFolder, sourcePath) {
    const targetSep = targetFolder.includes('\\') ? '\\' : '/';
    const srcSep = sourcePath.lastIndexOf('\\') !== -1 ? '\\' : '/';
    const fileName = sourcePath.substring(sourcePath.lastIndexOf(srcSep) + 1);
    return targetFolder.endsWith(targetSep)
        ? `${targetFolder}${fileName}`
        : `${targetFolder}${targetSep}${fileName}`;
}

function getParentDir(filePath) {
    if (!filePath) return null;
    const idx = Math.max(filePath.lastIndexOf('\\'), filePath.lastIndexOf('/'));
    return idx > 0 ? filePath.slice(0, idx) : null;
}

/**
 * Dispatch a targeted folder-tree refresh event so only affected parent directories
 * re-read their children instead of causing a full-tree IPC storm.
 */
export function notifyFolderTreeRefresh(affectedDirs = []) {
    const dirs = Array.isArray(affectedDirs) ? affectedDirs.filter(Boolean) : [affectedDirs].filter(Boolean);
    window.dispatchEvent(new CustomEvent('folder-tree-refresh', { detail: { dirs } }));
}

/**
 * Shared file copy/move execution with collision prompt and surgical thumbnail invalidation.
 * Eliminates duplicated paste/drop implementations across App, ImageGrid, and FolderTree,
 * and avoids clearing thumbnails for the entire destination folder.
 */
export async function executeFileTransfer({
    sources,
    targetFolder,
    isCut = false,
    clearClipboardOnMove = false,
    setConfirmModal,
    onComplete,
}) {
    if (!targetFolder || !Array.isArray(sources) || sources.length === 0) return 0;

    const collisions = await FileSystem.checkCollisions(sources, targetFolder);

    const runTransfer = async (overwrite = false, forceCopy = false) => {
        const actuallyIsCopy = !isCut || forceCopy;
        let successCount = 0;

        if (!actuallyIsCopy) {
            successCount = await FileSystem.moveItems(sources, targetFolder);
            if (clearClipboardOnMove) {
                FileSystem._updateClipboard('copy', []);
            }
        } else {
            successCount = await FileSystem.copyItems(sources, targetFolder, overwrite);
        }

        if (successCount > 0) {
            // Surgically invalidate ONLY overwritten/moved destination files (never wipe the whole folder cache)
            const affectedDestPaths = sources.map((src) => joinDestPath(targetFolder, src));
            const pathsToInvalidate = actuallyIsCopy
                ? (overwrite ? affectedDestPaths : [])
                : [...sources, ...affectedDestPaths];

            if (pathsToInvalidate.length > 0) {
                await FileSystem.invalidateThumbnails(pathsToInvalidate);
                thumbnailScheduler.invalidatePaths(pathsToInvalidate);
                pathsToInvalidate.forEach((p) => modelThumbnailGenerator.invalidate(p));
            }

            const affectedDirs = new Set([targetFolder]);
            sources.forEach((src) => {
                const parent = getParentDir(src);
                if (parent) affectedDirs.add(parent);
            });
            notifyFolderTreeRefresh(Array.from(affectedDirs));

            if (onComplete) await onComplete(successCount);
        }
        return successCount;
    };

    if (collisions.length > 0 && setConfirmModal) {
        setConfirmModal({
            title: 'File Conflict',
            message: `${collisions.length} file(s) already exist in the target folder. What would you like to do?`,
            confirmText: 'Overwrite',
            confirmKind: 'danger',
            secondaryText: 'Create Copy',
            secondaryKind: 'primary',
            cancelText: 'Cancel',
            onConfirm: () => {
                setConfirmModal(null);
                runTransfer(true, false);
            },
            onSecondary: () => {
                setConfirmModal(null);
                // If move conflict, convert to copy during 'Create Copy' to preserve source
                runTransfer(false, isCut);
            },
            onCancel: () => setConfirmModal(null),
        });
        return 0;
    }

    return await runTransfer(false, false);
}

/**
 * Paste files from internal clipboard or OS clipboard into targetFolder.
 */
export async function pasteToFolder({ targetFolder, setConfirmModal, onComplete }) {
    if (!targetFolder) return 0;

    const internalState = FileSystem._clipboardState;
    let sources = [];
    let isCut = false;

    if (internalState && internalState.paths && internalState.paths.length > 0) {
        sources = internalState.paths;
        isCut = internalState.action === 'cut';
    } else {
        sources = await FileSystem.readClipboard();
    }

    if (sources.length === 0) return 0;

    return await executeFileTransfer({
        sources,
        targetFolder,
        isCut,
        clearClipboardOnMove: true,
        setConfirmModal,
        onComplete,
    });
}
