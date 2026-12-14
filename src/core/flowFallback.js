import { interpolateAlphaMap } from './adaptiveDetector.js';
import { median } from './flowBackground.js';
import { resolveFlowConfig } from './flowWatermark.js';
import { calculateWatermarkPosition } from './watermarkConfig.js';

function luminance(data, pixel) {
    return (data[pixel] + 2 * data[pixel + 1] + data[pixel + 2]) / 4;
}

// Use a fixed 48px reference regardless of the fitted map or warp. Store offsets relative
// to the top left so nearby source locations can reuse the same contour.
function referenceArcs(width, mask, size, border) {
    const arcs = [[], [], [], []];
    // The widest diagonal probe extends three pixels outward. A box can
    // touch the canvas. Omit only samples that would cross that edge.
    const top = border?.top ? 3 : 2;
    const left = border?.left ? 3 : 2;
    const bottom = size - (border?.bottom ? 3 : 2);
    const right = size - (border?.right ? 3 : 2);
    for (let row = top; row < bottom; row++) {
        for (let col = left; col < right; col++) {
            const dx = col < size / 2 ? -1 : 1;
            const dy = row < size / 2 ? -1 : 1;
            const k = row * size + col;
            if (mask[k] < 0.25 || mask[k + dy * size + dx] >= 0.25) continue;
            const quadrant = (dy > 0 ? 2 : 0) + (dx > 0 ? 1 : 0);
            arcs[quadrant].push({ offset: 4 * (row * width + col), stride: 4 * (dy * width + dx) });
        }
    }
    return arcs;
}

function contrast(bytes, pixel, stride, depth) {
    return luminance(bytes, pixel - depth * stride) - luminance(bytes, pixel + (depth + 1) * stride);
}

function summarize(pairs) {
    return {
        before: median(pairs.map(pair => pair.before)),
        after: median(pairs.map(pair => pair.after)),
        change: median(pairs.map(pair => pair.before - pair.after)),
        growth: median(pairs.map(pair => Math.abs(pair.after) - Math.abs(pair.before)))
    };
}

function measureBand(arcs, data, output, start, read) {
    const pairs = arcs.map(arc => arc.map(({ offset, stride }) => ({
        before: read(data, start + offset, stride),
        after: read(output, start + offset, stride)
    })));
    return { total: summarize(pairs.flat()), regions: pairs.map(summarize), pairs };
}

function addedContour({ total, regions }) {
    const { before, after, change } = total;
    const direction = Math.sign(change);
    // Require a newly visible edge of the opposite polarity and a source
    // contrast accounting for at most one fifth of the actual correction.
    if (Math.abs(change) < 3 || after * direction > -2 || Math.abs(before) > Math.abs(change) / 5) return false;
    const reversed = regions.filter(part => part.after * direction <= -1 &&
        part.change * direction > 0 && part.before * direction <= 0.3 * Math.abs(part.change));
    return reversed.length >= 3;
}

function overlaps(a, b) {
    return a.x + a.width > b.x && b.x + b.width > a.x && a.y + a.width > b.y && b.y + b.width > a.y;
}

function coversFlowMark({ width, data }, position, expected, alpha48) {
    if (!overlaps(position, expected)) return false;
    const mask = interpolateAlphaMap(alpha48, 48, expected.width);
    const start = 4 * (expected.y * width + expected.x);
    const values = referenceArcs(width, mask, expected.width).map(arc =>
        median(arc.map(({ offset, stride }) => contrast(data, start + offset, stride, 1))));
    return values.filter(v => v >= 2).length >= 3 || values.filter(v => v <= -2).length >= 3;
}

