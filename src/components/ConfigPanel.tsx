import React, { useEffect, useState } from 'react';
import { RotateCcw, Save } from 'lucide-react';
import type { ActiveSymbolInfo, RiskConfig } from '../types';

interface ConfigPanelProps {
  riskConfig: RiskConfig;
  symbols: ActiveSymbolInfo[];
  onSaveConfig: (nextConfig: RiskConfig) => Promise<void>;
  onResetConfig: () => Promise<void>;
}

const DEFAULT_SYMBOL_OPTIONS = [
  'R_100',
  'R_75',
  'R_50',
  'R_25',
  'R_10',
  '1HZ100V',
  '1HZ75V',
  '1HZ50V',
  '1HZ25V',
  '1HZ10V',
  'JD10',
  'BOOM1000',
  'CRASH1000',
  'frxEURUSD',
  'cryBTCUSD',
];

interface NumericFieldProps {
  value: number;
  min?: number;
  max?: number;
  integer?: boolean;
  decimals?: number;
  className: string;
  onCommit: (val: number) => void;
}

const NumericField: React.FC<NumericFieldProps> = ({
  value,
  integer,
  decimals,
  className,
  onCommit,
}) => {
  const [draft, setDraft] = useState(String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setDraft(String(value));
    }
  }, [value, focused]);

  const commitRaw = (raw: string) => {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || raw.trim() === '') {
      setDraft(String(value));
      return;
    }
    let next = parsed;
    if (integer) next = Math.round(next);
    else if (decimals !== undefined) next = Number(next.toFixed(decimals));
    setDraft(String(next));
    onCommit(next);
  };

  return (
    <input
      type="text"
      inputMode={integer ? 'numeric' : 'decimal'}
      value={draft}
      onFocus={() => setFocused(true)}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        if (raw.trim() !== '' && raw !== '-' && !raw.endsWith('.')) {
          const parsed = Number(raw);
          if (Number.isFinite(parsed)) {
            onCommit(integer ? Math.round(parsed) : parsed);
          }
        }
      }}
      onBlur={() => {
        setFocused(false);
        commitRaw(draft);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          commitRaw(draft);
          (e.target as HTMLInputElement).blur();
        }
      }}
      className={className}
    />
  );
};

