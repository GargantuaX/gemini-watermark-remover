import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { interpolateAlphaMap } from '../../src/core/adaptiveDetector.js';
import { removeWatermark } from '../../src/core/blendModes.js';
import { getEmbeddedAlphaMap } from '../../src/core/embeddedAlphaMaps.js';
import { hasSupportedFlowShadows, measureFlowBackground, measurePaleFlowBody } from '../../src/core/flowBackground.js';
import { measureFlowFallbackChange } from '../../src/core/flowFallback.js';
import { findFlowWatermarkTrial } from '../../src/core/flowWatermark.js';
import { removeWatermarkFromImageDataSync } from '../../src/sdk/image-data.js';
import { applySyntheticWatermark, cloneTestImageData } from './syntheticWatermarkTestUtils.js';

const alpha96 = getEmbeddedAlphaMap(96);
const alpha48 = getEmbeddedAlphaMap(48);

// Keep the original bottom-right corner out of the control. These are
// unmarked backgrounds with known pixels, not original Gemini exports.
async function makeBackground(name, width, height) {
    const file = fileURLToPath(new URL(`../../src/assets/samples/${name}.png`, import.meta.url));
    const image = sharp(file);
    const meta = await image.metadata();
    const pixels = await image.extract({
        left: 0, top: 0, width: Math.floor(meta.width * 0.7), height: Math.floor(meta.height * 0.7)
    }).resize(width, height, { fit: 'cover', position: 'centre' }).ensureAlpha().raw().toBuffer();
    return { width, height, data: new Uint8ClampedArray(pixels) };
}

// Use a separate renderer. In particular, libvips uses a different center
// convention when enlarging the 96px source.
async function renderCubic(size) {
    const raster = Buffer.from(alpha96.map(v => v < 0.025 ? 0 : Math.min(255, Math.round(v * 510))));
    const mask = await sharp(raster, { raw: { width: 96, height: 96, channels: 1 } })
        .resize(size, size, { kernel: 'cubic' }).greyscale().raw().toBuffer();
    return Float32Array.from(mask, value => value * 0.3 / 255);
}

for (const [name, width, height, x, y, size] of [
    ['2-3', 1344, 756, 1193, 605, 50],   // faint mark next to black text
    ['3-2', 756, 1344, 605, 1193, 50],   // dark foliage and a bright sky above
    ['4-5', 1530, 2720, 1224, 2414, 102], // dark wood
    ['3-4', 2720, 1530, 2414, 1224, 102]  // pale background and a curved border
]) {
    test(`local arc evidence restores ${name} at ${width}x${height} without touching other content`, async () => {
        const background = await makeBackground(name, width, height);
        const input = cloneTestImageData(background);
        const position = { x, y, width: size, height: size };
        applySyntheticWatermark(input, await renderCubic(size), position);
        const saved = Buffer.from(input.data);
        const { imageData, meta } = removeWatermarkFromImageDataSync(input);
        assert.ok(saved.equals(Buffer.from(input.data.buffer)));
        assert.deepEqual(meta.position, position);
        assert.equal(meta.source, 'standard+flow-scaled');
        if (size === 102) assert.deepEqual(meta.templateWarp, { dx: -0.5, dy: -0.5, scale: 1 });
        let before = 0;
        let after = 0;
        let outside = 0;
        for (let i = 0; i < saved.length; i++) {
            const clean = background.data[i];
            before += Math.abs(saved[i] - clean);
            after += Math.abs(imageData.data[i] - clean);
            if (saved[i] === imageData.data[i]) continue;
            const col = (i >>> 2) % width;
            const row = Math.floor((i >>> 2) / width);
            if (i % 4 === 3 || col < x || col >= x + size || row < y || row >= y + size) outside++;
        }
        assert.equal(outside, 0);
        assert.ok(before > 0 && after < before / 10, `residual ${after} / ${before}`);
    });
}

