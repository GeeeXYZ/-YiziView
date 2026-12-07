/**
 * Shared media type detection utilities.
 */

const VIDEO_EXT_REGEX = /\.(mp4|webm|mov|mkv)$/i;
const MODEL_EXT_REGEX = /\.(glb|gltf)$/i;

/**
 * Strip query string / hash before testing extension.
 * @param {string} filePathOrUrl
 * @returns {string}
 */
function stripQueryAndHash(filePathOrUrl) {
    if (!filePathOrUrl || typeof filePathOrUrl !== 'string') return '';
    return filePathOrUrl.split('?')[0].split('#')[0];
}

export function isVideoFile(filePathOrUrl) {
    return VIDEO_EXT_REGEX.test(stripQueryAndHash(filePathOrUrl));
}

export function isModelFile(filePathOrUrl) {
    return MODEL_EXT_REGEX.test(stripQueryAndHash(filePathOrUrl));
}

export function getModelExtension(filePathOrUrl) {
    const clean = stripQueryAndHash(filePathOrUrl);
    const match = clean.match(MODEL_EXT_REGEX);
    return match ? match[1].toUpperCase() : '3D';
}
