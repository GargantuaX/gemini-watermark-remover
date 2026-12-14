import test from 'node:test';
import assert from 'node:assert/strict';
import { interpolateAlphaMap, warpAlphaMap } from '../../src/core/adaptiveDetector.js';
import { getEmbeddedAlphaMap } from '../../src/core/embeddedAlphaMaps.js';
import { findFlowWatermarkTrial } from '../../src/core/flowWatermark.js';
import { collectInitialWatermarkCandidates } from '../../src/core/pipelineInitialSelection.js';
import { removeWatermarkFromImageDataSync } from '../../src/sdk/image-data.js';
import { applySyntheticWatermark, cloneTestImageData } from './syntheticWatermarkTestUtils.js';

const alpha96 = getEmbeddedAlphaMap(96);
const landscape = { width: 1344, height: 756, x: 1193, y: 605, size: 50 };
const portrait = { width: 1530, height: 2720, x: 1224, y: 2414, size: 102 };

function createFlatScene({ width, height }, value = 126) {
    const data = new Uint8ClampedArray(width * height * 4).fill(value);
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    return { width, height, data };
}

function createScene({ width, height, x, y, size }) {
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    for (let row = y - size * 2; row < height; row++) {
        for (let col = x - size * 2; col < width; col++) {
            const offset = (row * width + col) * 4;
            // A dark vertical edge and horizontal bands cross the mark.
            const value = (col - x > size * 0.65 ? 38 : 132) + (row % 13) + (row > y + size / 3 ? 0 : 30);
            data[offset] = value;
            data[offset + 1] = value + 8;
            data[offset + 2] = value + 16;
        }
    }
    return { width, height, data };
}

// Render with bilinear sampling and quantized coverage, independently of
// the detector's area resampling and the candidate's reported position.
function renderMark(size, opacity = 0.3) {
    return interpolateAlphaMap(alpha96, 96, size).map(value =>
        value < 0.025 ? 0 : Math.round(Math.min(1, value * 2) * opacity * 255) / 255
    );
}

// Independent pixel coverage including the transparent area beyond the four tips.
function renderCoveredMark(size, scale) {
    const sample = (x, y) => {
        if (x < 0 || x >= 96 || y < 0 || y >= 96) return 0;
        const value = alpha96[96 * y + x];
        return value < 0.025 ? 0 : Math.min(1, value * 2);
    };
    const axis = (index, sub) => (index + (sub + 0.5) / 4 - size / 2) * 96 / (size * scale) + 47.5;
    return Float32Array.from({ length: size * size }, (_, i) => {
        let sum = 0;
        for (let j = 0; j < 4; j++) {
            for (let k = 0; k < 4; k++) {
                const u = axis(i % size, k);
                const v = axis(Math.floor(i / size), j);
                const x = Math.floor(u), y = Math.floor(v);
                const dx = u - x, dy = v - y;
                sum += (1 - dy) * ((1 - dx) * sample(x, y) + dx * sample(x + 1, y)) +
                    dy * ((1 - dx) * sample(x, y + 1) + dx * sample(x + 1, y + 1));
            }
        }
        return Math.round(sum * 0.3 * 255 / 16) / 255;
    });
}

function assertRestored(clean, input, position, maxResidual) {
    const { width } = clean;
    const { x, y, width: size } = position;
    const original = Buffer.from(input.data);
    const { imageData, meta } = removeWatermarkFromImageDataSync(input);
    assert.ok(original.equals(Buffer.from(input.data.buffer)), 'input must be preserved');
    assert.equal(meta.applied, true);
    assert.deepEqual(meta.position, position);
    assert.equal(meta.alphaGain, 0.6);
    assert.equal(meta.source, 'standard+flow-scaled');
    let before = 0;
    let after = 0;
    let outside = 0;
    for (let i = 0; i < clean.data.length; i++) {
        if (input.data[i] === clean.data[i] && imageData.data[i] === clean.data[i]) continue;
        const pixel = i >>> 2;
        const col = pixel % width;
        const row = Math.floor(pixel / width);
        if (col < x || col >= x + size || row < y || row >= y + size || i % 4 === 3) outside++;
        before += Math.abs(input.data[i] - clean.data[i]);
        after += Math.abs(imageData.data[i] - clean.data[i]);
    }
    assert.equal(outside, 0);
    assert.ok(before > 0 && after / before < maxResidual, `residual error ${after} / ${before}`);
}

