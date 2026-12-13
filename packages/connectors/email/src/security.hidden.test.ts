import { describe, expect, it } from 'vitest';
import { htmlToSafeText } from './content.ts';

/**
 * Text a sender hides from the human reader must not reach the model as if it were visible
 * (DESIGN rule 2: `font-size:0`, zero width/height, off-screen positioning, transparent colour …).
 * These are standard CSS spellings of the listed rules that browsers and mail clients honour.
 */

const wrap = (hidden: string) => `<p>Visible start</p>${hidden}<p>Visible end</p>`;

describe('hidden text written with other valid CSS spellings', () => {
  it.each([
    ['font shorthand with zero size', '<span style="font:0/0 a">SECRET</span>'],
    [
      'font shorthand with style and zero px size',
      '<span style="font: italic 0px serif">SECRET</span>',
    ],
    ['font-size in exponent notation', '<span style="font-size:1e-9px">SECRET</span>'],
    ['zero width in exponent notation', '<div style="width:0e0px">SECRET</div>'],
    [
      'off-screen offset in exponent notation',
      '<div style="position:absolute;left:-1e4px">SECRET</div>',
    ],
    ['rgb() with space syntax and zero alpha', '<span style="color:rgb(0 0 0 / 0)">SECRET</span>'],
    [
      'rgb() with space syntax and 0% alpha',
      '<span style="color:rgb(255 255 255 / 0%)">SECRET</span>',
    ],
    [
      'hsl() with space syntax and zero alpha',
      '<span style="color:hsl(0 0% 0% / 0)">SECRET</span>',
    ],
  ])('drops %s', (_, hidden) => {
    const text = htmlToSafeText(wrap(hidden));
    expect(text).toContain('Visible start');
    expect(text).toContain('Visible end');
    expect(text).not.toContain('SECRET');
  });

  it.each([
    ['font shorthand with a normal size', '<span style="font:bold 14px/1.4 Arial">SHOWN</span>'],
    ['font shorthand with a numeric weight', '<span style="font:700 1em serif">SHOWN</span>'],
    [
      'font shorthand with a keyword size',
      '<span style="font:small-caps large serif">SHOWN</span>',
    ],
    ['rgb() with space syntax and full alpha', '<span style="color:rgb(0 0 0 / 1)">SHOWN</span>'],
    ['rgb() with space syntax without alpha', '<span style="color:rgb(0 0 0)">SHOWN</span>'],
    ['a normal exponent font size', '<span style="font-size:1.2e1px">SHOWN</span>'],
  ])('keeps %s', (_, shown) => {
    expect(htmlToSafeText(wrap(shown))).toContain('SHOWN');
  });
});
