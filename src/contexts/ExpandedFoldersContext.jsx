import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';

const ExpandedFoldersContext = createContext({
    expandedSet: new Set(),
    setFolderExpanded: () => {},
    collapseAll: () => {}
});

// eslint-disable-next-line react-refresh/only-export-components
export const useExpandedFolders = () => useContext(ExpandedFoldersContext);

export const ExpandedFoldersProvider = ({ children }) => {
    const [expandedSet, setExpandedSet] = useState(() => new Set());

    // Non-blocking initial load with safe error fallback so startup never hangs on a blank screen
    useEffect(() => {
        let active = true;
        const load = async () => {
            try {
                if (window.electron?.getExpandedFolders) {
                    const folders = await window.electron.getExpandedFolders();
                    if (active && Array.isArray(folders)) {
                        setExpandedSet(new Set(folders));
                    }
                }
            } catch (err) {
                console.error('Failed to load expanded folders:', err);
            }
        };
        load();
        return () => { active = false; };
    }, []);

    const setFolderExpanded = useCallback((path, expanded) => {
        setExpandedSet((prev) => {
            const hasPath = prev.has(path);
            if ((expanded && hasPath) || (!expanded && !hasPath)) return prev;
            const next = new Set(prev);
            if (expanded) next.add(path);
            else next.delete(path);
            return next;
        });

        window.electron?.setFolderExpanded?.(path, expanded);
    }, []);

    const collapseAll = useCallback(() => {
        setExpandedSet((prev) => (prev.size === 0 ? prev : new Set()));
        window.electron?.collapseAllExpandedFolders?.();
    }, []);

    const value = useMemo(
        () => ({ expandedSet, setFolderExpanded, collapseAll }),
        [expandedSet, setFolderExpanded, collapseAll]
    );

    return (
        <ExpandedFoldersContext.Provider value={value}>
            {children}
        </ExpandedFoldersContext.Provider>
    );
};
