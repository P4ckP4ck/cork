import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function readParts(parts) {
  return parts
    .map((relPath) => fs.readFileSync(path.join(rootDir, relPath), 'utf-8'))
    .join('\n');
}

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

function roundedRectCoverage(px, py, x, y, w, h, r, scale) {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const hx = w / 2 - r;
  const hy = h / 2 - r;
  const dx = Math.max(Math.abs(px - cx) - hx, 0);
  const dy = Math.max(Math.abs(py - cy) - hy, 0);
  const distUnits = Math.hypot(dx, dy) - r;
  const distPx = distUnits * scale;
  return Math.max(0, Math.min(1, 0.5 - distPx));
}

function generateCorkPng(size) {
  const scale = size / 32;
  const raw = Buffer.allocUnsafe(size * (1 + size * 4));

  const bars = [
    { x: 6, y: 7, w: 5.5, h: 18, r: 1.8, opacity: 1.0 },
    { x: 13.25, y: 7, w: 5.5, h: 12.5, r: 1.8, opacity: 0.88 },
    { x: 20.5, y: 7, w: 5.5, h: 15.5, r: 1.8, opacity: 0.76 },
  ];

  for (let y = 0; y < size; y++) {
    const rowOffset = y * (1 + size * 4);
    raw[rowOffset] = 0; // filter type 0
    const uy = (y + 0.5) / scale;

    for (let x = 0; x < size; x++) {
      const ux = (x + 0.5) / scale;
      const bgCov = roundedRectCoverage(ux, uy, 0, 0, 32, 32, 8, scale);

      let r = 94;
      let g = 106;
      let b = 210;
      const a = Math.round(bgCov * 255);

      if (bgCov > 0) {
        let fgAlpha = 0;
        for (const bar of bars) {
          const cov = roundedRectCoverage(ux, uy, bar.x, bar.y, bar.w, bar.h, bar.r, scale);
          if (cov > 0) {
            fgAlpha = Math.max(fgAlpha, cov * bar.opacity);
          }
        }
        if (fgAlpha > 0) {
          r = Math.round(r * (1 - fgAlpha) + 255 * fgAlpha);
          g = Math.round(g * (1 - fgAlpha) + 255 * fgAlpha);
          b = Math.round(b * (1 - fgAlpha) + 255 * fgAlpha);
        }
      } else {
        r = 0;
        g = 0;
        b = 0;
      }

      const pxOffset = rowOffset + 1 + x * 4;
      raw[pxOffset] = r;
      raw[pxOffset + 1] = g;
      raw[pxOffset + 2] = b;
      raw[pxOffset + 3] = a;
    }
  }

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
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

async function build() {
  const templatePath = path.join(rootDir, 'src/ui/index.html');
  const template = fs.readFileSync(templatePath, 'utf-8');

  const cssMarker = '/* __INLINE_CSS__ */';
  const jsMarker = '/* __INLINE_JS__ */';

  if (!template.includes(cssMarker)) {
    throw new Error(`Missing ${cssMarker} placeholder in src/ui/index.html`);
  }
  if (!template.includes(jsMarker)) {
    throw new Error(`Missing ${jsMarker} placeholder in src/ui/index.html`);
  }

  const concatenatedCss = readParts([
    'src/ui/styles/base.css',
    'src/ui/styles/views.css',
    'src/ui/styles/modals.css',
    'src/ui/styles/annotator.css',
  ]);

  const concatenatedJs = readParts([
    'src/ui/scripts/state.js',
    'src/ui/scripts/render.js',
    'src/ui/scripts/interactions.js',
    'src/ui/scripts/sync-wizard.js',
    'src/ui/scripts/annotator.js',
    'src/ui/scripts/main.js',
  ]);

  try {
    new vm.Script(concatenatedJs, { filename: 'cork-ui.js' });
  } catch (err) {
    console.error('Frontend JavaScript syntax validation failed:');
    console.error(err);
    process.exit(1);
  }

  const assembledHtml = template
    .replace(cssMarker, () => concatenatedCss)
    .replace(jsMarker, () => concatenatedJs);

  // Mobile PWA bundle
  const mobileTemplatePath = path.join(rootDir, 'src/mobile/index.html');
  const mobileTemplate = fs.readFileSync(mobileTemplatePath, 'utf-8');
  const mobileCssMarker = '/* __INLINE_MOBILE_CSS__ */';
  const mobileJsMarker = '/* __INLINE_MOBILE_JS__ */';

  if (!mobileTemplate.includes(mobileCssMarker)) {
    throw new Error(`Missing ${mobileCssMarker} placeholder in src/mobile/index.html`);
  }
  if (!mobileTemplate.includes(mobileJsMarker)) {
    throw new Error(`Missing ${mobileJsMarker} placeholder in src/mobile/index.html`);
  }

  const jsQrBundle = await esbuild.build({
    stdin: {
      contents: "import jsQR from 'jsqr'; export default jsQR;",
      resolveDir: rootDir,
      loader: 'js',
    },
    bundle: true,
    minify: true,
    write: false,
    format: 'iife',
    globalName: '__corkJsQrMod',
    platform: 'browser',
  });
  const jsQrSnippet =
    jsQrBundle.outputFiles[0].text +
    '\nvar jsQR = typeof __corkJsQrMod === "function" ? __corkJsQrMod : (__corkJsQrMod && (__corkJsQrMod.default || __corkJsQrMod));\n';

  const mobileCss = readParts(['src/mobile/styles/mobile.css']);
  const mobileJs =
    jsQrSnippet +
    '\n' +
    readParts([
      'src/mobile/scripts/sync.js',
      'src/mobile/scripts/app.js',
    ]);
  const mobileSw = fs.readFileSync(path.join(rootDir, 'src/mobile/sw.js'), 'utf-8');

  try {
    new vm.Script(mobileJs, { filename: 'cork-mobile.js' });
    new vm.Script(mobileSw, { filename: 'cork-mobile-sw.js' });
  } catch (err) {
    console.error('Mobile PWA JavaScript syntax validation failed:');
    console.error(err);
    process.exit(1);
  }

  const assembledMobileHtml = mobileTemplate
    .replace(mobileCssMarker, () => mobileCss)
    .replace(mobileJsMarker, () => mobileJs);

  const icon192 = generateCorkPng(192);
  const icon512 = generateCorkPng(512);

  const distDir = path.join(rootDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'ui.html'), assembledHtml, 'utf-8');
  fs.writeFileSync(path.join(distDir, 'mobile.html'), assembledMobileHtml, 'utf-8');
  fs.writeFileSync(path.join(distDir, 'mobile-sw.js'), mobileSw, 'utf-8');
  fs.writeFileSync(path.join(distDir, 'icon-192.png'), icon192);
  fs.writeFileSync(path.join(distDir, 'icon-512.png'), icon512);

  // Static GitHub Pages bundle for zero-server Mobile PWA hosting
  const pagesDir = path.join(distDir, 'mobile-pages');
  fs.mkdirSync(pagesDir, { recursive: true });
  const pagesManifest = JSON.stringify(
    {
      name: 'cork',
      short_name: 'cork',
      description: 'Local-first Kanban board & agent backlog mobile companion',
      start_url: './',
      scope: './',
      display: 'standalone',
      background_color: '#f6f7f9',
      theme_color: '#5e6ad2',
      icons: [
        { src: './icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
        { src: './icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
        { src: './icon.svg', sizes: 'any', type: 'image/svg+xml' },
      ],
    },
    null,
    2
  );
  const pagesIconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect width="32" height="32" rx="8" fill="#5e6ad2"/>
  <rect x="6" y="7" width="5.5" height="18" rx="1.8" fill="#fff"/>
  <rect x="13.25" y="7" width="5.5" height="12.5" rx="1.8" fill="#fff" opacity="0.88"/>
  <rect x="20.5" y="7" width="5.5" height="15.5" rx="1.8" fill="#fff" opacity="0.76"/>
</svg>
`;
  fs.writeFileSync(path.join(pagesDir, 'index.html'), assembledMobileHtml, 'utf-8');
  fs.writeFileSync(path.join(pagesDir, 'sw.js'), mobileSw, 'utf-8');
  fs.writeFileSync(path.join(pagesDir, 'manifest.json'), pagesManifest, 'utf-8');
  fs.writeFileSync(path.join(pagesDir, 'icon.svg'), pagesIconSvg, 'utf-8');
  fs.writeFileSync(path.join(pagesDir, 'icon-192.png'), icon192);
  fs.writeFileSync(path.join(pagesDir, 'icon-512.png'), icon512);
  fs.writeFileSync(path.join(pagesDir, '.nojekyll'), '', 'utf-8');

  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8'));
  const pkgVersion = typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0';
  const tsFiles = fs
    .readdirSync(path.join(rootDir, 'src'))
    .filter((name) => name.endsWith('.ts'))
    .sort();
  const buildHasher = crypto.createHash('sha256');
  buildHasher.update(pkgVersion);
  buildHasher.update('\0');
  buildHasher.update(assembledHtml);
  buildHasher.update('\0');
  buildHasher.update(assembledMobileHtml);
  buildHasher.update('\0');
  buildHasher.update(mobileSw);
  for (const tsFile of tsFiles) {
    buildHasher.update('\0');
    buildHasher.update(tsFile);
    buildHasher.update('\0');
    buildHasher.update(fs.readFileSync(path.join(rootDir, 'src', tsFile), 'utf-8'));
  }
  const buildId = `${pkgVersion}-${buildHasher.digest('hex').slice(0, 8)}`;

  const cliOutfile = path.join(distDir, 'cli.js');
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src/cli.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: cliOutfile,
    define: {
      __CORK_VERSION__: JSON.stringify(pkgVersion),
      __CORK_BUILD_ID__: JSON.stringify(buildId),
      __CORK_UI_HTML__: JSON.stringify(assembledHtml),
      __CORK_MOBILE_HTML__: JSON.stringify(assembledMobileHtml),
      __CORK_MOBILE_SW__: JSON.stringify(mobileSw),
      __CORK_MOBILE_ICON_192__: JSON.stringify(icon192.toString('base64')),
      __CORK_MOBILE_ICON_512__: JSON.stringify(icon512.toString('base64')),
    },
  });

  if (process.platform !== 'win32') {
    fs.chmodSync(cliOutfile, 0o755);
  }
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
