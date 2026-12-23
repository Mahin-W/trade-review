import test from 'node:test';
import assert from 'node:assert/strict';
import { olsHedge, adfTest, egPValue, egCriticalValues, halfLife, correlation, zScore, signalFromZ, evaluatePair, sizePair, PAIR_FILTER } from '../src/pairs.mjs';

// Seeded PRNG + Box-Muller so every run sees identical data.
function mulberry32(seed) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gaussian = (rand) => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
const walk = (seed, n, sd = 0.01, start = Math.log(100)) => {
  const rand = mulberry32(seed);
  let x = start;
  return Array.from({ length: n }, () => (x += sd * gaussian(rand)));
};
// B = random walk, A = 0.5 + 1.2*B + AR(1) noise. Returns close prices (oldest first).
function cointegratedPair(seed, n = 250, phi = 0.8) {
  const rand = mulberry32(seed);
  let b = Math.log(100), e = 0;
  const A = [], B = [];
  for (let i = 0; i < n; i++) {
    b += 0.01 * gaussian(rand);
    e = phi * e + 0.005 * gaussian(rand);
    B.push(Math.exp(b));
    A.push(Math.exp(0.5 + 1.2 * b + e));
  }
  return [A, B];
}
const independentPair = (seed, n = 250) => [walk(seed, n).map(Math.exp), walk(seed + 1000, n).map(Math.exp)];

test('olsHedge recovers an exact linear relation', () => {
  const x = [1, 2, 3, 4, 5, 6], y = x.map((v) => 0.5 + 1.2 * v);
  const { alpha, beta, residuals } = olsHedge(y, x);
  assert.ok(Math.abs(alpha - 0.5) < 1e-9 && Math.abs(beta - 1.2) < 1e-9);
  assert.ok(residuals.every((r) => Math.abs(r) < 1e-9));
});

test('cointegrated pair (phi 0.8, 250 pts) is ELIGIBLE with the right beta and half-life', () => {
  const [A, B] = cointegratedPair(5);
  const r = evaluatePair(A, B);
  assert.equal(r.status, 'ELIGIBLE', JSON.stringify(r));
  assert.deepEqual(r.reasons, []);
  assert.ok(Math.abs(r.beta - 1.2) < 0.1, `beta ${r.beta}`);
  assert.ok(r.halfLife >= 2 && r.halfLife <= 30, `half-life ${r.halfLife}`);
  assert.ok(r.pValue < 0.20);
  assert.ok(Number.isFinite(r.pValueFirstHalf) && Number.isFinite(r.pValueSecondHalf)); // still reported
  assert.ok(r.correlation >= 0.75);
  assert.ok(r.zWindow >= 20 && r.zWindow <= 60);
  assert.equal(r.zWindow, Math.min(60, Math.max(20, Math.round(2.5 * r.halfLife))));
  assert.equal(r.timeStopDays, Math.min(20, Math.ceil(2 * r.halfLife)));
  for (const v of [r.beta, r.alpha, r.pValue, r.halfLife, r.correlation, r.z]) assert.equal(v, Math.round(v * 1e4) / 1e4);
});

test('cointegrated pair: the strong full-window result is stable across seeds', () => {
  // Per-half tests at 125 points are genuinely marginal for phi 0.8, so only require the full-window evidence and the hedge.
  for (let seed = 1; seed <= 10; seed++) {
    const [A, B] = cointegratedPair(seed);
    const r = evaluatePair(A, B);
    assert.ok(r.pValue < 0.05, `seed ${seed} p ${r.pValue}`);
    assert.ok(Math.abs(r.beta - 1.2) < 0.1, `seed ${seed} beta ${r.beta}`);
  }
});

test('PAIR_FILTER is the frozen middle-ground default', () => {
  assert.ok(Object.isFrozen(PAIR_FILTER));
  assert.deepEqual(
    { p: PAIR_FILTER.maxPValue, c: PAIR_FILTER.minCorrelation, lo: PAIR_FILTER.halfLifeMin, hi: PAIR_FILTER.halfLifeMax, lb: PAIR_FILTER.lookback, min: PAIR_FILTER.minPoints },
    { p: 0.2, c: 0.75, lo: 2, hi: 30, lb: 250, min: 180 },
  );
  assert.deepEqual([PAIR_FILTER.entryZ, PAIR_FILTER.exitZ, PAIR_FILTER.stopZ], [1.8, 0.5, 3.5]);
});

