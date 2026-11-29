// scripts/benchmark-app-pipeline.js
// Benchmarks MIDV-2020 images through the same OCR pipeline BlindPass uses in the browser:
//   1. simulate a phone camera frame (fit within 1920x1080, JPEG quality 0.92)
//   2. crop the MRZ band from the viewfinder box (doc_quad bounding box stands in for the on-screen guide)
//   3. upscale to ~3200px wide (1x-3x), greyscale, contrast 1.5
//   4. Tesseract PSM 6 with MRZ whitelist -> parseMrzText()
//   5. fallback: whole frame, PSM 3 -> parseMrzText()
// No OCR text or personal data is printed or saved.
//
// Usage:
//   node scripts/benchmark-app-pipeline.js <split-dir> [--limit N] [--types a,b] [--full-res] [--csv out.csv]
// Example:
//   node scripts/benchmark-app-pipeline.js midv2020/midv2020/photo --types grc_passport --limit 10

import { readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createWorker } from 'tesseract.js';
import { parseMrzText } from '../public/mrz.js';
import { getMrzCropRegion } from '../public/camera-crop.js';

const ROOT_DIR = fileURLToPath(new URL('../', import.meta.url));
const MRZ_WHITELIST = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<';
const CAMERA_LONG_EDGE = 1920;   // app requests { width: { ideal: 1920 }, height: { ideal: 1080 } }
const CAMERA_SHORT_EDGE = 1080;
const JPEG_QUALITY = 92;         // app: canvas.toBlob(..., 'image/jpeg', 0.92)
const TARGET_CROP_WIDTH = 3200;  // app: scale = min(3, max(1, 3200 / sourceWidth))
const MAX_UPSCALE = 3;
// Same priority order as recognizeMrzDocument() in public/app.js
const ERROR_PRIORITY = [
    'invalid-check-digit',
    'invalid-document-number',
    'country-mismatch',
    'expired',
    'invalid-date',
    'invalid-document-type',
];
// MIDV-2020 folder -> [BlindPass document type, issuing country the user would select]
const DOCUMENT_TYPES = {
    alb_id: ['id-card', 'ALB'],
    aze_passport: ['passport', 'AZE'],
    esp_id: ['id-card', 'ESP'],
    est_id: ['id-card', 'EST'],
    fin_id: ['id-card', 'FIN'],
    grc_passport: ['passport', 'GRC'],
    lva_passport: ['passport', 'LVA'],
    rus_internalpassport: ['passport', 'RUS'],
    srb_passport: ['passport', 'SRB'],
    svk_id: ['id-card', 'SVK'],
};

function parseArgs(argv) {
    const options = { dir: null, limit: Infinity, types: null, fullRes: false, csv: null };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--limit') options.limit = Number(argv[++i]);
        else if (arg === '--types') options.types = argv[++i].split(',').map((t) => t.trim());
        else if (arg === '--full-res') options.fullRes = true;
        else if (arg === '--csv') options.csv = argv[++i];
        else if (!options.dir) options.dir = arg;
    }
    if (!options.dir) {
        throw new Error('Usage: node scripts/benchmark-app-pipeline.js <split-dir> [--limit N] [--types a,b] [--full-res] [--csv out.csv]');
    }
    return options;
}

async function loadGuideBoxes(annotationFile) {
    const data = JSON.parse(await readFile(annotationFile, 'utf8'));
    const metadata = data._via_img_metadata || data;
    const boxes = new Map();
    for (const image of Object.values(metadata)) {
        const region = (image.regions || []).find(
            (r) => r.region_attributes?.field_name === 'doc_quad'
        );
        if (!region) continue;
        const { all_points_x: xs, all_points_y: ys } = region.shape_attributes;
        boxes.set(image.filename, {
            left: Math.min(...xs),
            top: Math.min(...ys),
            right: Math.max(...xs),
            bottom: Math.max(...ys),
        });
    }
    return boxes;
}

// Step 1: what the phone camera would hand to the app
async function simulateCameraFrame(file, fullRes) {
    const metadata = await sharp(file).metadata();
    const landscape = metadata.width >= metadata.height;
    let pipeline = sharp(file);
    if (!fullRes) {
        pipeline = pipeline.resize({
            width: landscape ? CAMERA_LONG_EDGE : CAMERA_SHORT_EDGE,
            height: landscape ? CAMERA_SHORT_EDGE : CAMERA_LONG_EDGE,
            fit: 'inside',
            withoutEnlargement: true,
        });
    }
    const { data, info } = await pipeline
        .jpeg({ quality: JPEG_QUALITY })
        .toBuffer({ resolveWithObject: true });
    return {
        frame: data,
        width: info.width,
        height: info.height,
        originalWidth: metadata.width,
        originalHeight: metadata.height,
        exifRotated: Boolean(metadata.orientation && metadata.orientation !== 1),
    };
}

