import { openTrialWindow } from "./plugin-theme-trial-window";

type TrialServices = {
  preview: (theme: string) => void;
  currentTheme: () => Promise<string>;
  commit: (theme: string) => Promise<void>;
  getLocale?: () => string;
};

/** The service owns the app-wide slot until restoration or an accepted write
 * settles. Closing/disposal cannot cancel a Keep already accepted by Host. */
export function createThemeTrial({ preview, currentTheme, commit, getLocale }: TrialServices) {
  let disposed = false;
  let cancel: (() => void) | undefined;
  function start(theme: string): Promise<{ confirmed: boolean }> {
    if (disposed || cancel) return Promise.resolve({ confirmed: false });
    return new Promise((resolve, reject) => {
      let prompt: ReturnType<typeof openTrialWindow> | undefined;
      let previous: string | undefined;
      let visible = false;
      let deadline = 0;
      let finished = false;
      let timer = setTimeout(() => fail(new Error("Theme trial window load timed out")), 15000);
      async function settle(keep: boolean, failure?: { error: unknown }) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        let confirmed = false;
        try {
          try {
            prompt?.destroy();
            if (failure) throw failure.error;
            if (keep && visible && !disposed && Date.now() < deadline) {
              await commit(theme);
              confirmed = true;
            }
          } finally {
            if (!confirmed && visible && previous !== undefined) {
              // Never restore the trial's old snapshot over a manual change.
              let restore = previous;
              try { restore = await currentTheme(); }
              finally { preview(restore); }
            }
          }
          resolve({ confirmed });
        } catch (error) { reject(error); }
        finally { cancel = undefined; }
      }
      function fail(error: unknown) { void settle(false, { error }); }
      cancel = () => void settle(false);
      try {
        const guard = openTrialWindow(15, getLocale?.(), keep => void settle(keep), fail);
        prompt = guard;
        void guard.ready.then(async () => {
          if (finished) return;
          const committed = await currentTheme();
          if (finished) return;
          previous = committed;
          guard.show();
          if (finished) return;
          clearTimeout(timer);
          deadline = Date.now() + 15000;
          timer = setTimeout(() => void settle(false), 15000);
          visible = true;
          preview(theme);
        }).catch(fail);
      } catch (error) { fail(error); }
    });
  }
  return { start, dispose() { disposed = true; cancel?.(); } };
}
