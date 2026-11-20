import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function readParts(parts) {
  return parts
    .map((relPath) => fs.readFileSync(path.join(rootDir, relPath), 'utf-8'))
    .join('\n');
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
  ]);

  const concatenatedJs = readParts([
    'src/ui/scripts/state.js',
    'src/ui/scripts/render.js',
    'src/ui/scripts/interactions.js',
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

  const distDir = path.join(rootDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'ui.html'), assembledHtml, 'utf-8');

  const cliOutfile = path.join(distDir, 'cli.js');
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src/cli.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: cliOutfile,
    define: {
      __CORK_UI_HTML__: JSON.stringify(assembledHtml),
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
