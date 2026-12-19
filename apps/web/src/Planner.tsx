import { useState, type FormEvent } from 'react';
import { request } from './api';
import { integer } from './format';

const FIELDS = [
  { name: 'mean', label: 'Current mean', value: '0.3', hint: 'For a conversion rate, 0.3 is 30%' },
  {
    name: 'standardDeviation',
    label: 'Standard deviation',
    value: '0.458',
    hint: 'For a rate p: √(p(1−p))',
  },
  {
    name: 'relativeEffect',
    label: 'Smallest relative change worth finding',
    value: '0.05',
    hint: '0.05 is 5%',
  },
  { name: 'power', label: 'Power', value: '0.8', hint: 'Chance of finding it if it is real' },
  {
    name: 'covariateCorrelation',
    label: 'Correlation with past behaviour',
    value: '0',
    hint: 'CUPED cuts variance by its square',
  },
];

export function Planner() {
  const [units, setUnits] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body = Object.fromEntries(FIELDS.map((f) => [f.name, Number(form.get(f.name))]));
    try {
      setUnits((await request<{ unitsPerArm: number }>('/power', body)).unitsPerArm);
      setError(null);
    } catch (cause) {
      setUnits(null);
      setError((cause as Error).message);
    }
  }
  return (
    <>
      <h1>Sample size</h1>
      <p className="lede">
        Units needed for a single look at the end. Monitoring continuously costs more, so treat this
        as the minimum.
      </p>
      <form className="planner" onSubmit={(event) => void submit(event)}>
        {FIELDS.map((f) => (
          <label key={f.name}>
            {f.label}
            <input name={f.name} type="number" step="any" defaultValue={f.value} required />
            <small>{f.hint}</small>
          </label>
        ))}
        <button className="primary">Calculate</button>
      </form>
      <output className="answer">
        {error && <span className="error">{error}</span>}
        {units !== null && (
          <>
            <strong>{integer(units)}</strong> units per variant
          </>
        )}
      </output>
    </>
  );
}
