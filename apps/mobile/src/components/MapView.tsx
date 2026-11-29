/**
 * Platform entry point for the map.
 *
 * Screens import this module instead of `react-native-maps` directly so the
 * web build can swap in a no-op (see MapView.web.tsx): react-native-maps has no
 * web implementation and cannot be bundled for the browser at all.
 *
 * Metro picks the `.web.tsx` variant automatically when bundling for web, so
 * React Native builds get the real native map and the browser gets the stub.
 */
export { default, Marker, Polyline, PROVIDER_GOOGLE } from 'react-native-maps';
export type { Region } from 'react-native-maps';
