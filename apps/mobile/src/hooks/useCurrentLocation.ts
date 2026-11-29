import { useCallback, useEffect, useRef, useState } from 'react';
import * as Location from 'expo-location';
import type { GeoPoint } from '@hackathon26/shared';

export type LocationStatus = 'pending' | 'ready' | 'unavailable';

export interface CurrentLocation {
  coords: GeoPoint | null;
  status: LocationStatus;
  /**
   * True once foreground location has been granted. The map's own blue dot is
   * driven by this rather than by `coords`: the native dot keeps working while
   * the JS fix is slow or fails.
   */
  permissionGranted: boolean;
  /** Re-requests permission (if needed) and a fresh position fix. */
  refresh: () => Promise<void>;
}

export interface CurrentLocationOptions {
  /**
   * Keep the fix live: after the first position, follow the device with
   * watchPositionAsync. The journey screen needs a moving blue dot; a
   * one-shot "you are here" is enough for the search screen.
   */
  watch?: boolean;
  /**
   * Skip the permission prompt and every fix while false. Lets a screen call
   * the hook unconditionally even when it has nothing to show yet.
   */
  enabled?: boolean;
}

/** Live-fix cadence: at most one update every 5 s, or every 10 m moved. */
const WATCH_INTERVAL_MS = 5_000;
const WATCH_DISTANCE_M = 10;

/**
 * Foreground location for the map. Requests permission once, resolves every
 * failure path to status 'unavailable' instead of throwing, and — when `watch`
 * is set — keeps updating coords until unmount so the caller can follow the
 * user's live position, even between ranks.
 *
 * On the Android emulator, location must be enabled in the emulator's
 * Settings > Location before a fix will arrive.
 */
export function useCurrentLocation(options: CurrentLocationOptions = {}): CurrentLocation {
  const watch = options.watch ?? false;
  const enabled = options.enabled ?? true;
  const [coords, setCoords] = useState<GeoPoint | null>(null);
  const [status, setStatus] = useState<LocationStatus>('pending');
  const [permissionGranted, setPermissionGranted] = useState(false);
  const subscriptionRef = useRef<Location.LocationSubscription | null>(null);
  /** False once the owner unmounts: in-flight work must not touch state. */
  const mountedRef = useRef(true);

  const applyPosition = useCallback((position: Location.LocationObject) => {
    setCoords({ latitude: position.coords.latitude, longitude: position.coords.longitude });
    setStatus('ready');
  }, []);

  const refresh = useCallback(async () => {
    if (!enabled) {
      // Nothing to track (yet): never report a stale "ready" from earlier.
      if (mountedRef.current) setStatus('pending');
      return;
    }
    try {
      const permission = await Location.requestForegroundPermissionsAsync();
      // The unmount guard has to come first: the caller may be gone by the
      // time the user answers the system prompt.
      if (!mountedRef.current) return;
      if (permission.status !== Location.PermissionStatus.GRANTED) {
        setPermissionGranted(false);
        setStatus('unavailable');
        return;
      }
      // Permission alone is enough for the map's native blue dot, so record it
      // before the fix: a slow or failing fix must not hide a working dot.
      setPermissionGranted(true);
      // One explicit fix first: watchPositionAsync resolves without ever
      // emitting when location services are switched off, which would leave
      // the screen stuck on 'pending' forever.
      const position = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced,
      });
      if (!mountedRef.current) return;
      applyPosition(position);

      if (watch && !subscriptionRef.current) {
        const subscription = await Location.watchPositionAsync(
          {
            accuracy: Location.Accuracy.Balanced,
            timeInterval: WATCH_INTERVAL_MS,
            distanceInterval: WATCH_DISTANCE_M,
          },
          applyPosition,
        );
        // Unmounted while the subscription was being created: drop it now
        // rather than leaking a watcher nobody can remove.
        if (!mountedRef.current) {
          subscription.remove();
          return;
        }
        subscriptionRef.current = subscription;
      }
    } catch {
      if (mountedRef.current) setStatus('unavailable');
    }
  }, [applyPosition, enabled, watch]);

  useEffect(() => {
    mountedRef.current = true;
    void refresh();
    return () => {
      mountedRef.current = false;
      subscriptionRef.current?.remove();
      subscriptionRef.current = null;
    };
  }, [refresh]);

  return { coords, status, permissionGranted, refresh };
}