// Clipping can erase a patch of shadow without leaving much edge contrast.
// Count newly black pixels separately from those that were black all along.
function measureCorrection({ width, data }, output, position, mask) {
    const size = position.width;
    let net = 0;
    let peak = 0;
    let body = 0;
    let bright = 0;
    let paper = 0;
    let black = 0;
    let erased = 0;
    let erasedLight = 0;
    let exterior = 0;
    let darkExterior = 0;
    let changed = 0;
    for (let row = 0; row < size; row++) {
        for (let col = 0; col < size; col++) {
            const i = 4 * ((position.y + row) * width + position.x + col);
            const high = Math.max(data[i], data[i + 1], data[i + 2]);
            const zero = output[i] === 0 && output[i + 1] === 0 && output[i + 2] === 0;
            const coverage = mask[row * size + col];
            if (coverage < 0.01) {
                exterior++;
                if (high <= 32) darkExterior++;
            }
            if (coverage > 0.4) {
                body++;
                if (Math.min(data[i], data[i + 1], data[i + 2]) >= 223) paper++;
                if (high > 4) bright++;
                if (zero) black++;
            }
            if (high && zero) {
                erased++;
                erasedLight += high;
            }
            if (data[i] === output[i] && data[i + 1] === output[i + 1] && data[i + 2] === output[i + 2]) continue;
            changed++;
            net += luminance(data, i) - luminance(output, i);
            peak = Math.max(peak, Math.abs(data[i] - output[i]), Math.abs(data[i + 1] - output[i + 1]),
                Math.abs(data[i + 2] - output[i + 2]));
        }
    }
    const clipped = body > 0 && net > 0 && bright <= body * 0.05 && black >= body * 0.9 &&
        erased >= body * 0.2 && erased >= changed * 0.75;
    // Distinguish a newly black patch surrounded by lit material from a
    // shadow whose faint detail was mostly erased. Both still need a
    // contour check below, so real black beneath a white mark can survive.
    const area = Math.max(body, changed);
    const hollow = net > 0 && erased > 0 && erased * 8 >= area && darkExterior * 10 < exterior;
    const crushed = net > 0 && erased * 2 > area && 2 * erasedLight < peak * erased;
    return { direction: Math.sign(net), clipped: clipped || crushed, hollow, peak, pale: paper > body / 2 && net > 0 };
}

// Look for a reversal on three arcs, or two that actually gained contrast
// without a comparable number of edges getting weaker elsewhere.
function addsPartialContour({ regions }, direction) {
    const reversed = regions.filter(r => r.change * direction >= 1 && r.after * direction <= -1 &&
        r.before * direction <= 0.5 * r.change * direction);
    // A thin halo can alternate in sign. Require all four previously
    // flat arcs to gain a visible step in that case.
    const halo = regions.every(r => r.growth >= 1 && Math.abs(r.before) < 0.5);
    return halo || reversed.length >= 3 || (reversed.filter(r => r.growth >= 1).length >= 2 &&
        regions.filter(r => r.before * direction >= 1 && r.growth <= -1).length < 2);
}

// On saturated paper, include only pairs whose contrast actually changed.
// Require a new dark edge on previously flat material, either on two arcs
// or across a single larger patch of visible ink.
function addsPaleContour({ pairs }) {
    const active = pairs.map(arc => arc.filter(p => Math.abs(p.before - p.after) >= 0.5));
    const cut = samples => {
        if (samples.length < 8) return false;
        const { change, after, growth } = summarize(samples);
        return change >= 0.5 && after <= -0.5 && growth >= 0.5 &&
            median(samples.map(p => Math.abs(p.before))) <= Math.max(1, change / 4);
    };
    const all = active.flat();
    return active.filter(cut).length >= 2 || (all.length >= 16 && cut(all));
}

// On paper even one level of quantization can flip a step. Credit the
// original polarity over multiple arcs at either of two spans, with one
// vote per point so a single ink stroke cannot carry an entire arc.
function supportsPaleSource(arcs, data, start, quantized) {
    let inkSupport = quantized;
    for (const depth of [1, 2]) {
        let ink = 0;
        let inkStep = 0;
        let visible = 0;
        let positive = 0;
        for (const arc of arcs) {
            let count = 0;
            let sum = 0;
            for (const { offset, stride } of arc) {
                const inside = luminance(data, start + offset - depth * stride);
                const outside = luminance(data, start + offset + (depth + 1) * stride);
                if (inside === 255 || outside === 255) continue;
                if (inside <= 249 && outside <= 249) {
                    ink++;
                    inkStep += inside - outside;
                }
                count++;
                sum += Math.max(-1, Math.min(1, inside - outside));
            }
            if (count < 8) continue;
            visible++;
            if (sum >= count / 8) positive++;
        }
        if (positive > visible / 2) return true;
        // A one-level reversal across white paper can coexist with a real
        // mark over print. Require the darker pairs to support both spans.
        if (ink < 16 || inkStep < 2 * ink) inkSupport = false;
    }
    return inkSupport;
}

