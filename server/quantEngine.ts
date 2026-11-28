import type {
  ContractEV,
  DigitsMetrics,
  MarkovTransition,
  OptionsMetrics,
  TickPoint,
} from './types.js';

/**
 * Computes exact decimal precision from Deriv pip_size (e.g. 0.01 -> 2, 0.0001 -> 4).
 */
export function pipSizeToDecimals(pipSize: number): number {
  if (!Number.isFinite(pipSize) || pipSize <= 0) return 2;
  const str = pipSize.toString();
  if (str.includes('e-')) {
    const exp = parseInt(str.split('e-')[1], 10);
    return Number.isFinite(exp) ? exp : 2;
  }
  const dot = str.indexOf('.');
  return dot === -1 ? 0 : str.length - dot - 1;
}

/**
 * Critical Technical Rule for Squad 6:
 * Never extract the last digit using raw float conversion (which drops trailing zeros like 1250.40 -> .4).
 * Always format tick quotes using exact pip decimal precision so '0' is accurately tracked.
 */
export function extractLastDigitExact(quote: number, pipDecimals: number): {
  formattedQuote: string;
  lastDigit: number;
} {
  const safeDecimals = Math.max(0, Math.min(8, pipDecimals));
  const formattedQuote = quote.toFixed(safeDecimals);
  const lastChar = formattedQuote.charAt(formattedQuote.length - 1);
  const digit = parseInt(lastChar, 10);
  return {
    formattedQuote,
    lastDigit: Number.isNaN(digit) ? 0 : digit,
  };
}

export class SymbolRingBuffer {
  public readonly symbol: string;
  public pipDecimals: number;
  private readonly maxCapacity = 1000;
  private ticks: TickPoint[] = [];

  constructor(symbol: string, pipDecimals = 2) {
    this.symbol = symbol;
    this.pipDecimals = pipDecimals;
  }

  public setPipDecimals(decimals: number): void {
    if (decimals === this.pipDecimals) return;
    this.pipDecimals = decimals;
    this.ticks = this.ticks.map((t) => {
      const { formattedQuote, lastDigit } = extractLastDigitExact(t.quote, decimals);
      return { ...t, formattedQuote, lastDigit };
    });
  }

  public pushTick(epoch: number, quote: number): TickPoint {
    const { formattedQuote, lastDigit } = extractLastDigitExact(quote, this.pipDecimals);
    const point: TickPoint = { epoch, quote, formattedQuote, lastDigit };
    const last = this.ticks[this.ticks.length - 1];
    if (last && last.epoch === epoch && last.quote === quote) {
      return last;
    }
    this.ticks.push(point);
    if (this.ticks.length > this.maxCapacity) {
      this.ticks.shift();
    }
    return point;
  }

  public loadHistory(prices: number[], times: number[]): void {
    this.ticks = [];
    const len = Math.min(prices.length, times.length);
    const start = Math.max(0, len - this.maxCapacity);
    for (let i = start; i < len; i++) {
      this.pushTick(times[i], prices[i]);
    }
  }

  public getTicks(limit = 1000): TickPoint[] {
    if (limit >= this.ticks.length) return [...this.ticks];
    return this.ticks.slice(-limit);
  }

  public getDigits(limit = 1000): number[] {
    const slice = limit >= this.ticks.length ? this.ticks : this.ticks.slice(-limit);
    return slice.map((t) => t.lastDigit);
  }

  public getQuotes(limit = 1000): number[] {
    const slice = limit >= this.ticks.length ? this.ticks : this.ticks.slice(-limit);
    return slice.map((t) => t.quote);
  }

  public size(): number {
    return this.ticks.length;
  }
}

function normalCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp((-x * x) / 2);
  const p =
    d *
    t *
    (0.3193815 +
      t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}

function calcEma(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const ema: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    ema.push(values[i] * k + ema[i - 1] * (1 - k));
  }
  return ema;
}

