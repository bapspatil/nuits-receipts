// Dark mode follows prefers-color-scheme: every semantic name has a dark
// value, every text pairing on it measures AA or better, and the page carries
// a theme-color for each scheme. The palette lives in src/tokens.json.
import { expect, test } from 'vitest';
import { TOKENS_CSS } from '../src/tokens';
import tokens from '../src/tokens.json' with { type: 'json' };
import { request } from './helpers';

const dark = tokens.dark as Record<string, string>;
const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const luminance = (hex: string) => {
  const [r, g, b] = channels(hex).map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const ratio = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};
const over = (top: string, alpha: number, under: string) => {
  const [a, b] = [channels(top), channels(under)];
  return (
    '#' +
    a
      .map((v, i) =>
        Math.round(v * alpha + b[i]! * (1 - alpha))
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  );
};

const SURFACES = [
  'surface-page',
  'surface-raised',
  'surface-field',
  'surface-sunken',
  'surface-accent-quiet',
  'surface-tab',
  'danger-surface',
  'success-surface',
  'warn-surface',
  'info-surface',
] as const;

test('the stylesheet carries the dark block with every working surface in it', () => {
  expect(TOKENS_CSS).toContain('@media(prefers-color-scheme:dark)');
  for (const name of [
    ...SURFACES,
    'text',
    'text-muted',
    'text-on-accent',
    'border',
    'border-strong',
    'accent',
    'accent-hover',
    'danger',
    'success',
    'warn',
    'info',
    'focus-ring',
    'glass',
    'glass-border',
    'shadow-raised',
    'shadow-glass',
  ])
    expect(TOKENS_CSS, name).toContain(`--${name}:`);
});

test('every text pairing on the dark surfaces measures at least AA', () => {
  for (const surface of SURFACES) {
    expect(ratio(dark['text']!, dark[surface]!), `text on ${surface}`).toBeGreaterThanOrEqual(4.5);
    expect(ratio(dark['text-muted']!, dark[surface]!), `muted on ${surface}`).toBeGreaterThanOrEqual(4.5);
  }
  for (const [fg, bg] of [
    ['accent', 'surface-page'],
    ['accent', 'surface-raised'],
    ['danger', 'surface-raised'],
    ['danger', 'danger-surface'],
    ['success', 'surface-raised'],
    ['success', 'success-surface'],
    ['warn', 'surface-raised'],
    ['warn', 'warn-surface'],
    ['info', 'surface-raised'],
    ['info', 'info-surface'],
  ] as const)
    expect(ratio(dark[fg]!, dark[bg]!), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  expect(ratio(dark['text-on-accent']!, dark['accent']!)).toBeGreaterThanOrEqual(4.5);
  expect(ratio(dark['text-on-accent']!, dark['accent-hover']!)).toBeGreaterThanOrEqual(4.5);
  // Field outlines are indicators, so 3:1 is their bar.
  expect(ratio(dark['border-strong']!, dark['surface-raised']!)).toBeGreaterThanOrEqual(3);
  expect(ratio(dark['border-strong']!, dark['surface-page']!)).toBeGreaterThanOrEqual(3);
  // Glass over the darkest and the raised surface underneath it.
  for (const surface of ['surface-page', 'surface-raised'] as const) {
    const glass = over('#221E19', 0.88, dark[surface]!);
    for (const fg of ['text', 'text-muted', 'accent', 'success'] as const)
      expect(ratio(dark[fg]!, glass), `${fg} on glass over ${surface}`).toBeGreaterThanOrEqual(4.5);
  }
});

test('pages carry a theme-color for each scheme', async () => {
  const html = await (await request('/help')).text();
  expect(html).toContain('<meta name="theme-color" media="(prefers-color-scheme: light)" content="#F3EDE2">');
  expect(html).toContain('<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#171410">');
});
