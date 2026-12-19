# Liftgate

Liftgate is a self-hosted A/B testing platform you can safely watch while it runs. Most homemade experiment dashboards get two things wrong: checking a classical p-value every day until it dips below 0.05 produces false winners, and counters that update per event drift when events arrive late, twice or out of order. Liftgate uses sequential statistics that stay valid however often you look, and derives every number from stored facts, so delivery order cannot change a result. It ships as a TypeScript monorepo with a statistics engine, a server-side SDK, an API with a background worker on PostgreSQL, and a React dashboard.

[![CI](https://github.com/Milindpatel/liftgate/actions/workflows/ci.yml/badge.svg)](https://github.com/Milindpatel/liftgate/actions/workflows/ci.yml)

## Does the peeking problem matter?

`npm run validate:stats` simulates 2,000 experiments, each checked daily for 28 days at α = 0.05:

| True lift | Classical test, ever "significant" | Liftgate, ever significant | Liftgate without CUPED |
| --------- | ---------------------------------- | -------------------------- | ---------------------- |
| 0%        | **26.9%** (all false)              | **1.4%**                   | 0.6%                   |
| 3%        | 74.7%                              | 30.3%                      | 17.0%                  |
| 5%        | 98.3%                              | 79.3%                      | 55.0%                  |

With daily peeking, the classical test calls more than one in four no-op changes a win. Liftgate stays under its 5% budget, and pays for it with power: smaller effects take longer to confirm. CUPED buys much of that back.

## Features

- **Deterministic assignment** with MurmurHash3, evaluated locally in the SDK. No network call per decision.
- **Layers**: experiments in one layer never share a user, and a PostgreSQL exclusion constraint enforces it.
- **Sticky ramp-ups**: raising traffic from 10% to 60% never moves a user who already has a variant.
- **Always-valid inference**: mixture sequential tests and confidence sequences instead of fixed-horizon p-values.
- **CUPED** variance reduction from each user's own behaviour before exposure.
- **Sample ratio mismatch detection** with a sequential test; a broken split blocks every conclusion.
- **Guardrails** with non-inferiority margins. A win that breaks one is not a win.
- **A plain decision** (ship, stop, keep running, invalid, collecting), with its reasons.
- **Idempotent ingestion** with per-item rejection, and a worker you can run many of.
- **Dashboard** with interval plots, effect over time, layer occupancy, ramp/stop controls, audit history and a sample-size planner. Light and dark.

## Quick start

With Docker:

```bash
docker compose up -d --build --wait api worker
docker compose run --rm seed
```

Open <http://localhost:8080> and sign in with `dev-admin-key`.

With Node 22.12+ and a PostgreSQL server (the role must be allowed to create the `btree_gist` extension, which database owners can):

```bash
npm install
cp .env.example .env      # point DATABASE_URL at an empty database
npm run build
npm run migrate
npm start                 # API and worker on http://localhost:8080
npm run demo:seed         # in a second terminal
```

The seeder sends two weeks of traffic from 16,000 simulated users through the real SDK and API. Their true behaviour is known, so you can check the verdicts:

| Experiment          | Built-in truth                                                   | Liftgate says               |
| ------------------- | ---------------------------------------------------------------- | --------------------------- |
| `one-page-checkout` | Purchases go from 30% to 37%                                     | Ship it                     |
| `free-shipping-bar` | No effect                                                        | Keep running                |
| `semantic-ranking`  | Both variants earn more clicks; one makes 45% more searches slow | Ship the fast one           |
| `welcome-video`     | A tracking bug drops 15% of exposures in one arm                 | Results are not trustworthy |

## Using the SDK

```ts
import { LiftgateClient } from '@liftgate/sdk';

const liftgate = new LiftgateClient({ baseUrl: 'http://localhost:8080', sdkKey: 'dev-sdk-key' });
await liftgate.start();

const variant = liftgate.variant('one-page-checkout', user.id, { country: 'CA' });
if (variant === 'one-page') renderOnePage();
else renderThreeSteps(); // control, or not in the experiment

liftgate.track(user.id, 'purchase', 59.9);
await liftgate.close(); // on shutdown: sends what is buffered
```

The package is not on npm; use it from this workspace.

Create and start an experiment:

```bash
curl -X POST localhost:8080/api/experiments \
  -H 'authorization: Bearer dev-admin-key' -H 'content-type: application/json' -d '{
  "key": "sticky-cart", "name": "Sticky cart", "layer": "checkout", "slotPercent": 10,
  "hypothesis": "A cart that stays visible raises purchases.",
  "variants": [
    { "key": "control", "name": "Scrolls away", "weight": 1, "isControl": true },
    { "key": "sticky", "name": "Stays visible", "weight": 1, "isControl": false }
  ],
  "metrics": [
    { "key": "purchase", "role": "primary" },
    { "key": "support-tickets", "role": "guardrail", "margin": 0.1 }
  ]
}'
curl -X POST localhost:8080/api/experiments/sticky-cart/start \
  -H 'authorization: Bearer dev-admin-key' -H 'content-type: application/json' -d '{"rampPercent": 25}'
```

## Architecture

```mermaid
flowchart LR
  subgraph service [Your service]
    SDK["SDK<br/>local assignment, buffered sends"]
  end
  SDK -- "poll config (ETag)" --> API
  SDK -- "exposures + events" --> API
  UI[React dashboard] -- "admin key" --> API
  API["Fastify API"] -- "facts + dirty units,<br/>one transaction" --> PG[(PostgreSQL)]
  W["Attribution workers<br/>SKIP LOCKED"] <-- "recompute per-user values" --> PG
  PG -- "sums per arm and day" --> API
  API --> E["Stats engine<br/>CUPED, sequential tests, SRM, decision"]
```

1. The SDK polls running experiments and assigns users locally. `variant()` records an exposure the first time it sees a user; `track()` buffers events. Retries reuse event ids.
2. `POST /v1/ingest` stores exposures and events and marks the affected users dirty, in one transaction.
3. Workers claim dirty users and recompute their metric values from the raw rows: what happened after first exposure, and what happened in the covariate window before it.
4. A results request sums those values in SQL to six numbers per arm, metric and day. The engine turns them into estimates and a decision without seeing a single user.

| Path              | What it holds                                                          |
| ----------------- | ---------------------------------------------------------------------- |
| `packages/engine` | Hashing, assignment, statistics, decision rules. Pure, no dependencies |
| `packages/sdk`    | Server-side client                                                     |
| `apps/server`     | API, worker, migrations, demo seeder                                   |
| `apps/web`        | Dashboard                                                              |

**Stack:** TypeScript 6, Node 22, Fastify 5, PostgreSQL, Zod 4, React 19, Vite 8, Vitest 5. Charts are hand-written SVG.

## API

`/v1/*` takes the SDK key and `/api/*` the admin key, both as bearer tokens.

| Route                                                     | Purpose                                    |
| --------------------------------------------------------- | ------------------------------------------ |
| `GET /v1/config`                                          | Running experiments, with ETag             |
| `POST /v1/ingest`                                         | Up to 1,000 exposures and events           |
| `GET, POST /api/experiments`, `GET /api/experiments/:key` | List, create, read                         |
| `POST /api/experiments/:key/start`, `/ramp`, `/stop`      | Lifecycle                                  |
| `GET /api/experiments/:key/results`, `/audit`             | Analysis and history                       |
| `GET, POST /api/layers`, `/api/metrics`                   | Catalog                                    |
| `POST /api/power`                                         | Sample size per arm                        |
| `GET /healthz`, `/readyz`                                 | Liveness; readiness including the database |

Direct dependencies are pinned to exact versions, but no lockfile is committed yet. `npm install` writes a `package-lock.json`; commit it to pin transitive versions too, then switch CI and the Dockerfile to `npm ci`.

## Testing

The integration tests need PostgreSQL and **wipe the database they are given**. They refuse any whose name does not end in `_test`.

```bash
export TEST_DATABASE_URL=postgres://liftgate:liftgate@localhost:5432/liftgate_test
npm test                  # everything
npm run test:unit         # engine and SDK only, no database
npm run lint
npm run typecheck
npm run validate:stats    # the simulation above, about 10 seconds
```

Worth a look:

- `attribution.test.ts` sends the same traffic in order, then shuffled, duplicated and in parallel with three racing workers, and expects identical results.
- `statistics.test.ts` runs A/A simulations and fails if peeking inflates the error rate.
- `experiments.test.ts` starts five experiments at once in a layer with room for four.

CI also builds the containers, seeds the demo and checks all four verdicts.

## Design decisions and trade-offs

**Recompute per user instead of incrementing counters.** Counters are cheaper, but an exposure that arrives after its events, or a retry, corrupts them for good. Recomputing costs one indexed range scan per dirty user and makes results a function of the stored facts. A user with a very long event history is correspondingly slower to process.

**PostgreSQL as the queue.** Marking a user dirty commits together with the event, so nothing can be stored but never counted. The marking uses `ON CONFLICT DO UPDATE`, not `DO NOTHING`: the update holds a row lock until commit, which stops a worker from clearing the flag before it can see the new events. A test covers that race.

**Two hashes per assignment.** One decides whether a user is in the experiment, the other which variant they get. With a single hash, a user's place in the layer would influence their variant.

**No ramp-downs, no mid-flight edits.** Both would switch users who already have a variant, which biases the comparison. Stop and start a new experiment instead.

**Crossovers are excluded.** Users who saw two variants are counted and left out. If that number is large, the assignment unit is probably wrong.

**Approximations to know about.**

- The tests are asymptotic. Nothing is claimed below 100 units per arm, and very skewed metrics need more, or a `cap`.
- Relative intervals divide by the observed control mean and ignore its uncertainty. That does not affect whether an effect differs from zero, but it makes guardrail checks against a relative margin slightly optimistic.
- α is Bonferroni-corrected for the number of treatments, not for secondary metrics. Treat those as exploratory.
- The timeline groups users by exposure day using their metric values as known now. It is not a replay of what the dashboard showed that day.

**Two static API keys** rather than user accounts. Put the dashboard behind your own SSO proxy, and change the development keys before exposing anything.

## Roadmap

Tracked as [issues](https://github.com/Milindpatel/liftgate/issues): ratio metrics with the delta method, an experiment editor in the dashboard, automatic stop on guardrail harm, segment breakdowns, and event retention through partitioning.

## References

- Johari, Pekelis, Walsh, [Always Valid Inference](https://arxiv.org/abs/1512.04922)
- Deng, Xu, Kohavi, Walker, _Improving the Sensitivity of Online Controlled Experiments by Utilizing Pre-Experiment Data_ (CUPED), WSDM 2013
- Lindon, Malek, [Anytime-Valid Inference for Multinomial Count Data](https://arxiv.org/abs/2011.03567)

## License

[MIT](LICENSE)
