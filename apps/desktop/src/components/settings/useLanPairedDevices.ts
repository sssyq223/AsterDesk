import { useCallback, useEffect, useRef, useState } from "react";
import type { LanRemoteDeviceSummary } from "@asterdesk/shared";
import { api } from "../../lib/api";

/** Own inventory reads separately from editable connection settings. */
export function useLanPairedDevices() {
  const [devices, setDevices] = useState<LanRemoteDeviceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const lifecycle = useRef(0);
  const mounted = useRef(false);
  const readSequence = useRef(0);
  const readsInFlight = useRef(0);
  const refreshPending = useRef(false);
  const mutating = useRef(false);

  const refresh = useCallback(async function readDevices(force = false): Promise<void> {
    if (!mounted.current) return;
    if (!force && (readsInFlight.current > 0 || mutating.current)) {
      refreshPending.current = true;
      readSequence.current += 1;
      return;
    }
    refreshPending.current = false;
    const generation = lifecycle.current;
    const sequence = ++readSequence.current;
    readsInFlight.current += 1;
    const isCurrent = () => generation === lifecycle.current && sequence === readSequence.current;
    try {
      const status = await api.lanRemoteStatus();
      if (!isCurrent()) return;
      setDevices(status.devices);
      setError(null);
    } catch (caught) {
      if (isCurrent()) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      readsInFlight.current -= 1;
      if (isCurrent()) setLoading(false);
      if (mounted.current && readsInFlight.current === 0 && !mutating.current && refreshPending.current) {
        void readDevices();
      }
    }
  }, []);

  useEffect(() => {
    lifecycle.current += 1;
    mounted.current = true;
    const changed = () => { void refresh(); };
    const unsubscribe = api.onLanRemoteDevicesChanged(changed);
    window.addEventListener("focus", changed);
    void refresh(true);
    return () => {
      lifecycle.current += 1;
      mounted.current = false;
      readSequence.current += 1;
      refreshPending.current = false;
      unsubscribe();
      window.removeEventListener("focus", changed);
    };
  }, [refresh]);

  const revoke = useCallback(async (deviceId: string) => {
    if (mutating.current) return;
    const generation = lifecycle.current;
    mutating.current = true;
    readSequence.current += 1;
    setRemoving(deviceId);
    try {
      await api.lanRemoteRevokeDevice(deviceId);
      if (generation !== lifecycle.current) return;
      readSequence.current += 1;
      setDevices(current => current.filter(device => device.deviceId !== deviceId));
      await refresh(true);
    } catch (caught) {
      if (generation === lifecycle.current) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      mutating.current = false;
      if (generation === lifecycle.current) {
        setRemoving(null);
        if (refreshPending.current) void refresh();
      }
    }
  }, [refresh]);

  return { devices, loading, error, removing, revoke };
}