for (const layout of [landscape, portrait]) {
    const { width, height, x, y, size } = layout;
    const position = { x, y, width: size, height: size };
    test(`restores a scaled white mark on ${width}x${height} without changing surrounding pixels`, () => {
        const clean = createScene(layout);
        const input = cloneTestImageData(clean);
        applySyntheticWatermark(input, renderMark(size), position);
        assertRestored(clean, input, position, 0.1);
    });

    test(`rejects unrelated or misaligned contours on ${width}x${height}`, () => {
        const scene = createScene(layout);
        const alpha = renderMark(size);
        for (const [label, mask, dx, dy] of [
            ['no mark', null, 0, 0],
            ['shifted right', alpha, 1, 0],
            ['shifted up', alpha, 0, -1],
            ['weak', renderMark(size, 0.15), 0, 0],
            ['strong', renderMark(size, 0.5), 0, 0],
            ['faint quadrant', alpha.map((a, i) => i < size * size / 2 && i % size < size / 2 ? 0.36 * a : a), 0, 0],
            ['missing quadrant', alpha.map((a, i) => i < size * size / 2 && i % size < size / 2 ? 0 : a), 0, 0]
        ]) {
            const image = cloneTestImageData(scene);
            if (mask) applySyntheticWatermark(image, mask, { ...position, x: x + dx, y: y + dy });
            assert.ok(!findFlowWatermarkTrial({ originalImageData: image, alpha96 }), label);
        }
        for (const delta of [-2, 2]) {
            const image = cloneTestImageData(scene);
            applySyntheticWatermark(image, renderMark(size + delta), {
                x: x - delta / 2, y: y - delta / 2, width: size + delta, height: size + delta
            });
            assert.ok(!findFlowWatermarkTrial({ originalImageData: image, alpha96 }), 'wrong size');
        }
        const dark = cloneTestImageData(scene);
        for (let i = 0; i < alpha.length; i++) {
            const p = ((y + Math.floor(i / size)) * width + x + i % size) * 4;
            for (let c = 0; c < 3; c++) dark.data[p + c] *= 1 - alpha[i];
        }
        assert.ok(!findFlowWatermarkTrial({ originalImageData: dark, alpha96 }), 'dark polarity');
    });
}

// Place a soft boundary across one of the arcs, independently of the detector.
function createSlopingScene(layout, left, right, dx, dy, offset, blur) {
    const { width, size, x, y } = layout;
    const image = createFlatScene(layout, 255);
    const length = Math.hypot(dx, dy);
    for (let row = -2 * size - 5; row < size + 5; row++) {
        for (let col = -2 * size - 5; col < size + 5; col++) {
            const distance = ((col + 0.5 - size / 2) * dx + (row + 0.5 - size / 2) * dy) / length;
            const mix = (1 + Math.tanh((distance - offset * size) / blur)) / 2;
            const i = 4 * ((y + row) * width + x + col);
            for (let c = 0; c < 3; c++) image.data[i + c] = Math.round(left[c] * (1 - mix) + right[c] * mix);
        }
    }
    return image;
}