export function computeDigitsMetrics(buffer: SymbolRingBuffer): DigitsMetrics {
  const digits1000 = buffer.getDigits(1000);
  const digits200 = digits1000.slice(-200);
  const digits50 = digits1000.slice(-50);
  const n = digits1000.length;

  const countFreq = (arr: number[]): number[] => {
    const counts = new Array(10).fill(0);
    for (const d of arr) counts[d]++;
    const total = arr.length || 1;
    return counts.map((c) => Number(((c / total) * 100).toFixed(2)));
  };

  const frequencies1000 = countFreq(digits1000);
  const frequencies200 = countFreq(digits200);
  const frequencies50 = countFreq(digits50);

  // Chi-Square Goodness-of-Fit on up to 1000 ticks (df = 9, 95% critical = 16.92)
  const counts = new Array(10).fill(0);
  for (const d of digits1000) counts[d]++;
  const expected = Math.max(1, n / 10);
  let chiSquareStat = 0;
  for (let d = 0; d < 10; d++) {
    chiSquareStat += Math.pow(counts[d] - expected, 2) / expected;
  }

  // Shannon Entropy
  const maxEntropy = Math.log2(10); // ~3.32193 bits
  let shannonEntropy = 0;
  if (n > 0) {
    for (let d = 0; d < 10; d++) {
      const p = counts[d] / n;
      if (p > 0) {
        shannonEntropy -= p * Math.log2(p);
      }
    }
  } else {
    shannonEntropy = maxEntropy;
  }
  const entropyDeviationPct = ((maxEntropy - shannonEntropy) / maxEntropy) * 100;

  // Even/Odd & Wald-Wolfowitz Runs Test on last 200 ticks
  const parityWindow = digits200.length > 0 ? digits200 : digits1000;
  let evenCount = 0;
  let oddCount = 0;
  let runs = parityWindow.length > 0 ? 1 : 0;
  for (let i = 0; i < parityWindow.length; i++) {
    const isEven = parityWindow[i] % 2 === 0;
    if (isEven) evenCount++;
    else oddCount++;
    if (i > 0 && (parityWindow[i] % 2 === 0) !== (parityWindow[i - 1] % 2 === 0)) {
      runs++;
    }
  }
  const pwLen = parityWindow.length || 1;
  const evenPct = (evenCount / pwLen) * 100;
  const oddPct = (oddCount / pwLen) * 100;

  let runsZScore = 0;
  if (evenCount > 2 && oddCount > 2) {
    const total = evenCount + oddCount;
    const expectedRuns = (2 * evenCount * oddCount) / total + 1;
    const variance =
      (2 * evenCount * oddCount * (2 * evenCount * oddCount - total)) /
      (total * total * (total - 1));
    if (variance > 0) {
      runsZScore = (runs - expectedRuns) / Math.sqrt(variance);
    }
  }

  // Current parity streak
  let streakParity: 'EVEN' | 'ODD' = 'EVEN';
  let streakLen = 0;
  if (digits1000.length > 0) {
    const lastEven = digits1000[digits1000.length - 1] % 2 === 0;
    streakParity = lastEven ? 'EVEN' : 'ODD';
    for (let i = digits1000.length - 1; i >= 0; i--) {
      if ((digits1000[i] % 2 === 0) === lastEven) streakLen++;
      else break;
    }
  }

  // 1st-Order Markov Transition Matrix P(D_t | D_{t-1})
  const transCounts: number[][] = Array.from({ length: 10 }, () => new Array(10).fill(0));
  const rowTotals = new Array(10).fill(0);
  for (let i = 1; i < digits1000.length; i++) {
    const prev = digits1000[i - 1];
    const curr = digits1000[i];
    transCounts[prev][curr]++;
    rowTotals[prev]++;
  }
  const markovMatrix: number[][] = Array.from({ length: 10 }, (_, r) =>
    Array.from({ length: 10 }, (_, c) => {
      const tot = rowTotals[r];
      return tot > 0 ? Number(((transCounts[r][c] / tot) * 100).toFixed(1)) : 10.0;
    })
  );

  const latestTick = buffer.getTicks(1)[0] ?? null;
  const latestDigit = latestTick ? latestTick.lastDigit : null;

  const topMarkovTransitions: MarkovTransition[] = [];
  if (latestDigit !== null) {
    for (let c = 0; c < 10; c++) {
      topMarkovTransitions.push({
        fromDigit: latestDigit,
        toDigit: c,
        probability: markovMatrix[latestDigit][c],
        count: transCounts[latestDigit][c],
      });
    }
    topMarkovTransitions.sort((a, b) => b.probability - a.probability);
  }

  // Hot & cold digits on recent 200 ticks
  const indexed = frequencies200.map((freq, digit) => ({ digit, freq }));
  const hotDigits = [...indexed].sort((a, b) => b.freq - a.freq).slice(0, 3).map((x) => x.digit);
  const coldDigits = [...indexed].sort((a, b) => a.freq - b.freq).slice(0, 3).map((x) => x.digit);

  // Digits Expected Value Matrix (using typical Deriv payout benchmarks, refined live via proposal before buy)
  const bestDigitsEV: ContractEV[] = [];
  if (n >= 20 && latestDigit !== null) {
    // 1. DIGITOVER 1 (wins on 2..9 => theoretical 80%, payout ~1.23x => net +0.23x)
    const over1Count = digits200.filter((d) => d > 1).length;
    const over1Prob = over1Count / (digits200.length || 1);
    const over1Payout = 1.23;
    bestDigitsEV.push({
      contractType: 'DIGITOVER',
      category: 'DIGITS',
      label: 'Digits Over 1',
      barrier: '1',
      duration: 1,
      durationUnit: 't',
      estimatedWinProb: Number((over1Prob * 100).toFixed(2)),
      impliedPayoutRatio: over1Payout,
      expectedValuePct: Number(((over1Prob * over1Payout - 1) * 100).toFixed(2)),
      edgeSummary: `200-tick Over-1 hit rate ${(over1Prob * 100).toFixed(1)}% vs 81.3% breakeven`,
    });

    // 2. DIGITUNDER 8 (wins on 0..7 => theoretical 80%, payout ~1.23x)
    const under8Count = digits200.filter((d) => d < 8).length;
    const under8Prob = under8Count / (digits200.length || 1);
    bestDigitsEV.push({
      contractType: 'DIGITUNDER',
      category: 'DIGITS',
      label: 'Digits Under 8',
      barrier: '8',
      duration: 1,
      durationUnit: 't',
      estimatedWinProb: Number((under8Prob * 100).toFixed(2)),
      impliedPayoutRatio: over1Payout,
      expectedValuePct: Number(((under8Prob * over1Payout - 1) * 100).toFixed(2)),
      edgeSummary: `200-tick Under-8 hit rate ${(under8Prob * 100).toFixed(1)}% vs 81.3% breakeven`,
    });

    // 3. DIGITOVER 3 (wins on 4..9 => theoretical 60%, payout ~1.63x)
    const over3Prob = digits200.filter((d) => d > 3).length / (digits200.length || 1);
    bestDigitsEV.push({
      contractType: 'DIGITOVER',
      category: 'DIGITS',
      label: 'Digits Over 3',
      barrier: '3',
      duration: 1,
      durationUnit: 't',
      estimatedWinProb: Number((over3Prob * 100).toFixed(2)),
      impliedPayoutRatio: 1.63,
      expectedValuePct: Number(((over3Prob * 1.63 - 1) * 100).toFixed(2)),
      edgeSummary: `200-tick Over-3 hit rate ${(over3Prob * 100).toFixed(1)}% vs 61.3% breakeven`,
    });

    // 4. DIGITEVEN / DIGITODD (payout ~1.95x)
    const markovEvenProb =
      [0, 2, 4, 6, 8].reduce((acc, d) => acc + markovMatrix[latestDigit][d], 0) / 100;
    const blendedEvenProb = 0.5 * (evenPct / 100) + 0.5 * markovEvenProb;
    const targetEven = blendedEvenProb >= 0.5;
    const parityProb = targetEven ? blendedEvenProb : 1 - blendedEvenProb;
    bestDigitsEV.push({
      contractType: targetEven ? 'DIGITEVEN' : 'DIGITODD',
      category: 'DIGITS',
      label: targetEven ? 'Digits Even' : 'Digits Odd',
      duration: 1,
      durationUnit: 't',
      estimatedWinProb: Number((parityProb * 100).toFixed(2)),
      impliedPayoutRatio: 1.95,
      expectedValuePct: Number(((parityProb * 1.95 - 1) * 100).toFixed(2)),
      edgeSummary: `Markov P(${targetEven ? 'Even' : 'Odd'}|${latestDigit})=${((targetEven ? markovEvenProb : 1 - markovEvenProb) * 100).toFixed(1)}%, Runs Z=${runsZScore.toFixed(2)}`,
    });

    // 5. DIGITMATCH on top Markov transition (payout ~9.0x)
    const topM = topMarkovTransitions[0];
    if (topM) {
      const blendedMatchProb = 0.6 * (topM.probability / 100) + 0.4 * (frequencies200[topM.toDigit] / 100);
      bestDigitsEV.push({
        contractType: 'DIGITMATCH',
        category: 'DIGITS',
        label: `Digit Match ${topM.toDigit}`,
        barrier: String(topM.toDigit),
        duration: 1,
        durationUnit: 't',
        estimatedWinProb: Number((blendedMatchProb * 100).toFixed(2)),
        impliedPayoutRatio: 9.0,
        expectedValuePct: Number(((blendedMatchProb * 9.0 - 1) * 100).toFixed(2)),
        edgeSummary: `Markov transition ${latestDigit}->${topM.toDigit} at ${topM.probability.toFixed(1)}% (9.0x payout)`,
      });
    }

    // 6. DIGITDIFF on coldest digit (payout ~1.095x — guarded by Agent 37 9:1 rule!)
    const coldest = coldDigits[0] ?? 0;
    const diffProb = 1 - (frequencies200[coldest] / 100) * 0.7 - (markovMatrix[latestDigit][coldest] / 100) * 0.3;
    bestDigitsEV.push({
      contractType: 'DIGITDIFF',
      category: 'DIGITS',
      label: `Digit Differs ${coldest}`,
      barrier: String(coldest),
      duration: 1,
      durationUnit: 't',
      estimatedWinProb: Number((diffProb * 100).toFixed(2)),
      impliedPayoutRatio: 1.095,
      expectedValuePct: Number(((diffProb * 1.095 - 1) * 100).toFixed(2)),
      edgeSummary: `Cold digit ${coldest} avoidance ${(diffProb * 100).toFixed(2)}% (9:1 asymmetric tail risk)`,
    });

    bestDigitsEV.sort((a, b) => b.expectedValuePct - a.expectedValuePct);
  }

  return {
    symbol: buffer.symbol,
    pipDecimals: buffer.pipDecimals,
    sampleSize: n,
    latestDigit,
    latestQuote: latestTick ? latestTick.formattedQuote : null,
    frequencies1000,
    frequencies200,
    frequencies50,
    chiSquareStat: Number(chiSquareStat.toFixed(2)),
    chiSquareSignificant: chiSquareStat > 16.92,
    shannonEntropy: Number(shannonEntropy.toFixed(4)),
    maxEntropy: Number(maxEntropy.toFixed(4)),
    entropyDeviationPct: Number(entropyDeviationPct.toFixed(2)),
    evenPct: Number(evenPct.toFixed(1)),
    oddPct: Number(oddPct.toFixed(1)),
    runsZScore: Number(runsZScore.toFixed(2)),
    currentParityStreak: { parity: streakParity, length: streakLen },
    markovMatrix,
    topMarkovTransitions,
    hotDigits,
    coldDigits,
    bestDigitsEV,
  };
}

