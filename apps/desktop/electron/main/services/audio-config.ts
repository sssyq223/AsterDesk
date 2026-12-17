import { parseAudioConfig, type AudioConfigInput, type AudioConfigPublic } from "@asterdesk/shared";
import type { HostProcess } from "../host-process";

// One host-owned encrypted record makes key + endpoint replacement atomic.
const AUDIO_SECRET_REF = "secret:desktop:audio:synthesize:v1";
type Saved = AudioConfigInput | { disabled: true };

export function createAudioConfigStore(getHost: () => HostProcess | null) {
  const host = () => {
    const current = getHost();
    if (!current) throw new Error("host unavailable");
    return current;
  };
  const read = async (): Promise<Saved | null> => {
    const result = await host().call<{ value?: string }>("secrets.getForRuntime", { secretRef: AUDIO_SECRET_REF });
    if (!result.value) return null;
    const raw: unknown = JSON.parse(result.value);
    if (raw && typeof raw === "object" && "disabled" in raw && raw.disabled === true) return { disabled: true };
    return parseAudioConfig(raw);
  };
  let writes: Promise<unknown> = Promise.resolve();
  const publicConfig = (saved: Saved | null): AudioConfigPublic | null => {
    if (!saved || "disabled" in saved) return null;
    const { apiKey, ...config } = saved;
    return { ...config, hasKey: Boolean(apiKey) };
  };
  return {
    read,
    async get() { return publicConfig(await read()); },
    set(input: AudioConfigInput | null): Promise<AudioConfigPublic | null> {
      const operation = writes.then(async () => {
        let next: Saved;
        if (input === null) next = { disabled: true };
        else {
          const parsed = parseAudioConfig(input);
          const previous = await read();
          const old = previous && !("disabled" in previous) ? previous : null;
          if (old?.apiKey && !parsed.apiKey && old.endpoint !== parsed.endpoint) {
            throw new Error("Enter a new API key when changing the audio endpoint");
          }
          next = { ...parsed, ...(parsed.apiKey ? {} : old?.apiKey ? { apiKey: old.apiKey } : {}) };
        }
        await host().call("secrets.set", { secretRef: AUDIO_SECRET_REF, value: JSON.stringify(next) });
        return publicConfig(next);
      });
      writes = operation.catch(() => undefined);
      return operation;
    },
  };
}
