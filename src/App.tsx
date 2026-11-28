import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CloudUpload, LogOut, Wallet } from 'lucide-react';
import { saveChatToGoogleDrive, autoSaveChatToGoogleDrive } from './utils/googleDrive';
import { AgentsMatrixView } from './components/AgentsMatrixView';
import { AutopsyEvolutionView } from './components/AutopsyEvolutionView';
import { ConfigPanel } from './components/ConfigPanel';
import { DerivAuthModal } from './components/DerivAuthModal';
import { ExecutionLedgerPanel } from './components/ExecutionLedgerPanel';
import { OpenPositionsPriorityPanel } from './components/OpenPositionsPriorityPanel';
import { PythonExportView } from './components/PythonExportView';
import { QuantTelemetryPanel } from './components/QuantTelemetryPanel';
import { WarRoomPanel } from './components/WarRoomPanel';
import { DEFAULT_RISK_CONFIG } from './types';
import type {
  ActiveSymbolInfo,
  AgentProfile,
  AutopsyReport,
  ConsensusResult,
  ContractEV,
  DebateMessage,
  DerivSessionState,
  DigitsMetrics,
  EvolutionRule,
  LedgerTrade,
  MacroIntel,
  OpenContract,
  OptionsMetrics,
  ProviderStatus,
  RiskConfig,
  TickPoint,
} from './types';

type NavTab = 'TERMINAL' | 'AGENTS' | 'AUTOPSY' | 'CONFIG' | 'PYTHON';

const QUICK_SYMBOLS = [
  'R_100',
  'R_75',
  'R_50',
  'R_25',
  'R_10',
  '1HZ100V',
  '1HZ10V',
  'JD10',
  'BOOM1000',
  'CRASH1000',
  'frxEURUSD',
  'cryBTCUSD',
];

const DEFAULT_SESSION: DerivSessionState = {
  connected: false,
  authorized: false,
  appId: '1089',
  authMode: 'NONE',
  activeLoginId: null,
  activeAccountType: null,
  accounts: [],
  latencyMs: 0,
  lastError: null,
  subscribedSymbol: 'R_100',
  pipSize: 0.01,
};