export function computeOptionsMetrics(
  buffer: SymbolRingBuffer,
  accountBalance: number,
  baseStakeUsd: number,
  maxRiskPct: number
): OptionsMetrics {
  const quotes = buffer.getQuotes(300);
  const n = quotes.length;
  const spot = n > 0 ? quotes[n - 1] : 0;

  // RSI(14)
  let rsi14 = 50;
  if (n >= 16) {
    let gains = 0;
    let losses = 0;
    const start = n - 14;
    for (let i = start; i < n; i++) {
      const diff = quotes[i] - quotes[i - 1];
      if (diff >= 0) gains += diff;
      else losses -= diff;
    }
    const avgGain = gains / 14;
    const avgLoss = losses / 14;
    if (avgLoss === 0) rsi14 = avgGain > 0 ? 100 : 50;
    else {
      const rs = avgGain / avgLoss;
      rsi14 = 100 - 100 / (1 + rs);
    }
  }

  // MACD(12,26,9)
  const ema12 = calcEma(quotes, 12);
  const ema26 = calcEma(quotes, 26);
  const macdSeries = ema12.map((v, i) => v - (ema26[i] ?? v));
  const signalSeries = calcEma(macdSeries, 9);
  const macdLine = macdSeries[macdSeries.length - 1] ?? 0;
  const macdSignal = signalSeries[signalSeries.length - 1] ?? 0;
  const macdHistogram = macdLine - macdSignal;

  // Bollinger Bands (20, 2)
  const bbWindow = quotes.slice(-20);
  const bbMean = bbWindow.reduce((a, b) => a + b, 0) / (bbWindow.length || 1);
  const bbVar =
    bbWindow.reduce((acc, v) => acc + Math.pow(v - bbMean, 2), 0) / (bbWindow.length || 1);
  const bbStd = Math.sqrt(bbVar);
  const bbUpper = bbMean + 2 * bbStd;
  const bbLower = bbMean - 2 * bbStd;
  const bbBandwidthPct = bbMean > 0 ? ((bbUpper - bbLower) / bbMean) * 100 : 0;
  const zScore = bbStd > 0 ? (spot - bbMean) / bbStd : 0;

  // ATR(14) tick-to-tick proxy
  let atr14 = 0;
  if (n >= 15) {
    let sumTr = 0;
    for (let i = n - 14; i < n; i++) {
      sumTr += Math.abs(quotes[i] - quotes[i - 1]);
    }
    atr14 = sumTr / 14;
  }

  // Volatility regime
  const recentVol =
    quotes.slice(-15).reduce((acc, v, i, arr) => (i > 0 ? acc + Math.abs(v - arr[i - 1]) : acc), 0) /
    14;
  const baselineVol =
    quotes.slice(-100).reduce((acc, v, i, arr) => (i > 0 ? acc + Math.abs(v - arr[i - 1]) : acc), 0) /
    Math.max(1, Math.min(99, quotes.length - 1));
  const volRatio = baselineVol > 0 ? recentVol / baselineVol : 1;
  let volatilityRegime: OptionsMetrics['volatilityRegime'] = 'NORMAL';
  if (volRatio < 0.72) volatilityRegime = 'COMPRESSION';
  else if (volRatio > 1.75) volatilityRegime = 'SPIKE';
  else if (volRatio > 1.25) volatilityRegime = 'EXPANSION';

  // Trend & SMC structure
  let trendBias: OptionsMetrics['trendBias'] = 'NEUTRAL';
  if (macdHistogram > 0 && rsi14 > 52) trendBias = 'BULLISH';
  else if (macdHistogram < 0 && rsi14 < 48) trendBias = 'BEARISH';

  let smcStructure = 'Consolidation Range';
  if (n >= 30) {
    const prevHigh = Math.max(...quotes.slice(-30, -5));
    const prevLow = Math.min(...quotes.slice(-30, -5));
    if (spot > prevHigh) smcStructure = 'Bullish BOS (Break of Structure)';
    else if (spot < prevLow) smcStructure = 'Bearish BOS (Liquidity Sweep)';
    else if (Math.abs(zScore) > 1.8) {
      smcStructure = zScore > 0 ? 'Premium Supply Zone Rejection' : 'Discount Order Block Reaction';
    }
  }

  // Black-Scholes Digital Call/Put probability & First-Passage Touch probability
  const sigmaPerTick = bbMean > 0 ? Math.max(1e-6, atr14 / bbMean) : 0.0004;
  const horizon = 5;
  const driftBias =
    (trendBias === 'BULLISH' ? 0.14 : trendBias === 'BEARISH' ? -0.14 : 0) - zScore * 0.06;
  const callProb = Math.min(0.68, Math.max(0.32, normalCdf(driftBias)));
  const putProb = 1 - callProb;

  const bestOptionsEV: ContractEV[] = [];
  if (n >= 20) {
    const payoutCallPut = 1.95;
    bestOptionsEV.push({
      contractType: callProb >= putProb ? 'CALL' : 'PUT',
      category: 'OPTIONS',
      label: callProb >= putProb ? 'Rise (CALL) · 5 Ticks' : 'Fall (PUT) · 5 Ticks',
      duration: 5,
      durationUnit: 't',
      estimatedWinProb: Number((Math.max(callProb, putProb) * 100).toFixed(2)),
      impliedPayoutRatio: payoutCallPut,
      expectedValuePct: Number(((Math.max(callProb, putProb) * payoutCallPut - 1) * 100).toFixed(2)),
      edgeSummary: `RSI=${rsi14.toFixed(1)}, Z=${zScore.toFixed(2)}, ${smcStructure}`,
    });

    // First-passage Touch/No-Touch estimation
    const barrierOffset = Math.max(atr14 * 2.2, spot * sigmaPerTick * 2.0);
    const stdHorizon = spot * sigmaPerTick * Math.sqrt(horizon);
    const touchProb = Math.min(
      0.72,
      Math.max(0.18, 2 * (1 - normalCdf(barrierOffset / Math.max(1e-9, stdHorizon))))
    );
    const noTouchProb = 1 - touchProb;
    const isSqueeze = volatilityRegime === 'COMPRESSION';
    bestOptionsEV.push({
      contractType: isSqueeze ? 'NOTOUCH' : 'ONETOUCH',
      category: 'OPTIONS',
      label: isSqueeze ? 'No Touch (Volatility Box)' : 'One Touch Impulse',
      barrier: `${isSqueeze ? '+' : trendBias === 'BEARISH' ? '-' : '+'}${barrierOffset.toFixed(buffer.pipDecimals)}`,
      duration: 2,
      durationUnit: 'm',
      estimatedWinProb: Number(((isSqueeze ? noTouchProb : touchProb) * 100).toFixed(2)),
      impliedPayoutRatio: isSqueeze ? 1.38 : 2.15,
      expectedValuePct: Number(
        (((isSqueeze ? noTouchProb * 1.38 : touchProb * 2.15) - 1) * 100).toFixed(2)
      ),
      edgeSummary: `Regime=${volatilityRegime}, BB Width=${bbBandwidthPct.toFixed(3)}%`,
    });

    // Multipliers / Turbos evaluation
    const dirProb = Math.max(callProb, putProb);
    bestOptionsEV.push({
      contractType: trendBias === 'BEARISH' ? 'MULTDOWN' : 'MULTUP',
      category: 'MULTIPLIERS',
      label: trendBias === 'BEARISH' ? 'Multiplier Down x100' : 'Multiplier Up x100',
      duration: 5,
      durationUnit: 'm',
      estimatedWinProb: Number((dirProb * 100).toFixed(2)),
      impliedPayoutRatio: 2.0,
      expectedValuePct: Number(((dirProb * 2.0 - 1) * 100).toFixed(2)),
      edgeSummary: `ATR=${atr14.toFixed(buffer.pipDecimals)}, Trend=${trendBias}`,
    });

    bestOptionsEV.sort((a, b) => b.expectedValuePct - a.expectedValuePct);
  }

  // Fractional Kelly Criterion (Quarter-Kelly safety cap)
  const topOption = bestOptionsEV[0];
  let kellyFractionPct = 1.0;
  if (topOption && topOption.impliedPayoutRatio > 1) {
    const p = topOption.estimatedWinProb / 100;
    const b = topOption.impliedPayoutRatio - 1;
    const fullKelly = (b * p - (1 - p)) / b;
    kellyFractionPct = Math.max(0.25, Math.min(maxRiskPct, fullKelly * 0.25 * 100));
  }

  const maxAllowedUsd = Math.max(1, (accountBalance * maxRiskPct) / 100);
  const kellyUsd = Math.max(1, (accountBalance * kellyFractionPct) / 100);
  const recommendedStake = Number(
    Math.min(maxAllowedUsd, Math.max(baseStakeUsd, Math.min(baseStakeUsd * 2, kellyUsd))).toFixed(2)
  );

  return {
    symbol: buffer.symbol,
    sampleSize: n,
    spot,
    rsi14: Number(rsi14.toFixed(2)),
    macdLine: Number(macdLine.toFixed(5)),
    macdSignal: Number(macdSignal.toFixed(5)),
    macdHistogram: Number(macdHistogram.toFixed(5)),
    bbUpper: Number(bbUpper.toFixed(buffer.pipDecimals)),
    bbMiddle: Number(bbMean.toFixed(buffer.pipDecimals)),
    bbLower: Number(bbLower.toFixed(buffer.pipDecimals)),
    bbBandwidthPct: Number(bbBandwidthPct.toFixed(4)),
    atr14: Number(atr14.toFixed(buffer.pipDecimals)),
    zScore: Number(zScore.toFixed(2)),
    trendBias,
    smcStructure,
    volatilityRegime,
    kellyFractionPct: Number(kellyFractionPct.toFixed(2)),
    recommendedStake,
    bestOptionsEV,
  };
}

