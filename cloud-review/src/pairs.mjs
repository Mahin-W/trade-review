// Pair-trading statistics. Pure math: no I/O, no dependencies.
//
// Conventions
//  - Spread = residual of logA regressed on logB, so z > 0 means A is rich vs B.
//  - Price/close arrays are oldest first. Functions that take `logA`/`logB` want natural logs;
//    `correlation` and `evaluatePair` take raw prices and do the logs themselves.
//  - Public outputs of evaluatePair are rounded to 4 decimals and never NaN (null instead).

const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 || 0 : null);
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const sampleSd = (a, m = mean(a)) => Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------------------------------------------------------------- linear algebra

// Invert a small square matrix (Gauss-Jordan, partial pivoting). Returns null when singular.
function invert(m) {
  const n = m.length;
  const a = m.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    if (Math.abs(a[p][c]) < 1e-12) return null;
    [a[c], a[p]] = [a[p], a[c]];
    const d = a[c][c];
    for (let j = 0; j < 2 * n; j++) a[c][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = a[r][c];
      if (f !== 0) for (let j = 0; j < 2 * n; j++) a[r][j] -= f * a[c][j];
    }
  }
  return a.map((row) => row.slice(n));
}

// Multiple OLS. X is rows of regressors (include the constant yourself).
// Returns { coef, se, rss, df } or null if X'X is singular or there are no residual degrees of freedom.
function ols(X, y) {
  const n = X.length, k = X[0].length;
  if (n <= k) return null;
  const xtx = Array.from({ length: k }, () => new Array(k).fill(0));
  const xty = new Array(k).fill(0);
  for (let i = 0; i < n; i++) {
    for (let a = 0; a < k; a++) {
      xty[a] += X[i][a] * y[i];
      for (let b = 0; b < k; b++) xtx[a][b] += X[i][a] * X[i][b];
    }
  }
  const inv = invert(xtx);
  if (!inv) return null;
  const coef = inv.map((row) => row.reduce((s, v, j) => s + v * xty[j], 0));
  let rss = 0;
  for (let i = 0; i < n; i++) {
    let fit = 0;
    for (let a = 0; a < k; a++) fit += X[i][a] * coef[a];
    rss += (y[i] - fit) ** 2;
  }
  const df = n - k;
  const s2 = rss / df;
  return { coef, se: inv.map((row, i) => Math.sqrt(s2 * row[i])), rss, df };
}

// ---------------------------------------------------------------- normal distribution helper

// Complementary error function, Numerical Recipes erfc Chebyshev fit (fractional error < 1.2e-7 everywhere,
// so tiny tail probabilities keep their relative accuracy).
function erfc(x) {
  const z = Math.abs(x), t = 1 / (1 + 0.5 * z);
  const ans = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? ans : 2 - ans;
}
const normCdf = (z) => 0.5 * erfc(-z / Math.SQRT2);

// ---------------------------------------------------------------- regression

/** Regress logA on logB: logA = alpha + beta*logB + resid. */
export function olsHedge(logA, logB) {
  const n = logA.length;
  if (n !== logB.length || n < 3) return { alpha: null, beta: null, residuals: [] };
  const mx = mean(logB), my = mean(logA);
  let sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (logB[i] - mx) ** 2;
    sxy += (logB[i] - mx) * (logA[i] - my);
  }
  if (!(sxx > 0)) return { alpha: null, beta: null, residuals: [] };
  const beta = sxy / sxx, alpha = my - beta * mx;
  return { alpha, beta, residuals: logA.map((v, i) => v - alpha - beta * logB[i]) };
}

// ---------------------------------------------------------------- ADF / Engle-Granger p-values

