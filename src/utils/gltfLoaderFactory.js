import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

let sharedDracoLoader = null;

/**
 * Resolve offline Draco decoder path relative to current document base.
 */
function getDracoDecoderPath() {
    try {
        return new URL('./draco/', window.location.href).href;
    } catch {
        return './draco/';
    }
}

/**
 * Create a GLTFLoader pre-configured with offline Draco and Meshopt decoders.
 */
export function createGLTFLoader() {
    if (!sharedDracoLoader) {
        sharedDracoLoader = new DRACOLoader();
        sharedDracoLoader.setDecoderPath(getDracoDecoderPath());
    }
    const loader = new GLTFLoader();
    loader.setDRACOLoader(sharedDracoLoader);
    loader.setMeshoptDecoder(MeshoptDecoder);
    return loader;
}

/**
 * Dispose a Three.js material and all textures referenced by it.
 */
export function disposeMaterial(material) {
    if (!material) return;
    if (Array.isArray(material)) {
        material.forEach(disposeMaterial);
        return;
    }
    for (const value of Object.values(material)) {
        if (value && value.isTexture) {
            value.dispose();
        }
    }
    material.dispose();
}

/**
 * Recursively dispose geometries, materials, and textures in a scene subtree.
 */
export function disposeObject3D(root) {
    if (!root) return;
    root.traverse((obj) => {
        if (obj.geometry) {
            obj.geometry.dispose();
        }
        if (obj.material) {
            disposeMaterial(obj.material);
        }
    });
}

/**
 * Compute model statistics (triangles, vertices, meshes, materials).
 */
export function collectModelStats(root) {
    let triangles = 0;
    let vertices = 0;
    let meshes = 0;
    const materials = new Set();

    root.traverse((obj) => {
        if (obj.isMesh && obj.geometry) {
            meshes += 1;
            const geom = obj.geometry;
            const pos = geom.attributes?.position;
            if (pos) {
                vertices += pos.count;
            }
            if (geom.index) {
                triangles += Math.floor(geom.index.count / 3);
            } else if (pos) {
                triangles += Math.floor(pos.count / 3);
            }
            if (Array.isArray(obj.material)) {
                obj.material.forEach((m) => m && materials.add(m));
            } else if (obj.material) {
                materials.add(obj.material);
            }
        }
    });

    return {
        triangles,
        vertices,
        meshes,
        materials: materials.size,
    };
}

/**
 * Format compact triangle count for display (e.g., 12.4k tris).
 */
export function formatTriangleCount(count) {
    if (!count || count <= 0) return '0 tris';
    if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M tris`;
    if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k tris`;
    return `${count} tris`;
}

/**
 * Normalize a loaded GLTF scene into a pivot group centered horizontally with its
 * base resting on y = 0 and its largest dimension scaled to `targetExtent`.
 *
 * @param {THREE.Object3D} model
 * @param {number} targetExtent
 * @returns {{ pivot: THREE.Group, box: THREE.Box3, size: THREE.Vector3, center: THREE.Vector3, radius: number }}
 */
export function normalizeModel(model, targetExtent = 2.0) {
    const pivot = new THREE.Group();
    pivot.add(model);

    pivot.updateMatrixWorld(true);
    const rawBox = new THREE.Box3().setFromObject(model);

    if (rawBox.isEmpty()) {
        const fallbackBox = new THREE.Box3(
            new THREE.Vector3(-0.5, 0, -0.5),
            new THREE.Vector3(0.5, 1, 0.5)
        );
        return {
            pivot,
            box: fallbackBox,
            size: new THREE.Vector3(1, 1, 1),
            center: new THREE.Vector3(0, 0.5, 0),
            radius: 0.87,
        };
    }

    const rawSize = new THREE.Vector3();
    const rawCenter = new THREE.Vector3();
    rawBox.getSize(rawSize);
    rawBox.getCenter(rawCenter);

    const maxDim = Math.max(rawSize.x, rawSize.y, rawSize.z);
    const scale = maxDim > 1e-6 ? targetExtent / maxDim : 1;

    model.scale.multiplyScalar(scale);
    model.position.set(
        -rawCenter.x * scale,
        -rawBox.min.y * scale,
        -rawCenter.z * scale
    );

    pivot.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(pivot);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);

    const sphere = new THREE.Sphere();
    box.getBoundingSphere(sphere);

    return {
        pivot,
        box,
        size,
        center,
        radius: Math.max(sphere.radius, 0.1),
    };
}

/**
 * Compute default 3/4 front-facing camera pose for normalized GLB/GLTF models.
 * Most game/character GLB assets face -Z, so the camera is placed on the -Z side
 * (180° + 28° azimuth) looking back toward the model center.
 *
 * @param {THREE.Vector3} center
 * @param {number} radius
 * @param {number} fovDeg
 * @param {number} [marginMultiplier=1.22]
 * @returns {{ position: THREE.Vector3, distance: number }}
 */
export function computeHeroCameraPose(center, radius, fovDeg, marginMultiplier = 1.22) {
    const fovRad = THREE.MathUtils.degToRad(fovDeg);
    const distance = (radius / Math.sin(fovRad / 2)) * marginMultiplier;
    const azimuth = THREE.MathUtils.degToRad(208); // -Z front-facing 3/4 view
    const elevation = THREE.MathUtils.degToRad(16);

    const position = new THREE.Vector3(
        center.x + distance * Math.cos(elevation) * Math.sin(azimuth),
        center.y + distance * Math.sin(elevation),
        center.z + distance * Math.cos(elevation) * Math.cos(azimuth)
    );

    return { position, distance };
}
