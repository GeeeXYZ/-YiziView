import React, { useState, useEffect, useCallback, useRef } from 'react';
import { PluginEngine } from '@/managers/PluginEngine';

function getInitialWidth(activeName) {
    const savedWidth = parseInt(localStorage.getItem(`yizi_right_dock_width_${activeName}`), 10);
    if (savedWidth) return savedWidth;
    if (activeName === 'BgRemoverWidget') return Math.round(window.innerWidth * 0.16);
    return 350;
}

export default function DynamicRightDock() {
    const [components, setComponents] = useState(() => PluginEngine.getComponents('right-dock'));
    const [isResizing, setIsResizing] = useState(false);
    const containerRef = useRef(null);

    const activeComponent = components.length > 0 ? components[components.length - 1] : null;
    const activeName = activeComponent ? (activeComponent.displayName || activeComponent.name || 'default') : 'default';

    const [widthMap, setWidthMap] = useState({});
    const width = widthMap[activeName] ?? getInitialWidth(activeName);
    const widthRef = useRef(width);
    useEffect(() => { widthRef.current = width; }, [width]);

    useEffect(() => {
        const updateComponents = () => {
            setComponents(PluginEngine.getComponents('right-dock'));
        };
        return PluginEngine.subscribe('right-dock', updateComponents);
    }, []);

    const handleMouseDown = useCallback((e) => {
        e.preventDefault();
        setIsResizing(true);
        document.body.style.cursor = 'col-resize';
    }, []);

    useEffect(() => {
        if (!isResizing) return;

        const handleMouseMove = (e) => {
            const newWidth = window.innerWidth - e.clientX;
            if (newWidth >= 150 && newWidth <= window.innerWidth * 0.6) {
                setWidthMap((prev) => ({ ...prev, [activeName]: newWidth }));
            }
        };

        const handleMouseUp = () => {
            setIsResizing(false);
            document.body.style.cursor = 'default';
            if (activeName) {
                localStorage.setItem(`yizi_right_dock_width_${activeName}`, widthRef.current.toString());
            }
        };

        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
        return () => {
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
        };
    }, [isResizing, activeName]);

    if (components.length === 0) return null;

    return (
        <div
            ref={containerRef}
            className="flex flex-col relative shrink-0 z-40 transition-[width] duration-0"
            style={{ width: `${width}px` }}
        >
            <div
                className="absolute top-0 left-0 w-1.5 h-full cursor-col-resize bg-transparent hover:bg-blue-500/80 transition-colors z-50 no-drag -translate-x-1/2"
                onMouseDown={handleMouseDown}
                title="Drag to resize right pane"
            />

            <div className="flex-1 w-full h-full overflow-hidden relative flex flex-col border-l-2 border-neutral-700 bg-[#0a0a0a]">
                {components.map((Comp, idx) => (
                    <div key={idx} className="flex-1 w-full relative overflow-hidden border-b border-neutral-800/50 last:border-b-0">
                        <Comp />
                    </div>
                ))}
            </div>
        </div>
    );
}
