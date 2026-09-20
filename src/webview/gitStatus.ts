import type { GitStatus } from '../shared/protocol.js';

/** Per-node code for a status, so the render path reads a byte rather than a string. */
export const STATUS_CODE: Record<GitStatus, number> = { A: 1, M: 2, D: 3, R: 4 };
export const STATUS_DELETED = STATUS_CODE.D;

/** More than any real working tree; a bound on what the host can make the page hold. */
export const MAX_STATUSES = 100_000;

export interface StatusLook {
  letter: string;
  /** The file's name, in this colour. */
  text: string;
  /** Behind the white letter of the badge after the name. */
  badge: string;
}

/**
 * Colours for each status, by code.
 *
 * Fixed rather than taken from the theme's git decoration colours. Names on the map are
 * drawn light, over a dark rim, whatever the theme, and a light theme's decoration
 * colours are dark enough to disappear against that rim. The badge backgrounds are
 * deeper than the text colours so the white letter on them stays readable.
 */
export const STATUS_LOOK: Readonly<Record<number, StatusLook>> = {
  1: { letter: 'A', text: '#7ee787', badge: '#2ea043' },
  2: { letter: 'M', text: '#f2cc60', badge: '#b7860b' },
  3: { letter: 'D', text: '#ff7b72', badge: '#da3633' },
  // A rename is a change to where a file is, so it shares the modified colours.
  4: { letter: 'R', text: '#f2cc60', badge: '#b7860b' },
};