// Critical values for the Engle-Granger residual-based cointegration test, N = 2 variables, constant, no trend.
// Source: MacKinnon (2010) "Critical Values for Cointegration Tests", Queen's Univ. Working Paper 1227,
// response surface  c(p, T) = b_inf + b1/T + b2/T^2 (+ b3/T^3, omitted: < 0.001 for T >= 125).
// VERIFIED 2026-12-18 against statsmodels 0.15.0 tsa.adfvalues.mackinnoncrit(N=2, regression='c', nobs=T):
// max abs difference 0.0007 at T=125 and 0.0002 at T=250 (the omitted cubic term).
const EG_SURFACE = [
  { p: 0.01, b: [-3.89644, -10.9519, -22.527] },
  { p: 0.05, b: [-3.33613, -6.1101, -6.823] },
  { p: 0.1, b: [-3.04445, -4.2412, -2.72] },
];
export function egCriticalValues(T) {
  return EG_SURFACE.map(({ p, b }) => ({ p, value: b[0] + b[1] / T + b[2] / (T * T) }));
}

// P-value: MacKinnon (1994) response surface, N = 2, constant: p = Phi(poly(stat)) with a separate polynomial
// for the left tail (stat <= -2.62) and the body. Coefficients copied from statsmodels 0.15.0
// tsa.adfvalues (_tau_smallps / _tau_largeps / _tau_stars / _tau_mins / _tau_maxs, regression 'c', N=2) and
// checked against mackinnonp(): max abs difference < 1e-6. The surface is asymptotic (no finite-T correction),
// as in statsmodels.coint, so at T=250 it is a hair liberal relative to the finite-sample critical values above.
// T is accepted for API compatibility only.
const EG_P_SMALL = [2.92, 1.5012, 0.039796];
const EG_P_LARGE = [2.1945, 0.64695, -0.29198, -0.042377];
const EG_P_STAR = -2.62, EG_P_MIN = -18.86, EG_P_MAX = 0.92;
export function egPValue(stat, T) { // eslint-disable-line no-unused-vars
  if (!Number.isFinite(stat)) return null;
  if (stat > EG_P_MAX) return 1;
  if (stat < EG_P_MIN) return 0;
  const c = stat <= EG_P_STAR ? EG_P_SMALL : EG_P_LARGE;
  return normCdf(c.reduce((acc, ci, i) => acc + ci * stat ** i, 0));
}

/**
 * Augmented Dickey-Fuller test with constant, no trend:
 *   dy_t = c + g*y_{t-1} + sum_{i=1..lags} phi_i*dy_{t-i} + e_t ;  statistic = t-ratio of g.
 * pValue uses the MacKinnon Engle-Granger (N=2) surface above, so call it on OLS hedge residuals.
 * Returns {statistic: null, pValue: null} if the series is too short or degenerate.
 */
export function adfTest(series, { lags = 1 } = {}) {
  const n = series.length;
  const dy = [];
  for (let t = 1; t < n; t++) dy.push(series[t] - series[t - 1]);
  const X = [], y = [];
  for (let t = lags + 1; t < n; t++) { // dy[t-1] is the dependent value
    const row = [1, series[t - 1]];
    for (let i = 1; i <= lags; i++) row.push(dy[t - 1 - i]);
    X.push(row);
    y.push(dy[t - 1]);
  }
  const fit = X.length >= lags + 10 ? ols(X, y) : null;
  if (!fit || !(fit.se[1] > 0)) return { statistic: null, pValue: null, lags };
  const statistic = fit.coef[1] / fit.se[1];
  return { statistic, pValue: egPValue(statistic, X.length), lags };
}

// ---------------------------------------------------------------- mean-reversion helpers

/** Half-life in observations (days) from dr_t = a + b*r_{t-1}: -ln2/ln(1+b). Infinity if b >= 0 (no reversion). */
export function halfLife(residuals) {
  const n = residuals.length;
  if (n < 4) return Infinity;
  const X = [], y = [];
  for (let t = 1; t < n; t++) { X.push([1, residuals[t - 1]]); y.push(residuals[t] - residuals[t - 1]); }
  const fit = ols(X, y);
  if (!fit) return Infinity;
  const b = fit.coef[1];
  if (!(b < 0)) return Infinity;
  if (1 + b <= 0) return 0; // overshoots fully in one step: reverts faster than any day-resolution half-life
  return -Math.LN2 / Math.log(1 + b);
}

