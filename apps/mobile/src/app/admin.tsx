import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import type { MarshalRoute, MarshalRouteListResponse } from '@hackathon26/shared';
import {
  ApiError,
  apiBaseUrl,
  listMarshalRoutes,
  saveMarshalRoute,
  setRouteBlocked,
} from '../lib/api';
import { formatZar } from '../lib/format';
import { ScreenHeader } from '../components/ScreenHeader';
import { cardShadow, colors, radii } from '../lib/theme';

/**
 * Marshal console — the operator's view of the routes table.
 *
 * Deliberately minimal and not linked from the commuter screens: open it at
 * /admin (deep link transitguide://admin) with the token from MARSHAL_TOKEN in
 * services/api/.env. The token is held in memory for this screen only and is
 * never written to storage; if the API has no MARSHAL_TOKEN set, leave it blank.
 *
 * What it does: list every route (GET /marshal/routes), edit fare and minutes
 * (PUT /marshal), and toggle a strike block (PATCH /marshal/:id/block, both
 * directions by default). Geometry is left alone — a fare edit must not erase
 * the surveyed line.
 */

type Notice = { kind: 'ok' | 'warn' | 'error'; text: string };

function describeFailure(failure: unknown): string {
  if (failure instanceof ApiError) return failure.userMessage;
  return failure instanceof Error ? failure.message : 'Something went wrong.';
}

/** Accepts "12", "12.50" and "12,50"; returns null for anything else. */
function parseNumber(raw: string): number | null {
  const value = Number.parseFloat(raw.replace(',', '.').trim());
  return Number.isFinite(value) ? value : null;
}

