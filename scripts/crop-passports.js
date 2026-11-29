import { mkdir, readdir, stat } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve } from 'node:path';
import sharp from 'sharp';

const CROP_WIDTH = 1560;
const CROP_HEIGHT = 1238;
const IMAGE_EXTENSIONS = new Set(['.bmp', '.jpeg', '.jpg', '.png', '.tif', '.tiff', '.webp']);

async function findImages(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const fullPath = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...await findImages(fullPath));
    else if (entry.isFile() && IMAGE_EXTENSIONS.has(extname(entry.name).toLowerCase())) files.push(fullPath);
  }
  return files.sort();
}

async function main() {
  const [inputArg, outputArg] = process.argv.slice(2);
  if (!inputArg || !outputArg) throw new Error('Usage: node scripts/crop-passports.js <inputDir> <outputDir>');
  const inputDir = resolve(inputArg);
  const outputDir = resolve(outputArg);
  if (!(await stat(inputDir)).isDirectory()) throw new Error('Input path must be a directory');
  const images = await findImages(inputDir);
  if (!images.length) throw new Error('No supported images found in the input directory');
  for (const imagePath of images) {
    const relPath = relative(inputDir, imagePath);
    const outPath = join(outputDir, relPath);
    await mkdir(dirname(outPath), { recursive: true });
    const meta = await sharp(imagePath).metadata();
    if (!meta.width || !meta.height) throw new Error(`Could not read dimensions for ${relPath}`);
    const left = Math.max(0, meta.width - CROP_WIDTH);
    const top = 0;
    const width = Math.min(CROP_WIDTH, meta.width - left);
    const height = Math.min(CROP_HEIGHT, meta.height - top);
    await sharp(imagePath).extract({ left, top, width, height }).toFile(outPath);
  }
  console.log(`Cropped ${images.length} images to ${outputDir}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
