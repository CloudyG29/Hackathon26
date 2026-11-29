# Architecture

## What we're building

A step-by-step navigation app for people making a long-distance trip by public
transport for the first time. The product answers four questions before the
commuter leaves home:

1. Which ranks do I go to, and where do I change vehicles?
2. What will it cost, and how much cash must I carry?
3. What does each rank/transfer point actually look like?
4. Which route is cheapest / fastest / easiest at this time of day?

## Repository layout

```
apps/mobile        Expo (React Native) app — the entire user-facing product
packages/shared    Domain types shared by the app and the API (types-only)
services/api       Express REST API — the app's only backend
services/routing   Python graph engine — ranks/legs in, ranked journeys out
data/seed          Real Tshwane taxi data imported from the CSIR ArcGIS server
supabase/          Migrations: 0004 is the deployed flat schema; 0001-0003 are superseded
docs/              This file
```

## Request flow

```
Expo app  --POST /routes/plan-->  services/api  --query-->  Supabase (ranks, routes)
     ^                                 |
     |                                 v
     |                          src/planner.ts — in-process Dijkstra over
     |                          unblocked legs, deterministic tie-breaks:
     |                          cheapest / fastest / easiest
     |                                 |
     +--- ordered legs + totalFareZar -+
```

The app never talks to Supabase directly for routing. All journey logic lives
behind the API so fare rules can change without shipping an app update. The
same search is twinned in `services/routing` (Python) so the algorithm can also
be exercised outside the request path; the Express API does not spawn it.

## Domain model

The whole product rests on three ideas, modelled in `packages/shared`:

- **Rank** — anywhere a commuter boards, alights or changes vehicle. Carries
  the landmark notes and photo that make a first-time visit survivable.
- **Leg** — one hop between two ranks. Directed, because fares are not
  symmetric. Holds `fareZar`, `estimatedMinutes`, `reliability` and
  `departsWhenFull`.
- **RouteOption** — a complete journey: legs + transfers + fare total +
  `cashNeededZar`.

`cashNeededZar` is deliberately separate from `totalFareZar`. Taxi operators
rarely carry change, so the amount of cash a commuter must physically prepare is
usually higher than the sum of the fares. This single field is the difference
between the app being useful and being a fare calculator.

## Ranking strategies

Each priority needs a different edge weight over the same graph:

| Priority   | Edge weight                                                     |
| ---------- | --------------------------------------------------------------- |
| `cheapest` | `fareZar` — unknown fares carry a big penalty, never count as 0 |
| `fastest`  | `minutes` — unknown durations likewise, never look "instant"    |
| `easiest`  | 1 per leg (fewest taxi changes), then minutes as tie-break      |

`safest` remains a design target — it needs time-of-day reliability weighting
the engines do not model yet. The wire contract for the journey-map screen is
typed in `packages/shared`: `RankSuggestion`, `PlanJourneyRequest`, `PlanLeg`,
`PlanResult`.

## Decisions and their trade-offs

**Monorepo with npm workspaces.** One `npm install`, one git history, and the
request/response types cannot drift because the app and API import the same
definitions. Cost: Expo's Metro bundler needed monorepo awareness — which
SDK 52+ now handles automatically, so `apps/mobile` intentionally has **no**
`metro.config.js`. Do not reintroduce `watchFolders` or
`resolver.disableHierarchicalLookup`; the SDK configures these itself.

**`packages/shared` is types-only.** No runtime imports cross the workspace
boundary, so the bundler never resolves another package's JavaScript. When you
add runtime helpers (fare maths, formatters), the wiring already supports it —
just re-check `npx expo start --clear`.

**Supabase over local Postgres.** PostGIS is pre-enabled and there is no Docker
to babysit on demo day. Cost: the free tier pauses inactive projects, so warm
it up before you present.

**Expo Router with `src/app/`.** Every file in `src/app/` is a screen and
`_layout.tsx` defines navigators. Files are the route table, so no separate
navigation config can drift out of sync.

**React comes from the app, not the root.** Expo Router pulls `react-dom`
through its web dependencies (`@expo/ui`, `@radix-ui/*`). Those packages declare
`peer react: "*"`, so a root-level React pin (or a root `overrides` block) ends
up fighting the copy the app declares and npm installs two live copies — the
duplicate-React failure mode Expo warns about. The root manifest therefore
declares **no** dependencies and no `overrides`: `apps/mobile` is the single
source of truth, SDK 58 pins react and react-dom 19.3.0, and npm hoists exactly
one copy of each to the repo root. `npx expo-doctor` is the guard — its
duplicate-native-module check must keep passing after any dependency change.

**`react-native-maps`, not `expo-maps`.** `expo-maps` is still flagged **alpha**
and "will frequently experience breaking changes". `react-native-maps` is the
stable choice and is documented for SDK 58. Cost: Google Maps on Android needs a
key, and the key must be injected at build time via the config plugin in
`apps/mobile/app.config.ts`. iOS needs no key — it uses Apple Maps.

**Two engines, one contract — the "planner twin".** The deterministic
multi-priority search lives in both `services/api/src/planner.ts` (what the API
serves, in-process) and `services/routing/src/routing/planner.py` (the Python
reference, runnable via its FastAPI wrapper or the stdin/stdout CLI bridge).
The Python pytest suite is the shared contract test: both engines must return
identical plans for identical data. Cost: every planner change must land twice
— the tests are what keep the twins honest.

## Status

Implemented: workspace wiring, domain types, `GET /health`, `GET /ranks`
(name and town/city search), `POST /routes/plan` (deterministic planner with a
Python twin), strike rerouting via `PATCH /marshal/:id/block`, demand signals
and corridor aggregation via `GET/POST /demand`, the journey search + map
screen with demand badges, the marshal console at `/admin`, and real CSIR seed
data in `data/seed`.

The database is three flat tables — `ranks(id,name,area,city,lat,lng)`,
`routes(id,from_rank_id,to_rank_id,fare,time_mins,is_blocked,path,source,
updated_at)` and `demand_signals(id,user_id,from_rank_id,to_rank_id,created_at)`
— provisioned by `supabase/migrations/0004_flat_schema_upserts.sql`.

Not implemented: fare calculation beyond the per-leg sum (no `cashNeededZar`
rounding yet), the `safest` priority, user accounts, and per-request Supabase
clients (the API still uses one service-role client for everyone).
