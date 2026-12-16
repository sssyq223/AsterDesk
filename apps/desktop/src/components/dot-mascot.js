/* <dot-mascot> — reusable minimalist line mascot for AsterDesk's assistant.
 *
 * Attributes:
 *   state="waiting|thinking|replying"           visual/ext behaviour (default waiting)
 *   size="<px>"                                  shorthand for --dot-mascot-size
 *   label="..."                                  accessible name (default "Dot")
 *   decorative                                   aria-hidden, no role (use next to text)
 *   reaction="received|curious|shy|cheer"        one-shot reaction; auto-clears
 *   drowsy-after="<ms>"                          idle time before drowsy (default 30000, 0 = off)
 *   no-follow                                    disable pointer-proximity eye follow
 * Methods:
 *   celebrate(duration?)                         short hop + happy eyes + sparkles
 *   react(type, duration?)                       one-shot reaction (same types as above)
 *   drowse() / wake()                            force / leave drowsy state
 * CSS custom properties:
 *   --dot-mascot-size, --dot-mascot-ink, --dot-mascot-shadow
 */
(() => {
  if (customElements.get("dot-mascot")) return;

  const TEMPLATE = document.createElement("template");
  TEMPLATE.innerHTML = `
    <style>
      :host {
        display: inline-block;
        width: var(--dot-mascot-size, 200px);
        height: var(--dot-mascot-size, 200px);
        line-height: 0;
        vertical-align: middle;
        --_ink: var(--dot-mascot-ink, #1d1e22);
        --_shadow: var(--dot-mascot-shadow, rgba(29, 30, 34, .17));
      }
      .mascot { display: block; width: 100%; height: 100%; overflow: visible; }

      /* Invisible tap target over the cloud body. The host box stays
         click-through (pointer-events: none from the slot), so only the
         cloud silhouette catches a click and plays the happy hop. */
      .m-hit {
        fill: transparent;
        stroke: none;
        pointer-events: all;
        cursor: pointer;
      }

      .m-stroke {
        fill: none;
        stroke: var(--_ink);
        stroke-width: 6;
        stroke-linecap: round;
        stroke-linejoin: round;
        transition: stroke .3s ease;
      }
      .eye {
        fill: var(--_ink);
        transition: fill .3s ease, transform .32s ease;
      }
      .m-shadow {
        fill: var(--_shadow);
        filter: blur(4px);
        transform-box: fill-box;
        transform-origin: 50% 50%;
        animation: shadow-breathe 4.8s cubic-bezier(.45, .05, .55, .95) infinite;
        transition: fill .3s ease;
      }

      .m-sway {
        transform-origin: 100px 145px;
        animation: idle-sway 8s cubic-bezier(.45, .05, .55, .95) infinite;
      }
      .m-lean { transform-origin: 100px 145px; }
      .m-breathe {
        transform-origin: 100px 145px;
        animation: breathe 4.8s cubic-bezier(.45, .05, .55, .95) infinite;
      }

      @keyframes idle-sway {
        0%, 100% { transform: translateX(0) rotate(0deg); }
        25% { transform: translateX(2.4px) rotate(1.25deg); }
        50% { transform: translateX(0) rotate(0deg); }
        75% { transform: translateX(-2.4px) rotate(-1.25deg); }
      }
      @keyframes breathe {
        0%, 100% { transform: translateY(0) rotate(0deg) scale(1, 1); }
        28% { transform: translateY(-0.8px) rotate(-0.35deg) scale(0.988, 1.03); }
        52% { transform: translateY(0.4px) rotate(0.1deg) scale(1.012, 0.988); }
        76% { transform: translateY(-0.25px) rotate(0.3deg) scale(0.996, 1.012); }
      }
      @keyframes shadow-breathe {
        0%, 100% { transform: scale(1); opacity: 1; }
        28% { transform: scale(.93); opacity: .84; }
        52% { transform: scale(1.05); opacity: 1; }
        76% { transform: scale(.96); opacity: .92; }
      }

      .m-gaze { transition: transform .16s ease-out; }

      .eye {
        transform-box: fill-box;
        transform-origin: 50% 50%;
        animation: blink 4.8s cubic-bezier(.37, 0, .63, 1) infinite;
      }
      @keyframes blink {
        0%, 74%, 86%, 100% { transform: scaleY(1); }
        78%, 82% { transform: scaleY(0.08); }
      }

      .eyes-open, .eyes-happy { transition: opacity .12s ease; }
      .eyes-happy { opacity: 0; }
      .eyes-happy path {
        fill: none;
        stroke: var(--_ink);
        stroke-width: 5.4;
        stroke-linecap: round;
        stroke-linejoin: round;
        transition: stroke .3s ease;
      }
      .mascot.is-celebrating .eyes-open { opacity: 0; }
      .mascot.is-celebrating .eyes-happy { opacity: 1; }

      /* ---------- thinking ---------- */
      :host([state="thinking"]) .m-sway {
        animation: think-sway 7.6s cubic-bezier(.45, .05, .55, .95) infinite;
      }
      :host([state="thinking"]) .m-breathe { animation-duration: 5.8s; }
      :host([state="thinking"]) .m-shadow { animation-duration: 5.8s; }
      :host([state="thinking"]) .m-eyes {
        animation: think-eyes 5.6s cubic-bezier(.45, .05, .55, .95) infinite;
      }
      @keyframes think-sway {
        0%, 100% { transform: translateX(0) rotate(0deg); }
        32% { transform: translateX(-2px) rotate(-1.4deg); }
        68% { transform: translateX(2px) rotate(1.4deg); }
      }
      @keyframes think-eyes {
        0%, 100% { transform: translate(0, 0); }
        12%, 28% { transform: translate(-3.2px, -2.6px); }
        42%, 58% { transform: translate(3.2px, -2.6px); }
        72%, 84% { transform: translate(0, -1.4px); }
      }
      .m-thought { opacity: 0; transition: opacity .25s ease; }
      :host([state="thinking"]) .m-thought { opacity: 1; }
      .m-thought circle {
        fill: var(--_ink);
        opacity: .32;
        transform-box: fill-box;
        transform-origin: 50% 50%;
        transition: fill .3s ease;
      }
      :host([state="thinking"]) .m-thought circle {
        animation: thought 1.95s ease-in-out infinite;
      }
      .m-thought circle:nth-child(2) { animation-delay: .18s; }
      .m-thought circle:nth-child(3) { animation-delay: .36s; }
      @keyframes thought {
        0%, 100% { opacity: .18; transform: translateY(3px) scale(.75); }
        35%, 55% { opacity: 1; transform: translateY(-1px) scale(1); }
      }

      /* ---------- replying ---------- */
      :host([state="replying"]) .m-sway { animation: none; }
      :host([state="replying"]) .m-lean {
        animation: reply-nod 2.4s cubic-bezier(.4, .05, .5, .95) infinite;
      }
      :host([state="replying"]) .m-breathe { animation-duration: 3.4s; }
      :host([state="replying"]) .m-shadow { animation-duration: 3.4s; }
      @keyframes reply-nod {
        0%, 100% { transform: translateY(0) rotate(0deg); }
        24% { transform: translateY(1.7px) rotate(.3deg); }
        50% { transform: translateY(-1.5px) rotate(-.25deg); }
        74% { transform: translateY(.7px) rotate(.1deg); }
      }
      .m-mouth { opacity: 0; transition: opacity .18s ease; }
      :host([state="replying"]) .m-mouth { opacity: 1; }
      .m-mouth-shape {
        fill: var(--_ink);
        transform-box: fill-box;
        transform-origin: 50% 50%;
        transition: fill .3s ease;
      }
      :host([state="replying"]) .m-mouth-shape {
        animation: talk .42s ease-in-out alternate infinite;
      }
      @keyframes talk {
        from { transform: scale(.84, .42); }
        to { transform: scale(1.02, 1.5); }
      }
      .m-sound { opacity: 0; transition: opacity .18s ease; }
      :host([state="replying"]) .m-sound { opacity: 1; }
      .m-sound path {
        fill: none;
        stroke: var(--_ink);
        stroke-width: 4.6;
        stroke-linecap: round;
        transform-box: fill-box;
        transform-origin: 50% 50%;
        transition: stroke .3s ease;
      }
      :host([state="replying"]) .m-sound path {
        animation: sound 1.2s ease-in-out infinite;
      }
      .m-sound path:nth-child(2) { animation-delay: .16s; }
      .m-sound path:nth-child(3) { animation-delay: .32s; }
      @keyframes sound {
        0%, 100% { opacity: 0; transform: translateX(-3px) scale(.8); }
        30%, 58% { opacity: 1; transform: translateX(2px) scale(1); }
      }

      /* ---------- celebrate ---------- */
      .m-hop { transform-origin: 100px 145px; }
      .m-sparkles path {
        fill: none;
        stroke: var(--_ink);
        stroke-width: 4.6;
        stroke-linecap: round;
        opacity: 0;
        transform-box: fill-box;
        transform-origin: 50% 50%;
        transition: stroke .3s ease;
      }
      .mascot.is-celebrating .m-hop { animation: hop .78s cubic-bezier(.3, .7, .35, 1); }
      .mascot.is-celebrating .m-sparkles path { animation: spark .72s ease-out both; }
      .mascot.is-celebrating .m-sparkles path:nth-child(2) { animation-delay: .05s; }
      .mascot.is-celebrating .m-sparkles path:nth-child(3) { animation-delay: .02s; }
      @keyframes hop {
        0% { transform: translateY(0) scale(1, 1); }
        16% { transform: translateY(1.5px) scale(1.035, .945); }
        48% { transform: translateY(-13px) scale(.965, 1.055); }
        74% { transform: translateY(0.8px) scale(1.025, .975); }
        88% { transform: translateY(0) scale(.992, 1.008); }
        100% { transform: translateY(0) scale(1, 1); }
      }
      @keyframes spark {
        0% { opacity: 0; transform: scale(.4) translateY(4px); }
        28% { opacity: 1; }
        100% { opacity: 0; transform: scale(1.02) translateY(-6px); }
      }

      /* ---------- reactions (short overlays on top of any state) ---------- */
      .m-check, .m-question {
        opacity: 0;
        transform-box: fill-box;
        transform-origin: 50% 50%;
      }
      .m-check path, .m-question path {
        fill: none;
        stroke: var(--_ink);
        stroke-width: 4.6;
        stroke-linecap: round;
        stroke-linejoin: round;
        transition: stroke .3s ease;
      }
      .m-question circle { fill: var(--_ink); transition: fill .3s ease; }
      .m-blush ellipse {
        fill: var(--_ink);
        opacity: 0;
        transition: fill .3s ease;
      }

      .mascot.is-reacting .m-lean,
      .mascot.is-reacting .m-eyes { animation: none; }
      .mascot.is-reacting .m-mouth,
      .mascot.is-reacting .m-sound,
      .mascot.is-reacting .m-thought { opacity: 0; }

      .mascot.is-reacting[data-reaction="received"] .eyes-open,
      .mascot.is-reacting[data-reaction="cheer"] .eyes-open { opacity: 0; }
      .mascot.is-reacting[data-reaction="received"] .eyes-happy,
      .mascot.is-reacting[data-reaction="cheer"] .eyes-happy { opacity: 1; }

      .mascot.is-reacting[data-reaction="received"] .m-lean {
        animation: nod-yes .95s cubic-bezier(.37, 0, .63, 1);
      }
      .mascot.is-reacting[data-reaction="received"] .m-check {
        animation: pop-mark .95s cubic-bezier(.2, .7, .3, 1) both;
      }
      .mascot.is-reacting[data-reaction="curious"] .m-lean {
        animation: tilt-curious 1.25s cubic-bezier(.3, .05, .3, 1);
      }
      .mascot.is-reacting[data-reaction="curious"] .m-eyes {
        animation: curious-eyes 1.25s cubic-bezier(.3, .05, .3, 1);
      }
      .mascot.is-reacting[data-reaction="curious"] .m-question {
        animation: pop-mark 1.25s cubic-bezier(.2, .7, .3, 1) both;
      }
      .mascot.is-reacting[data-reaction="shy"] .m-lean {
        animation: shy-tuck 1.25s cubic-bezier(.3, .05, .3, 1);
      }
      .mascot.is-reacting[data-reaction="shy"] .m-eyes {
        animation: shy-eyes 1.25s cubic-bezier(.3, .05, .3, 1);
      }
      .mascot.is-reacting[data-reaction="shy"] .m-blush ellipse {
        animation: blush .95s ease both;
      }
      .mascot.is-reacting[data-reaction="cheer"] .m-hop {
        animation: hop .78s cubic-bezier(.3, .7, .35, 1);
      }
      .mascot.is-reacting[data-reaction="cheer"] .m-sparkles path {
        animation: spark .72s ease-out both;
      }
      .mascot.is-reacting[data-reaction="cheer"] .m-sparkles path:nth-child(2) { animation-delay: .05s; }
      .mascot.is-reacting[data-reaction="cheer"] .m-sparkles path:nth-child(3) { animation-delay: .02s; }

      @keyframes nod-yes {
        0%, 100% { transform: translateY(0) rotate(0deg); }
        20% { transform: translateY(2.2px) rotate(.4deg); }
        42% { transform: translateY(-.6px) rotate(-.2deg); }
        64% { transform: translateY(1.7px) rotate(.3deg); }
        82% { transform: translateY(-.2px) rotate(0deg); }
      }
      @keyframes tilt-curious {
        0%, 100% { transform: translateX(0) rotate(0deg); }
        18% { transform: translateX(-2.2px) rotate(-5.4deg); }
        32% { transform: translateX(-1.8px) rotate(-4.5deg); }
        64% { transform: translateX(-2.2px) rotate(-5deg); }
        84% { transform: translateX(.6px) rotate(1.1deg); }
      }
      @keyframes curious-eyes {
        0%, 100% { transform: translate(0, 0); }
        18%, 68% { transform: translate(3.2px, -2.7px); }
        86% { transform: translate(-.4px, .4px); }
      }
      @keyframes shy-tuck {
        0%, 100% { transform: translateY(0) scale(1, 1); }
        22%, 70% { transform: translateY(2.4px) scale(.978, .992); }
        86% { transform: translateY(-.4px) scale(1.004, 1.002); }
      }
      @keyframes shy-eyes {
        0%, 100% { transform: translate(0, 0); }
        22%, 70% { transform: translate(2.6px, 2.2px); }
      }
      @keyframes blush {
        0%, 100% { opacity: 0; }
        22%, 72% { opacity: .28; }
      }
      @keyframes pop-mark {
        0% { opacity: 0; transform: translateY(4px) scale(.55); }
        22% { opacity: 1; transform: translateY(0) scale(1.08); }
        36% { transform: translateY(0) scale(1); }
        78% { opacity: 1; transform: translateY(0) scale(1); }
        100% { opacity: 0; transform: translateY(-3px) scale(1); }
      }

      /* ---------- drowsy (long idle in waiting) ---------- */
      .m-zzz path {
        fill: none;
        stroke: var(--_ink);
        stroke-width: 4.2;
        stroke-linecap: round;
        stroke-linejoin: round;
        opacity: 0;
        transform-box: fill-box;
        transform-origin: 50% 50%;
      }
      .mascot.is-drowsy .m-sway { animation-duration: 15s; }
      .mascot.is-drowsy .m-breathe,
      .mascot.is-drowsy .m-shadow { animation-duration: 7.4s; }
      .mascot.is-drowsy .m-lean {
        animation: doze-nod 4.8s cubic-bezier(.45, .05, .55, .95) infinite;
      }
      .mascot.is-drowsy .eye {
        animation: none;
        transform: scaleY(.42);
      }
      .mascot.is-drowsy .m-zzz path { animation: zzz 3.1s ease-in-out infinite; }
      .mascot.is-drowsy .m-zzz path:nth-child(2) { animation-delay: 1.35s; }
      @keyframes doze-nod {
        0%, 100% { transform: translateY(0) rotate(0deg); }
        46% { transform: translateY(2.4px) rotate(2.1deg); }
        58% { transform: translateY(3px) rotate(2.8deg); }
        70% { transform: translateY(.8px) rotate(.6deg); }
      }
      @keyframes zzz {
        0% { opacity: 0; transform: translateY(4px) scale(.72); }
        28% { opacity: .92; transform: translateY(0) scale(1); }
        62% { opacity: .55; transform: translateY(-5px) scale(1.02); }
        100% { opacity: 0; transform: translateY(-10px) scale(1.05); }
      }

      @media (prefers-reduced-motion: reduce) {
        .m-sway, .m-lean, .m-breathe, .eye, .m-shadow, .m-eyes,
        .m-thought circle, .m-mouth-shape, .m-sound path, .m-zzz path,
        .m-check, .m-question, .m-blush ellipse,
        .mascot.is-celebrating .m-hop, .mascot.is-celebrating .m-sparkles path,
        .mascot.is-reacting .m-lean, .mascot.is-reacting .m-eyes,
        .mascot.is-reacting[data-reaction="cheer"] .m-hop,
        .mascot.is-reacting[data-reaction="cheer"] .m-sparkles path {
          animation: none !important;
        }
        .eye, .m-eyes { transform: none !important; }
        :host([state="thinking"]) .m-thought circle { opacity: .85; transform: none; }
        :host([state="replying"]) .m-mouth-shape { transform: scale(.95, .9); }
        :host([state="replying"]) .m-sound path { opacity: .9; transform: none; }
        .mascot.is-celebrating .m-sparkles path { opacity: 0; }
        .mascot.is-reacting[data-reaction="received"] .m-check,
        .mascot.is-reacting[data-reaction="curious"] .m-question { opacity: 1; transform: none; }
        .mascot.is-reacting[data-reaction="shy"] .m-blush ellipse { opacity: .28; }
        .mascot.is-reacting[data-reaction="cheer"] .m-sparkles path { opacity: .78; transform: none; }
        .mascot.is-drowsy .eye { animation: none !important; transform: scaleY(.42) !important; }
        .mascot.is-drowsy .m-zzz path { animation: none !important; opacity: .72; transform: none; }
        .eyes-open, .eyes-happy, .m-mouth, .m-thought, .m-sound { transition: none; }
      }
    </style>
    <svg class="mascot" data-state="waiting" viewBox="0 0 200 200" aria-hidden="true" focusable="false">
      <ellipse class="m-shadow" cx="100" cy="159" rx="37" ry="6.4"/>
      <g class="m-hop">
        <g class="m-sway">
          <g class="m-lean">
            <g class="m-breathe">
              <path class="m-hit" d="M 156.49 95.00 C 155.81 97.45 154.67 99.87 153.48 102.09 C 152.28 104.31 150.54 106.14 149.32 108.34 C 148.10 110.54 146.91 112.95 146.16 115.30 C 145.40 117.65 145.47 120.08 144.80 122.44 C 144.12 124.81 143.29 127.29 142.09 129.52 C 140.89 131.74 139.38 133.95 137.60 135.80 C 135.81 137.65 133.67 139.33 131.39 140.60 C 129.12 141.88 126.68 142.84 123.95 143.45 C 121.22 144.07 117.77 144.31 114.98 144.29 C 112.19 144.28 109.70 143.73 107.21 143.37 C 104.71 143.02 102.40 142.17 100.00 142.17 C 97.60 142.17 95.29 143.02 92.79 143.37 C 90.30 143.73 87.81 144.28 85.02 144.29 C 82.23 144.31 78.78 144.07 76.05 143.45 C 73.32 142.84 70.88 141.88 68.61 140.60 C 66.33 139.33 64.19 137.65 62.40 135.80 C 60.62 133.95 59.11 131.74 57.91 129.52 C 56.71 127.29 55.88 124.81 55.20 122.44 C 54.53 120.08 54.60 117.65 53.84 115.30 C 53.09 112.95 51.90 110.54 50.68 108.34 C 49.46 106.14 47.72 104.31 46.52 102.09 C 45.33 99.87 44.19 97.45 43.51 95.00 C 42.84 92.55 42.41 89.90 42.46 87.37 C 42.51 84.84 42.86 82.33 43.81 79.80 C 44.75 77.27 46.46 74.36 48.14 72.19 C 49.82 70.01 51.80 68.33 53.87 66.74 C 55.94 65.15 58.32 63.86 60.56 62.65 C 62.79 61.44 65.34 60.83 67.28 59.49 C 69.23 58.16 70.56 56.41 72.21 54.63 C 73.85 52.84 75.16 50.73 77.16 48.79 C 79.16 46.86 81.78 44.58 84.20 43.03 C 86.63 41.49 89.10 40.32 91.74 39.52 C 94.37 38.73 97.25 38.26 100.00 38.26 C 102.75 38.26 105.63 38.73 108.26 39.52 C 110.90 40.32 113.37 41.49 115.80 43.03 C 118.22 44.58 120.84 46.86 122.84 48.79 C 124.84 50.73 126.15 52.84 127.79 54.63 C 129.44 56.41 130.77 58.16 132.72 59.49 C 134.66 60.83 137.21 61.44 139.44 62.65 C 141.68 63.86 144.06 65.15 146.13 66.74 C 148.20 68.33 150.18 70.01 151.86 72.19 C 153.54 74.36 155.25 77.27 156.19 79.80 C 157.14 82.33 157.49 84.84 157.54 87.37 C 157.59 89.90 157.16 92.55 156.49 95.00 Z"/>
              <path class="m-stroke" d="M 156.49 95.00 C 155.81 97.45 154.67 99.87 153.48 102.09 C 152.28 104.31 150.54 106.14 149.32 108.34 C 148.10 110.54 146.91 112.95 146.16 115.30 C 145.40 117.65 145.47 120.08 144.80 122.44 C 144.12 124.81 143.29 127.29 142.09 129.52 C 140.89 131.74 139.38 133.95 137.60 135.80 C 135.81 137.65 133.67 139.33 131.39 140.60 C 129.12 141.88 126.68 142.84 123.95 143.45 C 121.22 144.07 117.77 144.31 114.98 144.29 C 112.19 144.28 109.70 143.73 107.21 143.37 C 104.71 143.02 102.40 142.17 100.00 142.17 C 97.60 142.17 95.29 143.02 92.79 143.37 C 90.30 143.73 87.81 144.28 85.02 144.29 C 82.23 144.31 78.78 144.07 76.05 143.45 C 73.32 142.84 70.88 141.88 68.61 140.60 C 66.33 139.33 64.19 137.65 62.40 135.80 C 60.62 133.95 59.11 131.74 57.91 129.52 C 56.71 127.29 55.88 124.81 55.20 122.44 C 54.53 120.08 54.60 117.65 53.84 115.30 C 53.09 112.95 51.90 110.54 50.68 108.34 C 49.46 106.14 47.72 104.31 46.52 102.09 C 45.33 99.87 44.19 97.45 43.51 95.00 C 42.84 92.55 42.41 89.90 42.46 87.37 C 42.51 84.84 42.86 82.33 43.81 79.80 C 44.75 77.27 46.46 74.36 48.14 72.19 C 49.82 70.01 51.80 68.33 53.87 66.74 C 55.94 65.15 58.32 63.86 60.56 62.65 C 62.79 61.44 65.34 60.83 67.28 59.49 C 69.23 58.16 70.56 56.41 72.21 54.63 C 73.85 52.84 75.16 50.73 77.16 48.79 C 79.16 46.86 81.78 44.58 84.20 43.03 C 86.63 41.49 89.10 40.32 91.74 39.52 C 94.37 38.73 97.25 38.26 100.00 38.26 C 102.75 38.26 105.63 38.73 108.26 39.52 C 110.90 40.32 113.37 41.49 115.80 43.03 C 118.22 44.58 120.84 46.86 122.84 48.79 C 124.84 50.73 126.15 52.84 127.79 54.63 C 129.44 56.41 130.77 58.16 132.72 59.49 C 134.66 60.83 137.21 61.44 139.44 62.65 C 141.68 63.86 144.06 65.15 146.13 66.74 C 148.20 68.33 150.18 70.01 151.86 72.19 C 153.54 74.36 155.25 77.27 156.19 79.80 C 157.14 82.33 157.49 84.84 157.54 87.37 C 157.59 89.90 157.16 92.55 156.49 95.00 Z"/>
              <g class="m-eyes">
                <g class="m-gaze">
                  <g class="eyes-open">
                    <rect class="eye" x="77.80" y="84.25" width="9.40" height="17.50" rx="4.70"/>
                    <rect class="eye" x="112.80" y="84.25" width="9.40" height="17.50" rx="4.70"/>
                  </g>
                  <g class="eyes-happy">
                    <path d="M 77.2 94.6 Q 82.5 86.6 87.8 94.6"/>
                    <path d="M 112.2 94.6 Q 117.5 86.6 122.8 94.6"/>
                  </g>
                </g>
              </g>
              <g class="m-blush">
                <ellipse cx="74.5" cy="107" rx="5.6" ry="2.2"/>
                <ellipse cx="125.5" cy="107" rx="5.6" ry="2.2"/>
              </g>
              <g class="m-mouth">
                <ellipse class="m-mouth-shape" cx="100" cy="114.5" rx="5.3" ry="2.7"/>
              </g>
              <g class="m-thought">
                <circle cx="146.5" cy="49" r="2.6"/>
                <circle cx="160" cy="38" r="3.4"/>
                <circle cx="175" cy="25.5" r="4.4"/>
              </g>
              <g class="m-sound">
                <path d="M 159 88 L 166 84"/>
                <path d="M 163 97.5 L 172 95.5"/>
                <path d="M 159.5 107 L 166.5 111"/>
              </g>
              <g class="m-sparkles">
                <path d="M 146.5 45.5 L 153.5 35.5"/>
                <path d="M 156.5 54.5 L 166.5 50.5"/>
                <path d="M 137.5 35.5 L 141.5 26.5"/>
              </g>
              <g class="m-check">
                <path d="M 151 48 L 156.5 53.5 L 167 41"/>
              </g>
              <g class="m-question">
                <path d="M 151 43 C 151 36.2 162 36.2 162 43 C 162 48 156 48 156 54"/>
                <circle cx="156" cy="59.5" r="2.4"/>
              </g>
              <g class="m-zzz">
                <path d="M 160 38 H 172 L 160 50 H 172"/>
                <path d="M 150 52 H 159 L 150 61 H 159"/>
              </g>
            </g>
          </g>
        </g>
      </g>
    </svg>
  `;

  const STATE_ALIASES = {
    waiting: "waiting", idle: "waiting", wait: "waiting",
    thinking: "thinking", think: "thinking",
    replying: "replying", reply: "replying",
  };
  const REACTION_DURATIONS = {
    received: 950,
    curious: 1250,
    shy: 1250,
    cheer: 1000,
  };
  const rand = (min, max) => min + Math.random() * (max - min);
  const px = (n) => n.toFixed(2) + "px";
  const deg = (n) => n.toFixed(2) + "deg";
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

  // How far a waiting glance travels: ~38% small peek, ~34% medium, ~28% full edge.
  function randomStrength() {
    const r = Math.random();
    if (r < 0.38) return rand(0.42, 0.62);
    if (r < 0.72) return rand(0.68, 0.86);
    return rand(0.92, 1.08);
  }

  class DotMascot extends HTMLElement {
    static get observedAttributes() {
      return ["state", "size", "label", "decorative", "reaction", "drowsy-after"];
    }

    constructor() {
      super();
      this.attachShadow({ mode: "open" });
      this.shadowRoot.appendChild(TEMPLATE.content.cloneNode(true));
      this._svg = this.shadowRoot.querySelector(".mascot");
      this._eyes = this.shadowRoot.querySelector(".m-eyes");
      this._gaze = this.shadowRoot.querySelector(".m-gaze");
      this._lean = this.shadowRoot.querySelector(".m-lean");
      this._state = "waiting";
      this._started = false;
      this._gen = 0;
      this._timer = 0;
      this._lookAnims = [];
      this._celebrateTimer = 0;
      this._reactionTimer = 0;
      this._reactionType = "";
      this._drowsy = false;
      this._drowsyTimer = 0;
      this._pointerRaf = 0;
      this._pointerX = 0;
      this._pointerY = 0;
      this._motionQuery = window.matchMedia
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
      this._onVisibility = () => this._handleVisibility();
      this._onMotion = () => this._handleMotionPreference();
      this._onPointerMove = (event) => this._handlePointerMove(event);
      this._onPointerLeave = () => this._handlePointerLeave();
      this._onSelfDown = () => this._handleSelfInteraction();
    }

    connectedCallback() {
      this._applySize();
      this._syncAria();
      document.addEventListener("visibilitychange", this._onVisibility);
      document.addEventListener("mouseleave", this._onPointerLeave);
      window.addEventListener("pointermove", this._onPointerMove, { passive: true });
      window.addEventListener("blur", this._onPointerLeave);
      this.addEventListener("pointerdown", this._onSelfDown);
      if (this._motionQuery) {
        if (this._motionQuery.addEventListener) {
          this._motionQuery.addEventListener("change", this._onMotion);
        } else if (this._motionQuery.addListener) {
          this._motionQuery.addListener(this._onMotion);
        }
      }
      this._started = false;
      this._enter(this._normalizeState());
    }

    disconnectedCallback() {
      document.removeEventListener("visibilitychange", this._onVisibility);
      document.removeEventListener("mouseleave", this._onPointerLeave);
      window.removeEventListener("pointermove", this._onPointerMove);
      window.removeEventListener("blur", this._onPointerLeave);
      this.removeEventListener("pointerdown", this._onSelfDown);
      if (this._motionQuery) {
        if (this._motionQuery.removeEventListener) {
          this._motionQuery.removeEventListener("change", this._onMotion);
        } else if (this._motionQuery.removeListener) {
          this._motionQuery.removeListener(this._onMotion);
        }
      }
      if (this._pointerRaf) {
        cancelAnimationFrame(this._pointerRaf);
        this._pointerRaf = 0;
      }
      this._clearDirector();
      this._started = false;
    }

    attributeChangedCallback(name, _old, value) {
      if (name === "size") {
        this._applySize(value);
        return;
      }
      if (name === "label" || name === "decorative") {
        this._syncAria();
        return;
      }
      if (name === "state" && this.isConnected) {
        const canonical = this._normalizeState();
        if (value !== canonical) {
          this.setAttribute("state", canonical);
          return;
        }
        this._enter(canonical);
        return;
      }
      if (name === "reaction" && this.isConnected) {
        if (value && REACTION_DURATIONS[value]) this.react(value);
        return;
      }
      if (name === "drowsy-after" && this.isConnected) {
        if (this._state === "waiting" && !this._drowsy) this._resetIdleTimer();
      }
    }

    get state() {
      return this._state;
    }

    set state(value) {
      this.setAttribute("state", value);
    }

    celebrate(duration) {
      if (!this._svg || !this.isConnected) return;
      this._wake(true);
      this._resetIdleTimer();
      const hadReaction = !!this._reactionTimer;
      if (hadReaction) {
        this._stopReaction(false);
        if (this._state === "waiting" && !this._drowsy && this._canPlay()) {
          this._scheduleLook(rand(9500, 14500));
        }
      }
      this._svg.classList.remove("is-celebrating");
      void this._svg.getBoundingClientRect();
      this._svg.classList.add("is-celebrating");
      clearTimeout(this._celebrateTimer);
      this._celebrateTimer = setTimeout(() => {
        this._svg.classList.remove("is-celebrating");
        this._celebrateTimer = 0;
      }, typeof duration === "number" ? duration : 800);
    }

    react(type, duration) {
      if (!this.isConnected || !REACTION_DURATIONS[type]) return false;
      this._wake(false);
      this._cancelLook();
      this._stopReaction(false);
      this._clearGaze();
      this._resetIdleTimer();
      this._reactionType = type;
      this._svg.dataset.reaction = type;
      this._svg.classList.add("is-reacting");
      const ms = typeof duration === "number" && duration > 0
        ? duration
        : REACTION_DURATIONS[type];
      this._reactionTimer = setTimeout(() => {
        this._reactionTimer = 0;
        this._stopReaction(true);
      }, ms);
      return true;
    }

    drowse() {
      if (!this.isConnected || this._state !== "waiting") return false;
      if (this._reactionTimer) this._stopReaction(false);
      this._cancelLook();
      this._clearGaze();
      clearTimeout(this._drowsyTimer);
      this._drowsyTimer = 0;
      this._becomeDrowsy(true);
      return this._drowsy;
    }

    wake() {
      if (!this.isConnected) return false;
      const was = this._drowsy;
      this._wake(true);
      this._resetIdleTimer();
      return was;
    }

    _normalizeState() {
      const raw = String(this.getAttribute("state") || "waiting").toLowerCase();
      return STATE_ALIASES[raw] || "waiting";
    }

    _applySize(value) {
      const raw = value == null ? this.getAttribute("size") : value;
      const size = raw == null ? NaN : parseFloat(raw);
      if (Number.isFinite(size) && size > 0) {
        this.style.setProperty("--dot-mascot-size", size + "px");
      } else {
        this.style.removeProperty("--dot-mascot-size");
      }
    }

    _syncAria() {
      if (this.hasAttribute("decorative")) {
        this.setAttribute("aria-hidden", "true");
        this.removeAttribute("role");
        this.removeAttribute("aria-label");
      } else {
        this.removeAttribute("aria-hidden");
        this.setAttribute("role", "img");
        this.setAttribute("aria-label", this.getAttribute("label") || "Dot");
      }
    }

    _motionReduced() {
      return !!(this._motionQuery && this._motionQuery.matches);
    }

    _canPlay() {
      return this.isConnected && !document.hidden && !this._motionReduced();
    }

    _drowsyDelay() {
      const raw = this.getAttribute("drowsy-after");
      if (raw == null || raw === "") return 30000;
      const n = parseFloat(raw);
      return Number.isFinite(n) && n >= 0 ? n : 30000;
    }

    _enter(state) {
      if (state === this._state && this._started) {
        if (state !== this.getAttribute("state")) this.setAttribute("state", state);
        return;
      }
      this._started = true;
      this._state = state;
      this._svg.dataset.state = state;
      if (this.getAttribute("state") !== state) this.setAttribute("state", state);
      this._clearDirector();
      if (state === "waiting") {
        if (this._canPlay()) this._scheduleLook(rand(2600, 3800));
        this._resetIdleTimer();
      } else if (state === "replying") {
        this.celebrate();
      }
    }

    _clearDirector() {
      this._gen += 1;
      clearTimeout(this._timer);
      this._timer = 0;
      for (const anim of this._lookAnims) {
        try { anim.cancel(); } catch (_) {}
      }
      this._lookAnims = [];
      clearTimeout(this._celebrateTimer);
      this._celebrateTimer = 0;
      this._stopReaction(false);
      clearTimeout(this._drowsyTimer);
      this._drowsyTimer = 0;
      this._drowsy = false;
      if (this._svg) {
        this._svg.classList.remove("is-celebrating", "is-drowsy");
      }
      this._clearGaze();
    }

    _cancelLook() {
      this._gen += 1;
      clearTimeout(this._timer);
      this._timer = 0;
      for (const anim of this._lookAnims) {
        try { anim.cancel(); } catch (_) {}
      }
      this._lookAnims = [];
    }

    _stopReaction(scheduleLook) {
      const had = this._reactionType;
      clearTimeout(this._reactionTimer);
      this._reactionTimer = 0;
      this._reactionType = "";
      if (this._svg) {
        this._svg.classList.remove("is-reacting");
        delete this._svg.dataset.reaction;
      }
      if (had && this.getAttribute("reaction") === had) this.removeAttribute("reaction");
      if (scheduleLook && this._state === "waiting" && !this._drowsy && this._canPlay()) {
        this._scheduleLook(rand(9500, 14500));
      }
    }

    _resetIdleTimer() {
      clearTimeout(this._drowsyTimer);
      this._drowsyTimer = 0;
      if (this._state !== "waiting" || this._drowsy || !this._canPlay()) return;
      const delay = this._drowsyDelay();
      if (delay <= 0) return;
      this._drowsyTimer = setTimeout(() => {
        this._drowsyTimer = 0;
        if (this._state !== "waiting" || this._drowsy) return;
        if (this._reactionTimer) {
          this._resetIdleTimer();
          return;
        }
        if (!this._canPlay()) return;
        this._becomeDrowsy(false);
      }, delay);
    }

    _becomeDrowsy(force) {
      if (this._state !== "waiting" || this._drowsy) return;
      if (!force && !this._canPlay()) return;
      this._drowsy = true;
      clearTimeout(this._celebrateTimer);
      this._celebrateTimer = 0;
      if (this._svg) this._svg.classList.remove("is-celebrating");
      this._cancelLook();
      this._clearGaze();
      if (this._svg) this._svg.classList.add("is-drowsy");
    }

    _wake(schedule) {
      if (!this._drowsy) return false;
      this._drowsy = false;
      if (this._svg) this._svg.classList.remove("is-drowsy");
      this._clearGaze();
      if (
        schedule !== false &&
        this._state === "waiting" &&
        this._canPlay() &&
        !this._reactionTimer
      ) {
        this._cancelLook();
        this._scheduleLook(rand(2600, 3800));
      }
      return true;
    }

    _handleVisibility() {
      if (document.hidden) {
        this._clearDirector();
      } else if (this._state === "waiting" && this._canPlay()) {
        this._scheduleLook(rand(2600, 3800));
        this._resetIdleTimer();
      }
    }

    _handleMotionPreference() {
      if (this._motionReduced()) {
        this._clearDirector();
      } else if (this._state === "waiting" && this._canPlay()) {
        this._scheduleLook(rand(2600, 3800));
        this._resetIdleTimer();
      }
    }

    // A tap on the cloud plays the same happy hop as the preview page.
    _handleSelfInteraction() {
      this.celebrate();
    }

    _handlePointerMove(event) {
      if (!this._started || !this.isConnected) return;
      if (event.pointerType === "touch") return;
      this._pointerX = event.clientX;
      this._pointerY = event.clientY;
      if (this._pointerRaf) return;
      this._pointerRaf = requestAnimationFrame(() => {
        this._pointerRaf = 0;
        this._updateProximity();
      });
    }

    _handlePointerLeave() {
      this._clearGaze();
    }

    _updateProximity() {
      if (!this.isConnected) return;
      const rect = this.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const radius = Math.max(88, Math.min(rect.width, rect.height) * 0.62);
      const dx = this._pointerX - cx;
      const dy = this._pointerY - cy;
      const dist = Math.hypot(dx, dy);
      if (dist <= radius) {
        this._wake(true);
        this._resetIdleTimer();
        if (this._canFollow()) this._applyGaze(dx / radius, dy / radius);
      } else {
        this._clearGaze();
      }
    }

    _canFollow() {
      return (
        this._started &&
        !this.hasAttribute("no-follow") &&
        !this._motionReduced() &&
        !this._drowsy &&
        !this._reactionTimer &&
        this._state !== "thinking"
      );
    }

    _applyGaze(nx, ny) {
      const len = Math.hypot(nx, ny);
      if (!len) {
        this._clearGaze();
        return;
      }
      // Pointer near the edge of the aura gives the strongest glance; center returns to calm.
      const strength = Math.sin(Math.PI * Math.min(1, len));
      const tx = clamp((nx / len) * strength * 2.6, -2.6, 2.6);
      const ty = clamp((ny / len) * strength * 1.8, -1.8, 1.8);
      this._gaze.style.transform =
        "translate(" + tx.toFixed(2) + "px, " + ty.toFixed(2) + "px)";
    }

    _clearGaze() {
      if (this._gaze && this._gaze.style.transform) {
        this._gaze.style.transform = "translate(0px, 0px)";
      }
    }

    _scheduleLook(delay) {
      clearTimeout(this._timer);
      const gen = this._gen;
      this._timer = setTimeout(() => {
        if (gen !== this._gen || this._state !== "waiting" || this._drowsy) return;
        this._lookOnce(gen);
      }, delay);
    }

    _lookOnce(gen) {
      if (!this._canPlay() || this._drowsy || this._reactionTimer) return;
      const first = Math.random() < 0.5 ? -1 : 1;
      this._runLook(first, randomStrength()).then(() => {
        if (gen !== this._gen || this._state !== "waiting" || this._drowsy || this._reactionTimer) return;
        if (Math.random() >= 0.34) {
          this._scheduleLook(rand(10000, 15000));
          return;
        }
        const second = Math.random() < 0.5 ? first : -first;
        // 10–15s between looks, then occasionally a quick second glance.
        this._timer = setTimeout(() => {
          if (gen !== this._gen || this._state !== "waiting" || this._drowsy || this._reactionTimer) return;
          if (!this._canPlay()) return;
          this._runLook(second, randomStrength()).then(() => {
            if (gen !== this._gen || this._state !== "waiting" || this._drowsy || this._reactionTimer) return;
            this._scheduleLook(rand(10000, 15000));
          });
        }, rand(240, 480));
      });
    }

    _runLook(dir, strength) {
      // strength 0.42..1.06: small peek vs full side glance.
      const amp = strength * rand(0.94, 1.06);
      const eyeDx = 4.6 * amp * dir;
      const leanX = 5.4 * amp * dir;
      const leanRot = 3.3 * amp * dir;

      // Soft lean in with a slight overshoot (scales with strength), hold,
      // then a cushioned 380ms return that settles gently past center.
      const over = 1 + 0.03 * strength;
      const leanIn = 280;
      const leanSettle = 410;
      const hold = rand(900, 1600) * (0.72 + 0.28 * strength);
      const holdEnd = 520 + hold;
      const leanBack = 380;
      const leanCushion = 260;
      const total = holdEnd + leanBack + leanCushion;

      const eyeIn = 140;
      const eyeHold = hold;
      const eyeBack = 200;
      const eyeCushion = 160;
      const eyeTotal = eyeIn + eyeHold + eyeBack + eyeCushion;

      const eyesAnim = this._track(this._eyes.animate([
        { transform: "translateX(0px)", easing: "cubic-bezier(.2,.55,.32,1)" },
        { transform: "translateX(" + px(eyeDx) + ")", offset: eyeIn / eyeTotal, easing: "linear" },
        { transform: "translateX(" + px(eyeDx) + ")", offset: (eyeIn + eyeHold) / eyeTotal, easing: "cubic-bezier(.42,0,.58,1)" },
        { transform: "translateX(" + px(eyeDx * -0.14) + ")", offset: (eyeIn + eyeHold + eyeBack) / eyeTotal, easing: "cubic-bezier(.4,0,.6,1)" },
        { transform: "translateX(0px)" },
      ], { duration: eyeTotal }));

      const leanAnim = this._track(this._lean.animate([
        { transform: "translateX(0px) rotate(0deg)", easing: "cubic-bezier(.2,.55,.32,1)" },
        { transform: "translateX(" + px(leanX * over) + ") rotate(" + deg(leanRot * over) + ")", offset: leanIn / total, easing: "cubic-bezier(.35,.05,.5,1)" },
        { transform: "translateX(" + px(leanX) + ") rotate(" + deg(leanRot) + ")", offset: leanSettle / total, easing: "linear" },
        { transform: "translateX(" + px(leanX) + ") rotate(" + deg(leanRot) + ")", offset: holdEnd / total, easing: "cubic-bezier(.42,0,.58,1)" },
        { transform: "translateX(" + px(leanX * -0.07) + ") rotate(" + deg(leanRot * -0.09) + ")", offset: (holdEnd + leanBack) / total, easing: "cubic-bezier(.4,0,.6,1)" },
        { transform: "translateX(0px) rotate(0deg)" },
      ], { duration: total }));

      return Promise.all([
        eyesAnim.finished.catch(() => {}),
        leanAnim.finished.catch(() => {}),
      ]);
    }

    _track(anim) {
      this._lookAnims.push(anim);
      return anim;
    }
  }

  customElements.define("dot-mascot", DotMascot);
})();
