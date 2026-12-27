import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";

/** A late read is scoped to one session/project and one plugin revision. */
export function useExpertRead<T>(read: (() => Promise<T>) | null) {
  const [state, setState] = useState<{
    read: typeof read;
    value?: T;
    failed: boolean;
    loading: boolean;
  }>();
  const [revision, setRevision] = useState(0);
  const retry = useCallback(() => setRevision((previous) => previous + 1), []);
  useEffect(() => {
    if (!read) return;
    const off = api.onPluginChanged(retry);
    window.addEventListener("focus", retry);
    return () => {
      off();
      window.removeEventListener("focus", retry);
    };
  }, [read, retry]);
  useEffect(() => {
    if (!read) return;
    let current = true;
    setState((old) => ({ read, value: old?.read === read ? old.value : undefined, failed: false, loading: true }));
    void read().then((value) => {
      if (current) setState({ read, value, failed: false, loading: false });
    }, (error) => {
      if (!current) return;
      console.warn("Could not read session experts", error);
      setState((old) => ({ read, value: old?.value, failed: true, loading: false }));
    });
    return () => { current = false; };
  }, [read, revision]);
  return state?.read === read ? { ...state, retry } : { loading: !!read, failed: false, value: undefined, retry };
}
