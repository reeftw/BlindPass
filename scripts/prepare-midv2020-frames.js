// scripts/prepare-midv2020-frames.js
// Turns MIDV-2020 images into realistic BlindPass phone-camera frames:
// document straightened, cropped with doc_quad, sized to fill the app's on-screen guide box,
// centred in a 1080x1920 portrait frame. Writes matching annotations so
// benchmark-app-pipeline.js can run on the output folder unchanged.
//
// Usage:
//   node scripts/prepare-midv2020-frames.js <split-dir> <out-dir> [--types a,b] [--limit N] [--margin 0.02]
// Example:
//   node scripts/prepare-midv2020-frames.js midv2020/midv2020/scan_upright bench/scan_upright_frames --types aze_passport

import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import sharp from 'sharp';

const FRAME_WIDTH = 1080;            // phone held upright: 1080x1920 camera frame
const FRAME_HEIGHT = 1920;
const GUIDE_WIDTH_FRACTION = 0.88;   // .viewfinder-guide { width: min(88%, 520px) }
const GUIDE_ASPECT = { passport: 1.42, 'id-card': 1.586 }; // .viewfinder-guide aspect-ratio
const JPEG_QUALITY = 92;
const BACKGROUND = { r: 40, g: 40, b: 40 }; // dark "desk" around the document

const documentTypeFor = (folder) => (folder.endsWith('_id') ? 'id-card' : 'passport');

function parseArgs(argv) {
    const options = { dir: null, out: null, types: null, limit: Infinity, margin: 0 };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--types') options.types = argv[++i].split(',').map((t) => t.trim());
        else if (arg === '--limit') options.limit = Number(argv[++i]);
        else if (arg === '--margin') options.margin = Number(argv[++i]);
        else if (!options.dir) options.dir = arg;
        else if (!options.out) options.out = arg;
    }
    if (!options.dir || !options.out) {
        throw new Error('Usage: node scripts/prepare-midv2020-frames.js <split-dir> <out-dir> [--types a,b] [--limit N] [--margin 0.02]');
    }
    return options;
}

async function loadQuads(annotationFile) {
    const data = JSON.parse(await readFile(annotationFile, 'utf8'));
    const metadata = data._via_img_metadata || data;
    const quads = new Map();
    for (const image of Object.values(metadata)) {
        const region = (image.regions || []).find((r) => r.region_attributes?.field_name === 'doc_quad');
        if (region) {
            quads.set(image.filename, {
                xs: region.shape_attributes.all_points_x,
                ys: region.shape_attributes.all_points_y,
            });
        }
    }
    return quads;
}

// Rotate the image so the document's top edge (quad point 0 -> 1) is horizontal,
// and move the quad points to match.
async function straighten(file, quad) {
    const metadata = await sharp(file).metadata();
    const theta = Math.atan2(quad.ys[1] - quad.ys[0], quad.xs[1] - quad.xs[0]);
    const degrees = (theta * 180) / Math.PI;
    if (Math.abs(degrees) < 0.3) {
        return { input: file, width: metadata.width, height: metadata.height, xs: quad.xs, ys: quad.ys };
    }
    // sharp: positive angle = clockwise, so rotate by -degrees to level the top edge
    const { data, info } = await sharp(file)
        .rotate(-degrees, { background: '#ffffff' })
        .toBuffer({ resolveWithObject: true });
    const phi = -theta;
    const cos = Math.cos(phi);
    const sin = Math.sin(phi);
    const cx = metadata.width / 2;
    const cy = metadata.height / 2;
    const ncx = info.width / 2;
    const ncy = info.height / 2;
    const xs = [];
    const ys = [];
    for (let i = 0; i < quad.xs.length; i++) {
        const dx = quad.xs[i] - cx;
        const dy = quad.ys[i] - cy;
        xs.push(ncx + dx * cos - dy * sin);
        ys.push(ncy + dx * sin + dy * cos);
    }
    return { input: data, width: info.width, height: info.height, xs, ys };
}

