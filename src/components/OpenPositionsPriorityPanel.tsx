import React, { useEffect, useState } from 'react';
import { OctagonX, RefreshCw, XCircle } from 'lucide-react';
import type { DerivSessionState, OpenContract } from '../types';

interface OpenPositionsPriorityPanelProps {
  session: DerivSessionState;
  openContracts: OpenContract[];
  killingAll: boolean;
  closingContractId: number | null;
  onClosePosition: (contractId: number) => Promise<void>;
  onKillAll: () => Promise<void>;
  onSyncPositions: () => Promise<void>;
}

function formatUtcTime(epochSec: number): string {
  if (!epochSec) return '—';
  return new Date(epochSec * 1000).toISOString().slice(11, 19);
}

function formatRemaining(dateExpiry: number, nowSec: number): string {
  if (!dateExpiry) return '—';
  const diff = dateExpiry - nowSec;
  if (diff <= 0) return 'Settling';
  const mins = Math.floor(diff / 60);
  const secs = diff % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

export const OpenPositionsPriorityPanel: React.FC<OpenPositionsPriorityPanelProps> = ({
  session,
  openContracts,
  killingAll,
  closingContractId,
  onClosePosition,
  onKillAll,
  onSyncPositions,
}) => {
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const timer = setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const activePositions = openContracts.filter((c) => !c.isSold);
  const recentlySettled = openContracts.filter((c) => c.isSold).slice(0, 4);
  const activeAccount = session.accounts.find((a) => a.loginid === session.activeLoginId);

  const totalStake = activePositions.reduce((acc, c) => acc + c.buyPrice, 0);
  const totalPayout = activePositions.reduce((acc, c) => acc + c.payout, 0);
  const totalOpenPnl = activePositions.reduce((acc, c) => acc + c.profit, 0);
  const totalOpenPnlPct = totalStake > 0 ? (totalOpenPnl / totalStake) * 100 : 0;
  const sellableCount = activePositions.filter((c) => c.isValidToSell).length;
  const pnlPositive = totalOpenPnl >= 0;

  return (
    <section
      aria-label="Open Positions and Live P/L"
      className="mb-4 rounded border border-slate-800/90 bg-[#0F1523] p-4"
    >
      {/* Header & Priority Action Strip */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/80 pb-3.5">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-base font-semibold tracking-tight text-slate-100">
              Open P/L & Active Deriv Positions
            </h1>
            <span className="text-xs text-slate-500" aria-hidden="true">
              ·
            </span>
            <span className="font-mono text-xs text-slate-400">
              {session.authorized && activeAccount
                ? `${activeAccount.accountType} ${activeAccount.loginid} · ${activeAccount.currency} ${activeAccount.balance.toLocaleString(
                    undefined,
                    { minimumFractionDigits: 2, maximumFractionDigits: 2 }
                  )}`
                : 'Account not connected'}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-slate-400">
            Real-time mark-to-market contract exposure directly from Deriv WebSocket stream.
          </p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onSyncPositions}
            disabled={!session.authorized}
            className="inline-flex items-center gap-1.5 rounded border border-slate-700 px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Sync Positions
          </button>

          <button
            type="button"
            onClick={onKillAll}
            disabled={!session.authorized || activePositions.length === 0 || killingAll}
            title={
              activePositions.length === 0
                ? 'No open positions to close'
                : 'Close all sellable open positions immediately and pause Auto-Pilot'
            }
            className="inline-flex items-center gap-1.5 rounded bg-rose-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-rose-500 disabled:cursor-not-allowed disabled:bg-rose-950/60 disabled:text-rose-300/40 whitespace-nowrap shrink-0"
          >
            <OctagonX className="h-3.5 w-3.5" />
            {killingAll ? 'Closing All...' : `Kill All (${activePositions.length})`}
          </button>
        </div>
      </div>

      {/* Aggregate Open P/L KPI Strip */}
      <div className="grid grid-cols-2 gap-4 border-b border-slate-800/80 py-3.5 sm:grid-cols-4">
        <div>
          <div className="text-xs text-slate-400">Total Open P/L</div>
          <div
            className={`mt-1 font-mono text-xl font-bold tabular-nums ${
              activePositions.length === 0
                ? 'text-slate-300'
                : pnlPositive
                  ? 'text-emerald-400'
                  : 'text-rose-400'
            }`}
          >
            {pnlPositive ? '+' : '-'}${Math.abs(totalOpenPnl).toFixed(2)}{' '}
            <span className="text-xs font-medium">
              ({pnlPositive ? '+' : ''}
              {totalOpenPnlPct.toFixed(1)}%)
            </span>
          </div>
        </div>

        <div>
          <div className="text-xs text-slate-400">Open Positions</div>
          <div className="mt-1 font-mono text-xl font-bold tabular-nums text-slate-100">
            {activePositions.length}
            <span className="ml-2 text-xs font-normal text-slate-400">
              {sellableCount} early-closable
            </span>
          </div>
        </div>

        <div>
          <div className="text-xs text-slate-400">Stake At Risk</div>
          <div className="mt-1 font-mono text-xl font-bold tabular-nums text-slate-100">
            ${totalStake.toFixed(2)}
          </div>
        </div>

        <div>
          <div className="text-xs text-slate-400">Max Potential Payout</div>
          <div className="mt-1 font-mono text-xl font-bold tabular-nums text-amber-400">
            ${totalPayout.toFixed(2)}
          </div>
        </div>
      </div>

      {/* Detailed Open Positions Table */}
      <div className="pt-3.5">
        {activePositions.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 py-4 text-xs text-slate-400">
            <span>
              {session.authorized
                ? 'No active open contracts on this Deriv account right now.'
                : 'Connect your Deriv Real or Demo account to monitor and manage live open positions.'}
            </span>
            {recentlySettled.length > 0 && (
              <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums text-slate-400">
                <span>Recent Closed:</span>
                {recentlySettled.map((c, idx) => {
                  const won = c.profit >= 0;
                  return (
                    <span key={`${c.contractId}_${idx}`} className={won ? 'text-emerald-400' : 'text-rose-400'}>
                      #{c.contractId} {c.symbol} {won ? '+' : '-'}${Math.abs(c.profit).toFixed(2)}
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2 pr-3 font-medium">Contract & Account</th>
                  <th className="py-2 px-2 font-medium">Symbol & Type</th>
                  <th className="py-2 px-2 font-medium">Timing / Progress</th>
                  <th className="py-2 px-2 font-medium text-right">Entry Spot</th>
                  <th className="py-2 px-2 font-medium text-right">Live Spot</th>
                  <th className="py-2 px-2 font-medium text-right">Stake</th>
                  <th className="py-2 px-2 font-medium text-right">Max Payout</th>
                  <th className="py-2 px-2 font-medium text-right">Open P/L</th>
                  <th className="py-2 pl-3 font-medium text-right">Close Position</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
                {activePositions.map((c, idx) => {
                  const isProfit = c.profit >= 0;
                  const isClosing = closingContractId === c.contractId;
                  const spotDelta =
                    c.currentSpot && c.entrySpot ? c.currentSpot - c.entrySpot : 0;
                  const progressLabel =
                    c.tickCount && c.tickCount > 0
                      ? `Tick ${c.currentTick ?? 0}/${c.tickCount}`
                      : formatRemaining(c.dateExpiry, nowSec);

                  return (
                    <tr key={`${c.contractId}_${idx}`} className="hover:bg-slate-800/30">
                      <td className="py-2.5 pr-3">
                        <div className="font-semibold text-slate-100">#{c.contractId}</div>
                        <div className="font-sans text-[11px] text-slate-400">
                          {c.accountType} · {c.loginid}
                        </div>
                      </td>

                      <td className="py-2.5 px-2 font-sans">
                        <div className="font-semibold text-slate-100">
                          {c.symbol || '—'} · {c.contractType || 'OPTION'}
                        </div>
                        <div className="max-w-[220px] truncate text-[11px] text-slate-400" title={c.shortcode}>
                          {c.shortcode || 'Active contract'}
                        </div>
                      </td>

                      <td className="py-2.5 px-2">
                        <div className="text-slate-200">{progressLabel}</div>
                        <div className="text-[11px] text-slate-400">
                          In {formatUtcTime(c.dateStart)} UTC
                        </div>
                      </td>

                      <td className="py-2.5 px-2 text-right text-slate-300">
                        {c.entrySpot ? c.entrySpot : '—'}
                      </td>

                      <td className="py-2.5 px-2 text-right">
                        <div className="text-slate-100">{c.currentSpot ? c.currentSpot : '—'}</div>
                        {c.currentSpot > 0 && c.entrySpot > 0 && (
                          <div
                            className={`text-[11px] ${
                              spotDelta >= 0 ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {spotDelta >= 0 ? '+' : ''}
                            {spotDelta.toFixed(4)}
                          </div>
                        )}
                      </td>

                      <td className="py-2.5 px-2 text-right text-slate-200">
                        ${c.buyPrice.toFixed(2)}
                      </td>

                      <td className="py-2.5 px-2 text-right text-amber-300">
                        ${c.payout.toFixed(2)}
                      </td>

                      <td className="py-2.5 px-2 text-right">
                        <div
                          className={`font-bold ${
                            isProfit ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {isProfit ? '+' : '-'}${Math.abs(c.profit).toFixed(2)}
                        </div>
                        <div
                          className={`text-[11px] ${
                            isProfit ? 'text-emerald-400/80' : 'text-rose-400/80'
                          }`}
                        >
                          {c.profitPercentage >= 0 ? '+' : ''}
                          {c.profitPercentage.toFixed(1)}%
                        </div>
                      </td>

                      <td className="py-2.5 pl-3 text-right font-sans">
                        <button
                          type="button"
                          disabled={!c.isValidToSell || isClosing || killingAll}
                          onClick={() => onClosePosition(c.contractId)}
                          title={
                            c.isValidToSell
                              ? `Close contract #${c.contractId} immediately at market price`
                              : 'Deriv disables early close on fixed 1-tick/short expiry contracts'
                          }
                          className={`inline-flex items-center gap-1 rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                            c.isValidToSell
                              ? 'border border-rose-500/50 bg-rose-500/15 text-rose-200 hover:bg-rose-600 hover:text-white disabled:opacity-50'
                              : 'border border-slate-800 bg-[#0A0E17] text-slate-500 cursor-not-allowed'
                          }`}
                        >
                          <XCircle className="h-3.5 w-3.5" />
                          {isClosing
                            ? 'Closing...'
                            : c.isValidToSell
                              ? 'Close Position'
                              : 'Locked (Expiry)'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
};