for (const [name, width, height] of [
    ['1-4', 1530, 2720], ['8-1', 756, 1344],
    ['20260607-2', 756, 1344], // red shape across the foreground
    ['3-2', 756, 1344],        // a bright patch of foliage
    ['4-3', 1530, 2720]        // fine halo on a dark background
]) {
    test(`the catalog fallback must not draw a new star on unmarked ${name}`, async () => {
        const input = await makeBackground(name, width, height);
        const saved = Buffer.from(input.data);
        const { imageData, meta, debugTimings } = removeWatermarkFromImageDataSync(input, { debugTimings: true });
        assert.ok(saved.equals(Buffer.from(imageData.data.buffer)));
        assert.equal(meta.applied, false);
        assert.equal(meta.skipReason, 'no-watermark-detected');
        // The interface reads this tier to decide whether to report a removal.
        assert.equal(meta.decisionTier, 'insufficient');
        assert.ok(debugTimings.completedCandidateCount > 0);
    });
}

test('prefers a supported 48px mark over a catalog fallback that adds a second star', async () => {
    const clean = await makeBackground('2-3', 2720, 1530);
    const input = cloneTestImageData(clean);
    const box = { x: 2640, y: 1450, width: 48, height: 48 };
    applySyntheticWatermark(input, alpha48.map(value => value * 0.5 < 0.012 ? 0 : value * 0.5), box);
    const { imageData, meta } = removeWatermarkFromImageDataSync(input);
    assert.deepEqual(meta.position, box);
    assert.deepEqual(meta.selectedCandidate.position, box);
    assert.ok(meta.candidateSummaries.length > 1);
    assert.equal(meta.selectedCandidate.rank, 1);
    assert.equal(meta.candidateSummaries[0].id, meta.selectedCandidate.id);
    assert.equal(meta.candidateSummaries[0].rank, 1);
    let before = 0;
    let after = 0;
    for (let i = 0; i < input.data.length; i++) {
        before += Math.abs(input.data[i] - clean.data[i]);
        after += Math.abs(imageData.data[i] - clean.data[i]);
    }
    assert.ok(after < before);
});

const position = { x: 256, y: 256, width: 96, height: 96 };

function flat(value) {
    const data = new Uint8ClampedArray(384 * 384 * 4).fill(value);
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    return { width: 384, height: 384, data };
}

test('a connected shadow supports black pixels, an isolated black hole does not', () => {
    const marked = flat(1);
    const mask = alpha96.map(v => v < 0.025 ? 0 : Math.min(v, 0.5));
    applySyntheticWatermark(marked, mask.map(v => v * 0.6), position);
    assert.equal(hasSupportedFlowShadows(marked, position, mask, 0.6, true), true);
    const isolated = flat(120);
    for (let y = 290; y < 310; y++) {
        for (let x = 290; x < 310; x++) isolated.data.set([1, 1, 1], 4 * (y * isolated.width + x));
    }
    applySyntheticWatermark(isolated, mask.map(v => v * 0.6), position);
    assert.equal(hasSupportedFlowShadows(isolated, position, mask, 0.6, true), false);
    marked.data.set([0, 0, 0], 4 * (304 * marked.width + 304));
    assert.equal(hasSupportedFlowShadows(marked, position, mask, 0.6, true), false);
});

test('saturated paper and repeated patterns cannot supply independent local evidence', () => {
    const image = flat(255);
    assert.equal(measureFlowBackground(image, position, alpha96, 0.6), null);
    const tile = flat(170);
    const mark = alpha96.map(v => v * 0.6);
    applySyntheticWatermark(tile, mark, position);
    assert.ok(measureFlowBackground(tile, position, alpha96, 0.6));
    applySyntheticWatermark(tile, mark, { ...position, x: position.x - position.width });
    assert.equal(measureFlowBackground(tile, position, alpha96, 0.6), null);
});

