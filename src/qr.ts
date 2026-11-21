import { renderSVG, renderUnicodeCompact } from 'uqr';

/**
 * Render a clean SVG QR code with a white quiet zone and crisp module edges
 * so it scans reliably in both light and dark UI themes.
 */
export function renderQrSvg(text: string): string {
  const raw = renderSVG(text, {
    ecc: 'M',
    border: 2,
    pixelSize: 10,
    whiteColor: '#ffffff',
    blackColor: '#111827',
  });
  return raw.replace(
    '<svg ',
    '<svg shape-rendering="crispEdges" role="img" aria-label="Mobile pairing QR code" '
  );
}

/**
 * Render a compact Unicode half-block QR code for terminal output.
 */
export function renderQrTerminal(text: string): string {
  const rendered = renderUnicodeCompact(text, {
    ecc: 'M',
    border: 2,
  });
  return rendered
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n');
}