export interface RegimeDiagnostics {
  regimeLabel: 'TRENDING' | 'MEAN_REVERTING' | 'COMPRESSED_RANGE' | 'RANDOM_WALK';
  autocorrelation: number;
  efficiencyRatio: number;
  supportsDigits: boolean;
  supportsTickExpiry: boolean;
}

export function buildAutonomousCandidates(
  buffer: SymbolRingBuffer,
  digits: DigitsMetrics,
  options: OptionsMetrics,
  allowDigits: boolean,
  allowOptions: boolean
): {
  diagnostics: RegimeDiagnostics;
  candidates: ContractEV[];
} {
  const sym = buffer.symbol;
  const quotes = buffer.getQuotes(120);
  const n = quotes.length;

  const supportsDigits = /^(R_\d+|1HZ\d+V|JD\d+|RDBEAR|RDBULL)$/.test(sym);
  const supportsTickExpiry = /^(R_\d+|1HZ\d+V|JD\d+|RDBEAR|RDBULL|BOOM\d+|CRASH\d+)$/.test(sym);

  // Lag-1 return autocorrelation across recent returns
  const returns: number[] = [];
  for (let i = 1; i < n; i++) {
    returns.push(quotes[i] - quotes[i - 1]);
  }
  let autocorrelation = 0;
  if (returns.length >= 16) {
    const slice = returns.slice(-60);
    const mean = slice.reduce((a, b) => a + b, 0) / slice.length;
    let num = 0;
    let den = 0;
    for (let i = 0; i < slice.length; i++) {
      const d = slice[i] - mean;
      den += d * d;
      if (i > 0) {
        num += d * (slice[i - 1] - mean);
      }
    }
    if (den > 1e-12) {
      autocorrelation = num / den;
    }
  }

  // Kaufman Efficiency Ratio over last 40 ticks
  let efficiencyRatio = 0;
  const erSlice = quotes.slice(-40);
  if (erSlice.length >= 10) {
    const netMove = Math.abs(erSlice[erSlice.length - 1] - erSlice[0]);
    let totalPath = 0;
    for (let i = 1; i < erSlice.length; i++) {
      totalPath += Math.abs(erSlice[i] - erSlice[i - 1]);
    }
    if (totalPath > 1e-12) {
      efficiencyRatio = netMove / totalPath;
    }
  }

  let regimeLabel: RegimeDiagnostics['regimeLabel'] = 'RANDOM_WALK';
  if (Math.abs(options.zScore) >= 1.55 && (autocorrelation < 0.06 || options.rsi14 >= 69 || options.rsi14 <= 31)) {
    regimeLabel = 'MEAN_REVERTING';
  } else if (options.volatilityRegime === 'COMPRESSION' && efficiencyRatio < 0.2) {
    regimeLabel = 'COMPRESSED_RANGE';
  } else if (efficiencyRatio >= 0.25 || autocorrelation >= 0.07 || options.trendBias !== 'NEUTRAL') {
    regimeLabel = 'TRENDING';
  }

  const candidates: ContractEV[] = [];
  const isJumpSpikeIndex = /^(BOOM|CRASH)\d+$/.test(sym);

  // 1. Regime-Adaptive Options Setups (Rise/Fall & Touch/NoTouch across smart horizons)
  if (allowOptions && n >= 20 && !isJumpSpikeIndex) {
    const isMeanRevert = regimeLabel === 'MEAN_REVERTING';
    let callScoreBias = 0;
    if (isMeanRevert) {
      callScoreBias = -options.zScore * 0.14 + (50 - options.rsi14) * 0.004;
    } else {
      callScoreBias =
        (options.trendBias === 'BULLISH' ? 0.17 : options.trendBias === 'BEARISH' ? -0.17 : 0) +
        (options.smcStructure.includes('Bullish') ? 0.08 : options.smcStructure.includes('Bearish') ? -0.08 : 0) +
        autocorrelation * 0.25 -
        options.zScore * 0.03;
    }

    const dirCallProb = Math.min(0.69, Math.max(0.31, normalCdf(callScoreBias)));
    const pickCall = dirCallProb >= 0.5;
    const bestDirProb = pickCall ? dirCallProb : 1 - dirCallProb;
    const payoutRef = 1.95;
    const dirEv = Number(((bestDirProb * payoutRef - 1) * 100).toFixed(2));
    const dirType = pickCall ? 'CALL' : 'PUT';
    const dirName = pickCall ? 'Rise (CALL)' : 'Fall (PUT)';

    const durationChoices: Array<{ duration: number; unit: 't' | 'm'; label: string; bonus: number }> = [];
    if (isMeanRevert) {
      if (supportsTickExpiry) {
        durationChoices.push({ duration: 5, unit: 't', label: '5 Ticks', bonus: 0.35 });
        durationChoices.push({ duration: 1, unit: 'm', label: '1 Min', bonus: 0.1 });
      } else {
        durationChoices.push({ duration: 1, unit: 'm', label: '1 Min', bonus: 0.3 });
        durationChoices.push({ duration: 2, unit: 'm', label: '2 Min', bonus: 0.1 });
      }
    } else if (regimeLabel === 'TRENDING') {
      if (supportsTickExpiry) {
        durationChoices.push({ duration: 2, unit: 'm', label: '2 Min', bonus: 0.3 });
        durationChoices.push({ duration: 1, unit: 'm', label: '1 Min', bonus: 0.2 });
        durationChoices.push({ duration: 5, unit: 't', label: '5 Ticks', bonus: 0.05 });
      } else {
        durationChoices.push({ duration: 5, unit: 'm', label: '5 Min', bonus: 0.3 });
        durationChoices.push({ duration: 2, unit: 'm', label: '2 Min', bonus: 0.2 });
        durationChoices.push({ duration: 15, unit: 'm', label: '15 Min', bonus: 0.05 });
      }
    } else {
      if (supportsTickExpiry) {
        durationChoices.push({ duration: 1, unit: 'm', label: '1 Min', bonus: 0.15 });
        durationChoices.push({ duration: 5, unit: 't', label: '5 Ticks', bonus: 0.05 });
      } else {
        durationChoices.push({ duration: 5, unit: 'm', label: '5 Min', bonus: 0.15 });
        durationChoices.push({ duration: 2, unit: 'm', label: '2 Min', bonus: 0.05 });
      }
    }

    for (const horizon of durationChoices) {
      const adjProb = Number(Math.min(72, Math.max(35, bestDirProb * 100 + horizon.bonus)).toFixed(2));
      const adjEv = Number((((adjProb / 100) * payoutRef - 1) * 100).toFixed(2));
      candidates.push({
        contractType: dirType,
        category: 'OPTIONS',
        label: `${dirName} · ${horizon.label}`,
        duration: horizon.duration,
        durationUnit: horizon.unit,
        estimatedWinProb: adjProb,
        impliedPayoutRatio: payoutRef,
        expectedValuePct: adjEv,
        edgeSummary: `Auto-Regime ${regimeLabel} (ER=${efficiencyRatio.toFixed(2)}, rho1=${autocorrelation.toFixed(2)}, RSI=${options.rsi14.toFixed(1)}, Z=${options.zScore.toFixed(2)})`,
      });
    }

    // Touch / No-Touch adaptive options
    const touchBase = options.bestOptionsEV.find(
      (c) => c.contractType === 'ONETOUCH' || c.contractType === 'NOTOUCH'
    );
    if (touchBase) {
      candidates.push({
        ...touchBase,
        duration: supportsTickExpiry ? 2 : 5,
        durationUnit: 'm',
        edgeSummary: `Auto-Vol ${options.volatilityRegime} · ${touchBase.edgeSummary}`,
      });
    }
    void dirEv;
  }

  // 2. Regime-Adaptive Digits Setups (Synthetics only, Bayesian multi-window + smart 1t vs 3t horizon)
  if (allowDigits && supportsDigits && digits.sampleSize >= 25 && digits.latestDigit !== null) {
    const digits200 = buffer.getDigits(200);
    const digits50 = buffer.getDigits(50);
    const n200 = digits200.length || 1;
    const n50 = digits50.length || 1;

    const shrinkProb = (p200: number, p50: number, theo: number): number => {
      // Bayesian shrinkage toward theoretical probability prevents small-sample false confidence
      const emp = 0.65 * p200 + 0.35 * p50;
      return (200 * emp + 140 * theo) / 340;
    };

    const pOver1 = shrinkProb(
      digits200.filter((d) => d > 1).length / n200,
      digits50.filter((d) => d > 1).length / n50,
      0.8
    );
    const pUnder8 = shrinkProb(
      digits200.filter((d) => d < 8).length / n200,
      digits50.filter((d) => d < 8).length / n50,
      0.8
    );
    const pOver2 = shrinkProb(
      digits200.filter((d) => d > 2).length / n200,
      digits50.filter((d) => d > 2).length / n50,
      0.7
    );
    const pUnder7 = shrinkProb(
      digits200.filter((d) => d < 7).length / n200,
      digits50.filter((d) => d < 7).length / n50,
      0.7
    );

    const distributionSkewStrong = digits.chiSquareStat >= 10 || digits.entropyDeviationPct >= 0.45;
    const primaryTickHorizon = distributionSkewStrong ? 3 : 1;
    const altTickHorizon = distributionSkewStrong ? 1 : 3;

    const digitTemplates: Array<{
      contractType: string;
      label: string;
      barrier?: string;
      prob: number;
      payout: number;
      ticks: number;
      summary: string;
    }> = [
      {
        contractType: 'DIGITOVER',
        label: `Digits Over 1 · ${primaryTickHorizon}t`,
        barrier: '1',
        prob: pOver1,
        payout: 1.23,
        ticks: primaryTickHorizon,
        summary: `Bayesian Over-1 ${(pOver1 * 100).toFixed(1)}% across 50/200 ticks (ChiSq=${digits.chiSquareStat})`,
      },
      {
        contractType: 'DIGITUNDER',
        label: `Digits Under 8 · ${primaryTickHorizon}t`,
        barrier: '8',
        prob: pUnder8,
        payout: 1.23,
        ticks: primaryTickHorizon,
        summary: `Bayesian Under-8 ${(pUnder8 * 100).toFixed(1)}% across 50/200 ticks (ChiSq=${digits.chiSquareStat})`,
      },
      {
        contractType: 'DIGITOVER',
        label: `Digits Over 2 · ${altTickHorizon}t`,
        barrier: '2',
        prob: pOver2,
        payout: 1.4,
        ticks: altTickHorizon,
        summary: `Bayesian Over-2 ${(pOver2 * 100).toFixed(1)}% (${altTickHorizon}t skew capture)`,
      },
      {
        contractType: 'DIGITUNDER',
        label: `Digits Under 7 · ${altTickHorizon}t`,
        barrier: '7',
        prob: pUnder7,
        payout: 1.4,
        ticks: altTickHorizon,
        summary: `Bayesian Under-7 ${(pUnder7 * 100).toFixed(1)}% (${altTickHorizon}t skew capture)`,
      },
    ];

    // Even/Odd driven by Markov + Runs Z-Score
    const markovEvenProb =
      [0, 2, 4, 6, 8].reduce((acc, d) => acc + digits.markovMatrix[digits.latestDigit!][d], 0) / 100;
    const parityProbEven = shrinkProb(digits.evenPct / 100, markovEvenProb, 0.5);
    const pickEven = parityProbEven >= 0.5;
    const parityWinProb = pickEven ? parityProbEven : 1 - parityProbEven;
    digitTemplates.push({
      contractType: pickEven ? 'DIGITEVEN' : 'DIGITODD',
      label: `${pickEven ? 'Digits Even' : 'Digits Odd'} · 1t`,
      prob: parityWinProb,
      payout: 1.95,
      ticks: 1,
      summary: `Markov(${digits.latestDigit}) + Parity Bayesian ${(parityWinProb * 100).toFixed(1)}% (RunsZ=${digits.runsZScore})`,
    });

    // DIGITDIFF evaluated cleanly via Bayesian EV (no arbitrary hard floor; only positive net EV allowed)
    const coldest = digits.coldDigits[0] ?? 0;
    const pCold200 = digits.frequencies200[coldest] / 100;
    const pColdMarkov = digits.markovMatrix[digits.latestDigit][coldest] / 100;
    const diffWinProb = 1 - shrinkProb(pCold200, pColdMarkov, 0.1);
    if (diffWinProb * 1.095 > 1.002) {
      digitTemplates.push({
        contractType: 'DIGITDIFF',
        label: `Digit Differs ${coldest} · 1t`,
        barrier: String(coldest),
        prob: diffWinProb,
        payout: 1.095,
        ticks: 1,
        summary: `Cold digit ${coldest} Bayesian avoidance ${(diffWinProb * 100).toFixed(2)}%`,
      });
    }

    for (const dt of digitTemplates) {
      const winPct = Number((dt.prob * 100).toFixed(2));
      const evPct = Number(((dt.prob * dt.payout - 1) * 100).toFixed(2));
      candidates.push({
        contractType: dt.contractType,
        category: 'DIGITS',
        label: dt.label,
        barrier: dt.barrier,
        duration: dt.ticks,
        durationUnit: 't',
        estimatedWinProb: winPct,
        impliedPayoutRatio: dt.payout,
        expectedValuePct: evPct,
        edgeSummary: dt.summary,
      });
    }
  }

  candidates.sort((a, b) => b.expectedValuePct - a.expectedValuePct);
  return {
    diagnostics: {
      regimeLabel,
      autocorrelation: Number(autocorrelation.toFixed(3)),
      efficiencyRatio: Number(efficiencyRatio.toFixed(3)),
      supportsDigits,
      supportsTickExpiry,
    },
    candidates,
  };
}

