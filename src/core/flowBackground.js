export function median(values) {
    values.sort((a, b) => a - b);
    const i = Math.floor(values.length / 2);
    return values.length % 2 ? values[i] : (values[i - 1] + values[i]) / 2;
}

// Walk the steep part of each arc in the outward diagonal direction. The
// template uses one value per pixel, the input uses four bytes per pixel.
export function* flowContour(image, position, alphaMap, inset = 2, axial = false) {
    const { x, y, width: size } = position;
    const center = (size - 1) / 2;
    const width = image.width;
    for (let row = inset; row < size - inset; row++) {
        for (let col = inset; col < size - inset; col++) {
            const dx = col < center ? -1 : 1;
            const dy = row < center ? -1 : 1;
            const index = row * size + col;
            const vertical = Math.abs(col - center) > Math.abs(row - center);
            const stride = axial ? (vertical ? dy * size : dx) : dy * size + dx;
            const normal = 4 * (vertical ? dy * width : dx);
            if (alphaMap[index] - alphaMap[index + stride] < 0.2) continue;
            yield {
                index, stride,
                pixel: ((y + row) * width + x + col) * 4,
                delta: axial ? normal : (dy * width + dx) * 4,
                quadrant: (dy > 0 ? 2 : 0) + (dx > 0 ? 1 : 0),
                normal,
                beyondEdge: row === 1 || col === 1 || row === size - 2 || col === size - 2
            };
        }
    }
}

// A white overlay multiplies each channel's distance to white by (1 - alpha).
// The largest distance keeps useful contrast on tinted, almost-white paper.
function distanceToWhite(data, i) {
    return 255 - Math.min(data[i], data[i + 1], data[i + 2]);
}

// Compare pixels across the same edge. Bound the influence of unrelated scene
// edges and allow for rounding in both 8-bit samples. Saturated pairs abstain.
function agreement(observed, outside, opacity) {
    if (outside < 6) return 0;
    const expected = outside * opacity;
    return Math.max(0, 1 - Math.abs(observed - expected) / Math.max(2, expected));
}

// Subtract the slope of the surrounding scene from the central difference.
// Apply this same four-sample filter to the opacity profile and to the input.
function localStep(data, i, delta) {
    const middle = distanceToWhite(data, i + delta) - distanceToWhite(data, i);
    const span = distanceToWhite(data, i + 2 * delta) - distanceToWhite(data, i - delta);
    return 1.5 * middle - 0.5 * span;
}

const MIN_LOCAL_ADVANTAGE = 0.1;

// A decorative outline can have the correct outer contour and even a few
// pixels of solid fill. A second, reversed edge at the same depth on several
// arcs is inconsistent with a filled mark, even against a very light backdrop.
export function hasFlowInnerRim(image, position, alphaMap) {
    const { data } = image;
    const bands = Array.from({ length: Math.round(position.width / 8) }, () =>
        Array.from({ length: 4 }, () => ({ count: 0, reversed: 0 })));
    for (const point of flowContour(image, position, alphaMap)) {
        const { index, stride, pixel, delta, quadrant } = point;
        for (let k = 0; k < bands.length; k++) {
            if (alphaMap[index - k * stride] < 0.47 ||
                alphaMap[index - (k + 2) * stride] < 0.47) continue;
            const arc = bands[k][quadrant];
            const near = distanceToWhite(data, pixel - k * delta);
            const far = distanceToWhite(data, pixel - (k + 2) * delta);
            arc.count++;
            // Mixed, opposing edges (for example text crossing the
            // watermark) do not form a coherent second contour.
            if (far >= 6 && near < 0.8 * far) arc.reversed++;
            if (near >= 6 && far < 0.8 * near) arc.reversed--;
        }
    }
    return bands.some(band => band.filter(arc => arc.count >= 8 && arc.reversed > arc.count / 3).length >= 3);
}