test('a white caption can obscure part of an arc but cannot stand in for an entire arc', () => {
    const mask = alpha96.map(v => v < 0.025 ? 0 : Math.min(v, 0.5));
    const caption = width => {
        const image = flat(8);
        for (let y = position.y - 4; y < position.y + 48; y++) {
            const start = 4 * (y * image.width + position.x - 4);
            image.data.fill(255, start, start + 4 * (width + 4));
        }
        applySyntheticWatermark(image, mask.map(v => v * 0.6), position);
        return measureFlowBackground(image, position, mask, 0.6);
    };
    assert.ok(caption(36));
    assert.equal(caption(48), null);
});

test('a clipped tip requires an actual dark neighbor beyond the bounding box', () => {
    const mask = alpha96.map(v => v < 0.025 ? 0 : Math.min(v, 0.5));
    const image = flat(1);
    applySyntheticWatermark(image, mask.map(v => v * 0.6), position);
    const col = 48;
    const tip = 4 * (position.y * image.width + position.x + col);
    const clipped = Math.floor(255 * mask[col] * 0.6) - 11;
    assert.ok(clipped > 0);
    image.data.fill(clipped, tip, tip + 3);
    assert.equal(hasSupportedFlowShadows(image, position, mask, 0.6, true), true);
    assert.equal(hasSupportedFlowShadows(image, position, mask, 0.6, false), false);
    const outside = tip - 4 * image.width;
    image.data.fill(150, outside, outside + 3);
    assert.equal(hasSupportedFlowShadows(image, position, mask, 0.6, true), false);
});

test('fallback evidence distinguishes removal, newly added contours and unchanged pixels', () => {
    const width = 1344;
    const height = 756;
    const clean = { width, height, data: new Uint8ClampedArray(width * height * 4).fill(126) };
    const marked = cloneTestImageData(clean);
    const box = { x: 1200, y: 612, width: 48, height: 48 };
    applySyntheticWatermark(marked, alpha48, box);
    const result = imageData => ({ imageData, meta: { applied: true, position: box, source: 'standard+catalog' } });
    assert.equal(measureFlowFallbackChange(marked, result(clean), alpha48), 'removed');
    assert.equal(measureFlowFallbackChange(clean, result(marked), alpha48), 'added');
    assert.equal(measureFlowFallbackChange(marked, result(marked), alpha48), null);
    assert.equal(measureFlowFallbackChange({ ...clean, height: 768 }, result(marked), alpha48), null);
});

const fallbackBox = { x: 1156, y: 616, width: 48, height: 48 };

function fallbackVerdict(input, output) {
    return measureFlowFallbackChange(input, {
        imageData: output, meta: { applied: true, position: fallbackBox, source: 'adaptive' }
    }, alpha48);
}

function solidCanvas(value) {
    const width = 1344, height = 756;
    const data = new Uint8ClampedArray(width * height * 4).fill(value);
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    return { width, height, data };
}

test('detects a faint added edge in either direction and preserves a real faint removal', () => {
    const clean = solidCanvas(126);
    const brighter = cloneTestImageData(clean);
    const darker = cloneTestImageData(clean);
    applySyntheticWatermark(brighter, alpha48.map(v => v * 0.03), fallbackBox);
    removeWatermark(darker, alpha48, fallbackBox, { alphaGain: 0.03 });
    assert.equal(fallbackVerdict(clean, brighter), 'added');
    assert.equal(fallbackVerdict(clean, darker), 'added');
    assert.notEqual(fallbackVerdict(brighter, clean), 'added');
    assert.notEqual(fallbackVerdict(darker, clean), 'added');
});

test('keeps the fallback check active when the box touches a canvas edge', () => {
    const clean = solidCanvas(126);
    for (const [x, y] of [[0, 400], [900, 0], [clean.width - 48, 640], [1190, clean.height - 48]]) {
        const position = { x, y, width: 48, height: 48 };
        const marked = cloneTestImageData(clean);
        applySyntheticWatermark(marked, alpha48, position);
        const result = imageData => ({ imageData, meta: { applied: true, position, source: 'adaptive' } });
        assert.equal(measureFlowFallbackChange(clean, result(marked), alpha48), 'added');
        assert.notEqual(measureFlowFallbackChange(marked, result(clean), alpha48), 'added');
    }
});

