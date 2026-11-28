import React, { useState } from 'react';
import { ArrowDownRight, ArrowUpRight, Play } from 'lucide-react';
import type { ContractEV, DigitsMetrics, OptionsMetrics, TickPoint } from '../types';

interface QuantTelemetryPanelProps {
  symbol: string;
  ticks: TickPoint[];
  digits: DigitsMetrics | null;
  options: OptionsMetrics | null;
  authorized: boolean;
  stakeUsd: number;
  onExecuteContract: (contract: ContractEV) => Promise<void>;
}

export const QuantTelemetryPanel: React.FC<QuantTelemetryPanelProps> = ({
  symbol,
  ticks,
  digits,
  options,
  authorized,
  stakeUsd,
  onExecuteContract,
}) => {
  const [freqWindow, setFreqWindow] = useState<'200' | '1000' | '50'>('200');
  const [executingKey, setExecutingKey] = useState<string | null>(null);

  const quotes = ticks.map((t) => t.quote);
  const minQ = quotes.length > 0 ? Math.min(...quotes) : 0;
  const maxQ = quotes.length > 0 ? Math.max(...quotes) : 1;
  const span = maxQ - minQ || 1;

  const svgWidth = 720;
  const svgHeight = 160;
  const polyPoints = quotes
    .map((q, idx) => {
      const x = quotes.length > 1 ? (idx / (quotes.length - 1)) * svgWidth : svgWidth / 2;
      const y = svgHeight - 12 - ((q - minQ) / span) * (svgHeight - 24);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  const freqArray =
    freqWindow === '50'
      ? digits?.frequencies50 ?? []
      : freqWindow === '1000'
        ? digits?.frequencies1000 ?? []
        : digits?.frequencies200 ?? [];

  const combinedEV: ContractEV[] = [
    ...(digits?.bestDigitsEV ?? []),
    ...(options?.bestOptionsEV ?? []),
  ].sort((a, b) => b.expectedValuePct - a.expectedValuePct);

  const getContractKey = (c: ContractEV) =>
    `${c.contractType}_${c.barrier ?? 'nobarrier'}_${c.duration ?? ''}${c.durationUnit ?? ''}_${c.label}`;

  const handleManualBuy = async (contract: ContractEV) => {
    const key = getContractKey(contract);
    setExecutingKey(key);
    try {
      await onExecuteContract(contract);
    } finally {
      setExecutingKey(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Live Tick Stream & Technical Telemetry */}
      <section className="rounded border border-slate-800/90 bg-[#0F1523] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              {symbol} Live Tick Stream & Micro-Structure
            </h2>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-400 font-mono tabular-nums">
              <span>Buffer: {digits?.sampleSize ?? 0}/1000 ticks</span>
              <span aria-hidden="true">·</span>
              <span>Pip Precision: {digits?.pipDecimals ?? 2}dp</span>
              <span aria-hidden="true">·</span>
              <span>Regime: {options?.volatilityRegime ?? 'NORMAL'}</span>
              <span aria-hidden="true">·</span>
              <span>{options?.smcStructure ?? 'Scanning structure'}</span>
            </div>
          </div>

          <div className="text-right font-mono tabular-nums">
            <div className="text-lg font-bold text-slate-100">
              {digits?.latestQuote ?? (options?.spot ? options.spot.toFixed(digits?.pipDecimals ?? 2) : '—')}
            </div>
            <div className="text-xs text-amber-400">
              Last Digit: {digits?.latestDigit !== null && digits?.latestDigit !== undefined ? digits.latestDigit : '—'}
            </div>
          </div>
        </div>

        {/* SVG Sparkline */}
        <div className="relative h-40 w-full overflow-hidden rounded border border-slate-800/80 bg-[#0A0E17]">
          {quotes.length > 1 ? (
            <svg viewBox={`0 0 ${svgWidth} ${svgHeight}`} className="h-full w-full" preserveAspectRatio="none">
              <defs>
                <linearGradient id="tickFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#F59E0B" stopOpacity="0.24" />
                  <stop offset="100%" stopColor="#F59E0B" stopOpacity="0.0" />
                </linearGradient>
              </defs>
              <polygon
                fill="url(#tickFill)"
                points={`0,${svgHeight} ${polyPoints} ${svgWidth},${svgHeight}`}
              />
              <polyline
                fill="none"
                stroke="#F59E0B"
                strokeWidth="2"
                strokeLinejoin="round"
                points={polyPoints}
              />
            </svg>
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-slate-500">
              Waiting for Deriv WebSocket tick history...
            </div>
          )}
        </div>

        {/* Last 20 Pip-Exact Digits Tape */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-3">
          <div className="flex items-center gap-1.5 overflow-x-auto">
            <span className="mr-1 text-xs text-slate-400 whitespace-nowrap">Recent Digits:</span>
            {ticks.slice(-20).map((t, idx) => {
              const isLatest = idx === ticks.slice(-20).length - 1;
              const isEven = t.lastDigit % 2 === 0;
              return (
                <span
                  key={`${t.epoch}_${idx}`}
                  className={`inline-flex h-6 w-6 items-center justify-center rounded font-mono text-xs font-semibold tabular-nums ${
                    isLatest
                      ? 'bg-amber-500 text-slate-950'
                      : isEven
                        ? 'bg-slate-800/90 text-emerald-400'
                        : 'bg-slate-800/60 text-sky-300'
                  }`}
                >
                  {t.lastDigit}
                </span>
              );
            })}
          </div>
          <div className="flex items-center gap-3 text-xs font-mono tabular-nums text-slate-400">
            <span>RSI(14): <strong className="text-slate-200">{options?.rsi14 ?? 50}</strong></span>
            <span>Z: <strong className="text-slate-200">{options?.zScore ?? 0}</strong></span>
            <span>ATR: <strong className="text-slate-200">{options?.atr14 ?? 0}</strong></span>
            <span>Kelly Stake: <strong className="text-amber-400">${options?.recommendedStake.toFixed(2) ?? '2.00'}</strong></span>
          </div>
        </div>
      </section>

      {/* Pip-Exact Digits Quantitative Distribution & Markov Matrix */}
      <section className="rounded border border-slate-800/90 bg-[#0F1523] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              Squad 6 Digits Syndicate · Entropy, Chi-Square & Markov Matrix
            </h2>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums text-slate-400">
              <span>
                Chi-Sq:{' '}
                <strong className={digits?.chiSquareSignificant ? 'text-amber-400' : 'text-slate-200'}>
                  {digits?.chiSquareStat ?? 0}
                </strong>
                {digits?.chiSquareSignificant ? ' (Skewed)' : ' (Nominal)'}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Entropy: <strong className="text-slate-200">{digits?.shannonEntropy ?? 3.32}</strong> / 3.3219 bits
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Even/Odd: <strong className="text-emerald-400">{digits?.evenPct ?? 50}%</strong> /{' '}
                <strong className="text-sky-400">{digits?.oddPct ?? 50}%</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>Runs Z: <strong className="text-slate-200">{digits?.runsZScore ?? 0}</strong></span>
            </div>
          </div>

          <div className="flex items-center gap-1 rounded border border-slate-800 bg-[#0A0E17] p-0.5">
            {(['50', '200', '1000'] as const).map((w) => (
              <button
                key={w}
                type="button"
                onClick={() => setFreqWindow(w)}
                className={`rounded px-2.5 py-1 text-xs font-mono transition-colors whitespace-nowrap ${
                  freqWindow === w
                    ? 'bg-slate-800 text-amber-400 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {w}T
              </button>
            ))}
          </div>
        </div>

        {/* 10-Digit Frequency Histogram */}
        <div className="grid grid-cols-10 gap-2 pt-2">
          {Array.from({ length: 10 }, (_, d) => {
            const pct = freqArray[d] ?? 10;
            const isHot = digits?.hotDigits.includes(d);
            const isCold = digits?.coldDigits.includes(d);
            const barHeight = Math.min(100, Math.max(12, pct * 4.5));
            return (
              <div key={d} className="flex flex-col items-center">
                <span className="mb-1 font-mono text-[11px] tabular-nums text-slate-300">
                  {pct.toFixed(1)}%
                </span>
                <div className="flex h-20 w-full items-end justify-center rounded bg-[#0A0E17] p-1 border border-slate-800/60">
                  <div
                    className={`w-full rounded-sm transition-all ${
                      isHot
                        ? 'bg-amber-500'
                        : isCold
                          ? 'bg-rose-500/80'
                          : 'bg-slate-600'
                    }`}
                    style={{ height: `${barHeight}%` }}
                  />
                </div>
                <span className="mt-1.5 font-mono text-xs font-bold text-slate-200">{d}</span>
              </div>
            );
          })}
        </div>

        {/* Top Markov Transitions from Current Digit */}
        {digits && digits.topMarkovTransitions.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-3 text-xs font-mono tabular-nums">
            <span className="text-slate-400">
              1st-Order Markov P(Next | {digits.latestDigit}):
            </span>
            <div className="flex flex-wrap items-center gap-3">
              {digits.topMarkovTransitions.slice(0, 5).map((m) => (
                <span key={m.toDigit} className="text-slate-300">
                  → <strong className="text-amber-400">{m.toDigit}</strong> ({m.probability.toFixed(1)}%)
                </span>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Cross-Contract EV Arbitrage Matrix (Direct Execute) */}
      <section className="rounded border border-slate-800/90 bg-[#0F1523] p-4">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              Agent 34 Cross-Contract Expected Value Matrix
            </h2>
            <p className="text-xs text-slate-400">
              Live ranking across Squad 6 (Digits) and Squad 7 (Options & Multipliers). Execute directly or let the War Room fire on consensus.
            </p>
            <p className="mt-1 text-[11px] text-slate-500">
              Win odds are calibrated toward each contract&apos;s true odds on Deriv&apos;s random indices; short-term
              patterns only move them slightly. &quot;Est.&quot; payouts are typical values; the War Room only trades on a
              payout Deriv quotes live.
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-slate-400">
            Default Stake: ${stakeUsd.toFixed(2)}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400">
                <th className="py-2 pr-3 font-medium">Contract</th>
                <th className="py-2 px-2 font-medium">Category</th>
                <th className="py-2 px-2 font-medium text-right">Win Prob</th>
                <th className="py-2 px-2 font-medium text-right">Payout</th>
                <th className="py-2 px-2 font-medium text-right">Est. EV</th>
                <th className="py-2 pl-3 font-medium text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {combinedEV.slice(0, 6).map((c, idx) => {
                const rowKey = `${getContractKey(c)}_${idx}`;
                const positive = c.expectedValuePct >= 0;
                const isBusy = executingKey === getContractKey(c);
                return (
                  <tr key={rowKey} className="hover:bg-slate-800/30">
                    <td className="py-2.5 pr-3">
                      <div className="font-medium text-slate-100">{c.label}</div>
                      <div className="text-[11px] text-slate-400">{c.edgeSummary}</div>
                    </td>
                    <td className="py-2.5 px-2 font-mono text-slate-300">{c.category}</td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-200">
                      {c.estimatedWinProb.toFixed(1)}%
                      {c.baseWinProb !== undefined && (
                        <div className="text-[10px] font-normal text-slate-500">fair {c.baseWinProb}%</div>
                      )}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-200">
                      {c.impliedPayoutRatio.toFixed(2)}x
                      <div className="text-[10px] font-normal text-slate-500">
                        {c.payoutSource === 'LIVE' ? 'live' : 'est.'}
                      </div>
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                      <span
                        className={`inline-flex items-center gap-0.5 font-semibold ${
                          positive ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {positive ? (
                          <ArrowUpRight className="h-3.5 w-3.5" />
                        ) : (
                          <ArrowDownRight className="h-3.5 w-3.5" />
                        )}
                        {positive ? '+' : ''}
                        {c.expectedValuePct.toFixed(2)}%
                      </span>
                    </td>
                    <td className="py-2.5 pl-3 text-right">
                      <button
                        type="button"
                        disabled={!authorized || isBusy}
                        onClick={() => handleManualBuy(c)}
                        title={
                          authorized
                            ? `Execute ${c.label} on active Deriv account`
                            : 'Connect Deriv account to execute'
                        }
                        className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-300 hover:bg-amber-500 hover:text-slate-950 disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
                      >
                        <Play className="h-3 w-3" />
                        {isBusy ? 'Buying...' : 'Execute'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
