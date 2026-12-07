import React, { useState, useEffect, useCallback, useRef } from 'react';
import { PluginEngine } from '@/managers/PluginEngine';

export default function DynamicBottomDock() {
    const [components, setComponents] = useState(() => PluginEngine.getComponents('bottom-dock'));
    const [height, setHeight] = useState(() => {
        return parseInt(localStorage.getItem('yizi_bottom_dock_height'), 10) || 300;
    });
    const [isResizing, setIsResizing] = useState(false);
    const containerRef = useRef(null);
    const heightRef = useRef(height);
    useEffect(() => { heightRef.current = height; }, [height]);

    useEffect(() => {
        const updateComponents = () => {
            setComponents(PluginEngine.getComponents('bottom-dock'));
        };
        return PluginEngine.subscribe('bottom-dock', updateComponents);
    }, []);

    const handleMouseDown = useCallback((e) => {
        e.preventDefault();
        setIsResizing(true);
        document.body.style.cursor = 'row-resize';
    }, []);

    useEffect(() => {
        if (!isResizing) return;

        const handleMouseMove = (e) => {
            const newHeight = window.innerHeight - e.clientY;
            if (newHeight >= 50 && newHeight <= window.innerHeight * 0.8) {
                setHeight(newHeight);
            }
        };

        const handleMouseUp = () => {
            setIsResizing(false);
            document.body.style.cursor = 'default';
            localStorage.setItem('yizi_bottom_dock_height', heightRef.current.toString());
        };

        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
        return () => {
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
        };
    }, [isResizing]);

    if (components.length === 0) return null;

    return (
        <div
            ref={containerRef}
            className="flex flex-col relative shrink-0 bg-[#0a0a0a] border-t-2 border-neutral-700 z-40 transition-[height] duration-0"
            style={{ height: `${height}px` }}
        >
            <div
                className="absolute top-0 left-0 w-full h-1.5 cursor-row-resize bg-transparent hover:bg-blue-500/80 transition-colors z-50 no-drag -translate-y-1/2"
                onMouseDown={handleMouseDown}
                title="Drag to resize pane"
            />

            <div className="flex-1 w-full h-full overflow-hidden relative flex flex-row">
                {components.map((Comp, idx) => (
                    <div key={idx} className="flex-1 h-full relative overflow-hidden border-r border-neutral-800/50 last:border-r-0">
                        <Comp />
                    </div>
                ))}
            </div>
        </div>
    );
}
