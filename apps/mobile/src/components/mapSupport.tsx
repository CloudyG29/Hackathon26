import { Platform, StyleSheet, Text, View } from 'react-native';
import { isRunningInExpoGo } from 'expo';
import { colors, radii } from '../lib/theme';

/**
 * Whether the map can be shown at all, and the placeholder that replaces it
 * when it cannot.
 *
 * This module deliberately imports nothing from react-native-maps: the web
 * bundle has no native map module, so the screens must be able to ask this
 * question without dragging the native library into the browser graph.
 */

/**
 * What each platform needs before a native MapView will render:
 *
 *   Android — Google Maps SDK, which draws nothing without an API key. The key
 *     reaches the app only through the react-native-maps config plugin, which
 *     writes it into the AndroidManifest at prebuild time from
 *     EXPO_PUBLIC_GOOGLE_MAPS_API_KEY. Adding the key to .env later therefore
 *     requires a native rebuild — restarting Metro updates this JS check, but
 *     not the manifest meta-data the native SDK reads.
 *   iOS — Apple Maps, because the screens never pass PROVIDER_GOOGLE. It needs
 *     no key, so the map renders in Expo Go and in development builds alike.
 *   Expo Go — bundles react-native-maps with its own Android key, so the map
 *     renders there with no configuration at all.
 *   web — react-native-maps has no web build, so never render it.
 *
 * Expo Go is detected with `isRunningInExpoGo()`, not with
 * `Constants.executionEnvironment === 'storeClient'`: that value is also
 * reported inside an expo-dev-client build, so it marks a key-less Android dev
 * build as "map works" and then renders a blank one instead of the fallback.
 */
const hasApiKey = Boolean(process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY);

/**
 * Why the native map is or is not available:
 *   web         — react-native-maps has no web build, so it is never rendered;
 *   expo-go     — Expo Go injects its own Android key, so the map works with no setup;
 *   configured  — a key is in .env; the manifest carries it after a native build;
 *   apple-maps  — iOS uses Apple Maps, which needs no key;
 *   missing-key — Android build with no key: Google Maps cannot draw.
 */
export type MapStatus = 'web' | 'expo-go' | 'configured' | 'apple-maps' | 'missing-key';

export const mapStatus: MapStatus =
  Platform.OS === 'web'
    ? 'web'
    : isRunningInExpoGo()
      ? 'expo-go'
      : hasApiKey
        ? 'configured'
        : Platform.OS === 'ios'
          ? 'apple-maps'
          : 'missing-key';

/** Whether a native MapView can be mounted without failing. */
export const canRenderMap = mapStatus !== 'web' && mapStatus !== 'missing-key';

if (__DEV__ && mapStatus === 'missing-key') {
  console.warn(
    '[map] This Android build has no EXPO_PUBLIC_GOOGLE_MAPS_API_KEY, so the map renders as a placeholder. Add the key to apps/mobile/.env and rebuild the dev client — restarting Metro is not enough.',
  );
}

/** Placeholder swapped in for every native MapView when it cannot be shown. */
export function MapFallback() {
  return (
    <View style={styles.fallback}>
      <Text style={styles.fallbackTitle}>Map preview unavailable</Text>
      <Text style={styles.fallbackBody}>
        {mapStatus === 'web'
          ? 'The map is native-only — it renders in the mobile app. Routes, fares and landmarks all work here.'
          : 'Set EXPO_PUBLIC_GOOGLE_MAPS_API_KEY in apps/mobile/.env and rebuild the dev client to enable the Android map. Routes, fares and landmarks all work without it.'}
      </Text>
    </View>
  );
}

/**
 * One-line chip for the full-screen map screen, where MapFallback sits under
 * the floating search panel and results sheet: without this, a missing key
 * just looks like a blank map with no explanation anywhere on screen.
 */
export function MapStatusChip() {
  if (canRenderMap) return null;
  return (
    <View style={styles.chip}>
      <Text style={styles.chipText}>
        {mapStatus === 'web'
          ? 'Map is native-only — open the app on a phone'
          : 'Map off — add EXPO_PUBLIC_GOOGLE_MAPS_API_KEY and rebuild'}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  fallback: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    padding: 24,
    backgroundColor: colors.bg,
  },
  fallbackTitle: {
    fontSize: 16,
    fontWeight: '600',
  },
  fallbackBody: {
    fontSize: 13,
    color: colors.textSecondary,
    textAlign: 'center',
  },
  chip: {
    alignSelf: 'flex-start',
    backgroundColor: colors.amberBg,
    borderRadius: radii.pill,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  chipText: { fontSize: 11, fontWeight: '600', color: colors.amberText },
});
