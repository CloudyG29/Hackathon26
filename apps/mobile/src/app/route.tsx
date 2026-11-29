import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import MapView, { Marker, Polyline } from '../components/MapView';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Link, router } from 'expo-router';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import type { GeoPoint, PlanLeg } from '@hackathon26/shared';
import { formatZar } from '../lib/format';
import { distanceMetres, polylineMidpoint, regionForPath } from '../lib/geo';
import { loadPlan } from '../lib/planStore';
import { fetchDemand, reportDemand, type DemandSummaryResponse } from '../lib/api';
import { useCurrentLocation } from '../hooks/useCurrentLocation';
import { canRenderMap, MapFallback } from '../components/mapSupport';
import { LEG_COLORS, PIN_COLORS, cardShadow, chipShadow, colors, radii } from '../lib/theme';
import { ScreenHeader } from '../components/ScreenHeader';

const INITIAL_REGION = {
  latitude: -25.6,
  longitude: 28.24,
  latitudeDelta: 1.2,
  longitudeDelta: 1.2,
};

/** Cash to carry: fares are rounded up to note denominations. */
function cashNeeded(totalFareZar: number): number {
  return Math.ceil(totalFareZar / 20) * 20;
}

/** "14 min" for short hops, "2 h 55" once an hour is passed. */
function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest}`;
}

/**
 * "#RRGGBB" → "rgba(…)". Polyline has no opacity prop, so an unfocused leg
 * is dimmed by its stroke colour and keeps the colour it has in the leg list.
 */
function withOpacity(hex: string, opacity: number): string {
  const value = hex.startsWith('#') ? hex.slice(1) : hex;
  if (!/^[0-9a-f]{6}$/i.test(value)) return hex;
  const r = Number.parseInt(value.slice(0, 2), 16);
  const g = Number.parseInt(value.slice(2, 4), 16);
  const b = Number.parseInt(value.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${opacity})`;
}

/** "350 m to your stop" while travelling, "1.4 km" further out, arrival in reach. */
function formatStopDistance(metres: number): string {
  if (metres < 30) return 'You are at your stop';
  if (metres < 1000) return `${Math.max(10, Math.round(metres / 10) * 10)} m to your stop`;
  return `${(metres / 1000).toFixed(1)} km to your stop`;
}

function LegRow({
  leg,
  index,
  isLast,
  active,
  highDemand,
  onPress,
}: {
  leg: PlanLeg;
  index: number;
  isLast: boolean;
  active: boolean;
  /** GET /demand flagged this corridor as busy. */
  highDemand: boolean;
  onPress: () => void;
}) {
  const color = LEG_COLORS[index % LEG_COLORS.length]!;
  const isWalk = leg.mode === 'walk';
  return (
    <Pressable
      style={({ pressed }) => [
        styles.legCard,
        active && styles.legCardActive,
        pressed && styles.legCardPressed,
      ]}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityHint="Centers the map on this leg"
    >
      {/* Left colour strip */}
      <View style={[styles.legStrip, { backgroundColor: color }]} />

      <View style={styles.legBody}>
        {/* Step badge row */}
        <View style={styles.legBadgeRow}>
          <View style={[styles.stepBadge, { backgroundColor: color + '22' }]}>
            <Text style={[styles.stepBadgeText, { color }]}>Leg {index + 1}</Text>
          </View>
          {isWalk && (
            <View style={styles.walkBadge}>
              <Text style={styles.walkBadgeText}>On foot</Text>
            </View>
          )}
          {highDemand && (
            <View style={styles.demandBadge}>
              <Text style={styles.demandBadgeText}>High demand</Text>
            </View>
          )}
          {active && (
            <View style={styles.activeBadge}>
              <Text style={styles.activeBadgeText}>● On map</Text>
            </View>
          )}
          {!isLast && (
            <View style={styles.transferBadge}>
              <Text style={styles.transferBadgeText}>🔄 Transfer</Text>
            </View>
          )}
        </View>

        {/* Route names */}
        <Text style={styles.legEnds} numberOfLines={2}>
          {leg.fromName} → {leg.toName}
        </Text>

        {typeof leg.minutes === 'number' && (
          <Text style={styles.legMeta}>{formatDuration(leg.minutes)}</Text>
        )}

        {/* Transfer note */}
        {!isLast && (
          <Text style={styles.transferNote}>
            {isWalk ? 'Continue to' : 'Change taxis at'} {leg.toName}
          </Text>
        )}
      </View>

      {/* Fare */}
      <Text style={styles.legFare}>{isWalk || leg.fareZar === 0 ? 'Free' : formatZar(leg.fareZar)}</Text>
    </Pressable>
  );
}

