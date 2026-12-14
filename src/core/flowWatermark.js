import { resizeAlphaMapArea, warpAlphaMap } from './adaptiveDetector.js';
import { evaluateRestorationCandidate } from './candidateSelector.js';
import {
    flowContour, hasFlowInnerRim, hasSupportedFlowShadows, measureFlowBackground, measurePaleFlowBody
} from './flowBackground.js';
import { calculateNearBlackRatio } from './restorationMetrics.js';
import { calculateWatermarkPosition } from './watermarkConfig.js';

// #185 and #190 use 1/15 of the short side, with the two margins rounded
// independently of the logo size. Do not project this onto arbitrary exports.
export function resolveFlowConfig(width, height) {
    const short = Math.min(width, height);
    if ((short !== 756 && short !== 1530) || Math.max(width, height) * 9 !== short * 16) return null;
    const margin = Math.round(2 * short / 15);
    return { logoSize: Math.round(short / 15), marginRight: margin, marginBottom: margin };
}

const FLOW_ALPHA_GAIN = 0.6;
const PEAK_OPACITY = 0.5 * FLOW_ALPHA_GAIN;
const BODY_STEP = -Math.log1p(-PEAK_OPACITY);
const MAX_SCALE_DRIFT = 0.01;
const MAX_NEAR_BLACK_INCREASE = 0.02;

// White compositing multiplies distance to white by (1 - alpha). In log
// space the overlay therefore adds the same signed step on light and dark
// backgrounds. Bound the influence of unrelated high-contrast scene edges.
function measureContour(image, position, alphaMap) {
    const size = position.width;
    const { data, width } = image;
    const logDistance = i => Math.log(Math.max(8, 255 - (data[i] + 2 * data[i + 1] + data[i + 2]) / 4));
    const step = (i, delta) => Math.max(-0.65, Math.min(0.65, logDistance(i + delta) - logDistance(i)));
    const offsets = [1, -1, width, -width];
    const nearby = new Float64Array(offsets.length);
    const distant = new Float64Array(offsets.length);
    const radius = Math.round(size / 8);
    const depth = Math.round(size / 10);
    const quadrants = Array.from({ length: 4 }, () => ({ dot: 0, energy: 0, observed: 0 }));
    const interior = Array.from({ length: depth }, () => ({ sum: 0, count: 0 }));
    let bodyStep = 0;
    let bodyCount = 0;
    let inner = 0;
    let outer = 0;
    for (const point of flowContour(image, position, alphaMap, 1)) {
        const { index, stride, pixel, delta, normal, beyondEdge } = point;
        const a = alphaMap[index] * FLOW_ALPHA_GAIN;
        const b = alphaMap[index + stride] * FLOW_ALPHA_GAIN;
        const expected = Math.log((1 - b) / (1 - a));
        const quadrant = quadrants[point.quadrant];
        const observed = step(pixel, delta);
        quadrant.dot += expected * observed;
        quadrant.energy += expected ** 2;
        quadrant.observed += observed ** 2;
        // An outline can match all four arcs. Compare filled interior
        // samples to the exterior before inverting the entire star.
        if (alphaMap[index - depth * stride] >= 0.48 &&
            (beyondEdge || alphaMap[index + 2 * stride] < 0.02)) {
            bodyStep += step(pixel - depth * delta, (depth + 2) * delta);
            bodyCount++;
        }
        // A bright background behind an outline can also pass the
        // interior contrast check. Look for a reversed inner rim where
        // the filled template predicts constant alpha.
        for (let k = 1; k <= depth; k++) {
            if (alphaMap[index - (k - 1) * stride] < 0.47 ||
                alphaMap[index - (k + 1) * stride] < 0.47) continue;
            interior[k - 1].sum += step(pixel - (k + 1) * delta, 2 * delta);
            interior[k - 1].count++;
        }
        for (let k = 0; k < offsets.length; k++) {
            const shift = offsets[k] * 4;
            nearby[k] += expected * step(pixel + shift, delta);
            distant[k] += expected * step(pixel + shift * radius, delta);
        }
        inner += expected * step(pixel - normal, delta);
        outer += expected * step(pixel + normal, delta);
    }

    if (!bodyCount || bodyStep / bodyCount < BODY_STEP / 2) return null;
    if (interior.some(band => band.sum < -band.count * BODY_STEP / 3)) return null;
    const target = quadrants.reduce((sum, q) => sum + q.dot, 0);
    const energy = quadrants.reduce((sum, q) => sum + q.energy, 0);
    const strength = target / energy;
    // Every arc must support at least half the measured strength and have
    // positive signed correlation. A scene edge can mimic amplitude alone.
    if (!quadrants.every(q => q.dot > 0.5 * strength * q.energy &&
        q.dot > 0.3 * Math.sqrt(q.energy * q.observed))) return null;
    if (Math.abs(strength - 1) > 0.25 || Math.max(...distant) > target / 2 ||
        Math.max(...nearby) > target + 0.05 * energy || Math.max(inner, outer) >= target) return null;

    // Parabolic interpolation of the three radial responses. The main
    // arcs are roughly a third of the logo width from its center.
    const offset = (outer - inner) / (2 * (2 * target - inner - outer));
    const drift = 3 * offset / size;
    if (Math.abs(drift) > MAX_SCALE_DRIFT) return null;
    return { strength, scale: 1 + Math.round(drift / MAX_SCALE_DRIFT) * MAX_SCALE_DRIFT };
}

