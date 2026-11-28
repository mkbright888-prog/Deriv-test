import React from 'react';
import { RefreshCw } from 'lucide-react';
import type { DerivSessionState, LedgerTrade, OpenContract } from '../types';

interface ExecutionLedgerPanelProps {
  session: DerivSessionState;
  openContracts: OpenContract[];
  ledgerTrades: LedgerTrade[];
  onSellEarly: (contractId: number) => Promise<void>;
  onRefreshLedger: () => Promise<void>;
}

export const ExecutionLedgerPanel: React.FC<ExecutionLedgerPanelProps> = ({
  session,
  openContracts,
  ledgerTrades,
  onSellEarly,
  onRefreshLedger,
}) => {
  const activeAccount = session.accounts.find((a) => a.loginid === session.activeLoginId);

  return (
    <section className="rounded border border-slate-800/90 bg-[#0F1523] p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-slate-100">
            Deriv Account Live Executions & Verified Ledger
          </h2>
          <p className="text-xs text-slate-400">
            {session.authorized && activeAccount
              ? `Synced directly with ${activeAccount.accountType} account ${activeAccount.loginid} (${activeAccount.currency})`
              : 'Connect your Deriv account to monitor live open contracts and profit table settlements.'}
          </p>
        </div>

        <button
          type="button"
          onClick={onRefreshLedger}
          disabled={!session.authorized}
          className="inline-flex items-center gap-1.5 rounded border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Sync Ledger
        </button>
      </div>

      {/* Recently Settled Stream Contracts (active open contracts live in Priority Open P/L Panel above) */}
      {openContracts.some((c) => c.isSold) && (
        <div className="mb-4">
          <div className="mb-2 text-xs font-medium text-slate-300">
            Recently Settled Stream Contracts
          </div>
          <div className="overflow-x-auto rounded border border-slate-800 bg-[#0A0E17]">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="px-3 py-2 font-medium">Contract ID</th>
                  <th className="px-2 py-2 font-medium">Asset / Type</th>
                  <th className="px-2 py-2 font-medium text-right">Entry Spot</th>
                  <th className="px-2 py-2 font-medium text-right">Live Spot</th>
                  <th className="px-2 py-2 font-medium text-right">Stake</th>
                  <th className="px-2 py-2 font-medium text-right">PnL</th>
                  <th className="px-3 py-2 font-medium text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
                {openContracts
                  .filter((c) => c.isSold)
                  .slice(0, 8)
                  .map((c, idx) => {
                  const won = c.profit >= 0;
                  return (
                    <tr key={`${c.contractId}_${idx}`} className="hover:bg-slate-800/30">
                      <td className="px-3 py-2 text-slate-300">#{c.contractId}</td>
                      <td className="px-2 py-2 font-sans text-slate-200">
                        <span className="font-semibold">{c.symbol}</span> · {c.contractType}
                      </td>
                      <td className="px-2 py-2 text-right text-slate-300">{c.entrySpot || '—'}</td>
                      <td className="px-2 py-2 text-right text-slate-200">{c.currentSpot || '—'}</td>
                      <td className="px-2 py-2 text-right text-slate-300">${c.buyPrice.toFixed(2)}</td>
                      <td
                        className={`px-2 py-2 text-right font-semibold ${
                          won ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {won ? '+' : ''}${c.profit.toFixed(2)}
                      </td>
                      <td className="px-3 py-2 text-right">
                        {!c.isSold && c.isValidToSell ? (
                          <button
                            type="button"
                            onClick={() => onSellEarly(c.contractId)}
                            className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-sans font-medium text-amber-300 hover:bg-amber-500 hover:text-slate-950"
                          >
                            Close Now
                          </button>
                        ) : (
                          <span
                            className={`font-sans text-xs font-medium ${
                              c.status === 'won'
                                ? 'text-emerald-400'
                                : c.status === 'lost'
                                  ? 'text-rose-400'
                                  : 'text-amber-300'
                            }`}
                          >
                            {c.status.toUpperCase()}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Deriv Account Profit Table */}
      <div>
        <div className="mb-2 text-xs font-medium text-slate-300">
          Deriv Account Profit Table (On-Exchange History)
        </div>
        {ledgerTrades.length === 0 ? (
          <div className="rounded border border-slate-800/80 bg-[#0A0E17] px-4 py-6 text-center text-xs text-slate-400">
            {session.authorized
              ? 'No closed transactions found yet on this Deriv account.'
              : 'Authorize your Deriv Real or Demo account to view live exchange settlements.'}
          </div>
        ) : (
          <div className="overflow-x-auto rounded border border-slate-800 bg-[#0A0E17]">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="px-3 py-2 font-medium">Contract ID</th>
                  <th className="px-2 py-2 font-medium">Symbol</th>
                  <th className="px-2 py-2 font-medium">Contract</th>
                  <th className="px-2 py-2 font-medium text-right">Buy</th>
                  <th className="px-2 py-2 font-medium text-right">Payout</th>
                  <th className="px-2 py-2 font-medium text-right">Net PnL</th>
                  <th className="px-3 py-2 font-medium text-right">Settled (UTC)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
                {ledgerTrades.slice(0, 12).map((t) => {
                  const won = t.pnl >= 0;
                  const timeStr = t.sellTime
                    ? new Date(t.sellTime * 1000).toISOString().slice(11, 19)
                    : '—';
                  return (
                    <tr key={`${t.transactionId}_${t.contractId}`} className="hover:bg-slate-800/30">
                      <td className="px-3 py-2 text-slate-300">#{t.contractId}</td>
                      <td className="px-2 py-2 font-sans font-medium text-slate-200">{t.symbol || '—'}</td>
                      <td className="px-2 py-2 text-slate-400">{t.contractType || t.shortcode.slice(0, 18)}</td>
                      <td className="px-2 py-2 text-right text-slate-300">${t.buyPrice.toFixed(2)}</td>
                      <td className="px-2 py-2 text-right text-slate-200">${t.sellPrice.toFixed(2)}</td>
                      <td
                        className={`px-2 py-2 text-right font-semibold ${
                          won ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {won ? '+' : ''}${t.pnl.toFixed(2)}
                      </td>
                      <td className="px-3 py-2 text-right text-slate-400">{timeStr}</td>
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