/**
 * Route breakdown screen — redesigned to match the reference UI.
 * Tapping a leg highlights it and frames its segment on the map.
 *
 * Live navigation: the foreground location hook feeds the map's own blue dot
 * (even between ranks), and a long-press drops a "get off here" pin whose
 * distance to the live position is shown over the map.
 */
export default function RouteScreen() {
  const saved = loadPlan();
  const [demandState, setDemandState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  const [demand, setDemand] = useState<DemandSummaryResponse | null>(null);
  const [activeLeg, setActiveLeg] = useState<number | null>(null);
  /** Commuter-chosen drop-off point, set by long-pressing the map. */
  const [dropoff, setDropoff] = useState<GeoPoint | null>(null);
  const mapRef = useRef<MapView>(null);
  const insets = useSafeAreaInsets();
  // No plan means nothing to track: skip the permission prompt on the
  // "plan expired" screen so visiting it never re-triggers it.
  const hasPlan = saved !== null && saved.plan.legs.length > 0;
  const {
    coords: userLocation,
    status: locationStatus,
    permissionGranted,
  } = useCurrentLocation({
    watch: true,
    enabled: hasPlan,
  });

  // Frame the whole route once the map has mounted. Declared here, above the
  // "plan expired" early return, because a component must run the same hooks
  // on every render — the map-fitted screen and the empty screen would
  // otherwise disagree about hook order.
  const routePoints = (saved?.plan.legs ?? []).flatMap((leg) =>
    leg.path.map((p) => ({ latitude: p.lat, longitude: p.lng })),
  );
  useEffect(() => {
    if (routePoints.length < 2) return;
    // MapView needs a beat after layout before fitToCoordinates sticks.
    const timer = setTimeout(() => {
      mapRef.current?.fitToCoordinates(routePoints, {
        edgePadding: { top: 60, bottom: 60, left: 40, right: 40 },
      });
    }, 100);
    return () => clearTimeout(timer);
    // Mount only: the saved plan does not change while this screen is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Demand badges. Loaded here, above the "plan expired" early return, both so
  // the hook order is stable and so the badges are ready by first paint.
  useEffect(() => {
    let cancelled = false;
    void fetchDemand().then((summary) => {
      if (!cancelled) setDemand(summary);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const hotCorridors = useMemo(
    () =>
      new Set(
        (demand?.corridors ?? [])
          .filter((corridor) => corridor.highDemand)
          .map((corridor) => `${corridor.fromRankId}->${corridor.toRankId}`),
      ),
    [demand],
  );

  const goBack = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  };

  if (!saved || saved.plan.legs.length === 0) {
    return (
      <SafeAreaView style={styles.emptyContainer} edges={['top', 'left', 'right']}>
        <ScreenHeader title="Your journey" onBack={goBack} />
        <View style={styles.emptyBodyWrap}>
          <Text style={styles.emptyEmoji}>📭</Text>
          <Text style={styles.emptyTitle}>Plan not available</Text>
          <Text style={styles.emptyBody}>
            Plans are kept for the current session only. Plan the trip again to see the breakdown.
          </Text>
          <Link href="/" asChild>
            <Pressable style={({ pressed }) => [styles.cta, pressed && styles.ctaPressed]}>
              <Text style={styles.ctaText}>Plan a new trip</Text>
            </Pressable>
          </Link>
        </View>
      </SafeAreaView>
    );
  }

  const { plan, fromLabel, toLabel, source } = saved;
  const cash = cashNeeded(plan.totalFareZar);
  // Walk legs are not taxis, and a walk-only trip needs no cash or marshal.
  const taxiCount = plan.legs.filter((leg) => leg.mode !== 'walk').length;
  const isWalkOnly = taxiCount === 0;
  const totalMinutes = plan.legs.every((leg) => typeof leg.minutes === 'number')
    ? plan.legs.reduce((sum, leg) => sum + (leg.minutes ?? 0), 0)
    : null;
  // Straight line from the live blue dot to the chosen stop: enough to know
  // when to stand up, and null until both a fix and a pin exist.
  const stopDistanceMetres =
    dropoff && userLocation ? distanceMetres(userLocation, dropoff) : null;

  const onReportDemand = async () => {
    setDemandState('sending');
    const fromRankId = plan.legs[0]!.fromRankId;
    const toRankId = plan.legs[plan.legs.length - 1]!.toRankId;
    const ok = await reportDemand(fromRankId, toRankId);
    setDemandState(ok ? 'sent' : 'failed');
  };

  const focusLeg = (index: number) => {
    const leg = plan.legs[index];
    if (!leg) return;
    setActiveLeg(index);
    const coordinates = leg.path.map((p) => ({ latitude: p.lat, longitude: p.lng }));
    if (coordinates.length >= 2) {
      // Frame the whole drawn leg, bends included — the rank pins alone would
      // zoom past a curved road path.
      mapRef.current?.fitToCoordinates(coordinates, {
        edgePadding: { top: 60, bottom: 60, left: 40, right: 40 },
        animated: true,
      });
      return;
    }
    const region = regionForPath(leg.path);
    if (region) mapRef.current?.animateToRegion(region, 350);
  };

  return (
    <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
      <ScreenHeader
        title="Your journey"
        subtitle={`${fromLabel} → ${toLabel}`}
        onBack={goBack}
      />

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 32 }]}
      >
        {/* Data source badge */}
        {source !== 'api' && (
          <View style={styles.sampleBadge}>
            <Text style={styles.sampleBadgeText}>⚠️ Sample data — not a live route</Text>
          </View>
        )}

        {/* Quick-stats strip */}
        <View style={styles.statsStrip}>
          <View style={styles.statItem}>
            <Text style={styles.statValue}>{formatZar(plan.totalFareZar)}</Text>
            <Text style={styles.statLabel}>Total fare</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statItem}>
            <Text style={styles.statValue}>
              {totalMinutes === null ? `${plan.legs.length}` : formatDuration(totalMinutes)}
            </Text>
            <Text style={styles.statLabel}>{totalMinutes === null ? 'Legs' : 'Duration'}</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statItem}>
            <Text style={styles.statValue}>{taxiCount}</Text>
            <Text style={styles.statLabel}>Taxi{taxiCount === 1 ? '' : 's'}</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statItem}>
            <Text style={styles.statValue}>{formatZar(cash)}</Text>
            <Text style={styles.statLabel}>Carry cash</Text>
          </View>
        </View>

        {/* Map */}
        <View style={styles.mapWrap}>
          {canRenderMap ? (
            <MapView
              ref={mapRef}
              style={styles.map}
              initialRegion={INITIAL_REGION}
              // The native blue dot and its recentre button only need the
              // permission, not our own first fix: they keep working while a
              // fix is slow, and stay off when permission is denied.
              showsUserLocation={permissionGranted}
              showsMyLocationButton={permissionGranted}
              onLongPress={(event) => setDropoff(event.nativeEvent.coordinate)}
            >
              {/* MapView only draws Marker/Polyline children; keys sit on
                  Fragments because a <View> wrapper hides the whole group. */}
              {plan.legs.map((leg, index) => {
                const coordinates = leg.path.map((p) => ({ latitude: p.lat, longitude: p.lng }));
                const color = LEG_COLORS[index % LEG_COLORS.length]!;
                const midpoint = polylineMidpoint(leg.path);
                const focused = activeLeg === index;
                // A focused leg is drawn thick and solid on top; the rest stay
                // visible but recede so the current taxi is unmistakable.
                const dimmed = activeLeg !== null && !focused;
                return (
                  <Fragment key={`leg-${index}`}>
                    <Polyline
                      coordinates={coordinates}
                      strokeColor={dimmed ? withOpacity(color, 0.35) : color}
                      strokeWidth={focused ? 7 : 4}
                      lineCap="round"
                      zIndex={focused ? 2 : 1}
                    />
                    {midpoint ? (
                      <Marker
                        coordinate={{ latitude: midpoint.lat, longitude: midpoint.lng }}
                        anchor={{ x: 0.5, y: 0.5 }}
                      >
                        <View style={[styles.fareBubble, { backgroundColor: color }]}>
                          <Text style={styles.fareBubbleText}>{formatZar(leg.fareZar)}</Text>
                        </View>
                      </Marker>
                    ) : null}
                  </Fragment>
                );
              })}
              {plan.legs.map((leg, index) => {
                const start = leg.path[0];
                const end = leg.path[leg.path.length - 1];
                const lastLeg = index === plan.legs.length - 1;
                return (
                  <Fragment key={`stops-${index}`}>
                    {start ? (
                      <Marker
                        coordinate={{ latitude: start.lat, longitude: start.lng }}
                        title={leg.fromName}
                        pinColor={index === 0 ? PIN_COLORS.start : PIN_COLORS.transfer}
                      />
                    ) : null}
                    {end && lastLeg ? (
                      <Marker
                        coordinate={{ latitude: end.lat, longitude: end.lng }}
                        title={leg.toName}
                        pinColor={PIN_COLORS.end}
                      />
                    ) : null}
                  </Fragment>
                );
              })}
              {dropoff ? (
                <Marker
                  coordinate={dropoff}
                  title="Get off here"
                  description="Your chosen drop-off point"
                  pinColor={PIN_COLORS.dropoff}
                />
              ) : null}
            </MapView>
          ) : (
            <MapFallback />
          )}

          {/* Live-position overlay: distance to the chosen stop, or how to set one */}
          {canRenderMap ? (
            <View style={styles.mapOverlay} pointerEvents="box-none">
              {dropoff ? (
                <View style={styles.stopChip}>
                  <Text style={styles.stopChipText}>
                    {stopDistanceMetres === null
                      ? 'Stop set'
                      : formatStopDistance(stopDistanceMetres)}
                  </Text>
                  <Pressable
                    onPress={() => setDropoff(null)}
                    hitSlop={8}
                    style={styles.stopChipClear}
                    accessibilityRole="button"
                    accessibilityLabel="Clear the drop-off pin"
                  >
                    <Text style={styles.stopChipClearText}>✕</Text>
                  </Pressable>
                </View>
              ) : (
                <View style={styles.mapNotice}>
                  <Text style={styles.mapNoticeText}>
                    {locationStatus === 'unavailable'
                      ? '📍 Location off — live position hidden'
                      : userLocation
                        ? 'Long-press the map to set your stop'
                        : 'Finding your position…'}
                  </Text>
                </View>
              )}
            </View>
          ) : null}

          {/* Map legend */}
          <View style={styles.mapLegend}>
            <View style={styles.mapLegendItem}>
              <View style={[styles.mapLegendDot, { backgroundColor: PIN_COLORS.start }]} />
              <Text style={styles.mapLegendText}>Start</Text>
            </View>
            <View style={styles.mapLegendItem}>
              <View style={[styles.mapLegendDot, { backgroundColor: PIN_COLORS.transfer }]} />
              <Text style={styles.mapLegendText}>Transfer</Text>
            </View>
            <View style={styles.mapLegendItem}>
              <View style={[styles.mapLegendDot, { backgroundColor: PIN_COLORS.end }]} />
              <Text style={styles.mapLegendText}>End</Text>
            </View>
            {dropoff ? (
              <View style={styles.mapLegendItem}>
                <View style={[styles.mapLegendDot, { backgroundColor: PIN_COLORS.dropoff }]} />
                <Text style={styles.mapLegendText}>Your stop</Text>
              </View>
            ) : null}
          </View>
        </View>

        {/* Step by step */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>Step by step</Text>
            <Text style={styles.sectionHint}>Tap a leg to focus it on the map</Text>
          </View>
          {plan.legs.map((leg, index) => (
            <LegRow
              key={`${leg.fromRankId}-${leg.toRankId}-${index}`}
              leg={leg}
              index={index}
              isLast={index === plan.legs.length - 1}
              active={activeLeg === index}
              highDemand={hotCorridors.has(`${leg.fromRankId}->${leg.toRankId}`)}
              onPress={() => focusLeg(index)}
            />
          ))}
        </View>

        {/* Cash tip card */}
        {!isWalkOnly && (
          <View style={styles.cashCard}>
            <View style={styles.cashIconWrap}>
              <Text style={styles.cashIcon}>💵</Text>
            </View>
            <View style={styles.cashText}>
              <Text style={styles.cashAmount}>Carry {formatZar(cash)} in cash</Text>
              <Text style={styles.cashNote}>
                Operators rarely give change — carry small notes and coins.
              </Text>
            </View>
          </View>
        )}

        {/* Demand button */}
        {!isWalkOnly && (
          <Pressable
            style={({ pressed }) => [
              styles.demandButton,
              demandState === 'sent' && styles.demandButtonSent,
              pressed && demandState !== 'sent' && styles.demandButtonPressed,
            ]}
            onPress={onReportDemand}
            disabled={demandState === 'sending' || demandState === 'sent'}
          >
            <Text style={[styles.demandText, demandState === 'sent' && styles.demandTextSent]}>
              {demandState === 'sending'
                ? 'Reporting demand…'
                : demandState === 'sent'
                  ? '✅ Demand reported — marshals notified'
                  : demandState === 'failed'
                    ? 'Could not report — tap to retry'
                    : '📢 Report high demand on this route'}
            </Text>
          </Pressable>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  scroll: { flex: 1 },
  content: { paddingHorizontal: 16, paddingTop: 8, gap: 14 },

  /* Sample badge ---------------------------------------------------------- */
  sampleBadge: {
    backgroundColor: colors.amberBg,
    borderRadius: radii.pill,
    paddingHorizontal: 14,
    paddingVertical: 8,
    alignSelf: 'flex-start',
  },
  sampleBadgeText: { fontSize: 12, fontWeight: '600', color: colors.amberText },

  /* Stats strip ----------------------------------------------------------- */
  statsStrip: {
    flexDirection: 'row',
    backgroundColor: colors.surface,
    borderRadius: radii.xl,
    paddingVertical: 16,
    paddingHorizontal: 8,
    ...cardShadow,
  },
  statItem: { flex: 1, alignItems: 'center', gap: 3 },
  // Four stats share the strip now (fare, duration, taxis, cash); 17 px keeps
  // "R52" and "2 h 55" on one line on a 360 px phone.
  statValue: { fontSize: 17, fontWeight: '800', color: colors.accent },
  statLabel: { fontSize: 11, color: colors.textSecondary, fontWeight: '500' },
  statDivider: { width: 1, backgroundColor: colors.border, marginVertical: 4 },

  /* Map ------------------------------------------------------------------- */
  mapWrap: {
    height: 240,
    borderRadius: radii.xl,
    overflow: 'hidden',
    backgroundColor: colors.surface,
    ...cardShadow,
  },
  map: { flex: 1 },
  fareBubble: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radii.pill,
  },
  fareBubbleText: { color: '#fff', fontSize: 12, fontWeight: '700' },
  mapLegend: {
    position: 'absolute',
    // Bottom-left: Android's my-location button owns the bottom-right corner
    // and the legend would sit on top of it.
    bottom: 10,
    left: 10,
    backgroundColor: 'rgba(255,255,255,0.92)',
    borderRadius: radii.lg,
    padding: 8,
    gap: 4,
    ...chipShadow,
  },
  mapLegendItem: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  mapLegendDot: { width: 8, height: 8, borderRadius: 4 },
  mapLegendText: { fontSize: 11, fontWeight: '500', color: colors.text },
  mapOverlay: {
    position: 'absolute',
    top: 10,
    left: 10,
    right: 10,
    alignItems: 'flex-start',
  },
  mapNotice: {
    backgroundColor: 'rgba(255,255,255,0.92)',
    borderRadius: radii.pill,
    paddingHorizontal: 10,
    paddingVertical: 6,
    ...chipShadow,
  },
  mapNoticeText: { fontSize: 11, fontWeight: '500', color: colors.textSecondary },
  stopChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: 'rgba(255,255,255,0.96)',
    borderRadius: radii.pill,
    paddingLeft: 12,
    paddingRight: 6,
    paddingVertical: 5,
    ...chipShadow,
  },
  stopChipText: { fontSize: 12, fontWeight: '700', color: colors.text },
  stopChipClear: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: colors.fill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stopChipClearText: { fontSize: 12, fontWeight: '700', color: colors.textSecondary },

  /* Section --------------------------------------------------------------- */
  section: { gap: 8 },
  sectionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  sectionTitle: { fontSize: 18, fontWeight: '800', color: colors.text },
  sectionHint: { fontSize: 12, color: colors.textFaint },

  /* Leg cards ------------------------------------------------------------- */
  legCard: {
    flexDirection: 'row',
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    overflow: 'hidden',
    borderWidth: 1.5,
    borderColor: colors.border,
    ...chipShadow,
  },
  legCardActive: {
    borderColor: colors.accent,
    backgroundColor: colors.accentSoft,
  },
  legCardPressed: { borderColor: colors.accentBorder },
  legStrip: { width: 5 },
  legBody: { flex: 1, padding: 12, gap: 5 },
  legBadgeRow: { flexDirection: 'row', gap: 6, alignItems: 'center', flexWrap: 'wrap' },
  stepBadge: {
    borderRadius: radii.pill,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  stepBadgeText: { fontSize: 11, fontWeight: '700' },
  activeBadge: {
    borderRadius: radii.pill,
    paddingHorizontal: 8,
    paddingVertical: 2,
    backgroundColor: colors.accentSoft,
  },
  activeBadgeText: { fontSize: 11, fontWeight: '600', color: colors.accent },
  transferBadge: {
    borderRadius: radii.pill,
    paddingHorizontal: 8,
    paddingVertical: 2,
    backgroundColor: '#FEF3C7',
  },
  transferBadgeText: { fontSize: 11, fontWeight: '600', color: '#92400E' },
  walkBadge: {
    borderRadius: radii.pill,
    paddingHorizontal: 8,
    paddingVertical: 2,
    backgroundColor: colors.greenSoft,
  },
  walkBadgeText: { fontSize: 11, fontWeight: '600', color: colors.greenDark },
  demandBadge: {
    borderRadius: radii.pill,
    paddingHorizontal: 8,
    paddingVertical: 2,
    backgroundColor: colors.demandBg,
  },
  demandBadgeText: { fontSize: 11, fontWeight: '600', color: colors.demandText },
  legEnds: { fontSize: 14, fontWeight: '600', color: colors.text },
  legMeta: { fontSize: 12, color: colors.textSecondary },
  transferNote: { fontSize: 12, color: colors.amberText, fontStyle: 'italic' },
  legFare: {
    fontSize: 16,
    fontWeight: '800',
    color: colors.accent,
    paddingRight: 14,
    paddingVertical: 14,
    alignSelf: 'center',
  },

  /* Cash card ------------------------------------------------------------- */
  cashCard: {
    flexDirection: 'row',
    gap: 12,
    alignItems: 'center',
    backgroundColor: '#FFFBEB',
    borderRadius: radii.xl,
    padding: 16,
    borderWidth: 1,
    borderColor: '#FDE68A',
  },
  cashIconWrap: {
    width: 44,
    height: 44,
    borderRadius: radii.lg,
    backgroundColor: '#FEF3C7',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cashIcon: { fontSize: 22 },
  cashText: { flex: 1, gap: 3 },
  cashAmount: { fontSize: 15, fontWeight: '700', color: colors.amberText },
  cashNote: { fontSize: 12, lineHeight: 17, color: '#92400E', opacity: 0.8 },

  /* Demand button --------------------------------------------------------- */
  demandButton: {
    backgroundColor: colors.green,
    borderRadius: radii.lg,
    paddingVertical: 16,
    alignItems: 'center',
    marginTop: 4,
    ...chipShadow,
  },
  demandButtonPressed: { backgroundColor: colors.greenPressed },
  demandButtonSent: { backgroundColor: colors.greenSoft },
  demandText: { color: '#fff', fontSize: 15, fontWeight: '700' },
  demandTextSent: { color: colors.greenDark },

  /* Empty state ----------------------------------------------------------- */
  emptyContainer: { flex: 1, backgroundColor: colors.bg },
  emptyBodyWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
    gap: 12,
  },
  emptyEmoji: { fontSize: 48, marginBottom: 4 },
  emptyTitle: { fontSize: 20, fontWeight: '800', color: colors.text, textAlign: 'center' },
  emptyBody: {
    fontSize: 14,
    lineHeight: 21,
    color: colors.textSecondary,
    textAlign: 'center',
  },
  cta: {
    backgroundColor: colors.accent,
    borderRadius: radii.lg,
    paddingVertical: 14,
    paddingHorizontal: 28,
    marginTop: 8,
    ...chipShadow,
  },
  ctaPressed: { backgroundColor: colors.accentPressed },
  ctaText: { color: '#fff', fontSize: 15, fontWeight: '700' },
});