function mergeDebateLogs(
  existing: DebateMessage[],
  incoming?: DebateMessage[] | DebateMessage
): DebateMessage[] {
  const incomingList = incoming ? (Array.isArray(incoming) ? incoming : [incoming]) : [];
  const map = new Map<string, DebateMessage>();

  for (const m of existing) {
    if (!m) continue;
    const key = m.id || `${m.timestamp}_${m.agentId}_${m.phase}_${m.message.slice(0, 20)}`;
    map.set(key, m);
  }

  for (const m of incomingList) {
    if (!m) continue;
    const key = m.id || `${m.timestamp}_${m.agentId}_${m.phase}_${m.message.slice(0, 20)}`;
    map.set(key, m);
  }

  return Array.from(map.values())
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-140);
}

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('TERMINAL');
  const [session, setSession] = useState<DerivSessionState>(DEFAULT_SESSION);
  const [symbols, setSymbols] = useState<ActiveSymbolInfo[]>([]);
  const [ticks, setTicks] = useState<TickPoint[]>([]);
  const [digits, setDigits] = useState<DigitsMetrics | null>(null);
  const [options, setOptions] = useState<OptionsMetrics | null>(null);
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [rules, setRules] = useState<EvolutionRule[]>([]);
  const [autopsies, setAutopsies] = useState<AutopsyReport[]>([]);
  const [warRoomLogs, setWarRoomLogs] = useState<DebateMessage[]>([]);
  const [openContracts, setOpenContracts] = useState<OpenContract[]>([]);
  const [ledgerTrades, setLedgerTrades] = useState<LedgerTrade[]>([]);
  const [macro, setMacro] = useState<MacroIntel | null>(null);
  const [llmProviders, setLlmProviders] = useState<ProviderStatus[]>([]);
  const [riskConfig, setRiskConfig] = useState<RiskConfig>(DEFAULT_RISK_CONFIG);
  const [lastConsensus, setLastConsensus] = useState<ConsensusResult | null>(null);

  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [attachTargetLoginId, setAttachTargetLoginId] = useState<string | null>(null);
  const [runningCycle, setRunningCycle] = useState(false);
  const [killingAll, setKillingAll] = useState(false);
  const [closingContractId, setClosingContractId] = useState<number | null>(null);
  const [bannerNotice, setBannerNotice] = useState<{ type: 'error' | 'info'; text: string } | null>(null);
  const [savingDrive, setSavingDrive] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);

  const handleSaveToDrive = async () => {
    setSavingDrive(true);
    setBannerNotice(null);
    try {
      const res = await saveChatToGoogleDrive(warRoomLogs);
      setBannerNotice({
        type: 'info',
        text: `Successfully saved full system build chat history to Google Drive as "${res.name}".`,
      });
    } catch (err) {
      setBannerNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to save chat to Google Drive.',
      });
    } finally {
      setSavingDrive(false);
    }
  };

  const loadFullState = useCallback(async () => {
    try {
      const resp = await fetch('/api/state');
      if (!resp.ok) return;
      const data = await resp.json();
      setSession(data.session ?? DEFAULT_SESSION);
      setSymbols(data.symbols ?? []);
      setDigits(data.digits ?? null);
      setOptions(data.options ?? null);
      setTicks(data.recentTicks ?? []);
      setAgents(data.agents ?? []);
      setRules(data.rules ?? []);
      setAutopsies(data.autopsies ?? []);
      setWarRoomLogs((prev) => mergeDebateLogs(prev, data.warRoomLogs ?? []));
      setOpenContracts(data.openContracts ?? []);
      setLedgerTrades(data.ledgerTrades ?? []);
      setMacro(data.macro ?? null);
      setLlmProviders(data.llmProviders ?? []);
      setRiskConfig(data.riskConfig ?? DEFAULT_RISK_CONFIG);
      setLastConsensus(data.lastConsensus ?? null);
    } catch {
      // ignore initial fetch retry
    }
  }, []);

  useEffect(() => {
    loadFullState();
  }, [loadFullState]);

  useEffect(() => {
    if (warRoomLogs.length === 0) return;
    const timer = setTimeout(() => {
      autoSaveChatToGoogleDrive(warRoomLogs).catch(() => {});
    }, 4000);
    return () => clearTimeout(timer);
  }, [warRoomLogs]);

  useEffect(() => {
    let alive = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connectWs = () => {
      if (!alive) return;
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${proto}://${window.location.host}/ws`);
      wsRef.current = ws;

      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data) as { event: string; payload: any };
          if (msg.event === 'session') {
            setSession(msg.payload);
          } else if (msg.event === 'latency') {
            setSession((prev) => ({ ...prev, latencyMs: Number(msg.payload) }));
          } else if (msg.event === 'tick') {
            const { point } = msg.payload as { symbol: string; point: TickPoint };
            setTicks((prev) => [...prev.slice(-79), point]);
          } else if (msg.event === 'quant_snapshot') {
            setDigits(msg.payload.digits);
            setOptions(msg.payload.options);
            if (Array.isArray(msg.payload.recentTicks)) {
              setTicks(msg.payload.recentTicks);
            }
          } else if (msg.event === 'contract_update') {
            setOpenContracts(msg.payload.openContracts ?? []);
          } else if (msg.event === 'ledger') {
            setLedgerTrades(msg.payload ?? []);
          } else if (msg.event === 'war_room_cycle') {
            const cycle = msg.payload as ConsensusResult;
            setLastConsensus(cycle);
            setWarRoomLogs((prev) => mergeDebateLogs(prev, cycle.debate ?? []));
          } else if (msg.event === 'war_room_log') {
            setWarRoomLogs((prev) => mergeDebateLogs(prev, msg.payload as DebateMessage));
          } else if (msg.event === 'config_updated') {
            setRiskConfig(msg.payload as RiskConfig);
          } else if (msg.event === 'autopsy_completed') {
            const { report, agents: updatedAgents, rules: updatedRules } = msg.payload as {
              report: AutopsyReport;
              agents: AgentProfile[];
              rules: EvolutionRule[];
            };
            setAutopsies((prev) => {
              const filtered = prev.filter((item) => item.contractId !== report.contractId);
              return [report, ...filtered.slice(0, 14)];
            });
            setAgents(updatedAgents);
            setRules(updatedRules);
            setWarRoomLogs((prev) => mergeDebateLogs(prev, report.transcript ?? []));
          }
        } catch {
          // ignore malformed WS frame
        }
      };

      ws.onclose = () => {
        if (alive) {
          reconnectTimer = setTimeout(connectWs, 2500);
        }
      };
    };

    connectWs();
    return () => {
      alive = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, []);

  const handleSwitchSymbol = async (symbol: string) => {
    setBannerNotice(null);
    const resp = await fetch('/api/deriv/symbol', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      setBannerNotice({ type: 'error', text: data.error || 'Failed to switch symbol' });
      return;
    }
    setSession(data.session);
    setDigits(data.digits);
    setOptions(data.options);
    setTicks(data.recentTicks ?? []);
  };

  const handleSwitchAccount = async (loginid: string, hasToken: boolean) => {
    setBannerNotice(null);
    if (!hasToken) {
      setAttachTargetLoginId(loginid);
      setAuthModalOpen(true);
      return;
    }
    const resp = await fetch('/api/deriv/switch-account', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginid }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      setBannerNotice({ type: 'error', text: data.error || 'Failed to switch account' });
      return;
    }
    setSession(data.session);
    setOpenContracts(data.openContracts ?? []);
    setLedgerTrades(data.ledgerTrades ?? []);
    setBannerNotice({
      type: 'info',
      text: `Switched active Deriv execution account to ${loginid}. All new orders and balances sync directly with ${loginid}.`,
    });
  };

  const handleLogout = async () => {
    const resp = await fetch('/api/deriv/logout', { method: 'POST' });
    const data = await resp.json();
    setSession(data.session);
    setOpenContracts([]);
    setLedgerTrades([]);
  };

  const handleRunWarRoom = async (executeIfApproved: boolean) => {
    setRunningCycle(true);
    setBannerNotice(null);
    try {
      const resp = await fetch('/api/war-room/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(riskConfig.marketScanMode === 'SINGLE_MARKET'
            ? { symbol: session.subscribedSymbol }
            : {}),
          executeIfApproved,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setBannerNotice({ type: 'error', text: data.error || 'War Room cycle failed' });
        return;
      }
      const cycle = data.result as ConsensusResult;
      setLastConsensus(cycle);
      setAgents(data.agents ?? agents);
      setRules(data.rules ?? rules);
      if (data.session) setSession(data.session);
      if (data.openContracts) setOpenContracts(data.openContracts);
      if (data.ledgerTrades) setLedgerTrades(data.ledgerTrades);

      if (cycle.executedContractId) {
        setBannerNotice({
          type: 'info',
          text: `Consensus trade executed on ${data.session?.activeLoginId ?? session.activeLoginId} (Contract #${cycle.executedContractId} · ${cycle.selectedContract?.label ?? cycle.symbol}).`,
        });
      } else if (cycle.executionError) {
        setBannerNotice({
          type: 'error',
          text: cycle.executionError,
        });
      }
      await loadFullState();
    } catch (err) {
      setBannerNotice({ type: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunningCycle(false);
    }
  };

  const handleManualExecute = async (contract: ContractEV) => {
    setBannerNotice(null);
    try {
      const resp = await fetch('/api/deriv/buy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contract,
          stake: riskConfig.baseStakeUsd,
          symbol: session.subscribedSymbol,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setBannerNotice({ type: 'error', text: data.error || 'Trade execution failed' });
        return;
      }
      if (data.session) setSession(data.session);
      if (data.openContracts) setOpenContracts(data.openContracts);
      if (data.ledgerTrades) setLedgerTrades(data.ledgerTrades);
      setBannerNotice({
        type: 'info',
        text: `Executed ${contract.label} on ${data.result?.loginid ?? session.activeLoginId} (Contract #${data.result?.contractId} · Bal $${Number(data.result?.balanceAfter ?? 0).toFixed(2)}).`,
      });
      await loadFullState();
    } catch (err) {
      setBannerNotice({ type: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSellEarly = async (contractId: number) => {
    setBannerNotice(null);
    setClosingContractId(contractId);
    try {
      const resp = await fetch('/api/deriv/sell', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contractId }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setBannerNotice({ type: 'error', text: data.error || 'Close position failed' });
        return;
      }
      if (data.session) setSession(data.session);
      setOpenContracts(data.openContracts ?? []);
      setLedgerTrades(data.ledgerTrades ?? []);
      setBannerNotice({
        type: 'info',
        text: `Closed position #${contractId} on ${data.session?.activeLoginId ?? session.activeLoginId}.`,
      });
      await loadFullState();
    } catch (err) {
      setBannerNotice({ type: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setClosingContractId(null);
    }
  };

  const handleKillAll = async () => {
    setBannerNotice(null);
    setKillingAll(true);
    try {
      const resp = await fetch('/api/deriv/kill-all', { method: 'POST' });
      const data = await resp.json();
      if (!resp.ok) {
        setBannerNotice({ type: 'error', text: data.error || 'Kill All failed' });
        return;
      }
      if (data.session) setSession(data.session);
      if (data.riskConfig) setRiskConfig(data.riskConfig);
      setOpenContracts(data.openContracts ?? []);
      setLedgerTrades(data.ledgerTrades ?? []);
      const closedCount = data.summary?.closedIds?.length ?? 0;
      const failedList = (data.summary?.failed ?? []) as Array<{ contractId: number; reason: string }>;
      setBannerNotice({
        type: failedList.length > 0 && closedCount === 0 ? 'error' : 'info',
        text:
          failedList.length > 0
            ? `Kill All: closed ${closedCount} position(s); ${failedList.length} contract(s) cannot exit early (${failedList[0].reason}). Auto-Pilot paused.`
            : `Kill All complete: closed ${closedCount} open position(s) on ${data.session?.activeLoginId ?? session.activeLoginId}. Auto-Pilot paused.`,
      });
      await loadFullState();
    } catch (err) {
      setBannerNotice({ type: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setKillingAll(false);
    }
  };

  const handleRefreshLedger = async () => {
    const resp = await fetch('/api/deriv/refresh-ledger', { method: 'POST' });
    if (!resp.ok) return;
    const data = await resp.json();
    setLedgerTrades(data.ledgerTrades ?? []);
    setOpenContracts(data.openContracts ?? []);
    setSession(data.session ?? session);
  };

  const handleUpdateRisk = async (partial: Partial<RiskConfig>) => {
    const next = { ...riskConfig, ...partial };
    setRiskConfig(next);
    const resp = await fetch('/api/war-room/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(partial),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data.riskConfig) setRiskConfig(data.riskConfig);
    }
  };

  const handleSaveFullConfig = async (nextConfig: RiskConfig) => {
    const resp = await fetch('/api/war-room/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(nextConfig),
    });
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data.error || 'Failed to save configuration');
    }
    if (data.riskConfig) setRiskConfig(data.riskConfig);
    await loadFullState();
  };

  const handleResetConfig = async () => {
    const resp = await fetch('/api/war-room/config/reset', { method: 'POST' });
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data.error || 'Failed to reset configuration');
    }
    if (data.riskConfig) setRiskConfig(data.riskConfig);
    await loadFullState();
  };

  const activeAccount = session.accounts.find((a) => a.loginid === session.activeLoginId);

  return (
    <div className="min-h-screen bg-[#0A0E17] text-slate-100">
      {/* Top Bar Contract: 3 zones separated by gap-8 on desktop, clean unwrapped mobile nav */}
      <header className="sticky top-0 z-30 border-b border-slate-800/90 bg-[#0A0E17]/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 sm:px-6 md:h-14 md:flex-nowrap md:gap-8 md:py-0">
          {/* Zone 1: Single-line brand wordmark */}
          <button
            type="button"
            onClick={() => setActiveTab('TERMINAL')}
            className="text-left text-base font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0"
          >
            Deriv Quant Syndicate
          </button>

          {/* Zone 3 (ordered right on desktop, top-right on mobile) */}
          <div className="flex items-center gap-2 shrink-0 md:order-3">
            <button
              type="button"
              disabled={savingDrive}
              onClick={handleSaveToDrive}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded border border-slate-700 bg-[#0F1523] px-3.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <CloudUpload className="h-3.5 w-3.5 text-amber-400" />
              {savingDrive ? 'Saving...' : 'Save Build Chat to Drive'}
            </button>
            {session.authorized ? (
              <button
                type="button"
                onClick={handleLogout}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded border border-slate-700 px-3.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap shrink-0"
              >
                <LogOut className="h-3.5 w-3.5" />
                Disconnect
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setAttachTargetLoginId(null);
                  setAuthModalOpen(true);
                }}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded bg-amber-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 whitespace-nowrap shrink-0"
              >
                <Wallet className="h-3.5 w-3.5" />
                Connect Deriv
              </button>
            )}
          </div>

          {/* Zone 2: Concise single-line navigation links */}
          <nav className="order-3 flex w-full items-center gap-5 overflow-x-auto border-t border-slate-800/70 pt-1.5 text-sm font-medium md:order-2 md:w-auto md:border-t-0 md:pt-0">
            {(
              [
                ['TERMINAL', 'Terminal'],
                ['AGENTS', '40 Agents'],
                ['AUTOPSY', 'Autopsy & Rules'],
                ['CONFIG', 'Config'],
                ['PYTHON', 'Python Code'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setActiveTab(key)}
                className={`py-1 transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === key
                    ? 'border-b-2 border-amber-400 text-amber-400'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                {label}
              </button>
            ))}
          </nav>
        </div>
      </header>

      {/* Workspace Account Switcher & Market Telemetry Toolbar */}
      <div className="border-b border-slate-800/80 bg-[#0F1523]">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-4 px-4 py-2.5 sm:px-6">
          {/* Real & Demo Account Wallets */}
          <div className="flex flex-wrap items-center gap-2">
            {session.authorized && session.accounts.length > 0 ? (
              session.accounts.map((acc) => {
                const isActive = acc.loginid === session.activeLoginId;
                const isReal = acc.accountType === 'REAL';
                return (
                  <button
                    key={acc.loginid}
                    type="button"
                    onClick={() => handleSwitchAccount(acc.loginid, acc.hasToken)}
                    className={`flex items-center gap-2.5 rounded border px-3 py-1.5 text-xs transition-colors whitespace-nowrap ${
                      isActive
                        ? isReal
                          ? 'border-rose-500/70 bg-rose-950/35 text-slate-100'
                          : 'border-emerald-500/70 bg-emerald-950/35 text-slate-100'
                        : 'border-slate-800 bg-[#0A0E17] text-slate-400 hover:border-slate-700 hover:text-slate-200'
                    }`}
                  >
                    <span
                      className={`font-semibold ${
                        isReal ? 'text-rose-400' : 'text-emerald-400'
                      }`}
                    >
                      {acc.accountType}
                    </span>
                    <span className="font-mono text-slate-300">{acc.loginid}</span>
                    <span className="font-mono font-bold tabular-nums text-slate-100">
                      {acc.balance.toLocaleString(undefined, {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}{' '}
                      {acc.currency}
                    </span>
                    {!acc.hasToken && (
                      <span className="text-[10px] text-amber-400">+ Attach Token</span>
                    )}
                  </button>
                );
              })
            ) : (
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <span>Public Market Stream Active</span>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={() => {
                    setAttachTargetLoginId(null);
                    setAuthModalOpen(true);
                  }}
                  className="font-medium text-amber-400 hover:underline"
                >
                  Sign in with Deriv API Token or OAuth to view Real & Demo balances
                </button>
              </div>
            )}
          </div>

          {/* Market Symbol Selector & Genuine WS Status */}
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <label htmlFor="symbol-select" className="text-xs text-slate-400">
                Market
              </label>
              <select
                id="symbol-select"
                value={session.subscribedSymbol}
                onChange={(e) => handleSwitchSymbol(e.target.value)}
                className="rounded border border-slate-700 bg-[#0A0E17] px-2.5 py-1 font-mono text-xs text-slate-100 focus:border-amber-500 focus:outline-none"
              >
                {QUICK_SYMBOLS.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
                {symbols
                  .filter((s) => !QUICK_SYMBOLS.includes(s.symbol))
                  .map((s) => (
                    <option key={s.symbol} value={s.symbol}>
                      {s.symbol} · {s.displayName}
                    </option>
                  ))}
              </select>
            </div>

            <div className="flex items-center gap-2 text-xs font-mono tabular-nums text-slate-400">
              <span
                className={`h-2 w-2 rounded-full ${
                  session.connected ? 'bg-emerald-500' : 'bg-rose-500'
                }`}
              />
              <span>
                {session.connected
                  ? `Deriv WS ${session.latencyMs > 0 ? `${session.latencyMs}ms` : 'Live'}`
                  : 'Reconnecting'}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Real-Money Safety & Action Notice Banner */}
      {(bannerNotice || (session.authorized && activeAccount?.accountType === 'REAL')) && (
        <div className="mx-auto max-w-[1600px] px-4 pt-3 sm:px-6">
          {bannerNotice && (
            <div
              className={`mb-2 rounded border px-4 py-2 text-xs ${
                bannerNotice.type === 'error'
                  ? 'border-rose-500/40 bg-rose-950/40 text-rose-200'
                  : 'border-emerald-500/40 bg-emerald-950/40 text-emerald-200'
              }`}
            >
              {bannerNotice.text}
            </div>
          )}
          {session.authorized && activeAccount?.accountType === 'REAL' && (
            <div className="rounded border border-rose-500/40 bg-rose-950/30 px-4 py-2 text-xs text-rose-200">
              Live Real-Money Mode Active on {activeAccount.loginid} ({activeAccount.currency}{' '}
              {activeAccount.balance.toFixed(2)}). Every approved order executes with real funds on Deriv.com.
            </div>
          )}
        </div>
      )}

      {/* Main Content Area */}
      <main className="mx-auto max-w-[1600px] p-4 sm:p-6">
        {activeTab === 'TERMINAL' && (
          <>
            <OpenPositionsPriorityPanel
              session={session}
              openContracts={openContracts}
              killingAll={killingAll}
              closingContractId={closingContractId}
              onClosePosition={handleSellEarly}
              onKillAll={handleKillAll}
              onSyncPositions={handleRefreshLedger}
            />
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
              <div className="space-y-4 xl:col-span-7">
                <QuantTelemetryPanel
                  symbol={session.subscribedSymbol}
                  ticks={ticks}
                  digits={digits}
                  options={options}
                  authorized={session.authorized}
                  stakeUsd={riskConfig.baseStakeUsd}
                  onExecuteContract={handleManualExecute}
                />
                <ExecutionLedgerPanel
                  session={session}
                  openContracts={openContracts}
                  ledgerTrades={ledgerTrades}
                  onSellEarly={handleSellEarly}
                  onRefreshLedger={handleRefreshLedger}
                />
              </div>

              <div className="xl:col-span-5">
                <WarRoomPanel
                  logs={warRoomLogs}
                  lastConsensus={lastConsensus}
                  riskConfig={riskConfig}
                  llmProviders={llmProviders}
                  macro={macro}
                  runningCycle={runningCycle}
                  authorized={session.authorized}
                  onRunCycle={handleRunWarRoom}
                  onUpdateRisk={handleUpdateRisk}
                />
              </div>
            </div>
          </>
        )}

        {activeTab === 'AGENTS' && (
          <AgentsMatrixView agents={agents} latestVotes={lastConsensus?.votes ?? []} />
        )}

        {activeTab === 'AUTOPSY' && (
          <AutopsyEvolutionView autopsies={autopsies} rules={rules} />
        )}

        {activeTab === 'CONFIG' && (
          <ConfigPanel
            riskConfig={riskConfig}
            symbols={symbols}
            onSaveConfig={handleSaveFullConfig}
            onResetConfig={handleResetConfig}
          />
        )}

        {activeTab === 'PYTHON' && <PythonExportView />}
      </main>

      <DerivAuthModal
        isOpen={authModalOpen}
        onClose={() => {
          setAuthModalOpen(false);
          setAttachTargetLoginId(null);
        }}
        session={session}
        targetAccountToAttach={attachTargetLoginId}
        onSuccess={loadFullState}
      />
    </div>
  );
}