function RouteCard({
  route,
  token,
  onChanged,
}: {
  route: MarshalRoute;
  token: string;
  onChanged: () => Promise<void>;
}) {
  const [fare, setFare] = useState(String(route.fareZar));
  const [minutes, setMinutes] = useState(String(route.minutes));
  const [busy, setBusy] = useState<'save' | 'block' | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  // A reload can bring new server values (another marshal, or our own write).
  useEffect(() => {
    setFare(String(route.fareZar));
    setMinutes(String(route.minutes));
  }, [route.fareZar, route.minutes]);

  const dirty = fare !== String(route.fareZar) || minutes !== String(route.minutes);

  const onSave = async () => {
    const fareZar = parseNumber(fare);
    const mins = parseNumber(minutes);
    if (fareZar === null || fareZar < 0) {
      setNotice({ kind: 'error', text: 'Fare must be a number of rand, 0 or more.' });
      return;
    }
    if (mins === null || mins <= 0) {
      setNotice({ kind: 'error', text: 'Minutes must be a number greater than 0.' });
      return;
    }
    setBusy('save');
    setNotice(null);
    try {
      // No `path` in the body: the API only writes the columns it is sent, so
      // the surveyed geometry survives a fare edit.
      const result = await saveMarshalRoute(token, {
        id: route.id,
        fromRankId: route.fromRankId,
        toRankId: route.toRankId,
        fareZar,
        minutes: mins,
        isBlocked: route.isBlocked,
      });
      setNotice(
        result.warnings.length > 0
          ? { kind: 'warn', text: result.warnings.join(' ') }
          : { kind: 'ok', text: 'Saved.' },
      );
      await onChanged();
    } catch (failure) {
      setNotice({ kind: 'error', text: describeFailure(failure) });
    } finally {
      setBusy(null);
    }
  };

  const onToggleBlock = async () => {
    setBusy('block');
    setNotice(null);
    try {
      const result = await setRouteBlocked(token, route.id, !route.isBlocked);
      const directions = result.updatedIds.length > 1 ? 'both directions' : 'one direction';
      setNotice({
        kind: result.warnings.length > 0 ? 'warn' : 'ok',
        text: `${route.isBlocked ? 'Unblocked' : 'Blocked'} ${directions}.${
          result.warnings.length > 0 ? ` ${result.warnings.join(' ')}` : ''
        }`,
      });
      await onChanged();
    } catch (failure) {
      setNotice({ kind: 'error', text: describeFailure(failure) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={[styles.card, cardShadow]}>
      <View style={styles.cardTop}>
        <Text style={styles.cardTitle} numberOfLines={2}>
          {route.fromName} → {route.toName}
        </Text>
        {route.isBlocked ? (
          <View style={styles.blockedPill}>
            <Text style={styles.blockedPillText}>Blocked</Text>
          </View>
        ) : null}
      </View>

      <Text style={styles.cardMeta} numberOfLines={1}>
        {formatZar(route.fareZar)} · {route.minutes} min ·{' '}
        {route.hasPath ? 'surveyed path' : 'no path'} · {route.source ?? 'source unknown'}
      </Text>

      <View style={styles.inputRow}>
        <View style={styles.inputGroup}>
          <Text style={styles.inputLabel}>Fare (R)</Text>
          <TextInput
            style={styles.input}
            value={fare}
            onChangeText={setFare}
            keyboardType="decimal-pad"
            accessibilityLabel={`Fare for ${route.fromName} to ${route.toName}`}
          />
        </View>
        <View style={styles.inputGroup}>
          <Text style={styles.inputLabel}>Minutes</Text>
          <TextInput
            style={styles.input}
            value={minutes}
            onChangeText={setMinutes}
            keyboardType="number-pad"
            accessibilityLabel={`Minutes for ${route.fromName} to ${route.toName}`}
          />
        </View>
      </View>

      <View style={styles.actionRow}>
        <Pressable
          style={({ pressed }) => [
            styles.saveButton,
            !dirty && styles.saveButtonDisabled,
            pressed && dirty && styles.saveButtonPressed,
          ]}
          onPress={onSave}
          disabled={!dirty || busy !== null}
          accessibilityRole="button"
        >
          {busy === 'save' ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <Text style={styles.saveButtonText}>{dirty ? 'Save fare & time' : 'Saved'}</Text>
          )}
        </Pressable>

        <Pressable
          style={({ pressed }) => [
            styles.blockButton,
            route.isBlocked && styles.unblockButton,
            pressed && styles.blockButtonPressed,
          ]}
          onPress={onToggleBlock}
          disabled={busy !== null}
          accessibilityRole="button"
        >
          {busy === 'block' ? (
            <ActivityIndicator color={colors.danger} />
          ) : (
            <Text style={[styles.blockButtonText, route.isBlocked && styles.unblockButtonText]}>
              {route.isBlocked ? 'Unblock' : 'Block'}
            </Text>
          )}
        </Pressable>
      </View>

      {notice ? (
        <Text
          style={[
            styles.cardNotice,
            notice.kind === 'error' && styles.cardNoticeError,
            notice.kind === 'ok' && styles.cardNoticeOk,
          ]}
        >
          {notice.text}
        </Text>
      ) : null}
    </View>
  );
}

export default function MarshalConsoleScreen() {
  const insets = useSafeAreaInsets();
  const [token, setToken] = useState('');
  const [list, setList] = useState<MarshalRouteListResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  const load = useCallback(async (withToken: string) => {
    setLoading(true);
    setError(null);
    try {
      setList(await listMarshalRoutes(withToken));
    } catch (failure) {
      setList(null);
      setError(describeFailure(failure));
    } finally {
      setLoading(false);
    }
  }, []);

  // Reload after a write, reusing the token already accepted.
  const reload = useCallback(() => load(token), [load, token]);

  const routes = useMemo(() => {
    const all = list?.routes ?? [];
    const needle = filter.trim().toLowerCase();
    if (!needle) return all;
    return all.filter(
      (route) =>
        route.fromName.toLowerCase().includes(needle) ||
        route.toName.toLowerCase().includes(needle),
    );
  }, [list, filter]);

  const blockedCount = (list?.routes ?? []).filter((route) => route.isBlocked).length;

  const goBack = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  };

  return (
    <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
      <ScreenHeader
        title="Marshal console"
        subtitle={list ? `${list.routes.length} routes · ${blockedCount} blocked` : apiBaseUrl}
        onBack={goBack}
        rightElement={
          list ? (
            <Pressable
              style={({ pressed }) => [styles.refreshButton, pressed && styles.refreshButtonPressed]}
              onPress={reload}
              disabled={loading}
              accessibilityRole="button"
              accessibilityLabel="Reload routes"
            >
              {loading ? <ActivityIndicator color={colors.accent} /> : <Text style={styles.refreshText}>Reload</Text>}
            </Pressable>
          ) : null
        }
      />

      {error ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}

      {list === null ? (
        <View style={styles.gate}>
          <Text style={styles.gateTitle}>Operator access</Text>
          <Text style={styles.gateBody}>
            Enter the token from MARSHAL_TOKEN in services/api/.env. It is held in memory for this
            screen only and never stored. If the API has no MARSHAL_TOKEN set, leave this blank.
          </Text>
          <TextInput
            style={styles.tokenInput}
            value={token}
            onChangeText={setToken}
            placeholder="Marshal token"
            placeholderTextColor={colors.textFaint}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            accessibilityLabel="Marshal token"
          />
          <Pressable
            style={({ pressed }) => [styles.gateButton, pressed && styles.saveButtonPressed]}
            onPress={() => load(token)}
            disabled={loading}
            accessibilityRole="button"
          >
            {loading ? <ActivityIndicator color="#fff" /> : <Text style={styles.gateButtonText}>Load routes</Text>}
          </Pressable>
        </View>
      ) : (
        <>
          {!list.capabilities.hasSource || !list.capabilities.hasUpdatedAt ? (
            <View style={styles.warnBox}>
              <Text style={styles.warnText}>
                This database has no {!list.capabilities.hasSource ? 'source' : 'updated_at'} column
                yet: apply supabase/migrations/0004_flat_schema_upserts.sql or edits lose their
                provenance.
              </Text>
            </View>
          ) : null}

          <TextInput
            style={styles.filterInput}
            value={filter}
            onChangeText={setFilter}
            placeholder="Filter by rank name"
            placeholderTextColor={colors.textFaint}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel="Filter routes by rank name"
          />

          <FlatList
            data={routes}
            keyExtractor={(route) => route.id}
            contentContainerStyle={[styles.listContent, { paddingBottom: insets.bottom + 24 }]}
            keyboardShouldPersistTaps="handled"
            renderItem={({ item }) => <RouteCard route={item} token={token} onChanged={reload} />}
            ListEmptyComponent={
              <Text style={styles.emptyText}>
                {list.routes.length === 0
                  ? 'The routes table is empty. Seed it with npm run seed:db in services/api.'
                  : 'No route matches that filter.'}
              </Text>
            }
          />
        </>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },

  /* Token gate ------------------------------------------------------------ */
  gate: { padding: 20, gap: 10 },
  gateTitle: { fontSize: 18, fontWeight: '800', color: colors.text },
  gateBody: { fontSize: 13, color: colors.textSecondary, lineHeight: 19 },
  tokenInput: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 12,
    paddingVertical: 12,
    fontSize: 14,
    color: colors.text,
  },
  gateButton: {
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    paddingVertical: 14,
    alignItems: 'center',
  },
  gateButtonText: { color: '#fff', fontSize: 15, fontWeight: '700' },

  /* Banners --------------------------------------------------------------- */
  errorBox: {
    marginHorizontal: 16,
    marginBottom: 8,
    backgroundColor: '#FEF2F2',
    borderRadius: radii.md,
    padding: 12,
  },
  errorText: { fontSize: 12, color: '#B91C1C', fontWeight: '500' },
  warnBox: {
    marginHorizontal: 16,
    marginBottom: 8,
    backgroundColor: colors.amberBg,
    borderRadius: radii.md,
    padding: 12,
  },
  warnText: { fontSize: 12, color: colors.amberText, fontWeight: '500' },

  /* List ------------------------------------------------------------------ */
  filterInput: {
    marginHorizontal: 16,
    marginBottom: 8,
    backgroundColor: colors.surface,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 13,
    color: colors.text,
  },
  listContent: { paddingHorizontal: 16, paddingTop: 4, gap: 10 },
  emptyText: { fontSize: 13, color: colors.textSecondary, paddingVertical: 24, textAlign: 'center' },

  /* Route card ------------------------------------------------------------ */
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    padding: 14,
    gap: 8,
  },
  cardTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  cardTitle: { flex: 1, fontSize: 14, fontWeight: '700', color: colors.text, lineHeight: 19 },
  cardMeta: { fontSize: 11, color: colors.textFaint },
  blockedPill: {
    backgroundColor: '#FEE2E2',
    borderRadius: radii.pill,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  blockedPillText: { fontSize: 11, fontWeight: '700', color: '#B91C1C' },

  inputRow: { flexDirection: 'row', gap: 10 },
  inputGroup: { flex: 1, gap: 3 },
  inputLabel: { fontSize: 11, color: colors.textSecondary, fontWeight: '600' },
  input: {
    backgroundColor: colors.fill,
    borderRadius: radii.sm,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
    fontWeight: '600',
    color: colors.text,
  },

  actionRow: { flexDirection: 'row', gap: 10 },
  saveButton: {
    flex: 1,
    backgroundColor: colors.accent,
    borderRadius: radii.sm,
    paddingVertical: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  saveButtonDisabled: { backgroundColor: colors.accentDisabled },
  saveButtonPressed: { opacity: 0.85 },
  saveButtonText: { color: '#fff', fontSize: 13, fontWeight: '700' },
  blockButton: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: radii.sm,
    borderWidth: 1.5,
    borderColor: colors.danger,
    alignItems: 'center',
    justifyContent: 'center',
  },
  blockButtonPressed: { opacity: 0.85 },
  unblockButton: { borderColor: colors.green },
  blockButtonText: { fontSize: 13, fontWeight: '700', color: colors.danger },
  unblockButtonText: { color: colors.green },

  cardNotice: { fontSize: 12, color: colors.amberText },
  cardNoticeError: { color: '#B91C1C' },
  cardNoticeOk: { color: colors.greenDark },

  /* Header button --------------------------------------------------------- */
  refreshButton: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radii.pill,
    backgroundColor: colors.accentSoft,
  },
  refreshButtonPressed: { opacity: 0.8 },
  refreshText: { fontSize: 12, fontWeight: '700', color: colors.accent },
});