function sparseArcs(width, size, alpha48) {
    const mask = interpolateAlphaMap(alpha48, 48, size);
    return referenceArcs(width, mask, size).map(arc => {
        const length = Math.min(20, arc.length);
        return Array.from({ length }, (_, i) => arc[Math.floor((i + 0.5) * arc.length / length)]);
    });
}

// Compare equal-length intervals across and beside the boundary. Normalize
// each by its own local variation so a few text edges cannot dominate.
function supportsSource(data, start, arcs, direction, fixed) {
    let sum = 0;
    let weakest = Infinity;
    let positive = 0;
    let spanSum = 0;
    let spanWeakest = Infinity;
    for (const arc of arcs) {
        let score = 0;
        let wide = 0;
        for (const { offset, stride } of arc) {
            const i = start + offset;
            const inside = luminance(data, i - stride);
            const outside = luminance(data, i + 2 * stride);
            const left = luminance(data, i - 4 * stride) - inside;
            const right = outside - luminance(data, i + 5 * stride);
            const step = inside - outside;
            wide += (step - (left + right) / 2) / (1 + Math.abs(step) + Math.abs(left) + Math.abs(right));
            const center = luminance(data, i);
            const next = luminance(data, i + stride);
            const edge = center - next;
            score += (1.5 * edge - 0.5 * step) /
                (1 + Math.abs(edge) + Math.abs(inside - center) + Math.abs(next - outside));
        }
        score = (score + wide) * direction / (2 * arc.length);
        wide *= direction / arc.length;
        spanSum += wide;
        spanWeakest = Math.min(spanWeakest, wide);
        sum += score;
        weakest = Math.min(weakest, score);
        if (score > 0) positive++;
    }
    const mean = sum / 4;
    // A fixed anchor needs a consistent sign on three arcs. For a search
    // over many positions give the weakest arc equal weight to the mean.
    // Require twice the contrast when only the wide transition agrees.
    if (fixed) return positive >= 3 && mean >= 0.125;
    return (mean + weakest) / 2 >= 0.25 || (spanSum / 4 + spanWeakest) / 2 >= 0.5;
}

// A rough fallback can still improve a real, shifted mark. This source-only
// check may preserve that correction. It never selects or renders a new one.
const MIN_SOURCE_OVERLAP = 0.6;

// A mark found somewhere else does not vouch for this box. Require the
// supported source box to share most of its area with the applied one.
function overlapRatio(a, b) {
    const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const h = Math.min(a.y + a.width, b.y + b.width) - Math.max(a.y, b.y);
    if (w <= 0 || h <= 0) return 0;
    return w * h / (a.width ** 2 + b.width ** 2 - w * h);
}

function coversSourceMark({ width, height, data }, position, expected, alpha48, direction, aligned = 0) {
    const size = position.width;
    const fixed = [expected];
    for (const s of [36, 48, 96]) {
        for (const margin of [2 * s / 3, 2 * s]) {
            fixed.push({ x: width - s - margin, y: height - s - margin, width: s });
        }
    }
    for (const box of fixed) {
        if (!overlaps(position, box) || overlapRatio(position, box) < aligned) continue;
        const arcs = sparseArcs(width, box.width, alpha48);
        if (supportsSource(data, 4 * (box.y * width + box.x), arcs, direction, true)) return true;
    }
    // Bound the search for a shifted source. Smaller catalog boxes can
    // partially cover a mark up to a quarter larger.
    const radius = Math.min(12, Math.round(size / 10));
    for (const scale of size <= 64 ? [1, 0.9, 1.1, 1.25] : [1, 0.9, 1.1]) {
        const side = Math.round(size * scale);
        const shift = Math.round((size - side) / 2);
        const x = position.x + shift;
        const y = position.y + shift;
        const arcs = sparseArcs(width, side, alpha48);
        for (let row = Math.max(5, y - radius); row <= Math.min(height - side - 5, y + radius); row++) {
            for (let col = Math.max(5, x - radius); col <= Math.min(width - side - 5, x + radius); col++) {
                if (overlapRatio(position, { x: col, y: row, width: side }) >= aligned &&
                    supportsSource(data, 4 * (row * width + col), arcs, direction, false)) return true;
            }
        }
    }
    return false;
}

