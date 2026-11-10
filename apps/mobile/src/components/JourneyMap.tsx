import { useCallback, useEffect, useRef } from 'react';
import { Platform, StyleSheet } from 'react-native';
import MapView, { Marker, Polyline, PROVIDER_GOOGLE, type Region } from './MapView';
import type { Leg, Rank } from '@hackathon26/shared';
import { MODE_COLORS } from '../lib/format';
import { PIN_COLORS, colors } from '../lib/theme';
import { hasMapsApiKey, MapFallback } from './mapSupport';

/** Corridor-level overview: Johannesburg CBD through Mbombela to White River. */
const CORRIDOR_REGION: Region = {
  latitude: -25.95,
  longitude: 29.5,
  latitudeDelta: 1.8,
  longitudeDelta: 3.6,
};

/** Re-exported for existing callers; the logic lives in mapSupport so the web bundle can skip this file. */
export { hasMapsApiKey, MapFallback };

const HIGHLIGHT_PIN = colors.accent;
const DEFAULT_PIN = PIN_COLORS.transfer;

interface JourneyMapProps {
  ranks: Rank[];
  /** When provided, each leg is drawn as a polyline and the camera fits the route. */
  legs?: Leg[];
  /** Rank ids to pin in the accent colour (origin/destination, transfer stops). */
  highlightRankIds?: string[];
  /**
   * Enables the native blue user-location dot. Only pass true once location
   * permission is granted — the map cannot request it on its own.
   */
  showsUserLocation?: boolean;
  onRankPress?: (rank: Rank) => void;
}

/**
 * The one map component used by both screens: rank markers always, route
 * polylines when legs are supplied. Google provider everywhere — the API key
 * is injected by the react-native-maps config plugin in app.config.ts.
 */
export function JourneyMap({
  ranks,
  legs,
  highlightRankIds = [],
  showsUserLocation = false,
  onRankPress,
}: JourneyMapProps) {
  const mapRef = useRef<MapView | null>(null);
  const highlighted = new Set(highlightRankIds);

  const fitToRoute = useCallback(() => {
    if (!legs || legs.length === 0) return;
    const coordinates = legs.flatMap((leg) => leg.path ?? []);
    if (coordinates.length === 0) return;
    mapRef.current?.fitToCoordinates(coordinates, {
      edgePadding: { top: 70, right: 50, bottom: 70, left: 50 },
      animated: true,
    });
  }, [legs]);

  // Re-fit when the selected option's legs change after the initial render;
  // onMapReady covers the first layout pass.
  useEffect(() => {
    fitToRoute();
  }, [fitToRoute]);

  if (!hasMapsApiKey) {
    return <MapFallback />;
  }

  // Apple Maps on iOS needs no key; Google is the only provider on Android.
  return (
    <MapView
      ref={mapRef}
      style={styles.map}
      provider={Platform.OS === 'android' ? PROVIDER_GOOGLE : undefined}
      initialRegion={CORRIDOR_REGION}
      showsUserLocation={showsUserLocation}
      onMapReady={fitToRoute}
    >
      {ranks.map((rank) => (
        <Marker
          key={rank.id}
          coordinate={rank.location}
          title={rank.name}
          description={rank.area}
          pinColor={highlighted.has(rank.id) ? HIGHLIGHT_PIN : DEFAULT_PIN}
          onPress={() => onRankPress?.(rank)}
        />
      ))}
      {(legs ?? []).map((leg) => (
        <Polyline
          key={leg.id}
          coordinates={leg.path ?? []}
          strokeColor={MODE_COLORS[leg.mode]}
          strokeWidth={5}
          lineDashPattern={leg.mode === 'walk' ? [10, 8] : undefined}
        />
      ))}
    </MapView>
  );
}

const styles = StyleSheet.create({
  map: {
    flex: 1,
  },
});
