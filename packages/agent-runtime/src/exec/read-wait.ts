/** A stopped read must not wait for an unresponsive Host. Observe both late outcomes. */
export function waitForRead<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(Object.assign(new Error("Read cancelled"), { errorCode: "TOOL_ABORTED" }));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