/** Pearson correlation of daily log returns of two positive price series. Null if undefined. */
export function correlation(x, y) {
  const n = Math.min(x.length, y.length);
  if (n < 3) return null;
  const rx = [], ry = [];
  for (let i = 1; i < n; i++) { rx.push(Math.log(x[i] / x[i - 1])); ry.push(Math.log(y[i] / y[i - 1])); }
  const mx = mean(rx), my = mean(ry);
  let sxx = 0, syy = 0, sxy = 0;
  for (let i = 0; i < rx.length; i++) {
    sxx += (rx[i] - mx) ** 2; syy += (ry[i] - my) ** 2; sxy += (rx[i] - mx) * (ry[i] - my);
  }
  const d = Math.sqrt(sxx * syy);
  return d > 0 && Number.isFinite(d) ? sxy / d : null;
}

/** z of the last residual against mean / sample stdev of the last `window` residuals (last one included). Null if undefined. */
export function zScore(residuals, window) {
  const w = residuals.slice(-Math.max(2, Math.floor(window)));
  if (w.length < 2) return null;
  const m = mean(w), sd = sampleSd(w, m);
  return sd > 0 ? (residuals[residuals.length - 1] - m) / sd : null;
}

export const SIGNAL_THRESHOLDS = { entry: 1.8, exit: 0.5, stop: 3.5 };

/**
 * Default "middle ground" pair filter (owner's choice). Frozen so other modules and the UI can read it.
 *  - full-window Engle-Granger ADF p < maxPValue (per-half p-values are reported but no longer required)
 *  - daily log-return correlation >= minCorrelation
 *  - half-life within [halfLifeMin, halfLifeMax] trading days
 *  - zWindow = clamp(round(zWindowHalfLifeMultiple * halfLife), zWindowMin, zWindowMax)
 *  - timeStopDays = min(timeStopMaxDays, ceil(timeStopHalfLifeMultiple * halfLife))
 */
export const PAIR_FILTER = Object.freeze({
  lookback: 250, minPoints: 180,
  maxPValue: 0.20, minCorrelation: 0.75, halfLifeMin: 2, halfLifeMax: 30,
  zWindowHalfLifeMultiple: 2.5, zWindowMin: 20, zWindowMax: 60,
  timeStopHalfLifeMultiple: 2, timeStopMaxDays: 20,
  adfLags: 1,
  entryZ: SIGNAL_THRESHOLDS.entry, exitZ: SIGNAL_THRESHOLDS.exit, stopZ: SIGNAL_THRESHOLDS.stop,
});

/** Map z to a signal. STOP is checked before entry so that a blown-out spread is never an entry. */
export function signalFromZ(z, { entry, exit, stop } = SIGNAL_THRESHOLDS) {
  if (!Number.isFinite(z)) return null;
  if (Math.abs(z) >= stop) return 'STOP';
  if (z >= entry) return 'ENTER_SHORT_A_LONG_B';
  if (z <= -entry) return 'ENTER_LONG_A_SHORT_B';
  if (Math.abs(z) <= exit) return 'EXIT';
  return 'HOLD';
}

// ---------------------------------------------------------------- pair evaluation

const validCloses = (a) => Array.isArray(a) && a.every((v) => Number.isFinite(v) && v > 0);

/**
 * Evaluate a candidate pair from equal-length close arrays (oldest first).
 * Options default to PAIR_FILTER (see above). The per-half ADF tests are informational: each re-estimates the hedge on that
 * half (a proper Engle-Granger test per half), since reusing the full-window beta leaves a random-walk component in
 * the half residuals and the EG critical values would not apply.
 * `signal` is computed from z whenever z exists, even if status is REJECTED (callers managing an open
 * position still need EXIT/STOP); gate NEW entries on status === 'ELIGIBLE'.
 */
