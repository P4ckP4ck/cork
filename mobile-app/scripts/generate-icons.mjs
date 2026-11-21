import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const resDir = path.resolve(__dirname, '../android/app/src/main/res');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

function encodePng(width, height, raw) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function roundedRectCoverage(px, py, x, y, w, h, r, scale) {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const hx = w / 2 - r;
  const hy = h / 2 - r;
  const dx = Math.max(Math.abs(px - cx) - hx, 0);
  const dy = Math.max(Math.abs(py - cy) - hy, 0);
  const distUnits = Math.hypot(dx, dy) - r;
  return Math.max(0, Math.min(1, 0.5 - distUnits * scale));
}

function circleCoverage(px, py, cx, cy, r, scale) {
  const distUnits = Math.hypot(px - cx, py - cy) - r;
  return Math.max(0, Math.min(1, 0.5 - distUnits * scale));
}

const BARS = [
  { x: 6, y: 7, w: 5.5, h: 18, r: 1.8, opacity: 1.0 },
  { x: 13.25, y: 7, w: 5.5, h: 12.5, r: 1.8, opacity: 0.88 },
  { x: 20.5, y: 7, w: 5.5, h: 15.5, r: 1.8, opacity: 0.76 },
];

function renderLauncherIcon(size, mode) {
  // mode: 'square' | 'round' | 'foreground'
  const grid = mode === 'foreground' ? 48 : 32;
  const barOffset = mode === 'foreground' ? 8 : 0;
  const scale = size / grid;
  const raw = Buffer.allocUnsafe(size * (1 + size * 4));

  for (let y = 0; y < size; y++) {
    const rowOffset = y * (1 + size * 4);
    raw[rowOffset] = 0;
    const uy = (y + 0.5) / scale;

    for (let x = 0; x < size; x++) {
      const ux = (x + 0.5) / scale;
      let bgCov = 0;
      if (mode === 'square') {
        bgCov = roundedRectCoverage(ux, uy, 1, 1, 30, 30, 7.5, scale);
      } else if (mode === 'round') {
        bgCov = circleCoverage(ux, uy, 16, 16, 15, scale);
      }

      let fgAlpha = 0;
      for (const bar of BARS) {
        const cov = roundedRectCoverage(
          ux,
          uy,
          bar.x + barOffset,
          bar.y + barOffset,
          bar.w,
          bar.h,
          bar.r,
          scale
        );
        if (cov > 0) {
          fgAlpha = Math.max(fgAlpha, cov * bar.opacity);
        }
      }

      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      if (mode === 'foreground') {
        if (fgAlpha > 0) {
          r = 255;
          g = 255;
          b = 255;
          a = Math.round(fgAlpha * 255);
        }
      } else if (bgCov > 0) {
        r = Math.round(94 * (1 - fgAlpha) + 255 * fgAlpha);
        g = Math.round(106 * (1 - fgAlpha) + 255 * fgAlpha);
        b = Math.round(210 * (1 - fgAlpha) + 255 * fgAlpha);
        a = Math.round(bgCov * 255);
      }

      const pxOffset = rowOffset + 1 + x * 4;
      raw[pxOffset] = r;
      raw[pxOffset + 1] = g;
      raw[pxOffset + 2] = b;
      raw[pxOffset + 3] = a;
    }
  }

  return encodePng(size, size, raw);
}

const DENSITIES = [
  { name: 'mipmap-mdpi', launcher: 48, foreground: 108 },
  { name: 'mipmap-hdpi', launcher: 72, foreground: 162 },
  { name: 'mipmap-xhdpi', launcher: 96, foreground: 216 },
  { name: 'mipmap-xxhdpi', launcher: 144, foreground: 324 },
  { name: 'mipmap-xxxhdpi', launcher: 192, foreground: 432 },
];

for (const d of DENSITIES) {
  const dir = path.join(resDir, d.name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ic_launcher.png'), renderLauncherIcon(d.launcher, 'square'));
  fs.writeFileSync(path.join(dir, 'ic_launcher_round.png'), renderLauncherIcon(d.launcher, 'round'));
  fs.writeFileSync(
    path.join(dir, 'ic_launcher_foreground.png'),
    renderLauncherIcon(d.foreground, 'foreground')
  );
}

console.log(`Generated Cork Android launcher icons in ${resDir}`);
