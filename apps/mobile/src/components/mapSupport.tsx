import { Platform, StyleSheet, Text, View } from 'react-native';
import Constants from 'expo-constants';
import { colors } from '../lib/theme';

/**
 * Whether the map can be shown at all, and the placeholder that replaces it
 * when it cannot.
 *
 * This module deliberately imports nothing from react-native-maps: the web
 * bundle has no native map module, so the screens must be able to ask this
 * question without dragging the native library into the browser graph.
 */

/**
 * Google Maps on Android needs an API key injected into the manifest by the
 * react-native-maps config plugin at build time. Without it the native
 * MapView throws on mount and kills the whole app (not just a blank map), so
 * we render a placeholder instead. Note that adding the key to .env later
 * requires a native rebuild — restarting Metro updates this JS check, but not
 * the manifest meta-data the native SDK reads.
 *
 * Expo Go is the exception: it bundles react-native-maps with its own key, so
 * the map renders there with no configuration at all. The browser is the other
 * exception in reverse — react-native-maps has no web build, so never render it.
 */
const runningInExpoGo = Constants.executionEnvironment === 'storeClient';

export const hasMapsApiKey =
  Platform.OS !== 'web' &&
  (runningInExpoGo || Boolean(process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY));

/** Placeholder swapped in for every native MapView when it cannot be shown. */
export function MapFallback() {
  return (
    <View style={styles.fallback}>
      <Text style={styles.fallbackTitle}>Map preview unavailable</Text>
      <Text style={styles.fallbackBody}>
        {Platform.OS === 'web'
          ? 'The map is native-only — it renders in the mobile app. Routes, fares and landmarks all work here.'
          : 'Set EXPO_PUBLIC_GOOGLE_MAPS_API_KEY in apps/mobile/.env and rebuild the dev client to enable the map. Routes, fares and landmarks all work without it.'}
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
});