export function evaluatePair(closesA, closesB, opts = {}) {
  const o = { ...PAIR_FILTER, ...opts };
  const empty = { beta: null, alpha: null, pValue: null, pValueFirstHalf: null, pValueSecondHalf: null, halfLife: null, correlation: null, z: null, zWindow: null, timeStopDays: null, signal: null };
  if (!validCloses(closesA) || !validCloses(closesB) || closesA.length !== closesB.length) {
    return { status: 'INSUFFICIENT_DATA', reasons: ['INVALID_INPUT'], ...empty };
  }
  if (closesA.length < o.minPoints) return { status: 'INSUFFICIENT_DATA', reasons: ['INSUFFICIENT_DATA'], ...empty };

  const a = closesA.slice(-o.lookback), b = closesB.slice(-o.lookback);
  const logA = a.map(Math.log), logB = b.map(Math.log);
  const { alpha, beta, residuals } = olsHedge(logA, logB);
  if (beta === null) return { status: 'INSUFFICIENT_DATA', reasons: ['INVALID_INPUT'], ...empty };

  const mid = Math.floor(residuals.length / 2);
  const full = adfTest(residuals, { lags: o.adfLags });
  const halfAdf = (lo, hi) => adfTest(olsHedge(logA.slice(lo, hi), logB.slice(lo, hi)).residuals, { lags: o.adfLags });
  const first = halfAdf(0, mid);
  const second = halfAdf(mid, logA.length);
  const corr = correlation(a, b);
  const hl = halfLife(residuals);
  const zWindow = Number.isFinite(hl) ? clamp(Math.round(o.zWindowHalfLifeMultiple * hl), o.zWindowMin, o.zWindowMax) : o.zWindowMax;
  const timeStopDays = Number.isFinite(hl) ? Math.min(o.timeStopMaxDays, Math.ceil(o.timeStopHalfLifeMultiple * hl)) : null;
  const z = zScore(residuals, zWindow);

  const pass = (p) => p !== null && p < o.maxPValue;
  const reasons = [];
  if (!pass(full.pValue)) reasons.push('NOT_COINTEGRATED');
  if (corr === null || corr < o.minCorrelation) reasons.push('LOW_CORRELATION');
  if (!(hl >= o.halfLifeMin && hl <= o.halfLifeMax)) reasons.push('HALF_LIFE_RANGE');
  if (z === null) reasons.push('ZERO_VARIANCE');

  return {
    status: reasons.length ? 'REJECTED' : 'ELIGIBLE',
    reasons,
    beta: r4(beta), alpha: r4(alpha),
    pValue: r4(full.pValue), pValueFirstHalf: r4(first.pValue), pValueSecondHalf: r4(second.pValue),
    halfLife: Number.isFinite(hl) ? r4(hl) : null,
    correlation: r4(corr), z: r4(z), zWindow, timeStopDays,
    signal: signalFromZ(z, { entry: o.entryZ, exit: o.exitZ, stop: o.stopZ }),
  };
}

// ---------------------------------------------------------------- sizing

/**
 * Size a dollar-neutral, beta-weighted pair within grossBudget (short + long notional).
 * Spread = logA - beta*logB. With A short the hedge ratio is beta (long B notional = beta * short A notional);
 * with B short (A long) it is 1/beta. Pass shortLeg: 'A' (default) or 'B'.
 * Short leg is whole shares (floor, minimum 1); long leg is fractional to 4 dp.
 * netImbalancePercent = |long - short| / (long + short) * 100, i.e. raw net dollar exposure (nonzero by design
 * when beta != 1); imbalanceFlag is true above 15%.
 * TOO_SMALL when a single whole short share exceeds 60% of grossBudget.
 */
export function sizePair({ priceShort, priceLong, beta, grossBudget, shortLeg = 'A' } = {}) {
  const ok = [priceShort, priceLong, beta, grossBudget].every((v) => Number.isFinite(v) && v > 0);
  if (!ok) return { status: 'INVALID' };
  if (priceShort > 0.6 * grossBudget) return { status: 'TOO_SMALL' };
  const ratio = shortLeg === 'B' ? 1 / beta : beta; // long notional per $ of short notional
  const shortQty = Math.max(1, Math.floor(grossBudget / (1 + ratio) / priceShort));
  const shortNotional = shortQty * priceShort;
  const longQty = Math.round((shortNotional * ratio) / priceLong * 1e4) / 1e4;
  const longNotional = longQty * priceLong;
  const netImbalancePercent = (Math.abs(longNotional - shortNotional) / (longNotional + shortNotional)) * 100;
  return {
    status: 'OK',
    shortQty, longQty,
    shortNotional: r4(shortNotional), longNotional: r4(longNotional),
    netImbalancePercent: r4(netImbalancePercent),
    imbalanceFlag: netImbalancePercent > 15,
  };
}
