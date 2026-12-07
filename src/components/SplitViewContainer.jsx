import React, { useState, useEffect, useRef } from 'react';
import { X } from 'lucide-react';

/**
 * SplitViewContainer - Manages multiple panels with resizable splits.
 */
const SplitViewContainer = ({
    panels,
    layout,
    onRemovePanel,
    renderPanel
}) => {
    const [sizesState, setSizesState] = useState({
        count: panels.length,
        sizes: panels.map(() => 100 / panels.length)
    });
    const [resizingIndex, setResizingIndex] = useState(null);
    const containerRef = useRef(null);

    // Derive normalized panel sizes synchronously when panel count changes (no cascading effect)
    const panelSizes = sizesState.count === panels.length
        ? sizesState.sizes
        : panels.map(() => 100 / panels.length);

    const panelSizesRef = useRef(panelSizes);
    useEffect(() => { panelSizesRef.current = panelSizes; }, [panelSizes]);

    const handleMouseDown = (index) => (e) => {
        e.preventDefault();
        setResizingIndex(index);
        document.body.style.cursor = layout === 'horizontal' ? 'col-resize' : 'row-resize';
    };

    useEffect(() => {
        if (resizingIndex === null) return;

        const handleMouseMove = (e) => {
            const container = containerRef.current;
            if (!container) return;

            const rect = container.getBoundingClientRect();
            const percentage = layout === 'horizontal'
                ? ((e.clientX - rect.left) / rect.width) * 100
                : ((e.clientY - rect.top) / rect.height) * 100;

            const newSizes = [...panelSizesRef.current];
            const totalBefore = newSizes.slice(0, resizingIndex + 1).reduce((a, b) => a + b, 0);
            const diff = percentage - totalBefore;

            const minSize = 15;
            const maxSize = 85;
            const newCurrent = Math.max(minSize, Math.min(maxSize, newSizes[resizingIndex] + diff));
            const newNext = Math.max(minSize, Math.min(maxSize, newSizes[resizingIndex + 1] - diff));

            if (newCurrent >= minSize && newNext >= minSize) {
                newSizes[resizingIndex] = newCurrent;
                newSizes[resizingIndex + 1] = newNext;
                setSizesState({ count: newSizes.length, sizes: newSizes });
            }
        };

        const handleMouseUp = () => {
            setResizingIndex(null);
            document.body.style.cursor = 'default';
        };

        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
        return () => {
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
        };
    }, [resizingIndex, layout]);

    const containerClass = layout === 'horizontal'
        ? 'flex flex-row flex-1 min-h-0'
        : 'flex flex-col flex-1 min-h-0';

    return (
        <div className="flex-1 flex flex-col h-full overflow-hidden relative">
            <div ref={containerRef} className={`${containerClass} split-panels-container`}>
                {panels.map((panel, index) => (
                    <React.Fragment key={panel.id}>
                        <div
                            style={{
                                [layout === 'horizontal' ? 'width' : 'height']: `${panelSizes[index]}%`,
                            }}
                            className={`relative overflow-hidden ${layout === 'horizontal' ? 'h-full' : 'w-full'}`}
                        >
                            {renderPanel(panel, index)}

                            {panels.length > 1 && (
                                <button
                                    onClick={() => onRemovePanel(panel.id)}
                                    className="absolute top-2 right-2 z-10 p-1 rounded bg-red-600/80 hover:bg-red-500 text-white transition-colors no-drag"
                                    title="Close Panel"
                                >
                                    <X size={14} />
                                </button>
                            )}
                        </div>

                        {index < panels.length - 1 && (
                            <div
                                className={`relative shrink-0 no-drag bg-neutral-700
                                    ${layout === 'horizontal'
                                        ? 'w-[2px] cursor-col-resize'
                                        : 'h-[2px] cursor-row-resize'
                                    }`}
                                onMouseDown={handleMouseDown(index)}
                            >
                                <div className={`absolute z-10 transition-colors bg-transparent hover:bg-blue-500/80
                                    ${layout === 'horizontal'
                                        ? 'w-1.5 h-full -left-[3px] top-0 cursor-col-resize'
                                        : 'h-1.5 w-full -top-[3px] left-0 cursor-row-resize'
                                    }`}
                                />
                            </div>
                        )}
                    </React.Fragment>
                ))}
            </div>
        </div>
    );
};

export default SplitViewContainer;