test('independent random walks mostly fail the middle filter (at most 3 of 10 seeds may pass)', () => {
  let passed = 0;
  for (let seed = 1; seed <= 10; seed++) {
    const [A, B] = independentPair(seed);
    if (evaluatePair(A, B).status === 'ELIGIBLE') passed++;
  }
  console.log(`# random-walk seeds passing the middle filter: ${passed} of 10`);
  assert.ok(passed <= 3, `${passed} of 10 independent random-walk seeds passed`);
});

test('per-half p-values no longer gate eligibility', () => {
  const [A, B] = cointegratedPair(5);
  const r = evaluatePair(A, B);
  assert.ok(!r.reasons.includes('UNSTABLE_HALVES'));
  assert.equal(r.status, 'ELIGIBLE');
});

test('under the null, ADF on regression residuals rejects at 5% about 5% of the time (validates the critical values)', () => {
  const rand = mulberry32(7);
  let rejects = 0;
  const N = 600;
  for (let k = 0; k < N; k++) {
    let a = 0, b = 0;
    const A = [], B = [];
    for (let i = 0; i < 250; i++) { a += gaussian(rand); b += gaussian(rand); A.push(a); B.push(b); }
    if (adfTest(olsHedge(A, B).residuals, { lags: 1 }).pValue < 0.05) rejects++;
  }
  const rate = rejects / N;
  assert.ok(rate > 0.02 && rate < 0.09, `size ${rate}`);
});

test('120 points -> INSUFFICIENT_DATA, and no NaN/undefined leaks', () => {
  const [A, B] = cointegratedPair(5, 120);
  const r = evaluatePair(A, B);
  assert.equal(r.status, 'INSUFFICIENT_DATA');
  assert.deepEqual(r.reasons, ['INSUFFICIENT_DATA']);
  assert.equal(r.beta, null);
  assert.equal(evaluatePair([1, 2, 3], [1, 2]).status, 'INSUFFICIENT_DATA'); // length mismatch
  assert.equal(evaluatePair(new Array(250).fill(-1), new Array(250).fill(2)).status, 'INSUFFICIENT_DATA'); // non-positive
});

test('flat price series never produces NaN', () => {
  const r = evaluatePair(new Array(250).fill(10), new Array(250).fill(20));
  assert.notEqual(r.status, 'ELIGIBLE');
  assert.ok(!JSON.stringify(r).includes('NaN'));
  for (const v of Object.values(r)) assert.ok(v === null || typeof v !== 'number' || Number.isFinite(v));
});

test('signalFromZ maps thresholds (STOP wins over entry)', () => {
  assert.equal(signalFromZ(1.8), 'ENTER_SHORT_A_LONG_B');
  assert.equal(signalFromZ(1.79), 'HOLD');
  assert.equal(signalFromZ(2.8), 'ENTER_SHORT_A_LONG_B');
  assert.equal(signalFromZ(-1.8), 'ENTER_LONG_A_SHORT_B');
  assert.equal(signalFromZ(-3.4), 'ENTER_LONG_A_SHORT_B');
  assert.equal(signalFromZ(0.5), 'EXIT');
  assert.equal(signalFromZ(-0.5), 'EXIT');
  assert.equal(signalFromZ(0), 'EXIT');
  assert.equal(signalFromZ(-1.0), 'HOLD');
  assert.equal(signalFromZ(0.51), 'HOLD');
  assert.equal(signalFromZ(3.5), 'STOP');
  assert.equal(signalFromZ(-3.5), 'STOP');
  assert.equal(signalFromZ(NaN), null);
});

test('zScore uses the trailing window and its sign follows the last residual', () => {
  const base = Array.from({ length: 59 }, (_, i) => (i % 2 ? 1 : -1)); // mean ~0, sd ~1
  const up = zScore([...base, 4], 40), down = zScore([...base, -4], 40);
  assert.ok(up > 2 && down < -2, `${up} ${down}`);
  // Hand check on a tiny window: last 3 values 1, 2, 6 -> mean 3, sample sd sqrt(7), z = 3/sqrt(7)
  assert.ok(Math.abs(zScore([100, 1, 2, 6], 3) - 3 / Math.sqrt(7)) < 1e-12);
  assert.equal(zScore([5, 5, 5, 5], 3), null);
});