// The doc_quad bounding box, as a 0-1 fraction of the image (same shape as getCameraGuideCrop() output)
function guideCropFromBox(box, width, height) {
    if (!box) return null;
    const clamp = (v) => Math.max(0, Math.min(1, v));
    const left = clamp(box.left / width);
    const top = clamp(box.top / height);
    const right = clamp(box.right / width);
    const bottom = clamp(box.bottom / height);
    if (right <= left || bottom <= top) return null;
    return { left, top, width: right - left, height: bottom - top };
}

// Steps 2-3: mirrors createDocumentMrzCrop() in public/app.js
async function createMrzCrop(frame, width, height, viewfinderCrop, documentType) {
    const region = getMrzCropRegion(viewfinderCrop, documentType);
    if (!region) return null;
    const sourceLeft = Math.floor(width * region.left);
    const sourceTop = Math.floor(height * region.top);
    const sourceRight = Math.min(width, Math.ceil(width * (region.left + region.width)));
    const sourceBottom = Math.min(height, Math.ceil(height * (region.top + region.height)));
    const sourceWidth = sourceRight - sourceLeft;
    const sourceHeight = sourceBottom - sourceTop;
    if (sourceWidth < 1 || sourceHeight < 1) return null;

    const scale = Math.min(MAX_UPSCALE, Math.max(1, TARGET_CROP_WIDTH / sourceWidth));
    const grey = await sharp(frame)
        .extract({ left: sourceLeft, top: sourceTop, width: sourceWidth, height: sourceHeight })
        .resize(Math.max(1, Math.round(sourceWidth * scale)), Math.max(1, Math.round(sourceHeight * scale)), {
            fit: 'fill',
            kernel: 'lanczos3',
        })
        .greyscale()
        .png()
        .toBuffer();
    // CSS contrast(1.5): out = (in - 0.5) * 1.5 + 0.5  ->  1.5 * in - 63.75 on 0-255
    return sharp(grey).linear(1.5, -63.75).png().toBuffer();
}

async function recognise(worker, image, pageSegMode) {
    await worker.setParameters({
        tessedit_char_whitelist: MRZ_WHITELIST,
        tessedit_pageseg_mode: String(pageSegMode),
    });
    const recognition = await worker.recognize(image);
    const text = recognition.data.text;
    recognition.data.text = '';
    return text;
}

// Steps 4-5: mirrors recognizeMrzDocument() in public/app.js
async function runAppPipeline(worker, capture, viewfinderCrop, documentType, countryCode, today) {
    const errors = [];
    const crop = await createMrzCrop(
        capture.frame, capture.width, capture.height, viewfinderCrop, documentType
    );
    if (crop) {
        const result = parseMrzText(await recognise(worker, crop, 6), documentType, countryCode, today);
        if (result.ok) return { ok: true, pass: 'crop' };
        errors.push(result.error);
    }
    const result = parseMrzText(await recognise(worker, capture.frame, 3), documentType, countryCode, today);
    if (result.ok) return { ok: true, pass: 'full' };
    errors.push(result.error);
    for (const error of ERROR_PRIORITY) {
        if (errors.includes(error)) return { ok: false, error, hadCrop: Boolean(crop) };
    }
    return { ok: false, error: 'mrz-not-found', hadCrop: Boolean(crop) };
}

function percentile(values, p) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function emptyStats() {
    return { images: 0, accepted: 0, expired: 0, cropPass: 0, fullPass: 0, noGuide: 0, errors: {}, latencies: [] };
}

function printStats(label, s) {
    const read = s.accepted + s.expired;
    const pct = (n) => (s.images ? ((n / s.images) * 100).toFixed(1) : '0.0');
    const avg = s.latencies.length ? s.latencies.reduce((a, b) => a + b, 0) / s.latencies.length : 0;
    console.log(`\n== ${label} ==`);
    console.log(`Images:                     ${s.images}`);
    console.log(`Accepted by BlindPass:      ${pct(s.accepted)}% (${s.accepted})`);
    console.log(`MRZ read but doc expired:   ${pct(s.expired)}% (${s.expired})`);
    console.log(`MRZ read correctly (total): ${pct(read)}% (${read})`);
    console.log(`  via MRZ crop (pass 1):    ${s.cropPass}`);
    console.log(`  via full photo (pass 2):  ${s.fullPass}`);
    console.log(`No usable guide box:        ${s.noGuide}`);
    const errorText = Object.entries(s.errors).sort((a, b) => b[1] - a[1]).map(([e, n]) => `${e}=${n}`).join(', ');
    console.log(`Failures:                   ${errorText || 'none'}`);
    console.log(`Latency avg / p95 / max:    ${avg.toFixed(0)} / ${percentile(s.latencies, 95).toFixed(0)} / ${Math.max(0, ...s.latencies).toFixed(0)} ms`);
}