export const ConfigPanel: React.FC<ConfigPanelProps> = ({
  riskConfig,
  symbols,
  onSaveConfig,
  onResetConfig,
}) => {
  const [draft, setDraft] = useState<RiskConfig>(riskConfig);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    setDraft(riskConfig);
  }, [riskConfig]);

  const isDirty = JSON.stringify(draft) !== JSON.stringify(riskConfig);

  const updateField = <K extends keyof RiskConfig>(key: K, value: RiskConfig[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setStatusMsg(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setStatusMsg(null);
    try {
      await onSaveConfig(draft);
      setStatusMsg({
        type: 'ok',
        text: 'All system parameters saved to SQLite and applied live across Deriv Gateway, Auto-Pilot, War Room, and Multi-LLM Router.',
      });
    } catch (err) {
      setStatusMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to save configuration.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setResetting(true);
    setStatusMsg(null);
    try {
      await onResetConfig();
      setStatusMsg({
        type: 'ok',
        text: 'All system parameters restored to default institutional settings.',
      });
    } catch (err) {
      setStatusMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to reset configuration.',
      });
    } finally {
      setResetting(false);
    }
  };

  const mergedSymbols = Array.from(
    new Set([...DEFAULT_SYMBOL_OPTIONS, ...symbols.map((s) => s.symbol)])
  );

  const inputClass =
    'min-h-[40px] w-full rounded border border-slate-700 bg-[#0A0E17] px-3 py-2 font-mono text-xs tabular-nums text-slate-100 focus:border-amber-500 focus:outline-none';
  const selectClass =
    'min-h-[40px] w-full rounded border border-slate-700 bg-[#0A0E17] px-3 py-2 text-xs text-slate-100 focus:border-amber-500 focus:outline-none';

  return (
    <form onSubmit={handleSave} className="space-y-6">
      {/* Header Action Bar */}
      <section className="flex flex-wrap items-center justify-between gap-4 rounded border border-slate-800/90 bg-[#0F1523] p-4">
        <div>
          <h1 className="text-base font-semibold text-slate-100">
            System Configuration & Risk Engine Parameters
          </h1>
          <p className="mt-0.5 text-xs text-slate-400">
            Strictly all runtime parameters governing Deriv account routing, Auto-Pilot stake sizing, 40-agent consensus vetoes, contract durations, LLM router failover, and neural credibility evolution.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={handleReset}
            disabled={resetting || saving}
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded border border-slate-700 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-45 whitespace-nowrap"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {resetting ? 'Resetting...' : 'Reset Defaults'}
          </button>

          <button
            type="submit"
            disabled={saving || resetting}
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50 whitespace-nowrap"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? 'Saving...' : isDirty ? 'Save Configuration*' : 'Save Configuration'}
          </button>
        </div>
      </section>

      {statusMsg && (
        <div
          className={`rounded border px-4 py-2.5 text-xs ${
            statusMsg.type === 'ok'
              ? 'border-emerald-500/40 bg-emerald-950/35 text-emerald-200'
              : 'border-rose-500/40 bg-rose-950/35 text-rose-200'
          }`}
        >
          {statusMsg.text}
        </div>
      )}

      {/* 1. Account & Execution Routing */}
      <section className="rounded border border-slate-800/90 bg-[#0F1523] p-5">
        <div className="mb-4 border-b border-slate-800/80 pb-3">
          <h2 className="text-sm font-semibold text-slate-100">
            1. Deriv Account & Execution Routing
          </h2>
          <p className="text-xs text-slate-400">
            Controls active market initialization, Real vs Demo safety enforcement, WebSocket proposal timeouts, and post-fill ledger syncing.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Market Scan Scope
            </label>
            <select
              value={draft.marketScanMode}
              onChange={(e) =>
                updateField('marketScanMode', e.target.value as RiskConfig['marketScanMode'])
              }
              className={selectClass}
            >
              <option value="ALL_MARKETS">ALL_MARKETS (Scan & Trade All Open Deriv Markets)</option>
              <option value="SINGLE_MARKET">SINGLE_MARKET (Focused Chart Symbol Only)</option>
            </select>
            <p className="mt-1 text-[11px] text-slate-500">
              ALL_MARKETS scans Synthetics, Forex, Crypto, Commodities, and Indices concurrently.
            </p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Max Markets Per Scan (0 = All Open)
            </label>
            <NumericField
              value={draft.maxMarketsPerScan}
              integer
              className={inputClass}
              onCommit={(v) => updateField('maxMarketsPerScan', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">0 scans every open Deriv market simultaneously.</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Default Chart Symbol
            </label>
            <select
              value={draft.defaultSymbol}
              onChange={(e) => updateField('defaultSymbol', e.target.value)}
              className={selectClass}
            >
              {mergedSymbols.map((sym) => (
                <option key={sym} value={sym}>
                  {sym}
                </option>
              ))}
            </select>
            <p className="mt-1 text-[11px] text-slate-500">Initial focused market chart on startup.</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Account Safety Guard
            </label>
            <select
              value={draft.accountSafetyMode}
              onChange={(e) =>
                updateField('accountSafetyMode', e.target.value as RiskConfig['accountSafetyMode'])
              }
              className={selectClass}
            >
              <option value="ALLOW_SELECTED">ALLOW_SELECTED (Trade Selected Real or Demo)</option>
              <option value="DEMO_ONLY">DEMO_ONLY (Block Real-Money Orders)</option>
            </select>
            <p className="mt-1 text-[11px] text-slate-500">
              Select ALLOW_SELECTED to execute directly on your selected Real or Demo Deriv wallet.
            </p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Proposal / Buy Timeout (ms)
            </label>
            <NumericField
              value={draft.proposalTimeoutMs}
              integer
              className={inputClass}
              onCommit={(v) => updateField('proposalTimeoutMs', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Deriv WebSocket RPC timeout in milliseconds.</p>
          </div>

          <div className="flex flex-col justify-between">
            <div>
              <span className="mb-1.5 block text-xs font-medium text-slate-300">
                Auto-Sync Ledger & Balance
              </span>
              <p className="text-[11px] text-slate-400">
                Refresh Deriv profit table and balances immediately after each filled order.
              </p>
            </div>
            <label className="mt-2 inline-flex min-h-[40px] cursor-pointer items-center gap-2 text-xs text-slate-200">
              <input
                type="checkbox"
                checked={draft.autoSyncLedgerAfterTrade}
                onChange={(e) => updateField('autoSyncLedgerAfterTrade', e.target.checked)}
                className="h-4 w-4 accent-amber-500"
              />
              {draft.autoSyncLedgerAfterTrade ? 'Enabled' : 'Disabled'}
            </label>
          </div>

          <div className="flex flex-col justify-between">
            <div>
              <span className="mb-1.5 block text-xs font-medium text-slate-300">
                Allow Auto-Pilot on Real Accounts
              </span>
              <p className="text-[11px] text-slate-400">
                Off by default: Auto-Pilot only trades on Demo. Manual Execute and Consensus &amp; Trade still
                work on Real.
              </p>
            </div>
            <label className="mt-2 inline-flex min-h-[40px] cursor-pointer items-center gap-2 text-xs text-slate-200">
              <input
                type="checkbox"
                checked={Boolean(draft.allowAutoPilotOnReal)}
                onChange={(e) => updateField('allowAutoPilotOnReal', e.target.checked)}
                className="h-4 w-4 accent-rose-500"
              />
              <span className={draft.allowAutoPilotOnReal ? 'text-rose-300' : ''}>
                {draft.allowAutoPilotOnReal ? 'Enabled — Auto-Pilot can spend real money' : 'Locked (Demo only)'}
              </span>
            </label>
          </div>
        </div>
      </section>

      {/* 2. Position Sizing & Capital Risk */}
      <section className="rounded border border-slate-800/90 bg-[#0F1523] p-5">
        <div className="mb-4 border-b border-slate-800/80 pb-3">
          <h2 className="text-sm font-semibold text-slate-100">
            2. Position Sizing & Capital Risk Limits
          </h2>
          <p className="text-xs text-slate-400">
            Exact Auto-Pilot & Manual execution stake plus Agent 16/17/18 veto thresholds.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Execution Stake (USD)
            </label>
            <NumericField
              value={draft.baseStakeUsd}
              decimals={2}
              className={inputClass}
              onCommit={(v) => updateField('baseStakeUsd', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Primary rule: Exact stake used by Auto-Pilot & Manual Execute.</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Max Stake Cap (USD)
            </label>
            <NumericField
              value={draft.maxStakeUsd}
              decimals={2}
              className={inputClass}
              onCommit={(v) => updateField('maxStakeUsd', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Hard ceiling per single order (manual & auto).</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Max Risk Per Trade (% Balance)
            </label>
            <NumericField
              value={draft.maxRiskPerTradePct}
              min={0.1}
              max={100}
              decimals={2}
              className={inputClass}
              onCommit={(v) => updateField('maxRiskPerTradePct', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Reference balance risk cap for Kelly analytics.</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Kelly Fraction Multiplier
            </label>
            <NumericField
              value={draft.kellyFractionMultiplier}
              min={0.05}
              max={1}
              decimals={2}
              className={inputClass}
              onCommit={(v) => updateField('kellyFractionMultiplier', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">0.25 = Quarter-Kelly benchmark sizing.</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Daily Drawdown Limit (% Balance)
            </label>
            <NumericField
              value={draft.dailyDrawdownLimitPct}
              min={1}
              max={100}
              decimals={1}
              className={inputClass}
              onCommit={(v) => updateField('dailyDrawdownLimitPct', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Agent 16 vetoes all buys if daily loss breaches cap.</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Max Concurrent Positions / Symbol
            </label>
            <NumericField
              value={draft.maxConcurrentPositionsPerSymbol}
              min={1}
              max={20}
              integer
              className={inputClass}
              onCommit={(v) => updateField('maxConcurrentPositionsPerSymbol', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Agent 17 blocks stacking beyond this open cap.</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Max WebSocket Latency Veto (ms)
            </label>
            <NumericField
              value={draft.maxLatencyMs}
              min={50}
              max={5000}
              integer
              className={inputClass}
              onCommit={(v) => updateField('maxLatencyMs', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Agent 18 vetoes trades above this ping RTT.</p>
          </div>
        </div>
      </section>

      {/* 3. War Room Consensus & Auto-Pilot */}
      <section className="rounded border border-slate-800/90 bg-[#0F1523] p-5">
        <div className="mb-4 border-b border-slate-800/80 pb-3">
          <h2 className="text-sm font-semibold text-slate-100">
            3. War Room Consensus, Auto-Pilot & Allowed Contract Desks
          </h2>
          <p className="text-xs text-slate-400">
            Controls autonomous cycle cadence, Supreme Consensus Judge quorum, minimum EV threshold, and eligible contract families.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Auto-Pilot Autonomous Trading
            </label>
            <select
              value={draft.autoTradeEnabled ? 'true' : 'false'}
              onChange={(e) => updateField('autoTradeEnabled', e.target.value === 'true')}
              className={selectClass}
            >
              <option value="false">Disabled (Manual Execution Only)</option>
              <option value="true">Armed (Auto-Execute Approved Consensus)</option>
            </select>
            <p className="mt-1 text-[11px] text-slate-500">Kill All automatically disarms Auto-Pilot.</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Auto-Pilot Strategy Optimization
            </label>
            <select
              value={draft.autopilotSmartBypass ? 'true' : 'false'}
              onChange={(e) => updateField('autopilotSmartBypass', e.target.value === 'true')}
              className={selectClass}
            >
              <option value="true">Autonomous (40 Agents Decide Strategy)</option>
              <option value="false">Strict Static Configs Only</option>
            </select>
            <p className="mt-1 text-[11px] text-slate-500">
              When Auto-Pilot is armed, agents bypass static durations, desk lock & Section 4 quant hurdles to maximize wins while enforcing Stake, Quorum & the EV floor.
            </p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Auto-Loop Interval (seconds)
            </label>
            <NumericField
              value={draft.autoLoopIntervalSec}
              integer
              className={inputClass}
              onCommit={(v) => updateField('autoLoopIntervalSec', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Wait window between autonomous cycles (any value &gt;= 1s).</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Weighted Consensus Quorum (%)
            </label>
            <NumericField
              value={draft.consensusThresholdPct}
              decimals={1}
              className={inputClass}
              onCommit={(v) => updateField('consensusThresholdPct', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Primary rule: Required credibility-weighted 40-agent score (no limits).</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Minimum Expected Value Floor (%)
            </label>
            <NumericField
              value={draft.minExpectedValuePct}
              min={-15}
              max={50}
              decimals={2}
              className={inputClass}
              onCommit={(v) => updateField('minExpectedValuePct', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Contract must beat this net EV% using Deriv's live payout. Applies to Auto-Pilot too. On Deriv's random indices true EV is about -1.5% to -11%, so a floor near 0 means few or no trades.</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Minimum Tick Buffer Required
            </label>
            <NumericField
              value={draft.minTickBufferSize}
              min={20}
              max={1000}
              integer
              className={inputClass}
              onCommit={(v) => updateField('minTickBufferSize', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Squad 1 holds fire until ring buffer reaches this count.</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Preferred Desk Mode
            </label>
            <select
              value={draft.preferredMode}
              onChange={(e) =>
                updateField('preferredMode', e.target.value as RiskConfig['preferredMode'])
              }
              className={selectClass}
            >
              <option value="AUTO_BEST_EV">AUTO_BEST_EV (Cross-Contract EV Arbitrage)</option>
              <option value="DIGITS_ONLY">DIGITS_ONLY (Squad 6 Digits Desk)</option>
              <option value="OPTIONS_ONLY">OPTIONS_ONLY (Squad 7 Options & Multipliers)</option>
            </select>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap gap-6 border-t border-slate-800/70 pt-4 text-xs text-slate-200">
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={draft.allowDigitsContracts}
              onChange={(e) => updateField('allowDigitsContracts', e.target.checked)}
              className="h-4 w-4 accent-amber-500"
            />
            Allow Digits Contracts (Over/Under, Even/Odd, Differs)
          </label>
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={draft.allowOptionsContracts}
              onChange={(e) => updateField('allowOptionsContracts', e.target.checked)}
              className="h-4 w-4 accent-amber-500"
            />
            Allow Rise/Fall & Touch Options
          </label>
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={draft.allowMultipliersContracts}
              onChange={(e) => updateField('allowMultipliersContracts', e.target.checked)}
              className="h-4 w-4 accent-amber-500"
            />
            Allow Multipliers (MULTUP / MULTDOWN)
          </label>
        </div>
      </section>

      {/* 4. Quant Math & Agent Veto Thresholds */}
      <section className="rounded border border-slate-800/90 bg-[#0F1523] p-5">
        <div className="mb-4 border-b border-slate-800/80 pb-3">
          <h2 className="text-sm font-semibold text-slate-100">
            4. Contract Durations & Quantitative Veto Thresholds
          </h2>
          <p className="text-xs text-slate-400">
            Governs contract expiry windows plus statistical thresholds for Agent 14, Agent 36, and Agent 37 in manual mode.
          </p>
          {draft.autoTradeEnabled && draft.autopilotSmartBypass && (
            <div className="mt-2.5 rounded border border-emerald-500/35 bg-emerald-950/25 px-3 py-2 text-[11px] text-emerald-200">
              Auto-Pilot Autonomous Strategy Active: Static durations and Section 4 thresholds below are dynamically bypassed so the 40 agents can select optimal horizons, contract types, and adaptive EV hurdles across open markets. Primary capital guardrails (Stake, Max Stake, Quorum %, Drawdown, Exposure, Latency) remain strictly enforced.
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Digits Duration (Ticks)
            </label>
            <NumericField
              value={draft.digitsDurationTicks}
              min={1}
              max={10}
              integer
              className={inputClass}
              onCommit={(v) => updateField('digitsDurationTicks', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">1–10 ticks for Deriv Digit contracts.</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Options Duration Value
            </label>
            <NumericField
              value={draft.optionsDurationValue}
              min={1}
              max={1440}
              integer
              className={inputClass}
              onCommit={(v) => updateField('optionsDurationValue', v)}
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Options Duration Unit
            </label>
            <select
              value={draft.optionsDurationUnit}
              onChange={(e) =>
                updateField(
                  'optionsDurationUnit',
                  e.target.value as RiskConfig['optionsDurationUnit']
                )
              }
              className={selectClass}
            >
              <option value="t">Ticks (t)</option>
              <option value="s">Seconds (s)</option>
              <option value="m">Minutes (m)</option>
            </select>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Min Implied Payout Ratio (x)
            </label>
            <NumericField
              value={draft.minPayoutRatio}
              min={1.01}
              max={10}
              decimals={2}
              className={inputClass}
              onCommit={(v) => updateField('minPayoutRatio', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Agent 14 vetoes payouts below this multiple.</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Chi-Square Skew Threshold
            </label>
            <NumericField
              value={draft.chiSquareThreshold}
              min={1}
              max={50}
              decimals={1}
              className={inputClass}
              onCommit={(v) => updateField('chiSquareThreshold', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">df=9 significance cut-off for digit clustering.</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Shannon Entropy Ceiling (bits)
            </label>
            <NumericField
              value={draft.entropyCeiling}
              min={2.5}
              max={3.33}
              decimals={3}
              className={inputClass}
              onCommit={(v) => updateField('entropyCeiling', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Max uniform randomness (3.3219 max).</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Wald-Wolfowitz Runs Z-Score Min
            </label>
            <NumericField
              value={draft.runsZScoreMin}
              min={0.1}
              max={5}
              decimals={2}
              className={inputClass}
              onCommit={(v) => updateField('runsZScoreMin', v)}
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              DIGITDIFF Min Win Prob (%)
            </label>
            <NumericField
              value={draft.digitDiffMinWinProb}
              min={85}
              max={99}
              decimals={1}
              className={inputClass}
              onCommit={(v) => updateField('digitDiffMinWinProb', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Agent 37 asymmetric 9:1 trap protection floor.</p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Devil&apos;s Advocate EV Bar (%)
            </label>
            <NumericField
              value={draft.devilAdvocateMinEvPct}
              min={-10}
              max={25}
              decimals={2}
              className={inputClass}
              onCommit={(v) => updateField('devilAdvocateMinEvPct', v)}
            />
            <p className="mt-1 text-[11px] text-slate-500">Agent 36 stress-test hurdle rate.</p>
          </div>
        </div>
      </section>

      {/* 5. Multi-LLM Router & Mutual Failover */}
      <section className="rounded border border-slate-800/90 bg-[#0F1523] p-5">
        <div className="mb-4 border-b border-slate-800/80 pb-3">
          <h2 className="text-sm font-semibold text-slate-100">
            5. Multi-LLM Router & Mutual Responsibility Failover
          </h2>
          <p className="text-xs text-slate-400">
            Shared provider routing across Gemini, Groq, and Nvidia NIM with automatic fallback and timeout guardrails.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              LLM Debate & Autopsy Generation
            </label>
            <select
              value={draft.llmEnabled ? 'true' : 'false'}
              onChange={(e) => updateField('llmEnabled', e.target.value === 'true')}
              className={selectClass}
            >
              <option value="true">Enabled (Live Multi-Provider)</option>
              <option value="false">Disabled (Deterministic Quant Only)</option>
            </select>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Primary Debate Provider
            </label>
            <select
              value={draft.preferredDebateProvider}
              onChange={(e) =>
                updateField(
                  'preferredDebateProvider',
                  e.target.value as RiskConfig['preferredDebateProvider']
                )
              }
              className={selectClass}
            >
              <option value="GROQ">GROQ (Sub-second Pit Debate)</option>
              <option value="GEMINI">GEMINI (Deep Context Synthesis)</option>
              <option value="NVIDIA">NVIDIA NIM (Heavy Quant Reasoning)</option>
            </select>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Primary Autopsy Provider
            </label>
            <select
              value={draft.preferredAutopsyProvider}
              onChange={(e) =>
                updateField(
                  'preferredAutopsyProvider',
                  e.target.value as RiskConfig['preferredAutopsyProvider']
                )
              }
              className={selectClass}
            >
              <option value="GEMINI">GEMINI (Post-Trade Forensics)</option>
              <option value="GROQ">GROQ</option>
              <option value="NVIDIA">NVIDIA NIM</option>
            </select>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              LLM Call Timeout (ms)
            </label>
            <NumericField
              value={draft.llmTimeoutMs}
              min={2000}
              max={30000}
              integer
              className={inputClass}
              onCommit={(v) => updateField('llmTimeoutMs', v)}
            />
          </div>
        </div>

        <div className="mt-4 flex flex-wrap gap-6 border-t border-slate-800/70 pt-4 text-xs text-slate-200">
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={draft.enableGemini}
              onChange={(e) => updateField('enableGemini', e.target.checked)}
              className="h-4 w-4 accent-amber-500"
            />
            Enable Google Gemini
          </label>
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={draft.enableGroq}
              onChange={(e) => updateField('enableGroq', e.target.checked)}
              className="h-4 w-4 accent-amber-500"
            />
            Enable Groq Cloud
          </label>
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={draft.enableNvidia}
              onChange={(e) => updateField('enableNvidia', e.target.checked)}
              className="h-4 w-4 accent-amber-500"
            />
            Enable Nvidia NIM
          </label>
        </div>
      </section>

      {/* 6. Post-Trade Autopsy, Macro & Evolution Weights */}
      <section className="rounded border border-slate-800/90 bg-[#0F1523] p-5">
        <div className="mb-4 border-b border-slate-800/80 pb-3">
          <h2 className="text-sm font-semibold text-slate-100">
            6. Post-Trade Autopsy, Macro Intelligence & Evolution Weights
          </h2>
          <p className="text-xs text-slate-400">
            Controls automatic post-settlement forensic reports, external macro feeds, and agent credibility learning bounds.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Credibility Gain On Win
            </label>
            <NumericField
              value={draft.credibilityGainOnWin}
              min={0.01}
              max={0.5}
              decimals={2}
              className={inputClass}
              onCommit={(v) => updateField('credibilityGainOnWin', v)}
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Credibility Penalty On Loss
            </label>
            <NumericField
              value={draft.credibilityPenaltyOnLoss}
              min={0.01}
              max={0.5}
              decimals={2}
              className={inputClass}
              onCommit={(v) => updateField('credibilityPenaltyOnLoss', v)}
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Min Agent Credibility Bound
            </label>
            <NumericField
              value={draft.minAgentCredibility}
              min={0.05}
              max={1}
              decimals={2}
              className={inputClass}
              onCommit={(v) => updateField('minAgentCredibility', v)}
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Max Agent Credibility Bound
            </label>
            <NumericField
              value={draft.maxAgentCredibility}
              min={1}
              max={5}
              decimals={2}
              className={inputClass}
              onCommit={(v) => updateField('maxAgentCredibility', v)}
            />
          </div>
        </div>

        <div className="mt-4 flex flex-wrap gap-6 border-t border-slate-800/70 pt-4 text-xs text-slate-200">
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={draft.enableAutoAutopsy}
              onChange={(e) => updateField('enableAutoAutopsy', e.target.checked)}
              className="h-4 w-4 accent-amber-500"
            />
            Run Automatic Post-Trade Autopsy on Contract Settlement
          </label>
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={draft.enableMacroIntel}
              onChange={(e) => updateField('enableMacroIntel', e.target.checked)}
              className="h-4 w-4 accent-amber-500"
            />
            Fetch Live Macro Intel & Crypto Fear/Greed Feed (Agent 31)
          </label>
        </div>
      </section>
    </form>
  );
};
