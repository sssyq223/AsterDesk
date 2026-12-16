import type { DetailedHTMLProps, HTMLAttributes } from "react";

export type DotMascotState = "waiting" | "thinking" | "replying";
export type DotMascotReaction = "received" | "curious" | "shy" | "cheer";

type DotMascotAttributes = DetailedHTMLProps<
  HTMLAttributes<HTMLElement>,
  HTMLElement
> & {
  state?: DotMascotState;
  size?: number | string;
  label?: string;
  decorative?: boolean | "";
  reaction?: DotMascotReaction;
  "drowsy-after"?: number | string;
  "no-follow"?: boolean | "";
};

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "dot-mascot": DotMascotAttributes;
    }
  }
}

/** Imperative surface exposed by the registered <dot-mascot> element. */
export type DotMascotElement = HTMLElement & {
  state: DotMascotState;
  celebrate(duration?: number): void;
  react(type: DotMascotReaction, duration?: number): boolean;
  drowse(): boolean;
  wake(): boolean;
};

export {};