test('distinguishes shadow clipping from removing a faint white mark on black', () => {
    const shadow = solidCanvas(2);
    const clipped = cloneTestImageData(shadow);
    removeWatermark(clipped, alpha48, fallbackBox);
    assert.equal(fallbackVerdict(shadow, clipped), 'added');
    const black = solidCanvas(0);
    const marked = cloneTestImageData(black);
    applySyntheticWatermark(marked, alpha48.map(v => v * 0.02), fallbackBox);
    assert.notEqual(fallbackVerdict(marked, black), 'added');
});

test('preserves useful corrections when a fallback only partly covers the source mark', () => {
    const clean = solidCanvas(126);
    const error = image => image.data.reduce((sum, v, i) => sum + Math.abs(v - clean.data[i]), 0);
    for (const [size, dy, gain] of [[48, 2, 0.04], [60, 3, 0.24]]) {
        const input = cloneTestImageData(clean);
        const shift = (48 - size) / 2;
        applySyntheticWatermark(input, interpolateAlphaMap(alpha48, 48, size), {
            x: fallbackBox.x + shift, y: fallbackBox.y + shift + dy, width: size, height: size
        });
        const corrected = cloneTestImageData(input);
        removeWatermark(corrected, alpha48, fallbackBox, { alphaGain: gain });
        assert.ok(error(corrected) < error(input));
        assert.notEqual(fallbackVerdict(input, corrected), 'added');
    }
});

function fallbackBackground(valueAt) {
    const image = solidCanvas(255);
    const { x, y, width } = fallbackBox;
    for (let row = -width; row < 2 * width; row++) {
        for (let col = -width; col < 2 * width; col++) {
            const i = 4 * ((y + row) * image.width + x + col);
            image.data.fill(valueAt(col, row), i, i + 3);
        }
    }
    return image;
}

test('a fallback cannot cut a dark notch into a small gray dot on white paper', () => {
    const clean = fallbackBackground((x, y) => (x - 38) ** 2 + (y - 10) ** 2 < 11 ** 2 ? 154 : 255);
    const output = cloneTestImageData(clean);
    removeWatermark(output, alpha48, fallbackBox);
    assert.equal(fallbackVerdict(clean, output), 'added');
});

test('a bright decorative ridge does not justify clipping an unmarked area below it', () => {
    const clean = fallbackBackground((x, y) => {
        if (x < 0 || x >= 48 || y < 0 || y >= 22) return 70;
        return 70 + 160 * Math.min(1, 2 * alpha48[y * 48 + x]);
    });
    const output = cloneTestImageData(clean);
    removeWatermark(output, alpha48, fallbackBox, { alphaGain: 0.8 });
    const probe = 4 * ((fallbackBox.y + 29) * clean.width + fallbackBox.x + 24);
    assert.equal(clean.data[probe], 70);
    assert.equal(output.data[probe], 0);
    assert.equal(fallbackVerdict(clean, output), 'added');
});

test('a dark detail can be erased without introducing a sharp edge', () => {
    const clean = fallbackBackground((x, y) => {
        if (Math.hypot(x - 23.5, y - 23.5) > 12) return 0;
        return Math.abs(x - 23.5) < 1 ? 80 : 6;
    });
    const output = cloneTestImageData(clean);
    removeWatermark(output, alpha48, fallbackBox);
    assert.equal(fallbackVerdict(clean, output), 'added');
});

test('checks the print underneath a one-level reversal on near-white paper', () => {
    const clean = fallbackBackground((x, y) =>
        (x < y - 2 && x > y - 9) || (x + y >= 58 && x + y <= 60) ? 34 : 252);
    const marked = cloneTestImageData(clean);
    applySyntheticWatermark(marked, alpha48.map(a => a * 0.3), fallbackBox);
    const correct = input => {
        const output = cloneTestImageData(input);
        removeWatermark(output, alpha48, fallbackBox, { alphaGain: 0.3 });
        return output;
    };
    assert.equal(fallbackVerdict(clean, correct(clean)), 'added');
    const restored = correct(marked);
    const error = image => image.data.reduce((sum, v, i) => sum + Math.abs(v - clean.data[i]), 0);
    assert.ok(error(restored) < error(marked) / 4);
    assert.notEqual(fallbackVerdict(marked, restored), 'added');
});

