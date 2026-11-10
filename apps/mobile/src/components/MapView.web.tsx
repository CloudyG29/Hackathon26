import { Component, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';

/**
 * Web stand-in for react-native-maps, which has no browser build and breaks the
 * web bundle if imported. It keeps the pieces the screens use — the <MapView>
 * class (so `useRef<MapView>` and the imperative map calls still typecheck),
 * plus <Marker>/<Polyline>, which render nothing.
 *
 * In practice the browser never shows a map: `hasMapsApiKey` is false outside
 * Expo Go and a development build, so screens render <MapFallback> instead.
 */

export interface Region {
  latitude: number;
  longitude: number;
  latitudeDelta: number;
  longitudeDelta: number;
}

interface MapViewProps {
  style?: unknown;
  initialRegion?: Region;
  children?: ReactNode;
  [key: string]: unknown;
}

export default class MapView extends Component<MapViewProps> {
  /** No-op: the native camera API has no browser equivalent. */
  fitToCoordinates(): void {}

  /** No-op, kept so screens can port camera moves without branching on OS. */
  animateToRegion(): void {}

  render() {
    return <View style={[styles.map, this.props.style as never]}>{this.props.children}</View>;
  }
}

/** Mirrors react-native-maps' constant; unused on web but keeps imports identical. */
export const PROVIDER_GOOGLE = 'google';

export function Marker(_props: Record<string, unknown>): null {
  return null;
}

export function Polyline(_props: Record<string, unknown>): null {
  return null;
}

const styles = StyleSheet.create({
  map: { flex: 1, backgroundColor: '#E8EEF3' },
});