test('evaluatePair: pushing the last A close up/down flips z and the signal (A rich => short A)', () => {
  const [A, B] = cointegratedPair(5);
  const rich = A.slice(), cheap = A.slice();
  rich[rich.length - 1] *= Math.exp(0.025);
  cheap[cheap.length - 1] *= Math.exp(-0.025);
  const hi = evaluatePair(rich, B), lo = evaluatePair(cheap, B);
  assert.ok(hi.z > 2 && lo.z < -2, `${hi.z} ${lo.z}`);
  assert.ok(['ENTER_SHORT_A_LONG_B', 'STOP'].includes(hi.signal), hi.signal);
  assert.ok(['ENTER_LONG_A_SHORT_B', 'STOP'].includes(lo.signal), lo.signal);
  assert.ok(hi.z > evaluatePair(A, B).z && lo.z < evaluatePair(A, B).z);
});

test('halfLife: exact for noiseless decay, finite for AR(1), Infinity when b >= 0', () => {
  const decay = Array.from({ length: 30 }, (_, i) => 0.5 ** i); // dr = -0.5 r  => half-life exactly 1
  assert.ok(Math.abs(halfLife(decay) - 1) < 1e-9);
  const rand = mulberry32(11);
  let e = 0;
  const ar = Array.from({ length: 400 }, () => (e = 0.8 * e + gaussian(rand)));
  const hl = halfLife(ar);
  assert.ok(Number.isFinite(hl) && hl > 1.5 && hl < 6, `hl ${hl}`); // theory: 3.1
  const explosive = Array.from({ length: 40 }, (_, i) => 1.05 ** i + (i % 3) * 0.01);
  assert.equal(halfLife(explosive), Infinity);
  assert.equal(halfLife([1, 2]), Infinity);
});

test('correlation of log returns', () => {
  const p = [100, 101, 99, 103, 102, 106];
  assert.ok(Math.abs(correlation(p, p) - 1) < 1e-12);
  assert.ok(Math.abs(correlation(p, p.map((v) => v * 7)) - 1) < 1e-12); // scale-invariant
  assert.ok(correlation(p, p.map((v) => 1 / v)) < -0.99);
  assert.equal(correlation([1, 1, 1, 1], [1, 2, 3, 4]), null);
});

test('adfTest: matches an independent hand computation for lags=0', () => {
  const y = walk(3, 80, 1, 0);
  const dy = y.slice(1).map((v, i) => v - y[i]), x = y.slice(0, -1);
  const n = dy.length, mx = x.reduce((s, v) => s + v, 0) / n, my = dy.reduce((s, v) => s + v, 0) / n;
  const sxx = x.reduce((s, v) => s + (v - mx) ** 2, 0), sxy = x.reduce((s, v, i) => s + (v - mx) * (dy[i] - my), 0);
  const g = sxy / sxx, c = my - g * mx;
  const rss = dy.reduce((s, v, i) => s + (v - c - g * x[i]) ** 2, 0);
  const t = g / Math.sqrt(rss / (n - 2) / sxx);
  const r = adfTest(y, { lags: 0 });
  assert.ok(Math.abs(r.statistic - t) < 1e-9, `${r.statistic} vs ${t}`);
  assert.equal(r.lags, 0);
});

test('adfTest: white noise is strongly stationary, random walks are not, p-values are monotone', () => {
  const rand = mulberry32(21);
  const noise = Array.from({ length: 250 }, () => gaussian(rand));
  const wn = adfTest(noise, { lags: 1 });
  assert.ok(wn.pValue < 0.01, `white noise p ${wn.pValue}`);
  for (let seed = 1; seed <= 5; seed++) {
    const rw = adfTest(walk(seed, 250, 1, 0), { lags: 1 });
    assert.ok(rw.pValue > 0.1, `seed ${seed} random walk p ${rw.pValue}`);
  }
  let prev = -1;
  for (let s = -12; s <= 2; s += 0.05) {
    const p = egPValue(s, 250);
    assert.ok(p >= prev, `p not monotone at ${s}`);
    prev = p;
  }
  // The asymptotic p-value surface agrees with the finite-sample critical values at T=250 to within 0.01.
  for (const { p, value } of egCriticalValues(250)) assert.ok(Math.abs(egPValue(value, 250) - p) < 0.01, `${p}: ${egPValue(value, 250)}`);
  const [c1, c5, c10] = egCriticalValues(250).map((c) => c.value);
  assert.ok(c1 < c5 && c5 < c10 && Math.abs(c5 - -3.36) < 0.03);
  assert.deepEqual(adfTest([1, 2, 3]), { statistic: null, pValue: null, lags: 1 });
});

