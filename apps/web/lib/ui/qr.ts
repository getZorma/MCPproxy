import { encode } from 'uqr';

export interface QrPath {
  /** Side length in modules, quiet zone included. */
  size: number;
  /** SVG path data: one `M x y h1 v1 h-1 z` square per dark module (coordinates include the quiet zone). */
  d: string;
}

/**
 * Lays out a QR code as a single SVG path, computed locally (nothing leaves the server).
 * `border` is the quiet zone in modules; scanners need at least four.
 */
export function qrPath(text: string, border = 4): QrPath {
  const modules = encode(text, { ecc: 'M', border: 0 }).data;
  const size = modules.length + border * 2;
  const parts: string[] = [];
  modules.forEach((row, y) => {
    // Merge horizontal runs into one rectangle each to keep the markup small.
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x++;
        continue;
      }
      let end = x;
      while (end < row.length && row[end]) end++;
      parts.push(`M${x + border} ${y + border}h${end - x}v1h-${end - x}z`);
      x = end;
    }
  });
  return { size, d: parts.join('') };
}
