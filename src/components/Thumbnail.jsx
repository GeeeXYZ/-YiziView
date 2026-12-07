import React, { useState, useEffect, useRef, memo } from 'react';
import { Box } from 'lucide-react';
import { FileSystem } from '../managers/FileSystem';
import { isVideoFile, isModelFile, getModelExtension } from '../utils/mediaTypes';
import { modelThumbnailGenerator } from '../utils/ModelThumbnailGenerator';
import { thumbnailScheduler } from '../utils/thumbnailScheduler';
import { useThumbFit, useThumbSize } from '../stores/metadataStore';

const TRANSPARENT_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const Thumbnail = memo(({ src, path, alt, className = '', style, draggable, onDragStart }) => {
    const thumbFit = useThumbFit();
    const thumbSize = useThumbSize();
    const isVideo = isVideoFile(path);
    const isModel = isModelFile(path);

    const [thumbSrc, setThumbSrc] = useState(null);
    const [modelFailed, setModelFailed] = useState(false);
    const [reloadNonce, setReloadNonce] = useState(0);
    const videoRef = useRef(null);

    const cachedSrc = (!path || isVideo || reloadNonce > 0) ? null : thumbnailScheduler.getCached(path, thumbSize);
    const displaySrc = cachedSrc || thumbSrc;

    // Subscribe to surgical invalidations (single path or global cache clear) — zero per-card window listeners
    useEffect(() => {
        if (!path || isVideo) return;

        const triggerReload = () => {
            if (isModel) modelThumbnailGenerator.invalidate(path);
            setReloadNonce((n) => n + 1);
        };

        const unsubPath = thumbnailScheduler.subscribePath(path, triggerReload);
        const unsubGlobal = thumbnailScheduler.subscribeGlobal(triggerReload);
        return () => {
            unsubPath();
            unsubGlobal();
        };
    }, [path, isVideo, isModel]);

    // Viewport-first scheduled loading with automatic AbortController cancellation on unmount
    useEffect(() => {
        if (!path || isVideo) return;

        // Fast path: synchronous LRU hit already reflected via displaySrc
        if (cachedSrc) return;

        let active = true;
        const controller = new AbortController();

        const load = async () => {
            try {
                const url = await thumbnailScheduler.request(path, thumbSize, controller.signal);
                if (!active || controller.signal.aborted) return;

                if (isModel) {
                    if (url) {
                        setModelFailed(false);
                        setThumbSrc(url);
                        return;
                    }
                    // Disk cache miss: render offscreen via singleton WebGL thumbnailer & persist
                    const dataUrl = await modelThumbnailGenerator.renderThumbnail(
                        src,
                        path,
                        thumbSize,
                        controller.signal
                    );
                    if (!active || controller.signal.aborted) return;
                    setModelFailed(false);
                    setThumbSrc(dataUrl);
                    thumbnailScheduler.setCached(path, thumbSize, dataUrl);
                    FileSystem.saveThumbnailCache(path, thumbSize, dataUrl)
                        .then((savedUrl) => {
                            if (savedUrl) thumbnailScheduler.setCached(path, thumbSize, savedUrl);
                        })
                        .catch(() => {});
                    return;
                }

                if (url) {
                    setThumbSrc(url);
                }
            } catch (e) {
                if (!active || controller.signal.aborted || e?.name === 'AbortError') return;
                if (isModel) {
                    setModelFailed(true);
                    return;
                }
                // Fallback to original file URL
                const ts = window.imageTimestamps?.[path];
                const base = src ? src.split('?')[0] : '';
                setThumbSrc(ts && base ? `${base}?t=${ts}` : src);
            }
        };

        load();

        return () => {
            active = false;
            controller.abort();
        };
    }, [path, src, thumbSize, isVideo, isModel, reloadNonce, cachedSrc]);

    const handleMouseEnter = () => {
        if (isVideo && videoRef.current) {
            videoRef.current.play().catch(() => {});
        }
    };

    const handleMouseLeave = () => {
        if (isVideo && videoRef.current) {
            videoRef.current.pause();
            videoRef.current.currentTime = 0;
        }
    };

    if (isVideo) {
        return (
            <div
                className={`relative w-full h-full bg-black ${className}`}
                style={style}
                draggable={draggable}
                onDragStart={onDragStart}
                onMouseEnter={handleMouseEnter}
                onMouseLeave={handleMouseLeave}
            >
                <video
                    ref={videoRef}
                    src={src}
                    className={`w-full h-full ${thumbFit === 'contain' ? 'object-contain' : 'object-cover'}`}
                    preload="metadata"
                    muted
                    playsInline
                    loop
                />
                <div className="absolute inset-0 flex items-center justify-center pointer-events-none text-white/70">
                    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-8 h-8 opacity-50">
                        <path fillRule="evenodd" d="M4.5 5.653c0-1.426 1.529-2.33 2.779-1.643l11.54 6.348c1.295.712 1.295 2.573 0 3.285L7.28 19.991c-1.25.687-2.779-.217-2.779-1.643V5.653z" clipRule="evenodd" />
                    </svg>
                </div>
            </div>
        );
    }

    if (isModel) {
        const extBadge = getModelExtension(path);
        return (
            <div
                className={`relative w-full h-full bg-[#1c1e24] flex items-center justify-center overflow-hidden ${className}`}
                style={style}
                draggable={draggable}
                onDragStart={onDragStart}
            >
                {displaySrc ? (
                    <img
                        src={displaySrc}
                        alt={alt}
                        decoding="async"
                        className={`${thumbFit === 'contain' ? 'object-contain' : 'object-cover'} w-full h-full transition-opacity duration-200`}
                        draggable={false}
                    />
                ) : (
                    <div className={`flex flex-col items-center justify-center gap-1.5 text-neutral-500 select-none ${!modelFailed ? 'animate-pulse' : ''}`}>
                        <Box size={28} strokeWidth={1.5} className="text-neutral-400/80" />
                        <span className="text-[10px] font-mono tracking-widest uppercase text-neutral-400/70">
                            {extBadge}
                        </span>
                    </div>
                )}

                <div className="absolute bottom-2 left-2 px-1.5 py-0.5 rounded bg-black/65 backdrop-blur-sm border border-white/10 text-[10px] font-mono font-medium tracking-wider text-sky-300 flex items-center gap-1 pointer-events-none group-hover:opacity-0 transition-opacity">
                    <Box size={10} strokeWidth={2.2} />
                    <span>{extBadge}</span>
                </div>
            </div>
        );
    }

    return (
        <img
            src={displaySrc || TRANSPARENT_PIXEL}
            alt={alt}
            decoding="async"
            className={`${thumbFit === 'contain' ? 'object-contain' : 'object-cover'} w-full h-full transition-opacity duration-200 ${className} ${!displaySrc ? 'opacity-0' : 'opacity-100'}`}
            style={style}
            draggable={draggable}
            onDragStart={onDragStart}
        />
    );
});

Thumbnail.displayName = 'Thumbnail';

export default Thumbnail;
