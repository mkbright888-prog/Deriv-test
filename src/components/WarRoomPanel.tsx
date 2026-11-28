import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Flame, Gavel, Play, ShieldAlert } from 'lucide-react';
import type {
  ConsensusResult,
  DebateMessage,
  MacroIntel,
  ProviderStatus,
  RiskConfig,
} from '../types';

interface WarRoomPanelProps {
  logs: DebateMessage[];
  lastConsensus: ConsensusResult | null;
  riskConfig: RiskConfig;
  llmProviders: ProviderStatus[];
  macro: MacroIntel | null;
  runningCycle: boolean;
  authorized: boolean;
  onRunCycle: (executeIfApproved: boolean) => Promise<void>;
  onUpdateRisk: (partial: Partial<RiskConfig>) => Promise<void>;
}

export const WarRoomPanel: React.FC<WarRoomPanelProps> = ({
  logs,
  lastConsensus,
  riskConfig,
  llmProviders,
  macro,
  runningCycle,
  authorized,
  onRunCycle,
  onUpdateRisk,
}) => {
  const [stakeDraft, setStakeDraft] = useState(String(riskConfig.baseStakeUsd));
  const [stakeFocused, setStakeFocused] = useState(false);
  const [quorumDraft, setQuorumDraft] = useState(String(riskConfig.consensusThresholdPct));
  const [quorumFocused, setQuorumFocused] = useState(false);
  const feedContainerRef = useRef<HTMLDivElement | null>(null);
  const [autoScroll, setAutoScroll] = useState(true);

  const dedupedLogs = useMemo(() => {
    const seen = new Set<string>();
    const out: DebateMessage[] = [];
    for (const msg of logs) {
      if (!msg) continue;
      const key = msg.id || `${msg.timestamp}_${msg.agentId}_${msg.phase}_${msg.message.slice(0, 20)}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(msg);
      }
    }
    return out;
  }, [logs]);

  const handleScroll = () => {
    if (!feedContainerRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = feedContainerRef.current;
    const atBottom = scrollHeight - scrollTop - clientHeight < 60;
    setAutoScroll(atBottom);
  };

  useEffect(() => {
    if (autoScroll && feedContainerRef.current) {
      feedContainerRef.current.scrollTop = feedContainerRef.current.scrollHeight;
    }
  }, [dedupedLogs.length, autoScroll]);

  useEffect(() => {
    if (!stakeFocused) {
      setStakeDraft(String(riskConfig.baseStakeUsd));
    }
  }, [riskConfig.baseStakeUsd, stakeFocused]);

  useEffect(() => {
    if (!quorumFocused) {
      setQuorumDraft(String(riskConfig.consensusThresholdPct));
    }
  }, [riskConfig.consensusThresholdPct, quorumFocused]);

  const commitStake = (raw: string) => {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || raw.trim() === '') {
      setStakeDraft(String(riskConfig.baseStakeUsd));
      return;
    }
    const clean = Number(Math.max(0.01, parsed).toFixed(2));
    setStakeDraft(String(clean));
    if (clean !== riskConfig.baseStakeUsd) {
      void onUpdateRisk({
        baseStakeUsd: clean,
        ...(clean > riskConfig.maxStakeUsd ? { maxStakeUsd: clean } : {}),
      });
    }
  };

  const commitQuorum = (raw: string) => {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || raw.trim() === '') {
      setQuorumDraft(String(riskConfig.consensusThresholdPct));
      return;
    }
    const clean = Number(parsed.toFixed(1));
    setQuorumDraft(String(clean));
    if (clean !== riskConfig.consensusThresholdPct) {
      void onUpdateRisk({ consensusThresholdPct: clean });
    }
  };

  return (
    <div className="flex h-full flex-col gap-4">
      {/* War Room Command & Mutual LLM Router Strip */}
      <section className="rounded border border-slate-800/90 bg-[#0F1523] p-4">
        <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              40-Agent Syndicate War Room
            </h2>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-400">
              {llmProviders.map((p, i) => (
                <React.Fragment key={p.provider}>
                  {i > 0 && <span aria-hidden="true">·</span>}
                  <span className={`whitespace-nowrap ${p.configured ? 'text-emerald-400' : 'text-slate-500'}`}>
                    {p.provider} {p.configured ? 'Ready' : 'Standby'}
                  </span>
                </React.Fragment>
              ))}
              {riskConfig.autoTradeEnabled && riskConfig.autopilotSmartBypass && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-amber-300">Auto-Strategy Active</span>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={runningCycle}
              onClick={() => onRunCycle(false)}
              className="min-h-[40px] rounded border border-slate-700 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
            >
              {runningCycle ? 'Debating...' : 'Scan Debate'}
            </button>
            <button
              type="button"
              disabled={runningCycle || !authorized}
              onClick={() => onRunCycle(true)}
              title={authorized ? 'Run 40-agent consensus and execute on Deriv if approved' : 'Connect Deriv account first'}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded bg-amber-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap"
            >
              <Play className="h-3.5 w-3.5" />
              {runningCycle ? 'Running...' : 'Consensus & Trade'}
            </button>
          </div>
        </div>

        {/* Inline Risk & Strategy Controls */}
        <div className="grid grid-cols-2 gap-3 border-t border-slate-800/80 pt-3 sm:grid-cols-5">
          <div>
            <label htmlFor="wr-stake-input" className="mb-1 block text-[11px] text-slate-400">
              Stake (USD)
            </label>
            <input
              id="wr-stake-input"
              type="text"
              inputMode="decimal"
              value={stakeDraft}
              onFocus={() => setStakeFocused(true)}
              onChange={(e) => {
                const val = e.target.value;
                setStakeDraft(val);
                const parsed = Number(val);
                if (val.trim() !== '' && !val.endsWith('.') && Number.isFinite(parsed) && parsed > 0) {
                  const clean = Number(parsed.toFixed(2));
                  void onUpdateRisk({
                    baseStakeUsd: clean,
                    ...(clean > riskConfig.maxStakeUsd ? { maxStakeUsd: clean } : {}),
                  });
                }
              }}
              onBlur={() => {
                setStakeFocused(false);
                commitStake(stakeDraft);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  commitStake(stakeDraft);
                  (e.target as HTMLInputElement).blur();
                }
              }}
              className="min-h-[40px] w-full rounded border border-slate-700 bg-[#0A0E17] px-2.5 py-1.5 font-mono text-xs tabular-nums text-slate-100 focus:border-amber-500 focus:outline-none"
            />
          </div>
          <div>
            <label htmlFor="wr-quorum-input" className="mb-1 block text-[11px] text-slate-400">
              Quorum (%)
            </label>
            <input
              id="wr-quorum-input"
              type="text"
              inputMode="decimal"
              value={quorumDraft}
              onFocus={() => setQuorumFocused(true)}
              onChange={(e) => {
                const val = e.target.value;
                setQuorumDraft(val);
                const parsed = Number(val);
                if (val.trim() !== '' && !val.endsWith('.') && Number.isFinite(parsed)) {
                  void onUpdateRisk({ consensusThresholdPct: Number(parsed.toFixed(1)) });
                }
              }}
              onBlur={() => {
                setQuorumFocused(false);
                commitQuorum(quorumDraft);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  commitQuorum(quorumDraft);
                  (e.target as HTMLInputElement).blur();
                }
              }}
              className="min-h-[40px] w-full rounded border border-slate-700 bg-[#0A0E17] px-2.5 py-1.5 font-mono text-xs tabular-nums text-slate-100 focus:border-amber-500 focus:outline-none"
            />
          </div>
          <div>
            <label htmlFor="wr-scope-select" className="mb-1 block text-[11px] text-slate-400">
              Market Scope
            </label>
            <select
              id="wr-scope-select"
              value={riskConfig.marketScanMode}
              onChange={(e) =>
                onUpdateRisk({
                  marketScanMode: e.target.value as RiskConfig['marketScanMode'],
                })
              }
              className="min-h-[40px] w-full rounded border border-slate-700 bg-[#0A0E17] px-2 py-1.5 text-xs text-slate-100 focus:border-amber-500 focus:outline-none"
            >
              <option value="ALL_MARKETS">All Markets</option>
              <option value="SINGLE_MARKET">Chart Only</option>
            </select>
          </div>
          <div>
            <label htmlFor="wr-mode-select" className="mb-1 block text-[11px] text-slate-400">
              Desk Focus
            </label>
            <select
              id="wr-mode-select"
              value={riskConfig.preferredMode}
              onChange={(e) =>
                onUpdateRisk({
                  preferredMode: e.target.value as RiskConfig['preferredMode'],
                })
              }
              className="min-h-[40px] w-full rounded border border-slate-700 bg-[#0A0E17] px-2 py-1.5 text-xs text-slate-100 focus:border-amber-500 focus:outline-none"
            >
              <option value="AUTO_BEST_EV">Best EV (All)</option>
              <option value="DIGITS_ONLY">Digits Only</option>
              <option value="OPTIONS_ONLY">Options Only</option>
            </select>
          </div>
          <div className="col-span-2 sm:col-span-1">
            <label className="mb-1 block text-[11px] text-slate-400">Auto-Pilot</label>
            <button
              type="button"
              onClick={() => onUpdateRisk({ autoTradeEnabled: !riskConfig.autoTradeEnabled })}
              className={`min-h-[40px] w-full rounded px-2.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                riskConfig.autoTradeEnabled
                  ? 'border border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                  : 'border border-slate-700 bg-[#0A0E17] text-slate-400 hover:text-slate-200'
              }`}
            >
              {riskConfig.autoTradeEnabled ? 'Armed (Live)' : 'Manual Only'}
            </button>
          </div>
        </div>

        {/* Consensus Verdict Summary */}
        {lastConsensus && (
          <div className="mt-3 rounded border border-slate-800 bg-[#0A0E17] px-3 py-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium">
                {lastConsensus.approved ? (
                  <Gavel className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <ShieldAlert className="h-3.5 w-3.5 text-amber-400" />
                )}
                <span className={lastConsensus.approved ? 'text-emerald-400' : 'text-amber-300'}>
                  {lastConsensus.approved ? 'Consensus Approved' : 'Consensus Held'}
                </span>
                <span className="text-slate-400">·</span>
                <span className="font-mono tabular-nums text-slate-200">
                  {lastConsensus.weightedConfidence}% / {lastConsensus.thresholdPct}%
                </span>
              </div>
              {lastConsensus.selectedContract && (
                <span className="font-mono text-slate-300">
                  {lastConsensus.symbol} · {lastConsensus.selectedContract.label} (${lastConsensus.stake.toFixed(2)})
                </span>
              )}
            </div>
            {lastConsensus.autonomousOverrides && lastConsensus.autonomousOverrides.length > 0 && (
              <div className="mt-1.5 text-[11px] text-emerald-300">
                Agent Strategy: {lastConsensus.autonomousOverrides.join(' · ')}
              </div>
            )}
            {lastConsensus.vetoReasons.length > 0 && (
              <div className="mt-1.5 text-[11px] text-rose-300">
                {lastConsensus.vetoReasons[0]}
              </div>
            )}
            {lastConsensus.executionError && (
              <div className="mt-1.5 text-[11px] text-amber-300">
                {lastConsensus.executionError}
              </div>
            )}
          </div>
        )}
      </section>

      {/* External Macro Wire Strip */}
      {macro && (
        <section className="rounded border border-slate-800/90 bg-[#0F1523] px-4 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <Flame className="h-3.5 w-3.5 text-amber-400" />
              <span className="font-medium text-slate-200">Agent 31 Macro Pulse</span>
              <span className="text-slate-500">·</span>
              <span className="font-mono tabular-nums text-slate-300">
                Fear/Greed {macro.fearGreedValue} ({macro.fearGreedLabel})
              </span>
            </div>
            <span className="font-mono text-[11px] text-slate-400">
              {macro.headlines[0]?.title ? macro.headlines[0].title.slice(0, 62) + '...' : 'Macro wire nominal'}
            </span>
          </div>
        </section>
      )}

      {/* Live 40-Agent Floor Transcript */}
      <section className="flex min-h-[440px] flex-1 flex-col rounded border border-slate-800/90 bg-[#0F1523]">
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-2.5">
          <div className="flex items-center gap-2">
            <h3 className="text-xs font-semibold text-slate-200">
              Live Floor Debate & Post-Trade Autopsy Feed
            </h3>
            <span className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400 border border-emerald-500/20">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
              Realtime
            </span>
          </div>
          <div className="flex items-center gap-2">
            {!autoScroll && (
              <button
                type="button"
                onClick={() => {
                  setAutoScroll(true);
                  if (feedContainerRef.current) {
                    feedContainerRef.current.scrollTop = feedContainerRef.current.scrollHeight;
                  }
                }}
                className="rounded border border-amber-500/40 bg-amber-500/20 px-2 py-0.5 text-[10px] font-medium text-amber-300 hover:bg-amber-500 hover:text-slate-950 transition-colors"
              >
                Jump to latest ↓
              </button>
            )}
            <span className="font-mono text-[11px] tabular-nums text-slate-400">
              {dedupedLogs.length} messages
            </span>
          </div>
        </div>

        <div
          ref={feedContainerRef}
          onScroll={handleScroll}
          className="flex-1 space-y-2.5 overflow-y-auto p-4 max-h-[620px] scroll-smooth"
        >
          {dedupedLogs.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-500">
              Click <strong className="text-slate-300">Scan Debate</strong> or{' '}
              <strong className="text-amber-400">Consensus & Trade</strong> to convene all 40 agents in the War Room.
            </div>
          ) : (
            dedupedLogs.map((msg, idx) => {
              const toneColor =
                msg.tone === 'ROAST'
                  ? 'text-amber-300'
                  : msg.tone === 'VETO'
                    ? 'text-rose-400'
                    : msg.tone === 'ORDER'
                      ? 'text-emerald-400'
                      : msg.tone === 'AUTOPSY'
                        ? 'text-sky-300'
                        : 'text-slate-200';
              const timeStr = new Date(msg.timestamp).toISOString().slice(11, 19);
              return (
                <div
                  key={msg.id ? `log_${msg.id}` : `log_${msg.timestamp}_${idx}`}
                  className="border-b border-slate-800/60 pb-2.5 last:border-b-0 last:pb-0"
                >
                  <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                    <span className="font-semibold text-slate-200">
                      Agent {msg.agentId} · {msg.agentName}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>Squad {msg.squadNumber}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono">{msg.phase}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">{timeStr} UTC</span>
                  </div>
                  <p className={`text-xs leading-relaxed ${toneColor}`}>{msg.message}</p>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
};
