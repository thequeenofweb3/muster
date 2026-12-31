// SPDX-License-Identifier: Apache-2.0
/**
 * The Muster mark: an m in three separate pieces. One has slipped, the other
 * two still stand. Same paths as docs/brand/mark-on-light.svg, cropped to the
 * shape and coloured from the theme. Decorative: the name always sits beside it.
 */
export function Mark({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="45 62 422 388" className={className}>
      <path className="fill-ink" d="M45 62h90v340h-90ZM157 62H185a116 116 0 0 1 116 116V402h-90V178a26 26 0 0 0 -26 -26H157Z" />
      <path className="fill-accent" d="M323 110H351a116 116 0 0 1 116 116V450h-90V226a26 26 0 0 0 -26 -26H323Z" />
    </svg>
  );
}
