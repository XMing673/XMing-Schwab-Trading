// Generates the app icons in public/icons. Run with: node scripts/make-icons.mjs
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');

const BACKGROUND = [0x13, 0x17, 0x22];
const UP = [0x26, 0xa6, 0x9a];
const DOWN = [0xef, 0x53, 0x50];

// Three candles on a 100x100 grid: [centre x, wick top, body top, body bottom, wick bottom, colour].
const CANDLES = [
    [28, 40, 50, 74, 82, DOWN],
    [50, 26, 36, 62, 70, UP],
    [72, 14, 22, 50, 60, UP],
];
const BODY_HALF_WIDTH = 7;
const WICK_HALF_WIDTH = 1.5;

const crcTable = new Uint32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
});

function crc32(bytes) {
    let c = 0xffffffff;
    for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, tail]);
}

function png(size, pixels) {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(size, 0);
    header.writeUInt32BE(size, 4);
    header[8] = 8; // bit depth
    header[9] = 2; // RGB
    const raw = Buffer.alloc(size * (size * 3 + 1));
    for (let y = 0; y < size; y++) {
        pixels.copy(raw, y * (size * 3 + 1) + 1, y * size * 3, (y + 1) * size * 3);
    }
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(raw, { level: 9 })),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

/** scale < 1 shrinks the drawing towards the centre, for maskable icons whose edges get cropped. */
function draw(size, scale) {
    const pixels = Buffer.alloc(size * size * 3);
    for (let i = 0; i < size * size; i++) pixels.set(BACKGROUND, i * 3);

    const toPixel = (v) => (50 + (v - 50) * scale) * (size / 100);
    const fill = (x0, y0, x1, y1, colour) => {
        for (let y = Math.round(toPixel(y0)); y < Math.round(toPixel(y1)); y++) {
            for (let x = Math.round(toPixel(x0)); x < Math.round(toPixel(x1)); x++) {
                pixels.set(colour, (y * size + x) * 3);
            }
        }
    };
    for (const [cx, wickTop, bodyTop, bodyBottom, wickBottom, colour] of CANDLES) {
        fill(cx - WICK_HALF_WIDTH, wickTop, cx + WICK_HALF_WIDTH, wickBottom, colour);
        fill(cx - BODY_HALF_WIDTH, bodyTop, cx + BODY_HALF_WIDTH, bodyBottom, colour);
    }
    return png(size, pixels);
}

mkdirSync(OUT, { recursive: true });
const files = [
    ['apple-touch-icon.png', 180, 0.82],
    ['icon-192.png', 192, 0.82],
    ['icon-512.png', 512, 0.82],
    ['icon-maskable-512.png', 512, 0.62],
];
for (const [name, size, scale] of files) {
    writeFileSync(join(OUT, name), draw(size, scale));
    console.log(`wrote public/icons/${name} (${size}x${size})`);
}