// Check both neighboring radii before trusting a faint or resampled contour.
// A strong fit to a smaller, centered mark is not evidence for this box.
function hasBetterCenteredSize(image, position, template, offset, edge, axial = false) {
    for (const radius of [-1, 1]) {
        const size = position.width + 2 * radius;
        const box = { x: position.x - radius, y: position.y - radius, width: size, height: size };
        const mask = resizeAlphaMapArea(template, 96, size, offset);
        const rival = measureFlowBackground(image, box, mask, FLOW_ALPHA_GAIN, axial);
        if (rival && rival.edge >= edge) return true;
    }
    return false;
}

// Upscaling 96 to 102 can change the sampling footprint at the tips.
// The compact kernel has the same per-axis variance as bilinear sampling.
// A contracted logo has transparent space outside its tips. The general
// warp clamps to the edge, so weight those samples by the fraction inside.
function flowEdgeProfiles(projected, size) {
    const softened = projected.map((value, i) => {
        const col = i % size;
        const horizontal = (col ? projected[i - 1] : 0) + (col < size - 1 ? projected[i + 1] : 0);
        return (8 * value + horizontal + (projected[i - size] ?? 0) + (projected[i + size] ?? 0)) / 12;
    });
    const warp = { dx: 0, dy: 0, scale: 1 - MAX_SCALE_DRIFT };
    const smaller = warpAlphaMap(projected, size, warp);
    const coverage = 1 - (size - 1) / 2 * (1 / warp.scale - 1);
    for (let i = 0; i < size; i++) {
        smaller[i] *= coverage;
        smaller[size * (size - 1) + i] *= coverage;
        smaller[size * i] *= coverage;
        smaller[size * i + size - 1] *= coverage;
    }
    return [
        { mask: softened, warp: null, profile: 'soft' },
        { mask: smaller, warp, profile: 'contracted' }
    ];
}

