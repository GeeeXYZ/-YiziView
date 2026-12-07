export function createCurveLUT(points) {
    if (!points || points.length < 2) {
        const lut = new Uint8Array(256);
        for (let i = 0; i < 256; i++) lut[i] = i;
        return lut;
    }

    // Sort by x and deduplicate identical x coordinates to prevent division by zero
    const sortedRaw = [...points].sort((a, b) => a.x - b.x);
    const sorted = [];
    for (const pt of sortedRaw) {
        const clampedX = Math.max(0, Math.min(255, Math.round(pt.x)));
        const clampedY = Math.max(0, Math.min(255, Math.round(pt.y)));
        if (sorted.length > 0 && sorted[sorted.length - 1].x === clampedX) {
            sorted[sorted.length - 1] = { x: clampedX, y: clampedY };
        } else {
            sorted.push({ x: clampedX, y: clampedY });
        }
    }

    if (sorted.length < 2) {
        const lut = new Uint8Array(256);
        const yVal = sorted.length === 1 ? sorted[0].y : 0;
        lut.fill(yVal);
        return lut;
    }

    const xs = sorted.map((p) => p.x);
    const ys = sorted.map((p) => p.y);
    const n = sorted.length;

    // Monotone cubic interpolation (Fritsch-Carlson algorithm)
    const secants = new Float32Array(n - 1);
    for (let i = 0; i < n - 1; i++) {
        const dx = xs[i + 1] - xs[i];
        secants[i] = dx > 0 ? (ys[i + 1] - ys[i]) / dx : 0;
    }

    const m = new Float32Array(n);
    m[0] = secants[0];
    for (let i = 1; i < n - 1; i++) {
        const sPrev = secants[i - 1];
        const sNext = secants[i];
        // If either segment is flat or signs differ, tangent must be 0 to preserve monotonicity
        if (sPrev * sNext <= 0) {
            m[i] = 0;
        } else {
            const w1 = 2 * (xs[i + 1] - xs[i]) + (xs[i] - xs[i - 1]);
            const w2 = (xs[i + 1] - xs[i]) + 2 * (xs[i] - xs[i - 1]);
            m[i] = (w1 + w2) / (w1 / sPrev + w2 / sNext);
        }
    }
    m[n - 1] = secants[n - 2];

    const lut = new Uint8Array(256);
    let pointIdx = 0;

    for (let x = 0; x < 256; x++) {
        if (x <= xs[0]) {
            lut[x] = ys[0];
            continue;
        }
        if (x >= xs[n - 1]) {
            lut[x] = ys[n - 1];
            continue;
        }

        while (pointIdx < n - 1 && x > xs[pointIdx + 1]) {
            pointIdx++;
        }

        const xl = xs[pointIdx];
        const xr = xs[pointIdx + 1];
        const yl = ys[pointIdx];
        const yr = ys[pointIdx + 1];

        const h = xr - xl;
        if (h <= 0) {
            lut[x] = yl;
            continue;
        }

        const t = (x - xl) / h;
        const t2 = t * t;
        const t3 = t2 * t;

        const h00 = 2 * t3 - 3 * t2 + 1;
        const h10 = t3 - 2 * t2 + t;
        const h01 = -2 * t3 + 3 * t2;
        const h11 = t3 - t2;

        const y = h00 * yl + h10 * h * m[pointIdx] + h01 * yr + h11 * h * m[pointIdx + 1];
        lut[x] = Math.max(0, Math.min(255, Math.round(y)));
    }

    return lut;
}