// 'removed' needs positive evidence of a disappearing source contour.
// 'added' is reserved for an observed artifact. A weak match alone is neutral.
export function measureFlowFallbackChange(original, result, alpha48, { removalOnly = false } = {}) {
    const position = result?.meta?.position;
    if (!result?.meta?.applied || !position?.width || position.width !== position.height ||
        alpha48?.length !== 48 * 48 || result.meta.source?.startsWith('standard+flow-scaled')) return null;
    const config = resolveFlowConfig(original.width, original.height);
    if (!config) return null;
    const { width, height, data } = original;
    const right = position.x + position.width;
    const bottom = position.y + position.height;
    if (position.x < 0 || position.y < 0 || right > width || bottom > height) return null;
    const mask = interpolateAlphaMap(alpha48, 48, position.width);
    const arcs = referenceArcs(width, mask, position.width, {
        top: position.y === 0, left: position.x === 0, bottom: bottom === height, right: right === width
    });
    if (arcs.some(arc => arc.length < 8)) return null;
    const output = result.imageData.data;
    const start = 4 * (position.y * width + position.x);
    const band = read => measureBand(arcs, data, output, start, read);
    const span = band((bytes, i, d) => contrast(bytes, i, d, 1));
    const { before, after, change } = span.total;
    const direction = Math.sign(change);
    const expected = calculateWatermarkPosition(width, height, config);
    // A weaker fit at the same location can erase its own broad contrast
    // while leaving an artificial sharp edge. Require independent signed
    // support on the input before it may stand in for a rejected winner.
    if (Math.abs(change) >= 3 && before * direction >= 2 && Math.abs(after) <= Math.abs(change) / 5 &&
        span.regions.every(part => part.before * direction >= 1 &&
            Math.abs(part.after) <= 0.3 * Math.abs(part.before)) &&
        coversSourceMark(original, position, expected, alpha48, direction)) return 'removed';
    if (removalOnly) return null;
    if (addedContour(span)) return 'added';
    const edge = band((b, i, d) => 1.5 * contrast(b, i, d, 0) - 0.5 * contrast(b, i, d, 1));
    if (Math.abs(change) >= 3 && edge.total.change * direction > 0 && addedContour(edge) &&
        !coversFlowMark(original, position, expected, alpha48)) return 'added';

    const correction = measureCorrection(original, output, position, mask);
    if (!correction.direction) return null;
    if (correction.clipped && span.regions.filter(r => r.before > 0).length < 3) return 'added';
    if (correction.hollow && edge.total.growth >= 1 && edge.total.after <= -2 &&
        edge.total.before <= edge.total.change / 4) return 'added';
    const reversed = m => addsPartialContour(m, correction.direction);
    // Check single-pixel, three-pixel and five-pixel spans, both raw and
    // with the adjacent slope subtracted. A mixed background can hide an
    // added edge in the overall median or reverse its apparent direction.
    const filters = [
        (b, i, d) => contrast(b, i, d, 0),
        (b, i, d) => contrast(b, i, d, 2),
        (b, i, d) => 2.5 * contrast(b, i, d, 1) - 1.5 * contrast(b, i, d, 2)
    ];
    const paleCut = correction.pale && (addsPaleContour(span) || (after <= -0.5 && addsPaleContour(edge)));
    const reversal = reversed(span) || reversed(edge) || filters.some(read => reversed(band(read)));
    if (!paleCut && !reversal) return null;
    // Faint evidence must never excuse a strong reversal. Check the peak
    // channel delta too, since a mostly white patch can hide a deep cut.
    if (correction.pale) {
        const quantized = correction.peak < 64 && Math.abs(change) <= 1 && after <= -1 &&
            span.regions.filter(r => Math.abs(r.after) <= 1).length >= 3;
        if ((!reversal || correction.peak <= 3 || quantized) && supportsPaleSource(arcs, data, start, quantized)) {
            return null;
        }
    }
    return coversSourceMark(original, position, expected, alpha48, correction.direction, MIN_SOURCE_OVERLAP) ? null : 'added';
}