export function findFlowWatermarkTrial({ originalImageData: image, alpha96, allowAdaptiveSearch }) {
    if (!image?.data || allowAdaptiveSearch === false) return null;
    const config = resolveFlowConfig(image.width, image.height);
    if (!config || alpha96?.length !== 96 * 96 || image.data.length !== image.width * image.height * 4) return null;
    const position = calculateWatermarkPosition(image.width, image.height, config);
    // Remove capture noise before resampling so the corners of the bounding
    // box remain untouched. Preserve the partial coverage of antialiased edges.
    const template = alpha96.map(value => Math.round(value * 255) <= 6 ? 0 : Math.min(0.5, value));
    const projected = resizeAlphaMapArea(template, 96, config.logoSize);
    const evaluate = (alphaMap, evidence) => evaluateRestorationCandidate({
        originalImageData: image, position, config, alphaMap,
        baselineNearBlackRatio: calculateNearBlackRatio(image, position),
        alphaGain: FLOW_ALPHA_GAIN,
        source: 'standard+flow-scaled',
        provenance: { sourceWitnessRescue: true, sourceWitnessReason: 'flow-scaled', flowEvidence: evidence },
        includeImageData: false
    });
    const evidence = measureContour(image, position, projected);
    if (evidence) {
        const templateWarp = evidence.scale === 1 ? null : { dx: 0, dy: 0, scale: evidence.scale };
        const alphaMap = templateWarp ? warpAlphaMap(projected, config.logoSize, templateWarp) : projected;
        const trial = evaluate(alphaMap, evidence);
        if (trial?.accepted && !trial.hardReject && trial.nearBlackIncrease <= MAX_NEAR_BLACK_INCREASE &&
            trial.originalSpatialScore > 0 && !hasFlowInnerRim(image, position, alphaMap)) {
            if (measurePaleFlowBody(image, position, PEAK_OPACITY) === 'contradicted') return null;
            return { ...trial, templateWarp };
        }
    }

    // A nearby patch above the mark can cross a scene boundary. Before falling
    // back to unrelated sizes, check the signed change across all four arcs.
    let alphaMap = projected;
    let local = measureFlowBackground(image, position, projected, FLOW_ALPHA_GAIN);
    let templateWarp = null;
    if (config.logoSize > 96) {
        const shifted = resizeAlphaMapArea(template, 96, config.logoSize, 0.5);
        const alternate = measureFlowBackground(image, position, shifted, FLOW_ALPHA_GAIN);
        if (alternate && (!local || alternate.edge > local.edge)) {
            alphaMap = shifted;
            local = alternate;
            templateWarp = { dx: -0.5, dy: -0.5, scale: 1 };
        }
    }

    function validateLocal(alphaMap, local, templateWarp, profile) {
        if (!local || hasFlowInnerRim(image, position, alphaMap)) return null;

        // Retain the generic texture assessment for diagnostics. Only the local
        // source witness can supersede its above-patch or near-black warnings.
        const trial = evaluate(alphaMap, profile ? { local, profile } : { local });
        if (!(trial?.originalSpatialScore > 0) ||
            (!trial.accepted && trial.evaluation.blockedGate !== 'baseValidationAccepted')) return null;
        let paleSupport = false;
        if ((profile || local.nearWhite) &&
            hasBetterCenteredSize(image, position, template, -(templateWarp?.dx ?? 0), local.edge, profile === 'axial')) return null;
        if (local.nearWhite) {
            const body = measurePaleFlowBody(image, position, PEAK_OPACITY);
            if (body === 'contradicted') return null;
            const residual = trial.processedSpatialScore;
            const faintOnWhite = Math.abs(residual) < trial.originalSpatialScore / 2 &&
                trial.processedGradientScore < 0.1;
            const confirmedFill = body === 'filled' && residual >= 0 && residual < trial.originalSpatialScore &&
                Math.abs(trial.processedGradientScore) < 0.1;
            paleSupport = faintOnWhite || confirmedFill;
        }
        if (!paleSupport && (trial.improvement < 0.08 || trial.gradientIncrease > 0.04)) return null;
        if (!hasSupportedFlowShadows(image, position, alphaMap, FLOW_ALPHA_GAIN,
            trial.nearBlackIncrease > MAX_NEAR_BLACK_INCREASE)) return null;
        return { ...trial, templateWarp };
    }

    const primary = validateLocal(alphaMap, local, templateWarp);
    // At a material boundary a diagonal sample may cross two edges.
    // Recheck the nominal box along the nearest axis to the arc normal.
    // Use one direction rule for the whole shape, including all decoys.
    if (!local) {
        const axial = measureFlowBackground(image, position, projected, FLOW_ALPHA_GAIN, true);
        if (axial && !axial.nearWhite && measurePaleFlowBody(image, position, PEAK_OPACITY, true) !== 'contradicted') {
            const trial = validateLocal(projected, axial, null, 'axial');
            if (trial?.accepted && !trial.hardReject) return trial;
        }
    }
    if (primary || config.logoSize <= 96 || hasFlowInnerRim(image, position, projected)) return primary;

    // Only a displaced sampling boundary may change the scale. A softer
    // edge can repair shadow underflow on a confirmed nominal contour,
    // but it can also mimic weaker opacity on nearly white paper.
    const profiles = flowEdgeProfiles(projected, config.logoSize);
    for (const item of profiles) {
        item.match = measureFlowBackground(image, position, item.mask, FLOW_ALPHA_GAIN);
    }
    const best = profiles.sort((a, b) => (b.match?.edge ?? 0) - (a.match?.edge ?? 0))[0];
    if (!best.match || (best.profile === 'soft' &&
        (!local || templateWarp || local.nearWhite || best.match.nearWhite))) return null;
    if (!(evaluate(projected, { local })?.originalSpatialScore > 0)) return null;
    return validateLocal(best.mask, best.match, best.warp, best.profile);
}