function record(stats, outcome, latencyMs, hadGuide) {
    stats.images++;
    stats.latencies.push(latencyMs);
    if (!hadGuide) stats.noGuide++;
    if (outcome.ok) {
        stats.accepted++;
        if (outcome.pass === 'crop') stats.cropPass++;
        else stats.fullPass++;
    } else if (outcome.error === 'expired') {
        stats.expired++;
    } else {
        stats.errors[outcome.error] = (stats.errors[outcome.error] || 0) + 1;
    }
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const splitDir = resolve(options.dir);
    const imagesDir = join(splitDir, 'images');
    const annotationsDir = join(splitDir, 'annotations');
    const today = new Date();

    const types = (options.types || Object.keys(DOCUMENT_TYPES)).filter((t) => {
        if (!DOCUMENT_TYPES[t]) console.warn(`Skipping unknown type: ${t}`);
        return DOCUMENT_TYPES[t] && existsSync(join(imagesDir, t));
    });

    const workerOptions = { logger: () => {} };
    if (existsSync(resolve(ROOT_DIR, 'eng.traineddata'))) workerOptions.langPath = ROOT_DIR;
    const workerStart = performance.now();
    const worker = await createWorker('eng', 1, workerOptions);
    const workerStartupMs = performance.now() - workerStart;

    const overall = emptyStats();
    const byType = {};
    const csvRows = ['type,image,outcome,pass,latency_ms,exif_rotated'];
    let exifRotated = 0;

    console.log(`Mode: ${options.fullRes ? 'FULL RESOLUTION (no camera downscale)' : `phone camera simulation (fit ${CAMERA_LONG_EDGE}x${CAMERA_SHORT_EDGE})`}`);

    try {
        for (const type of types) {
            const [documentType, countryCode] = DOCUMENT_TYPES[type];
            const boxes = await loadGuideBoxes(join(annotationsDir, `${type}.json`));
            const files = (await readdir(join(imagesDir, type)))
                .filter((f) => /\.(jpe?g|png)$/i.test(f))
                .sort()
                .slice(0, options.limit);
            byType[type] = emptyStats();

            for (const [index, file] of files.entries()) {
                const label = `${type} #${String(index + 1).padStart(3, '0')}`;
                const started = performance.now();
                try {
                    const capture = await simulateCameraFrame(join(imagesDir, type, file), options.fullRes);
                    if (capture.exifRotated) exifRotated++;
                    const viewfinderCrop = guideCropFromBox(
                        boxes.get(file), capture.originalWidth, capture.originalHeight
                    );
                    const outcome = await runAppPipeline(
                        worker, capture, viewfinderCrop, documentType, countryCode, today
                    );
                    const latencyMs = performance.now() - started;
                    record(byType[type], outcome, latencyMs, Boolean(viewfinderCrop));
                    record(overall, outcome, latencyMs, Boolean(viewfinderCrop));
                    const result = outcome.ok ? 'accepted' : outcome.error;
                    console.log(`${label}: ${result}${outcome.ok ? ` (${outcome.pass})` : ''} ${latencyMs.toFixed(0)}ms`);
                    csvRows.push([type, index + 1, result, outcome.pass || '', latencyMs.toFixed(0), capture.exifRotated].join(','));
                } catch (error) {
                    console.log(`${label}: error ${error instanceof Error ? error.message : String(error)}`);
                    csvRows.push([type, index + 1, 'script-error', '', '', ''].join(','));
                }
            }
        }
    } finally {
        await worker.terminate();
    }

    for (const type of types) printStats(type, byType[type]);
    printStats('ALL TYPES', overall);
    console.log(`\nTesseract worker start-up (once, not included above): ${workerStartupMs.toFixed(0)} ms`);
    console.log('Note: the app starts a new worker for every scan, so real per-scan time = latency + start-up.');
    if (exifRotated) console.log(`Warning: ${exifRotated} images had EXIF rotation; their guide boxes may not line up.`);
    if (options.csv) {
        await writeFile(options.csv, csvRows.join('\n') + '\n', 'utf8');
        console.log(`Per-image results written to ${options.csv}`);
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});