test('restores both sizes when a diagonal material boundary interferes with an arc', () => {
    for (const [layout, dx, dy, offset, blur] of [
        [landscape, 1, 1.37, 0.25, 1.5],
        [portrait, -1, 1.07, 0.28, 3]
    ]) {
        const { x, y, size } = layout;
        const position = { x, y, width: size, height: size };
        const clean = createSlopingScene(layout, [58, 39, 28], [240, 225, 199], dx, dy, offset, blur);
        assert.equal(findFlowWatermarkTrial({ originalImageData: clean, alpha96 }), null);
        const input = cloneTestImageData(clean);
        applySyntheticWatermark(input, renderCoveredMark(size, 1), position);
        assertRestored(clean, input, position, 0.05);
    }
});

test('rejects a hollow ornament whose outer arcs agree across a diagonal boundary', () => {
    const layout = { width: 756, height: 1344, x: 605, y: 1193, size: 50 };
    const { x, y, size } = layout;
    const image = createSlopingScene(layout, [249, 217, 163], [51, 31, 16], -1, -1.07, 0.32, 1.5);
    const hollow = renderCoveredMark(size, 1).map((value, i) => {
        const distance = Math.hypot(i % size + 0.5 - size / 2, Math.floor(i / size) + 0.5 - size / 2);
        return distance < size * 0.17 ? 0 : value;
    });
    applySyntheticWatermark(image, hollow, { x, y, width: size, height: size });
    assert.equal(findFlowWatermarkTrial({ originalImageData: image, alpha96 }), null);
});

test('a white outline around an unmarked center must not trigger full-body removal', () => {
    const { width, height, size, x, y } = landscape;
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    // A solid grey tile on white can produce a positive spatial score.
    for (let row = y - 20; row < y + size + 20; row++) {
        for (let col = x - 20; col < x + size + 20; col++) {
            data.set([126, 130, 134], (row * width + col) * 4);
        }
    }
    const alpha = renderMark(size);
    const outline = alpha.map((value, index) => {
        const dx = index % size < size / 2 ? -2 : 2;
        const dy = index < size * size / 2 ? -2 : 2;
        return value > 0.26 && alpha[index + dx + dy * size] > 0.22 ? 0 : value;
    });
    const image = { width, height, data };
    applySyntheticWatermark(image, outline, { x, y, width: size, height: size });
    assert.ok(!findFlowWatermarkTrial({ originalImageData: image, alpha96 }));
});

test('a thick border or an inner gap cannot masquerade as a filled mark on pale paper', () => {
    for (const layout of [landscape, portrait]) {
        const { x, y, size } = layout;
        const alpha = renderMark(size);
        const depth = Math.round(size / 10);
        for (const hollow of [true, false]) {
            const image = createFlatScene(layout, 235);
            const mask = alpha.map((value, i) => {
                const dx = i % size < size / 2 ? -1 : 1;
                const dy = i < size * size / 2 ? -1 : 1;
                const outward = dx + dy * size;
                if (value <= 0.26 || !(alpha[i + depth * outward] > 0.21)) return value;
                return hollow || !(alpha[i + (depth + 2) * outward] >= 0.21) ? 0 : value;
            });
            applySyntheticWatermark(image, mask, { x, y, width: size, height: size });
            assert.equal(findFlowWatermarkTrial({ originalImageData: image, alpha96 }), null);
        }
    }
});

test('honors a contracted 102px contour on a transposed export', () => {
    const position = { x: 2414, y: 1224, width: 102, height: 102 };
    const image = createFlatScene({ width: 2720, height: 1530 });
    const contracted = warpAlphaMap(renderMark(102), 102, { scale: 0.99 });
    applySyntheticWatermark(image, contracted, position);
    const trial = findFlowWatermarkTrial({ originalImageData: image, alpha96 });
    assert.deepEqual(trial?.position, position);
    assert.deepEqual(trial.templateWarp, { dx: 0, dy: 0, scale: 0.99 });
});

