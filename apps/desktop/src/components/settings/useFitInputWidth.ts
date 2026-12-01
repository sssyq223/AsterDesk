/**
 * Widths a text input to its own value.
 *
 * A settings row gives each control a fixed column, which suits a select whose
 * options are short and known. A URL is not: a fixed column leaves dead space
 * after a short address and clips a long one. This measures the value and
 * clamps the result, so the field hugs its content and still stops at the width
 * the row can spare.
 */
import { useCallback } from "react";

/** Clamps a measured text width, plus its padding and border, to a range. */
export function fitWidth(
  measured: number,
  chrome: number,
  { min, max }: { min: number; max: number },
): number {
  const wanted = Math.ceil(measured + chrome);
  return Math.max(min, Math.min(wanted, max));
}

/* One canvas for every caller: a 2D context per keystroke is waste. */
let measureContext2d: CanvasRenderingContext2D | null | undefined;

function measureContext(font: string) {
  if (measureContext2d === undefined) {
    const canvas = typeof document === "undefined" ? null : document.createElement("canvas");
    measureContext2d = canvas?.getContext("2d") ?? null;
  }
  if (measureContext2d) measureContext2d.font = font;
  return measureContext2d;
}

export function useFitInputWidth(
  value: string,
  { min = 180, max = 420 }: { min?: number; max?: number } = {},
) {
  const apply = useCallback(
    (input: HTMLInputElement) => {
      const style = window.getComputedStyle(input);
      const context = measureContext(
        `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`,
      );
      if (!context) return;
      /* An empty field still has to show its placeholder. */
      const text = value || input.placeholder;
      const chrome =
        parseFloat(style.paddingLeft) +
        parseFloat(style.paddingRight) +
        parseFloat(style.borderLeftWidth) +
        parseFloat(style.borderRightWidth);
      input.style.width = `${fitWidth(context.measureText(text).width, chrome, { min, max })}px`;
    },
    [min, max, value],
  );

  /* A callback ref, not an effect over a stored ref: the row re-mounts when the
     page switches connection type, and a new node starts without an inline
     width. React re-attaches this callback whenever the value changes, so both
     a fresh node and a new value get measured. */
  return useCallback(
    (input: HTMLInputElement | null) => {
      if (input) apply(input);
    },
    [apply],
  );
}