function guideBox(documentType) {
    const width = Math.round(FRAME_WIDTH * GUIDE_WIDTH_FRACTION);
    const height = Math.round(width / GUIDE_ASPECT[documentType]);
    return {
        left: Math.round((FRAME_WIDTH - width) / 2),
        top: Math.round((FRAME_HEIGHT - height) / 2),
        width,
        height,
    };
}

async function makeFrame(file, quad, documentType, margin) {
    const level = await straighten(file, quad);
    const minX = Math.min(...level.xs);
    const maxX = Math.max(...level.xs);
    const minY = Math.min(...level.ys);
    const maxY = Math.max(...level.ys);
    const padX = (maxX - minX) * margin;
    const padY = (maxY - minY) * margin;
    const left = Math.max(0, Math.floor(minX - padX));
    const top = Math.max(0, Math.floor(minY - padY));
    const right = Math.min(level.width, Math.ceil(maxX + padX));
    const bottom = Math.min(level.height, Math.ceil(maxY + padY));

    const guide = guideBox(documentType);
    const documentImage = await sharp(level.input)
        .extract({ left, top, width: right - left, height: bottom - top })
        .resize({ width: guide.width, height: guide.height, fit: 'inside' })
        .toBuffer({ resolveWithObject: true });

    const frame = await sharp({
        create: { width: FRAME_WIDTH, height: FRAME_HEIGHT, channels: 3, background: BACKGROUND },
    })
        .composite([{
            input: documentImage.data,
            left: guide.left + Math.round((guide.width - documentImage.info.width) / 2),
            top: guide.top + Math.round((guide.height - documentImage.info.height) / 2),
        }])
        .jpeg({ quality: JPEG_QUALITY })
        .toBuffer();
    return { frame, guide };
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const splitDir = resolve(options.dir);
    const outDir = resolve(options.out);
    const types = options.types
        || (await readdir(join(splitDir, 'images'), { withFileTypes: true }))
            .filter((e) => e.isDirectory()).map((e) => e.name);

    await mkdir(join(outDir, 'annotations'), { recursive: true });
    let made = 0;
    let skipped = 0;

    for (const type of types) {
        const imageDir = join(splitDir, 'images', type);
        const annotationFile = join(splitDir, 'annotations', `${type}.json`);
        if (!existsSync(imageDir) || !existsSync(annotationFile)) {
            console.warn(`Skipping ${type}: images or annotations missing`);
            continue;
        }
        const documentType = documentTypeFor(type);
        const quads = await loadQuads(annotationFile);
        const files = (await readdir(imageDir))
            .filter((f) => /\.(jpe?g|png)$/i.test(f)).sort().slice(0, options.limit);
        await mkdir(join(outDir, 'images', type), { recursive: true });
        const outMetadata = {};

        for (const file of files) {
            const quad = quads.get(file);
            if (!quad) { skipped++; console.warn(`${type}/${file}: no doc_quad, skipped`); continue; }
            try {
                const { frame, guide } = await makeFrame(join(imageDir, file), quad, documentType, options.margin);
                await writeFile(join(outDir, 'images', type, file), frame);
                outMetadata[`${file}${frame.length}`] = {
                    filename: file,
                    size: frame.length,
                    regions: [{
                        shape_attributes: {
                            name: 'polygon',
                            all_points_x: [guide.left, guide.left + guide.width, guide.left + guide.width, guide.left],
                            all_points_y: [guide.top, guide.top, guide.top + guide.height, guide.top + guide.height],
                        },
                        region_attributes: { field_name: 'doc_quad' },
                    }],
                };
                made++;
            } catch (error) {
                skipped++;
                console.warn(`${type}/${file}: ${error instanceof Error ? error.message : error}`);
            }
        }
        await writeFile(
            join(outDir, 'annotations', `${type}.json`),
            JSON.stringify({ _via_img_metadata: outMetadata }, null, 2)
        );
        console.log(`${type}: ${Object.keys(outMetadata).length} frames`);
    }
    console.log(`Done. ${made} frames written to ${outDir} (${skipped} skipped).`);
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});