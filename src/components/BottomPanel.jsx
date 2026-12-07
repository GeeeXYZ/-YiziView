import React, { useState, useEffect, useRef, useCallback } from 'react';
import { ConfigManager } from '../managers/ConfigManager';
import { FileSystem } from '../managers/FileSystem';
import { X, FileText, Copy, Palette, Eraser, Maximize } from 'lucide-react';
import { useTranslation } from '../hooks/useTranslation';
import { isVideoFile, isModelFile, getModelExtension } from '../utils/mediaTypes';
import { metadataStore, useShowColorTag } from '../stores/metadataStore';

const IMAGE_COLORS = [
    { name: 'None', hex: '' },
    { name: 'Rose', hex: '#fb7185' },
    { name: 'Amber', hex: '#fbbf24' },
    { name: 'Emerald', hex: '#34d399' },
    { name: 'Sky', hex: '#38bdf8' },
    { name: 'Purple', hex: '#c084fc' }
];

const ASPECT_RATIOS = [
    { id: '9:16', title: '9:16 Portrait', width: 9, height: 16 },
    { id: '3:4', title: '3:4 Portrait', width: 12, height: 16 },
    { id: '1:1', title: '1:1 Square', width: 14, height: 14 },
    { id: '4:3', title: '4:3 Landscape', width: 16, height: 12 },
    { id: '16:9', title: '16:9 Landscape', width: 16, height: 9 },
];

function parseComfyPrompts(metadata) {
    if (metadata.prompt) {
        try {
            const sanitizedPrompt = metadata.prompt
                .replace(/:\s*NaN/g, ': null')
                .replace(/\[\s*NaN\s*\]/g, '[null]')
                .replace(/,\s*NaN\s*\]/g, ', null]')
                .replace(/\[\s*NaN\s*,/g, '[null,');
            const json = JSON.parse(sanitizedPrompt);
            const samplers = Object.values(json).filter((node) =>
                node?.class_type && (
                    node.class_type.includes('Sampler') ||
                    node.class_type.includes('Efficient Loader') ||
                    node.class_type === 'KSampler' ||
                    node.class_type === 'KSamplerAdvanced'
                )
            );

            const foundPos = new Set();
            const foundNeg = new Set();
            const findTextInChain = (nodeId, visited = new Set()) => {
                if (!nodeId || visited.has(nodeId)) return [];
                visited.add(nodeId);
                const node = json[nodeId];
                if (!node) return [];
                const texts = [];
                const textKeys = ['text', 'text_g', 'text_l', 'positive', 'negative', 'string', 'value', 'prompt'];
                textKeys.forEach((key) => {
                    if (node.inputs && node.inputs[key]) {
                        const val = node.inputs[key];
                        if (typeof val === 'string' && val.trim().length > 1 && !val.startsWith('%')) {
                            texts.push(val);
                        } else if (Array.isArray(val) && ['text', 'text_g', 'text_l', 'string', 'value'].includes(key)) {
                            texts.push(...findTextInChain(val[0], visited));
                        }
                    }
                });
                if (node.inputs) {
                    Object.values(node.inputs).forEach((val) => {
                        if (Array.isArray(val) && val.length === 2) {
                            texts.push(...findTextInChain(val[0], visited));
                        }
                    });
                }
                return texts;
            };

            samplers.forEach((sampler) => {
                if (!sampler.inputs) return;
                if (Array.isArray(sampler.inputs.positive)) {
                    findTextInChain(sampler.inputs.positive[0]).forEach((t) => foundPos.add(t));
                }
                if (Array.isArray(sampler.inputs.negative)) {
                    findTextInChain(sampler.inputs.negative[0]).forEach((t) => foundNeg.add(t));
                }
                if (sampler.class_type.includes('Efficient Loader')) {
                    if (typeof sampler.inputs.positive === 'string') foundPos.add(sampler.inputs.positive);
                    if (typeof sampler.inputs.negative === 'string') foundNeg.add(sampler.inputs.negative);
                }
            });

            if (foundPos.size === 0 && foundNeg.size === 0) {
                if (metadata.prompt_parsed) {
                    foundPos.add(metadata.prompt_parsed);
                } else {
                    Object.values(json).forEach((node) => {
                        if (node?.class_type === 'Text Multiline' && typeof node.inputs?.text === 'string') {
                            foundPos.add(node.inputs.text);
                        }
                        if (node?.class_type?.includes('TextEncode') && typeof node.inputs?.text === 'string') {
                            foundPos.add(node.inputs.text);
                        }
                    });
                }
            }

            if (foundPos.size > 0 || foundNeg.size > 0) {
                return {
                    positive: Array.from(foundPos).join('\n\n'),
                    negative: Array.from(foundNeg).join('\n\n'),
                    type: 'comfy'
                };
            }
        } catch {
            // Fall through to plain prompt / prompt_parsed fallback
        }
    }

    const fallbackText = metadata.prompt_parsed || metadata.prompt || '';
    if (fallbackText) {
        return { positive: fallbackText, negative: '', type: 'comfy' };
    }
    return { positive: '', negative: '', type: null };
}