for (const [profile, scale] of [['contracted', 0.99], ['soft', 1]]) {
    test(`restores the ${profile} 102px edge without darkening its tips`, () => {
        const { x, y, size, width } = portrait;
        const position = { x, y, width: size, height: size };
        const clean = createFlatScene(portrait, 0);
        if (profile === 'soft') {
            for (let row = y - size; row < y + 50; row++) {
                for (let col = x - size; col < x + 2 * size; col++) {
                    const i = 4 * (row * width + col);
                    clean.data[i + 1] = clean.data[i + 2] = 96;
                }
            }
        }
        const input = cloneTestImageData(clean);
        applySyntheticWatermark(input, renderCoveredMark(size, scale), position);
        const trial = findFlowWatermarkTrial({ originalImageData: input, alpha96 });
        assert.equal(trial?.provenance.flowEvidence.profile, profile);
        const { meta, imageData } = removeWatermarkFromImageDataSync(input);
        assert.deepEqual(meta.position, position);
        let peak = 0;
        for (let i = 0; i < clean.data.length; i++) {
            peak = Math.max(peak, Math.abs(imageData.data[i] - clean.data[i]));
        }
        assert.ok(peak <= 5, `peak channel error ${peak}`);
    });
}

test('rejects neighboring sizes and weak overlays that resemble a softer edge', () => {
    const { x, y, size } = portrait;
    const dark = createFlatScene(portrait, 3);
    applySyntheticWatermark(dark, renderCoveredMark(104, 0.99), { x: x - 1, y: y - 1, width: 104, height: 104 });
    assert.equal(findFlowWatermarkTrial({ originalImageData: dark, alpha96 }), null);
    const paper = createFlatScene(portrait, 249);
    applySyntheticWatermark(paper, renderMark(size, 0.13), { x, y, width: size, height: size });
    assert.equal(findFlowWatermarkTrial({ originalImageData: paper, alpha96 }), null);
});

test('a matching aspect ratio alone does not replace the usual search', () => {
    const layout = { width: 1280, height: 720, size: 48, x: 1136, y: 576 };
    const image = createScene(layout);
    applySyntheticWatermark(image, renderMark(48), { x: 1136, y: 576, width: 48, height: 48 });
    assert.equal(findFlowWatermarkTrial({ originalImageData: image, alpha96 }), null);
});

test('preserves fixed-only selection when adaptive search is disabled', () => {
    const image = createScene(landscape);
    applySyntheticWatermark(image, renderMark(50), { x: 1193, y: 605, width: 50, height: 50 });
    assert.ok(!findFlowWatermarkTrial({ originalImageData: image, alpha96, allowAdaptiveSearch: false }));
    let calls = 0;
    const result = collectInitialWatermarkCandidates({
        originalImageData: image, alpha96, allowAdaptiveSearch: false,
        selectCandidate: () => {
            calls++;
            return { selectedTrial: null, candidatePool: [], source: 'skipped' };
        }
    });
    assert.equal(calls, 1);
    assert.deepEqual(result.hypotheses, []);
});

test('preserves the repeated-template veto even when a single contour matches', () => {
    const { size, x, y } = landscape;
    const image = createFlatScene(landscape);
    const alpha = renderMark(size);
    for (const left of [x, x - size]) {
        for (const top of [y, y - size]) {
            applySyntheticWatermark(image, alpha, { x: left, y: top, width: size, height: size });
        }
    }
    assert.ok(findFlowWatermarkTrial({ originalImageData: image, alpha96 }));
    const { meta } = removeWatermarkFromImageDataSync(image);
    assert.equal(meta.applied, false);
});

test('leaves 48px marks at the 96px margin on the same canvas to the catalog selector', () => {
    const { width, height } = landscape;
    const position = { x: width - 144, y: height - 144, width: 48, height: 48 };
    const image = createFlatScene(landscape);
    applySyntheticWatermark(image, getEmbeddedAlphaMap(48), position);
    assert.ok(!findFlowWatermarkTrial({ originalImageData: image, alpha96 }));
    const { meta } = removeWatermarkFromImageDataSync(image);
    assert.equal(meta.position?.width, 48);
    assert.match(meta.source, /^standard\+catalog/);
});