test('a faint positive source on textured paper survives a one-level rounding error', () => {
    let seed = 1431;
    const clean = fallbackBackground(() => {
        seed = Math.imul(48271, seed) >>> 0;
        return 251 + Math.round(4 * seed / 2 ** 32 - 2);
    });
    const input = cloneTestImageData(clean);
    applySyntheticWatermark(input, alpha48.map(a => a * 0.3), fallbackBox);
    const restored = cloneTestImageData(input);
    removeWatermark(restored, alpha48, fallbackBox, { alphaGain: 0.3 });
    assert.notEqual(fallbackVerdict(input, restored), 'added');
});

// The print crosses a corner of the bounding box without touching the star.
function paperWithPrint(width, height, box, rgb) {
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    const size = box.width;
    for (let y = -size; y < size + 8; y++) {
        for (let x = -size; x < size + 8; x++) {
            const ink = x + y < size * 0.18;
            data.set(ink ? [20, 20, 20] : rgb, 4 * ((box.y + y) * width + box.x + x));
        }
    }
    return { width, height, data };
}

for (const [width, height, x, y, size] of [[1344, 756, 1193, 605, 50], [1530, 2720, 1224, 2414, 102]]) {
    const box = { x, y, width: size, height: size };
    test(`restores faint ${size}px fill despite black print in one corner`, async () => {
        const background = paperWithPrint(width, height, box, [245, 245, 239]);
        const input = cloneTestImageData(background);
        applySyntheticWatermark(input, await renderCubic(size), box);
        assert.equal(measurePaleFlowBody(input, box, 0.3), 'filled');
        const { imageData, meta } = removeWatermarkFromImageDataSync(input);
        assert.deepEqual(meta.position, box);
        assert.equal(meta.source, 'standard+flow-scaled');
        let before = 0;
        let after = 0;
        for (let i = 0; i < input.data.length; i++) {
            const original = background.data[i];
            before += Math.abs(input.data[i] - original);
            after += Math.abs(imageData.data[i] - original);
        }
        assert.ok(before > 0 && after < before / 8, `residual ${after} / ${before}`);
    });

    test(`distinguishes a smaller pale mark from the nominal ${size}px box`, async () => {
        const image = paperWithPrint(width, height, box, [247, 247, 247]);
        applySyntheticWatermark(image, await renderCubic(size - 2), {
            x: x + 1, y: y + 1, width: size - 2, height: size - 2
        });
        assert.equal(findFlowWatermarkTrial({ originalImageData: image, alpha96 }), null);
    });
}

test('a bright perimeter on paper cannot justify darkening a hollow or dark center', async () => {
    const size = 102;
    const box = { x: 1224, y: 2414, width: size, height: size };
    const mask = await renderCubic(size);
    for (const hollow of [true, false]) {
        const image = paperWithPrint(1530, 2720, box, [245, 245, 239]);
        for (let i = 0; i < mask.length; i++) {
            const x = i % size;
            const y = Math.floor(i / size);
            const inner = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2) < 0.18 * size;
            const pixel = 4 * ((box.y + y) * image.width + box.x + x);
            if (inner && hollow) continue;
            for (let c = 0; c < 3; c++) {
                image.data[pixel + c] = image.data[pixel + c] * (1 - mask[i]) + (inner ? 0 : 255) * mask[i];
            }
        }
        assert.equal(measurePaleFlowBody(image, box, 0.3), 'contradicted');
        assert.equal(findFlowWatermarkTrial({ originalImageData: image, alpha96 }), null);
    }
});
