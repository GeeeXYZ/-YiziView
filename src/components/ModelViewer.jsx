import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import {
    RotateCcw,
    RefreshCw,
    Grid3x3,
    Box,
    Sun,
    Play,
    Pause,
    Layers,
    AlertTriangle,
} from 'lucide-react';
import {
    createGLTFLoader,
    disposeObject3D,
    normalizeModel,
    collectModelStats,
} from '../utils/gltfLoaderFactory';
import { useTranslation } from '../hooks/useTranslation';

const BG_PRESETS = [
    { id: 'dark', hex: '#14161a', gridMain: 0x3b4252, gridSub: 0x242832 },
    { id: 'neutral', hex: '#383d47', gridMain: 0x5c6475, gridSub: 0x484f5e },
    { id: 'light', hex: '#d8dbe2', gridMain: 0x9aa3b2, gridSub: 0xbec5d1 },
];

const ModelViewer = ({ url, onStats }) => {
    const { t } = useTranslation();
    const mountRef = useRef(null);

    const [loadState, setLoadState] = useState({
        url: null,
        loading: true,
        progress: 0,
        error: null,
        animations: [],
    });

    const [showGrid, setShowGrid] = useState(() => localStorage.getItem('model_viewer_grid') !== 'false');
    const [wireframe, setWireframe] = useState(false);
    const [clayMode, setClayMode] = useState(false);
    const [autoRotate, setAutoRotate] = useState(false);
    const [bgIndex, setBgIndex] = useState(() => {
        const saved = parseInt(localStorage.getItem('model_viewer_bg_index') || '0', 10);
        return Number.isFinite(saved) && saved >= 0 && saved < BG_PRESETS.length ? saved : 0;
    });

    // Animation playback selection
    const [activeAnimIndex, setActiveAnimIndex] = useState(0);
    const [isAnimPlaying, setIsAnimPlaying] = useState(true);

    const isCurrentUrl = loadState.url === url;
    const loading = !isCurrentUrl || loadState.loading;
    const loadProgress = isCurrentUrl ? loadState.progress : 0;
    const error = isCurrentUrl ? loadState.error : null;
    const animations = isCurrentUrl ? loadState.animations : [];

    // Keep latest reactive view options accessible inside async loader callbacks
    const viewOptsRef = useRef({ clayMode, wireframe, isAnimPlaying, bgIndex, showGrid, t });
    useEffect(() => {
        viewOptsRef.current = { clayMode, wireframe, isAnimPlaying, bgIndex, showGrid, t };
    }, [clayMode, wireframe, isAnimPlaying, bgIndex, showGrid, t]);

    // Three.js mutable refs
    const threeRef = useRef({
        renderer: null,
        scene: null,
        camera: null,
        controls: null,
        gridHelper: null,
        modelPivot: null,
        mixer: null,
        activeAction: null,
        clips: [],
        clayMaterial: null,
        originalMaterials: new Map(), // mesh -> Material | Material[]
        originalWireframe: new Map(), // material -> boolean
        defaultCameraPos: new THREE.Vector3(2.4, 1.8, 3.0),
        defaultTarget: new THREE.Vector3(0, 0.8, 0),
        rafId: null,
    });

    const onStatsRef = useRef(onStats);
    useEffect(() => { onStatsRef.current = onStats; }, [onStats]);

    // Persist preferences
    useEffect(() => { localStorage.setItem('model_viewer_grid', String(showGrid)); }, [showGrid]);
    useEffect(() => { localStorage.setItem('model_viewer_bg_index', String(bgIndex)); }, [bgIndex]);

    const resetCamera = useCallback(() => {
        const state = threeRef.current;
        if (!state.camera || !state.controls) return;
        state.camera.position.copy(state.defaultCameraPos);
        state.controls.target.copy(state.defaultTarget);
        state.controls.update();
    }, []);

    // Helper: apply clay & wireframe flags cleanly without losing original materials
    const applyMaterialModes = useCallback((useClay, useWireframe) => {
        const state = threeRef.current;
        if (!state.modelPivot) return;

        if (state.clayMaterial) {
            state.clayMaterial.wireframe = useWireframe;
        }

        state.modelPivot.traverse((obj) => {
            if (!obj.isMesh) return;
            const origMat = state.originalMaterials.get(obj);
            if (!origMat) return;

            if (useClay) {
                obj.material = state.clayMaterial;
            } else {
                obj.material = origMat;
                const mats = Array.isArray(origMat) ? origMat : [origMat];
                mats.forEach((m) => {
                    if (m && 'wireframe' in m) {
                        m.wireframe = useWireframe ? true : Boolean(state.originalWireframe.get(m));
                    }
                });
            }
        });
    }, []);

    // Initialize Three.js scene, renderer, lights, controls, and animation loop
    useEffect(() => {
        const container = mountRef.current;
        if (!container) return;

        const width = Math.max(container.clientWidth, 1);
        const height = Math.max(container.clientHeight, 1);

        const renderer = new THREE.WebGLRenderer({
            antialias: true,
            alpha: false,
            powerPreference: 'high-performance',
        });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.setSize(width, height);
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.05;
        renderer.domElement.style.display = 'block';
        renderer.domElement.style.width = '100%';
        renderer.domElement.style.height = '100%';

        container.innerHTML = '';
        container.appendChild(renderer.domElement);

        const pmremGenerator = new THREE.PMREMGenerator(renderer);
        const envRT = pmremGenerator.fromScene(new RoomEnvironment(), 0.04);

        const scene = new THREE.Scene();
        const initialBgIndex = viewOptsRef.current.bgIndex;
        const preset = BG_PRESETS[initialBgIndex] || BG_PRESETS[0];
        scene.background = new THREE.Color(preset.hex);
        scene.environment = envRT.texture;

        const hemiLight = new THREE.HemisphereLight(0xffffff, 0x262934, 0.65);
        scene.add(hemiLight);

        const keyLight = new THREE.DirectionalLight(0xffffff, 1.35);
        keyLight.position.set(4, 6, 4.5);
        scene.add(keyLight);

        const fillLight = new THREE.DirectionalLight(0xc2d8ff, 0.55);
        fillLight.position.set(-4.5, 2.5, -3.5);
        scene.add(fillLight);

        const gridHelper = new THREE.GridHelper(10, 20, preset.gridMain, preset.gridSub);
        gridHelper.position.y = -0.001;
        gridHelper.visible = viewOptsRef.current.showGrid;
        scene.add(gridHelper);

        const camera = new THREE.PerspectiveCamera(40, width / height, 0.01, 200);
        camera.position.set(2.4, 1.8, 3.0);

        const controls = new OrbitControls(camera, renderer.domElement);
        controls.enableDamping = true;
        controls.dampingFactor = 0.08;
        controls.screenSpacePanning = true;
        controls.autoRotateSpeed = 2.0;
        controls.target.set(0, 0.8, 0);
        controls.update();

        const clayMaterial = new THREE.MeshStandardMaterial({
            color: 0xcbd1db,
            roughness: 0.68,
            metalness: 0.05,
        });

        const state = threeRef.current;
        state.renderer = renderer;
        state.scene = scene;
        state.camera = camera;
        state.controls = controls;
        state.gridHelper = gridHelper;
        state.clayMaterial = clayMaterial;

        let lastTime = performance.now();
        const animate = (now) => {
            state.rafId = requestAnimationFrame(animate);
            const delta = Math.min((now - lastTime) / 1000, 0.1);
            lastTime = now;
            if (state.mixer && state.activeAction && !state.activeAction.paused) {
                state.mixer.update(delta);
            }
            controls.update();
            renderer.render(scene, camera);
        };
        state.rafId = requestAnimationFrame(animate);

        const resizeObserver = new ResizeObserver((entries) => {
            for (const entry of entries) {
                const w = Math.max(Math.floor(entry.contentRect.width), 1);
                const h = Math.max(Math.floor(entry.contentRect.height), 1);
                camera.aspect = w / h;
                camera.updateProjectionMatrix();
                renderer.setSize(w, h);
            }
        });
        resizeObserver.observe(container);

        return () => {
            resizeObserver.disconnect();
            if (state.rafId) cancelAnimationFrame(state.rafId);
            if (state.mixer) {
                state.mixer.stopAllAction();
                state.mixer = null;
            }
            if (state.modelPivot) {
                // Restore original materials before disposing so all textures/materials are freed
                state.modelPivot.traverse((obj) => {
                    if (obj.isMesh && state.originalMaterials.has(obj)) {
                        obj.material = state.originalMaterials.get(obj);
                    }
                });
                scene.remove(state.modelPivot);
                disposeObject3D(state.modelPivot);
                state.modelPivot = null;
            }
            state.originalMaterials.clear();
            state.originalWireframe.clear();
            clayMaterial.dispose();
            gridHelper.geometry.dispose();
            if (Array.isArray(gridHelper.material)) {
                gridHelper.material.forEach((m) => m.dispose());
            } else {
                gridHelper.material.dispose();
            }
            controls.dispose();
            envRT.dispose();
            pmremGenerator.dispose();
            renderer.dispose();
            if (renderer.domElement.parentNode === container) {
                container.removeChild(renderer.domElement);
            }
            state.renderer = null;
            state.scene = null;
            state.camera = null;
            state.controls = null;
            state.gridHelper = null;
            state.clayMaterial = null;
        };
    }, []); // Mount once; url & UI options update scene reactively

    // Load GLB/GLTF model when url changes
    useEffect(() => {
        const state = threeRef.current;
        if (!url || !state.scene || !state.camera || !state.controls) return;

        let cancelled = false;

        // Clean up previous model immediately
        if (state.mixer) {
            state.mixer.stopAllAction();
            state.mixer = null;
            state.activeAction = null;
        }
        state.clips = [];
        if (state.modelPivot) {
            state.modelPivot.traverse((obj) => {
                if (obj.isMesh && state.originalMaterials.has(obj)) {
                    obj.material = state.originalMaterials.get(obj);
                }
            });
            state.scene.remove(state.modelPivot);
            disposeObject3D(state.modelPivot);
            state.modelPivot = null;
        }
        state.originalMaterials.clear();
        state.originalWireframe.clear();

        const loader = createGLTFLoader();
        loader.load(
            url,
            (gltf) => {
                if (cancelled || !state.scene) {
                    disposeObject3D(gltf.scene);
                    return;
                }

                const normalized = normalizeModel(gltf.scene, 2.0);
                const { pivot, center, radius } = normalized;

                // Record original materials & wireframe flags before applying view overrides
                pivot.traverse((obj) => {
                    if (obj.isMesh && obj.material) {
                        state.originalMaterials.set(obj, obj.material);
                        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
                        mats.forEach((m) => {
                            if (m && 'wireframe' in m) {
                                state.originalWireframe.set(m, Boolean(m.wireframe));
                            }
                        });
                    }
                });

                state.modelPivot = pivot;
                state.scene.add(pivot);

                // Apply latest shading / wireframe toggles
                const latest = viewOptsRef.current;
                applyMaterialModes(latest.clayMode, latest.wireframe);

                // Compute hero 3/4 camera framing
                const fovRad = THREE.MathUtils.degToRad(state.camera.fov);
                const distance = (radius / Math.sin(fovRad / 2)) * 1.28;
                const azimuth = THREE.MathUtils.degToRad(34);
                const elevation = THREE.MathUtils.degToRad(18);

                const camPos = new THREE.Vector3(
                    center.x + distance * Math.cos(elevation) * Math.sin(azimuth),
                    center.y + distance * Math.sin(elevation),
                    center.z + distance * Math.cos(elevation) * Math.cos(azimuth)
                );

                state.defaultCameraPos.copy(camPos);
                state.defaultTarget.copy(center);

                state.camera.near = Math.max(0.005, radius * 0.01);
                state.camera.far = Math.max(100, distance + radius * 12);
                state.camera.position.copy(camPos);
                state.camera.updateProjectionMatrix();

                state.controls.minDistance = Math.max(0.05, radius * 0.2);
                state.controls.maxDistance = Math.max(20, radius * 14);
                state.controls.target.copy(center);
                state.controls.update();

                // Setup embedded animations if present
                const clips = gltf.animations || [];
                state.clips = clips;
                let animNames = [];
                if (clips.length > 0) {
                    const mixer = new THREE.AnimationMixer(gltf.scene);
                    const action = mixer.clipAction(clips[0]);
                    action.play();
                    state.mixer = mixer;
                    state.activeAction = action;
                    animNames = clips.map((c, idx) => c.name || `Clip ${idx + 1}`);
                }

                // Report model stats to parent viewer header
                const stats = {
                    ...collectModelStats(pivot),
                    animations: clips.length,
                };
                if (onStatsRef.current) onStatsRef.current(stats);

                setActiveAnimIndex(0);
                setIsAnimPlaying(true);
                setLoadState({
                    url,
                    loading: false,
                    progress: 100,
                    error: null,
                    animations: animNames,
                });
            },
            (xhr) => {
                if (cancelled) return;
                if (xhr && xhr.total > 0) {
                    const progress = Math.min(100, Math.round((xhr.loaded / xhr.total) * 100));
                    setLoadState((prev) => ({
                        url,
                        loading: true,
                        progress,
                        error: null,
                        animations: prev.url === url ? prev.animations : [],
                    }));
                }
            },
            (err) => {
                if (cancelled) return;
                console.error('[ModelViewer] Failed to load model:', err);
                setLoadState({
                    url,
                    loading: false,
                    progress: 0,
                    error: err?.message || viewOptsRef.current.t('modelLoadError'),
                    animations: [],
                });
            }
        );

        return () => {
            cancelled = true;
        };
    }, [url, applyMaterialModes]);

    // Sync view options reactively
    useEffect(() => {
        applyMaterialModes(clayMode, wireframe);
    }, [clayMode, wireframe, applyMaterialModes]);

    useEffect(() => {
        const state = threeRef.current;
        if (state.gridHelper) {
            state.gridHelper.visible = showGrid;
        }
    }, [showGrid]);

    useEffect(() => {
        const state = threeRef.current;
        if (state.controls) {
            state.controls.autoRotate = autoRotate;
        }
    }, [autoRotate]);

    useEffect(() => {
        const state = threeRef.current;
        const preset = BG_PRESETS[bgIndex] || BG_PRESETS[0];
        if (state.scene) {
            state.scene.background = new THREE.Color(preset.hex);
            if (state.gridHelper) {
                const wasVisible = state.gridHelper.visible;
                state.scene.remove(state.gridHelper);
                state.gridHelper.geometry.dispose();
                if (Array.isArray(state.gridHelper.material)) {
                    state.gridHelper.material.forEach((m) => m.dispose());
                } else {
                    state.gridHelper.material.dispose();
                }
                const newGrid = new THREE.GridHelper(10, 20, preset.gridMain, preset.gridSub);
                newGrid.position.y = -0.001;
                newGrid.visible = wasVisible;
                state.scene.add(newGrid);
                state.gridHelper = newGrid;
            }
        }
    }, [bgIndex]);

    // Animation clip switch & play/pause
    useEffect(() => {
        const state = threeRef.current;
        if (!state.mixer || !state.clips.length) return;
        const clip = state.clips[activeAnimIndex];
        if (!clip) return;

        state.mixer.stopAllAction();
        const action = state.mixer.clipAction(clip);
        action.reset().play();
        action.paused = !viewOptsRef.current.isAnimPlaying;
        state.activeAction = action;
    }, [activeAnimIndex]);

    useEffect(() => {
        const state = threeRef.current;
        if (state.activeAction) {
            state.activeAction.paused = !isAnimPlaying;
        }
    }, [isAnimPlaying]);

    // Model-specific keyboard shortcuts: R to reset camera, Space to play/pause animation when clips exist
    useEffect(() => {
        const handleKeyDown = (e) => {
            if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') {
                return;
            }
            if (e.key.toLowerCase() === 'r' && !e.ctrlKey && !e.metaKey && !e.altKey) {
                e.preventDefault();
                resetCamera();
                return;
            }
            if ((e.key === ' ' || e.code === 'Space') && animations.length > 0) {
                e.preventDefault();
                e.stopImmediatePropagation();
                setIsAnimPlaying((prev) => !prev);
            }
        };
        window.addEventListener('keydown', handleKeyDown, true);
        return () => window.removeEventListener('keydown', handleKeyDown, true);
    }, [resetCamera, animations.length]);

    const cycleBackground = () => {
        setBgIndex((prev) => (prev + 1) % BG_PRESETS.length);
    };

    const isLightBg = bgIndex === 2;

    return (
        <div
            className="relative w-full h-full select-none pointer-events-auto"
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => {
                e.stopPropagation();
                resetCamera();
            }}
        >
            {/* Three.js WebGL Mount */}
            <div ref={mountRef} className="w-full h-full cursor-grab active:cursor-grabbing" />

            {/* Loading Overlay */}
            {loading && (
                <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/45 backdrop-blur-[2px] pointer-events-none z-20">
                    <div className="w-9 h-9 border-2 border-white/20 border-t-sky-400 rounded-full animate-spin mb-3" />
                    <div className="text-xs text-gray-200 font-medium tracking-wide">
                        {t('loadingModel')}{loadProgress > 0 && loadProgress < 100 ? ` ${loadProgress}%` : ''}
                    </div>
                </div>
            )}

            {/* Error Overlay */}
            {error && !loading && (
                <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center z-20 pointer-events-none">
                    <div className="bg-neutral-900/90 border border-red-500/30 rounded-xl px-6 py-5 max-w-md shadow-2xl">
                        <AlertTriangle className="w-8 h-8 text-red-400 mx-auto mb-2.5" />
                        <div className="text-sm font-medium text-white mb-1">{t('modelLoadError')}</div>
                        <div className="text-xs text-gray-400 break-words">{error}</div>
                    </div>
                </div>
            )}

            {/* Subtle interaction hint (top center-bottom area or above toolbar) */}
            {!loading && !error && (
                <div
                    className={`absolute bottom-20 left-1/2 -translate-x-1/2 text-[11px] pointer-events-none transition-opacity opacity-60 hidden md:block ${
                        isLightBg ? 'text-neutral-700' : 'text-neutral-400'
                    }`}
                >
                    {t('modelControlsHint')}
                </div>
            )}

            {/* Floating 3D Control Pill */}
            <div
                className="absolute bottom-6 left-1/2 -translate-x-1/2 z-[70] flex items-center gap-1 px-2.5 py-1.5 rounded-full bg-neutral-900/90 backdrop-blur-md border border-white/10 shadow-2xl"
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
            >
                <button
                    onClick={resetCamera}
                    className="px-2.5 py-1.5 rounded-full text-xs text-gray-300 hover:text-white hover:bg-white/10 transition-colors flex items-center gap-1.5"
                    title={`${t('modelResetView')} (R)`}
                >
                    <RotateCcw size={14} />
                    <span className="hidden sm:inline">{t('modelResetView')}</span>
                </button>

                <div className="w-px h-4 bg-white/15 mx-0.5" />

                <button
                    onClick={() => setAutoRotate((v) => !v)}
                    className={`px-2.5 py-1.5 rounded-full text-xs transition-colors flex items-center gap-1.5 ${
                        autoRotate
                            ? 'bg-sky-500/25 text-sky-300'
                            : 'text-gray-300 hover:text-white hover:bg-white/10'
                    }`}
                    title={t('modelAutoRotate')}
                >
                    <RefreshCw size={14} className={autoRotate ? 'animate-spin' : ''} style={{ animationDuration: '4s' }} />
                    <span className="hidden sm:inline">{t('modelAutoRotate')}</span>
                </button>

                <button
                    onClick={() => setWireframe((v) => !v)}
                    className={`px-2.5 py-1.5 rounded-full text-xs transition-colors flex items-center gap-1.5 ${
                        wireframe
                            ? 'bg-sky-500/25 text-sky-300'
                            : 'text-gray-300 hover:text-white hover:bg-white/10'
                    }`}
                    title={t('modelWireframe')}
                >
                    <Box size={14} />
                    <span className="hidden sm:inline">{t('modelWireframe')}</span>
                </button>

                <button
                    onClick={() => setClayMode((v) => !v)}
                    className={`px-2.5 py-1.5 rounded-full text-xs transition-colors flex items-center gap-1.5 ${
                        clayMode
                            ? 'bg-sky-500/25 text-sky-300'
                            : 'text-gray-300 hover:text-white hover:bg-white/10'
                    }`}
                    title={clayMode ? t('modelPbrMode') : t('modelClayMode')}
                >
                    <Layers size={14} />
                    <span className="hidden sm:inline">{clayMode ? t('modelClayMode') : 'PBR'}</span>
                </button>

                <button
                    onClick={() => setShowGrid((v) => !v)}
                    className={`px-2.5 py-1.5 rounded-full text-xs transition-colors flex items-center gap-1.5 ${
                        showGrid
                            ? 'bg-sky-500/25 text-sky-300'
                            : 'text-gray-300 hover:text-white hover:bg-white/10'
                    }`}
                    title={t('modelGrid')}
                >
                    <Grid3x3 size={14} />
                    <span className="hidden sm:inline">{t('modelGrid')}</span>
                </button>

                <button
                    onClick={cycleBackground}
                    className="px-2.5 py-1.5 rounded-full text-xs text-gray-300 hover:text-white hover:bg-white/10 transition-colors flex items-center gap-1.5"
                    title={t('modelBackground')}
                >
                    <Sun size={14} />
                    <span
                        className="w-2.5 h-2.5 rounded-full border border-white/40 inline-block"
                        style={{ backgroundColor: BG_PRESETS[bgIndex].hex }}
                    />
                </button>

                {/* Animation Controls (only when embedded animations exist) */}
                {animations.length > 0 && (
                    <>
                        <div className="w-px h-4 bg-white/15 mx-0.5" />
                        <button
                            onClick={() => setIsAnimPlaying((v) => !v)}
                            className={`p-1.5 rounded-full transition-colors ${
                                isAnimPlaying
                                    ? 'bg-sky-500/25 text-sky-300'
                                    : 'text-gray-300 hover:text-white hover:bg-white/10'
                            }`}
                            title={isAnimPlaying ? t('modelPauseAnim') : t('modelPlayAnim')}
                        >
                            {isAnimPlaying ? <Pause size={14} /> : <Play size={14} />}
                        </button>
                        {animations.length > 1 && (
                            <select
                                value={activeAnimIndex}
                                onChange={(e) => setActiveAnimIndex(Number(e.target.value))}
                                className="bg-neutral-800 text-gray-200 text-xs rounded-full px-2.5 py-1 border border-white/10 outline-none max-w-[140px] cursor-pointer"
                            >
                                {animations.map((name, idx) => (
                                    <option key={`${name}-${idx}`} value={idx}>
                                        {name}
                                    </option>
                                ))}
                            </select>
                        )}
                    </>
                )}
            </div>
        </div>
    );
};

export default ModelViewer;