// This is a source-only check. The background immediately outside each arc
// can be very different from the reference square above the entire mark.
export function measureFlowBackground(image, position, alphaMap, gain, axial = false) {
    const { data, width } = image;
    const size = position.width;
    const peak = 0.5 * gain;
    if (position.x < 2 * size || position.y < 2 * size) return null;
    const arcs = Array.from({ length: 4 }, () => ({
        count: 0, edge: 0, direct: 0, inward: 0, outward: 0, opacities: [], directOpacities: []
    }));
    const neighbors = [1, -1, width, -width, width + 1, width - 1, 1 - width, -1 - width];
    // The local color test must also be selective against the same distant
    // patches used by the pipeline's repeated-template check.
    for (const offset of [size, 2 * size]) {
        neighbors.push(-offset, -offset * width, -offset * (width + 1));
    }
    const shifted = new Float64Array(neighbors.length);
    const spans = axial ? [] : null;
    let bright = 0;
    for (const point of flowContour(image, position, alphaMap, 2, axial)) {
        const { index, stride, pixel, delta, quadrant, normal } = point;
        // Require a transition flanked by full coverage and bare background.
        if (alphaMap[index - stride] < 0.45 || alphaMap[index + 2 * stride] > 0.05) continue;
        const a = alphaMap[index] * gain;
        const b = alphaMap[index + stride] * gain;
        const contrast = 1.5 * (a - b) - 0.5 * peak;
        const step = i => agreement(localStep(data, i, delta), distanceToWhite(data, i + delta), contrast / (1 - b));
        const arc = arcs[quadrant];
        const outside = distanceToWhite(data, pixel + delta);
        const inside = distanceToWhite(data, pixel);
        // White on white carries no opacity information. Exclude only
        // fully saturated pairs. A dark pixel beside white still counts.
        if (outside < 6 && inside < 6) continue;
        const observed = localStep(data, pixel, delta);
        // The one-pixel axial probe can underestimate a stronger mark.
        // Verify its opacity again across the entire transition on
        // material with enough contrast to see the white overlay.
        if (axial) {
            const bare = distanceToWhite(data, pixel + 2 * delta);
            if (bare > 32) spans.push(1 - distanceToWhite(data, pixel - delta) / bare);
        }
        arc.count++;
        arc.edge += agreement(observed, outside, contrast / (1 - b));
        arc.inward += step(pixel - normal);
        arc.outward += step(pixel + normal);
        for (let k = 0; k < neighbors.length; k++) {
            shifted[k] += step(pixel + neighbors[k] * 4);
        }
        // Check the signed unfiltered contrast too. An arbitrary ridge
        // can match the slope-adjusted step without a white overlay.
        const difference = outside - inside;
        arc.direct += agreement(difference, outside, (a - b) / (1 - b));
        if (outside >= 6) {
            // Solve observed / outside = scale * contrast / (1 - scale * b)
            // for the direct and the slope-adjusted measurements together.
            arc.opacities.push(observed > 0 ? peak * observed / (outside * contrast + b * observed) : 0);
            arc.directOpacities.push(difference > 0 ? peak * difference / (outside * (a - b) + b * difference) : 0);
            if (outside <= 32) bright++;
        }
    }

    // Each arc must independently beat the adjacent radii. Then compare the
    // complete shape with translations, including diagonal shifts.
    if (arcs.some(arc => arc.count < 8 || arc.edge < arc.count / 4 || arc.direct < arc.count / 4 ||
        arc.edge - Math.max(arc.inward, arc.outward) < MIN_LOCAL_ADVANTAGE * arc.count)) return null;
    const count = arcs.reduce((n, arc) => n + arc.count, 0);
    if (axial && (spans.length < count / 2 || Math.abs(median(spans) - peak) > 0.05)) return null;
    const edge = arcs.reduce((sum, arc) => sum + arc.edge, 0) / count;
    const direct = arcs.reduce((sum, arc) => sum + arc.direct, 0) / count;
    const advantage = edge - Math.max(...shifted) / count;
    if (edge < 0.4 || direct < 0.5 || advantage < MIN_LOCAL_ADVANTAGE) return null;
    // A line through an outer sample can bias the local slope. Prefer the
    // direct estimate for an arc only when most pairs support it more strongly.
    for (const arc of arcs) {
        const samples = arc.direct > Math.max(arc.edge, arc.count / 2) ? arc.directOpacities : arc.opacities;
        if (samples.length < arc.count / 2 || Math.abs(median(samples) - peak) > peak / 3) return null;
    }
    const opacity = median(arcs.flatMap(arc => arc.opacities));
    if (Math.abs(opacity - peak) > 0.05) return null;
    return { edge, direct, advantage, opacity, nearWhite: bright > count / 2 };
}

