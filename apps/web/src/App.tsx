import { useEffect, useState, type FormEvent } from 'react';
import { request, session, useApi, type Experiment, type Layer } from './api';
import { Detail } from './Detail';
import { Planner } from './Planner';
import { percent } from './format';

function useHash(): string {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const update = () => setHash(location.hash);
    addEventListener('hashchange', update);
    return () => removeEventListener('hashchange', update);
  }, []);
  return hash.replace(/^#\/?/, '');
}

export function App() {
  const [signedIn, setSignedIn] = useState(() => session.get() !== null);
  const route = useHash();
  if (!signedIn) return <SignIn onDone={() => setSignedIn(true)} />;
  const signOut = () => {
    session.clear();
    setSignedIn(false);
  };
  const [view, key] = route.split('/');
  return (
    <>
      <nav>
        <a className="brand" href="#/">
          Liftgate
        </a>
        <a href="#/" aria-current={view === '' || view === 'experiments' ? 'page' : undefined}>
          Experiments
        </a>
        <a href="#/plan" aria-current={view === 'plan' ? 'page' : undefined}>
          Sample size
        </a>
        <button type="button" onClick={signOut}>
          Sign out
        </button>
      </nav>
      <main>
        {view === 'plan' ? (
          <Planner />
        ) : view === 'experiments' && key ? (
          <Detail key={key} experimentKey={decodeURIComponent(key)} />
        ) : (
          <Overview onUnauthorized={signOut} />
        )}
      </main>
    </>
  );
}

function SignIn({ onDone }: { onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    session.set(String(new FormData(event.currentTarget).get('key')));
    try {
      await request('/layers');
      onDone();
    } catch (cause) {
      session.clear();
      setError((cause as Error).message);
    }
  }
  return (
    <main className="sign-in">
      <h1>Liftgate</h1>
      <form onSubmit={(event) => void submit(event)}>
        <label>
          Admin key
          <input name="key" type="password" required autoFocus autoComplete="current-password" />
        </label>
        <button className="primary">Sign in</button>
        {error && <p className="error">{error}</p>}
      </form>
    </main>
  );
}

const href = (key: string) => `#/experiments/${encodeURIComponent(key)}`;

function Overview({ onUnauthorized }: { onUnauthorized: () => void }) {
  const experiments = useApi<Experiment[]>('/experiments', 15_000);
  const layers = useApi<Layer[]>('/layers', 15_000);
  const unauthorized = experiments.error?.status === 401;
  useEffect(() => {
    if (unauthorized) onUnauthorized();
  }, [unauthorized, onUnauthorized]);

  if (experiments.error) return <p className="error">{experiments.error.message}</p>;
  if (!experiments.data) return <p className="muted">Loading…</p>;
  return (
    <>
      <h1>Experiments</h1>
      {experiments.data.length === 0 && (
        <p className="panel">
          Nothing here yet. Create one with <code>POST /api/experiments</code>, or run{' '}
          <code>npm run demo:seed</code> for two weeks of sample traffic.
        </p>
      )}
      <ul className="experiments">
        {experiments.data.map((e) => (
          <li key={e.key}>
            <a href={href(e.key)}>{e.name}</a>
            <span className={`status ${e.status}`}>
              {e.status === 'running' && e.rampPercent < 100
                ? `running at ${e.rampPercent}%`
                : e.status}
            </span>
            <p>{e.hypothesis}</p>
          </li>
        ))}
      </ul>

      <h2>Layers</h2>
      <p className="note">
        Experiments in the same layer never share a user. Experiments in different layers overlap
        independently.
      </p>
      {layers.data?.map((layer) => (
        <div className="layer" key={layer.key}>
          <span>{layer.name}</span>
          <div className="track">
            {layer.slots.map((slot) => (
              <a
                key={slot.experiment}
                href={href(slot.experiment)}
                title={`${slot.experiment}: ${percent((slot.end - slot.start) / 10_000, 0)} reserved, ${slot.rampPercent}% of it live`}
                style={{ left: `${slot.start / 100}%`, width: `${(slot.end - slot.start) / 100}%` }}
              >
                {slot.experiment}
              </a>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}