test('sizePair: whole-share short, fractional beta-weighted long, imbalance flag, TOO_SMALL', () => {
  const s = sizePair({ priceShort: 50, priceLong: 40, beta: 1.2, grossBudget: 10000 });
  assert.equal(s.status, 'OK');
  assert.ok(Number.isInteger(s.shortQty) && s.shortQty >= 1);
  assert.equal(s.shortQty, 90);
  assert.equal(s.shortNotional, 4500);
  assert.equal(s.longQty, 135); // 4500 * 1.2 / 40
  assert.ok(Math.abs(s.longNotional - 1.2 * s.shortNotional) < 0.01);
  assert.ok(s.shortNotional + s.longNotional <= 10000);
  assert.equal(s.imbalanceFlag, false);
  assert.ok(Math.abs(s.netImbalancePercent - 9.0909) < 0.001);

  const fractional = sizePair({ priceShort: 77, priceLong: 33.3, beta: 1.13, grossBudget: 5000 });
  assert.equal(fractional.longQty, Math.round(fractional.longQty * 1e4) / 1e4);
  assert.ok(Number.isInteger(fractional.shortQty));

  const skewed = sizePair({ priceShort: 50, priceLong: 40, beta: 1.5, grossBudget: 10000 });
  assert.equal(skewed.imbalanceFlag, true);
  assert.ok(skewed.netImbalancePercent > 15);

  const flipped = sizePair({ priceShort: 40, priceLong: 50, beta: 1.5, grossBudget: 10000, shortLeg: 'B' });
  assert.ok(Math.abs(flipped.longNotional - flipped.shortNotional / 1.5) < 0.01); // A long = B short / beta

  assert.deepEqual(sizePair({ priceShort: 700, priceLong: 40, beta: 1, grossBudget: 1000 }), { status: 'TOO_SMALL' });
  assert.equal(sizePair({ priceShort: 600, priceLong: 40, beta: 1, grossBudget: 1000 }).status, 'OK'); // exactly 60% is allowed
  assert.equal(sizePair({ priceShort: 10, priceLong: 40, beta: -1, grossBudget: 1000 }).status, 'INVALID');
});

// Reference values computed with statsmodels 0.15.0 (Python), hard-coded so the check survives without Python:
//   adfuller(x, maxlag=1, autolag=None, regression='c')[0]
//   tsa.adfvalues.mackinnonp(stat, regression='c', N=2)
//   tsa.adfvalues.mackinnoncrit(N=2, regression='c', nobs=T)
// Series are deterministic (LCG, no PRNG library) so JS and Python build bit-identical inputs.
test('statsmodels reference values: ADF statistic, Engle-Granger p-value and critical values', () => {
  const lcg = (n, seed) => { let x = seed; return Array.from({ length: n }, () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x / 4294967296 - 0.5; }); };
  let s = 0;
  const walkSeries = lcg(200, 12345).map((v) => (s += v));              // random walk
  let e = 0;
  const arSeries = lcg(200, 777).map((v) => (e = 0.7 * e + v));        // AR(1), phi 0.7
  s = 0; e = 0;
  const mixed = lcg(250, 42).map((v) => { s += 0.3 * v; e = 0.9 * e + v; return s + e; }); // RW + AR(1)

  const near = (got, want, tol, label) => assert.ok(Math.abs(got - want) < tol, `${label}: ${got} vs ${want}`);
  near(adfTest(walkSeries, { lags: 1 }).statistic, -1.4818257589610133, 1e-6, 'adf walk');
  near(adfTest(arSeries, { lags: 1 }).statistic, -5.1395972955940366, 1e-6, 'adf ar');
  near(adfTest(mixed, { lags: 1 }).statistic, -3.664653569371682, 1e-6, 'adf mixed');

  near(egPValue(-3.664653569371682, 250), 0.020332471014739156, 1e-6, 'p -3.66');
  near(egPValue(-1.4818257589610133, 250), 0.7680949378040647, 1e-6, 'p -1.48');
  near(egPValue(-3.0, 250), 0.1102054949706574, 1e-6, 'p -3.0');
  near(egPValue(-4.0, 250), 0.007181307055052482, 1e-6, 'p -4.0');

  const c250 = egCriticalValues(250).map((c) => c.value), c125 = egCriticalValues(125).map((c) => c.value);
  [-3.9407840320000003, -3.3606795679999997, -3.06145832].forEach((w, i) => near(c250[i], w, 0.01, `crit250[${i}]`));
  [-3.986200928, -3.3854474719999996, -3.0785536799999997].forEach((w, i) => near(c125[i], w, 0.01, `crit125[${i}]`));
});
