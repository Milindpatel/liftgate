export const percent = (x: number, digits = 1) => `${(x * 100).toFixed(digits)}%`;
export const signedPercent = (x: number, digits = 1) =>
  `${x > 0 ? '+' : x < 0 ? '−' : ''}${percent(Math.abs(x), digits)}`;
export const integer = (x: number) => Math.round(x).toLocaleString('en-US');
export const decimal = (x: number) =>
  x.toLocaleString('en-US', { maximumFractionDigits: Math.abs(x) < 10 ? 3 : 1 });
export const pValue = (p: number) => (p < 0.0001 ? '<0.0001' : p.toFixed(4));
export const day = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