const BottomPanel = ({
    isActive = false,
    selectedIndices,
    images,
    onTagsChange,
    aspectRatio,
    setAspectRatio,
    onPanelMaximize
}) => {
    const { t } = useTranslation();
    const showColorTag = useShowColorTag();

    const [commonTags, setCommonTags] = useState([]);
    const [loadingTags, setLoadingTags] = useState(false);
    const [prompts, setPrompts] = useState({ positive: '', negative: '', type: null });
    const [showPrompts, setShowPrompts] = useState(false);
    const [resolution, setResolution] = useState(null);

    const activePromptPathRef = useRef(null);

    // Lightweight header-only dimension lookup (no full-image decode on main thread)
    useEffect(() => {
        let isCancelled = false;
        if (!selectedIndices || selectedIndices.size !== 1) {
            setResolution(null);
            return;
        }

        const index = Array.from(selectedIndices)[0];
        const image = images[index];
        if (!image || image.isHeaderCard) {
            setResolution(null);
            return;
        }

        if (isModelFile(image.path || image.url)) {
            setResolution(`${getModelExtension(image.path || image.url)} 3D`);
            return;
        }
        if (isVideoFile(image.path || image.url)) {
            setResolution(null);
            return;
        }

        const loadDimensions = async () => {
            try {
                const dims = await FileSystem.getImageDimensions(image.path);
                if (!isCancelled) {
                    setResolution(dims ? `${dims.width} × ${dims.height}` : null);
                }
            } catch {
                if (!isCancelled) setResolution(null);
            }
        };

        loadDimensions();
        return () => { isCancelled = true; };
    }, [selectedIndices, images]);

    const loadTags = useCallback(async () => {
        if (!selectedIndices || selectedIndices.size === 0) {
            setCommonTags([]);
            return;
        }

        setLoadingTags(true);
        try {
            const selectedFiles = [];
            selectedIndices.forEach((index) => {
                const item = images[index];
                if (item && !item.isHeaderCard) selectedFiles.push(item.path);
            });

            if (selectedFiles.length === 0) {
                setCommonTags([]);
                return;
            }

            const tagsMap = await ConfigManager.getTagsForFiles(selectedFiles);
            const allTags = new Set();
            Object.values(tagsMap).forEach((tags) => {
                if (Array.isArray(tags)) tags.forEach((tag) => allTags.add(tag));
            });

            setCommonTags(Array.from(allTags));
        } catch (error) {
            console.error('Failed to load tags for selection:', error);
        } finally {
            setLoadingTags(false);
        }
    }, [selectedIndices, images]);

    const loadPrompts = useCallback(async () => {
        setShowPrompts(false);

        if (!selectedIndices || selectedIndices.size !== 1) {
            setPrompts({ positive: '', negative: '', type: null });
            activePromptPathRef.current = null;
            return;
        }

        const index = Array.from(selectedIndices)[0];
        const image = images[index];
        const reqPath = image?.path || null;

        if (!reqPath || image.isHeaderCard || !reqPath.toLowerCase().endsWith('.png')) {
            setPrompts({ positive: '', negative: '', type: null });
            activePromptPathRef.current = null;
            return;
        }

        activePromptPathRef.current = reqPath;
        try {
            const metadata = await FileSystem.readImageMetadata(reqPath);
            if (activePromptPathRef.current !== reqPath) return;

            let newPrompts = { positive: '', negative: '', type: null };
            if (metadata.parameters) {
                const text = metadata.parameters;
                let pos = text;
                let neg = '';

                const negIndex = text.indexOf('Negative prompt:');
                if (negIndex !== -1) {
                    pos = text.substring(0, negIndex).trim();
                    const afterNeg = text.substring(negIndex + 'Negative prompt:'.length);
                    const stepsIndex = afterNeg.indexOf('Steps:');
                    neg = stepsIndex !== -1 ? afterNeg.substring(0, stepsIndex).trim() : afterNeg.trim();
                } else {
                    const stepsIndex = text.indexOf('Steps:');
                    if (stepsIndex !== -1) pos = text.substring(0, stepsIndex).trim();
                }
                newPrompts = { positive: pos, negative: neg, type: 'a1111' };
            } else if (metadata.prompt || metadata.prompt_parsed) {
                newPrompts = parseComfyPrompts(metadata);
            }

            if (activePromptPathRef.current === reqPath) {
                setPrompts(newPrompts);
            }
        } catch (error) {
            console.error('Failed to load prompts:', error);
            if (activePromptPathRef.current === reqPath) {
                setPrompts({ positive: '', negative: '', type: null });
            }
        }
    }, [selectedIndices, images]);

    useEffect(() => {
        loadTags();
        loadPrompts();
    }, [loadTags, loadPrompts]);

    const handleColorSelect = (hex) => {
        const selectedFiles = [];
        selectedIndices.forEach((idx) => {
            const item = images[idx];
            if (item && !item.isHeaderCard) selectedFiles.push(item.path);
        });
        metadataStore.setImagesColor(selectedFiles, hex);
    };

    const handleClearAllColorTags = () => {
        const paths = images.filter((img) => img && !img.isHeaderCard).map((img) => img.path);
        metadataStore.setImagesColor(paths, '');
    };

    const handleRemoveTag = async (tagName) => {
        const selectedFiles = [];
        selectedIndices.forEach((index) => {
            const item = images[index];
            if (item && !item.isHeaderCard) selectedFiles.push(item.path);
        });

        await ConfigManager.removeFilesFromTag(selectedFiles, tagName);
        await loadTags();
        if (onTagsChange) onTagsChange();
    };

    // Prompt keyboard shortcut ('P')
    useEffect(() => {
        if (!isActive) return;

        const handleKeyDown = (e) => {
            if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
            if (e.key.toLowerCase() === 'p' && !e.ctrlKey && !e.metaKey && !e.altKey) {
                if (selectedIndices && selectedIndices.size === 1 && (prompts.positive || prompts.negative)) {
                    e.preventDefault();
                    setShowPrompts((prev) => !prev);
                }
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [selectedIndices, prompts, isActive]);

    const hasSelection = selectedIndices && selectedIndices.size > 0;

    return (
        <div className="absolute bottom-4 left-1/2 transform -translate-x-1/2 flex flex-col items-center gap-2 z-[50] max-w-[95%] pointer-events-none transition-all">
            {/* Prompts Panel */}
            {(prompts.positive || prompts.negative) && (
                <div className={`pointer-events-auto bg-neutral-900/95 backdrop-blur border border-neutral-700 rounded-xl p-4 shadow-2xl transition-all duration-300 w-[600px] max-w-[90vw] overflow-y-auto max-h-[300px] ${showPrompts ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-4 pointer-events-none hidden'}`}>
                    {prompts.positive && (
                        <div className="mb-3">
                            <div className="flex items-center justify-between mb-1">
                                <h4 className="text-xs font-bold text-green-400 uppercase tracking-wider">{t('promptTitle')}</h4>
                                <button
                                    onClick={() => navigator.clipboard.writeText(prompts.positive)}
                                    className="text-gray-500 hover:text-white transition-colors p-1 rounded hover:bg-white/10"
                                    title={t('copyPosPrompt')}
                                >
                                    <Copy size={12} />
                                </button>
                            </div>
                            <p className="text-xs text-gray-300 leading-relaxed whitespace-pre-wrap font-mono">{prompts.positive}</p>
                        </div>
                    )}
                    {prompts.negative && (
                        <div>
                            <div className="flex items-center justify-between mb-1">
                                <h4 className="text-xs font-bold text-red-400 uppercase tracking-wider">{t('negPromptTitle')}</h4>
                                <button
                                    onClick={() => navigator.clipboard.writeText(prompts.negative)}
                                    className="text-gray-500 hover:text-white transition-colors p-1 rounded hover:bg-white/10"
                                    title={t('copyNegPrompt')}
                                >
                                    <Copy size={12} />
                                </button>
                            </div>
                            <p className="text-xs text-gray-300 leading-relaxed whitespace-pre-wrap font-mono">{prompts.negative}</p>
                        </div>
                    )}
                    <div className="mt-2 text-[10px] text-gray-600 uppercase text-right">
                        {t('promptSource')}: {prompts.type === 'a1111' ? t('sourceParams') : t('sourceComfy')}
                    </div>
                </div>
            )}

            {/* Main Floating Bar */}
            <div className="pointer-events-auto bg-neutral-900/90 backdrop-blur border border-neutral-700 rounded-full px-6 py-2 shadow-2xl flex items-center gap-4 transition-all w-max">
                {hasSelection ? (
                    <>
                        <div className={`text-gray-400 text-xs font-medium flex items-center gap-2 ${(loadingTags || commonTags.length > 0) ? 'border-r border-neutral-700 pr-4' : ''}`}>
                            <span>{selectedIndices.size} {t('selected')}</span>
                            {selectedIndices.size === 1 && resolution && (
                                <span className="text-[10px] text-gray-500 bg-neutral-800 px-1.5 py-0.5 rounded shadow-inner tracking-wider font-mono">{resolution}</span>
                            )}
                        </div>

                        {loadingTags ? (
                            <div className="text-gray-500 text-xs text-center min-w-[60px]">{t('loading')}</div>
                        ) : commonTags.length > 0 && (
                            <div className="flex items-center gap-2">
                                {commonTags.slice(0, 5).map((tag) => (
                                    <div key={tag} className="flex items-center gap-1.5 bg-neutral-800 hover:bg-neutral-700 text-gray-300 text-xs px-2 py-1 rounded-full transition-colors whitespace-nowrap">
                                        <span>{tag}</span>
                                        <button
                                            onClick={() => handleRemoveTag(tag)}
                                            className="text-gray-500 hover:text-red-400 focus:outline-none flex items-center"
                                            title={t('removeTag')}
                                        >
                                            <X size={10} />
                                        </button>
                                    </div>
                                ))}
                                {commonTags.length > 5 && (
                                    <span className="text-gray-500 text-xs">+{commonTags.length - 5}</span>
                                )}
                            </div>
                        )}
                    </>
                ) : (
                    <div className="text-gray-500 text-xs italic">
                        {t('noSelection')}
                    </div>
                )}

                <div className="flex items-center gap-4 border-l border-neutral-700 pl-4">
                    {/* Color Tag Mode */}
                    <div className="flex items-center gap-2">
                        <button
                            onClick={metadataStore.toggleShowColorTag}
                            className={`p-1.5 rounded-md transition-all flex items-center justify-center w-8 h-8 ${showColorTag ? 'bg-neutral-800 text-gray-200 border border-neutral-600 shadow-inner' : 'text-gray-500 hover:text-gray-300 hover:bg-neutral-800 border border-transparent'}`}
                            title={t('toggleColorTags')}
                        >
                            <Palette size={14} />
                        </button>
                        {showColorTag && (
                            <>
                                {hasSelection && (
                                    <div className="flex gap-1.5 items-center bg-neutral-900 rounded-full px-2.5 py-1 border border-neutral-700 shadow-inner">
                                        {IMAGE_COLORS.map((color) => (
                                            <button
                                                key={color.name}
                                                onClick={() => handleColorSelect(color.hex)}
                                                title={color.name}
                                                className={`w-4 h-4 rounded-full transition-transform hover:scale-125 border ${color.hex ? 'border-neutral-500/30' : 'border-gray-500 bg-neutral-800 flex items-center justify-center outline-none'}`}
                                                style={color.hex ? { backgroundColor: color.hex } : undefined}
                                            >
                                                {!color.hex && <X size={10} className="text-gray-500" strokeWidth={3} />}
                                            </button>
                                        ))}
                                    </div>
                                )}
                                <button
                                    onClick={handleClearAllColorTags}
                                    className="text-gray-500 hover:text-red-400 p-1 rounded-md transition-colors border border-transparent hover:border-neutral-700 hover:bg-neutral-800"
                                    title={t('clearColorTags')}
                                >
                                    <Eraser size={14} />
                                </button>
                            </>
                        )}
                    </div>

                    {showColorTag && <div className="h-4 w-px bg-neutral-700 mx-1"></div>}

                    <div className="flex items-center bg-neutral-900 rounded-md border border-neutral-700 p-0.5">
                        {ASPECT_RATIOS.map((ratio) => (
                            <button
                                key={ratio.id}
                                onClick={() => setAspectRatio(ratio.id)}
                                className={`p-1.5 rounded transition-colors flex items-center justify-center w-8 h-8 ${aspectRatio === ratio.id ? 'bg-neutral-700 text-white shadow-sm' : 'text-gray-500 hover:text-gray-300'}`}
                                title={ratio.title}
                            >
                                <div
                                    className="border-2 border-current rounded-[2.5px]"
                                    style={{ width: `${ratio.width}px`, height: `${ratio.height}px` }}
                                />
                            </button>
                        ))}
                    </div>

                    {selectedIndices.size === 1 && (
                        <>
                            <div className="h-4 w-px bg-neutral-700 mx-1"></div>
                            <button
                                onClick={() => onPanelMaximize && onPanelMaximize(Array.from(selectedIndices)[0])}
                                className="p-1.5 rounded-md transition-colors text-gray-500 hover:text-gray-300 hover:bg-neutral-800"
                                title={t('maximizeInPanel')}
                            >
                                <Maximize size={16} />
                            </button>
                        </>
                    )}
                </div>

                {selectedIndices.size === 1 && (prompts.positive || prompts.negative) && (
                    <div className="flex items-center">
                        <div className="h-4 w-px bg-neutral-700 mx-2"></div>
                        <button
                            onClick={() => setShowPrompts((prev) => !prev)}
                            className={`flex items-center gap-1.5 text-xs font-medium transition-colors ${showPrompts ? 'text-blue-400' : 'text-gray-400 hover:text-white'}`}
                        >
                            <FileText size={14} />
                            {showPrompts ? t('hideBtn') : <span><u className="underline-offset-2">P</u>rompt</span>}
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
};

export default BottomPanel;