// Only restore a large area of near-black pixels when it continues an existing
// shadow outside the watermark. A newly created dark island has no such path.
export function hasSupportedFlowShadows(image, position, alphaMap, gain, checkShadows) {
    const { data, width } = image;
    const { x, y, width: size } = position;
    const side = size + 2;
    const dark = checkShadows ? new Uint8Array(side * side) : null;
    const queue = [];
    let newBlack = 0;
    for (let row = 0; row < size; row++) {
        for (let col = 0; col < size; col++) {
            const index = row * size + col;
            const pixel = ((y + row) * width + x + col) * 4;
            const alpha = alphaMap[index] * gain;
            const floor = 255 * alpha;
            // A white overlay cannot produce a value below its own contribution.
            // The resampling footprint at a clipped tip includes pixels beyond
            // the template. Only tolerate that discrepancy in a verified shadow.
            const underflow = floor - Math.min(data[pixel], data[pixel + 1], data[pixel + 2]);
            if (underflow > 10) {
                const dx = col === 0 ? -1 : col === size - 1 ? 1 : 0;
                const dy = row === 0 ? -1 : row === size - 1 ? 1 : 0;
                if (!dark || (!dx && !dy) || underflow > 16) return false;
                const outside = pixel + 4 * (dy * width + dx);
                if (Math.max(data[outside], data[outside + 1], data[outside + 2]) > 20) return false;
            }
            if (!dark) continue;
            const max = Math.max(data[pixel], data[pixel + 1], data[pixel + 2]);
            const restored = (max - floor) / (1 - alpha);
            if (restored > 12) continue;
            const cell = (row + 1) * side + col + 1;
            if (alpha < 0.005) {
                queue.push(cell);
            } else if (restored < 5.5 && max > 5) {
                dark[cell] = 2;
                newBlack++;
            } else {
                dark[cell] = 1;
            }
        }
    }
    if (!dark) return true;
    const offsets = [-side - 1, -side, -side + 1, -1, 1, side - 1, side, side + 1];
    let connected = 0;
    for (let i = 0; i < queue.length; i++) {
        for (const offset of offsets) {
            const cell = queue[i] + offset;
            if (!dark[cell]) continue;
            if (dark[cell] === 2) connected++;
            dark[cell] = 0;
            queue.push(cell);
        }
    }
    return newBlack > 0 && connected >= 0.95 * newBlack;
}

// A dark line through an unmarked corner can dominate whole-box correlation
// on pale paper. Compare the filled center with bare paper on each diagonal.
// These squares are fixed fractions of the box, independent of the alpha map.
export function measurePaleFlowBody({ data, width }, position, peak, axial = false) {
    const size = position.width;
    const side = Math.floor(size / 8);
    const center = Math.floor(size / 2);
    const flat = (values, tone) => values.filter(v => Math.abs(v - tone) <= 1).length >= 0.9 * values.length;
    let consistent = 0;
    let brighter = 0;
    let underfilled = 0;
    let inverted = 0;
    for (const dy of [-1, 1]) {
        for (const dx of [-1, 1]) {
            const startX = position.x + center + Math.min(dx, 0);
            const startY = position.y + center + Math.min(dy, 0);
            const step = 4 * (dy * width + dx) * 2 * side;
            const inner = [];
            const outer = [];
            for (let y = 0; y < side; y++) {
                for (let x = 0; x < side; x++) {
                    const i = 4 * ((startY + y * dy) * width + startX + x * dx);
                    inner.push(distanceToWhite(data, i));
                    outer.push(distanceToWhite(data, i + step));
                }
            }
            const paper = median(outer);
            if (paper < 6 || (!axial && paper > 32)) continue;
            const body = median(inner);
            const lift = paper - body;
            // A narrow edge can also be the boundary of an outline. On
            // darker material require the central fill not to contradict
            // the expected lift in three of the four reference squares.
            if (paper > 32) {
                if (lift < peak * paper / 3) underfilled++;
                continue;
            }
            if (lift >= 2) brighter++;
            // Only use uniform paper as a reference. At distance >= 6 from
            // white, 30% opacity should lift even the lightest core by two
            // levels after rounding. Correcting a one-level lift can invert it.
            if (flat(inner, body) && flat(outer, paper)) {
                if (Math.abs(lift) <= 1) underfilled++;
                if (Math.abs(lift + peak * (255 - paper)) <= 2) inverted++;
            }
            // Allow for rounding of both 8-bit samples and one uneven corner.
            if (Math.abs(lift - peak * paper) <= 2) consistent++;
        }
    }
    if (underfilled >= 3 || inverted >= 3) return 'contradicted';
    return brighter === 4 && consistent >= 3 ? 'filled' : null;
}
