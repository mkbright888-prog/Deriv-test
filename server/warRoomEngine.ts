import {
  addEvolutionRule,
  appendWarRoomLogs,
  getAllAgents,
  getEvolutionRules,
  getLearnedPerformanceStats,
  getRecentTrades,
  getStoredRiskConfig,
  getTradeStatsForSymbol,
  recordExecutedTrade,
  saveRiskConfig,
  settleTradeRecord,
  updateAgentCredibility,
} from './memoryDb.js';
import type { LearnedPerformanceStats } from './memoryDb.js';
import { DerivGateway } from './derivGateway.js';
import { getExternalMacroIntel } from './externalIntel.js';
import { routeJsonPrompt, setLLMRouterConfig } from './llmRouter.js';
import {
  buildAutonomousCandidates,
  calibrateContract,
  evidenceTicksFor,
  computeDigitsMetrics,
  computeOptionsMetrics,
} from './quantEngine.js';
import type { RegimeDiagnostics } from './quantEngine.js';
import { DEFAULT_RISK_CONFIG } from './types.js';
import type {
  AgentProfile,
  AgentVote,
  AutopsyReport,
  ConsensusResult,
  ContractEV,
  DebateMessage,
  DigitsMetrics,
  MacroIntel,
  OpenContract,
  OptionsMetrics,
  RiskConfig,
} from './types.js';

interface WarRoomDebateLLMOutput {
  huddleLines: Array<{ agentId: number; line: string }>;
  debateLines: Array<{ agentId: number; tone: 'BANTER' | 'MATH' | 'ROAST' | 'VETO'; line: string }>;
  consensusSummary: string;
}

interface AutopsyLLMOutput {
  steps: string[];
  postMortemBanter: Array<{ agentId: number; line: string }>;
  newRuleText: string;
  triggerCondition: string;
}

export class WarRoomEngine {
  private readonly deriv: DerivGateway;
  private cycleInProgress = false;
  private pendingTradeContext = new Map<
    number,
    {
      symbol: string;
      votes: AgentVote[];
      debate: DebateMessage[];
      digitsSnapshot: number[];
      ticksSnapshot: string[];
      selectedContract: ContractEV;
    }
  >();

  public riskConfig: RiskConfig = getStoredRiskConfig();

  public lastConsensus: ConsensusResult | null = null;
  private onBroadcast: (event: string, payload: unknown) => void;

  constructor(deriv: DerivGateway, onBroadcast: (event: string, payload: unknown) => void) {
    this.deriv = deriv;
    this.onBroadcast = onBroadcast;
    this.syncRouterConfig();

    this.deriv.on('contract_settled', (contract: OpenContract) => {
      if (this.riskConfig.enableAutoAutopsy) {
        this.handleContractSettled(contract).catch((err) => {
          console.error('Autopsy error:', err);
        });
      }
    });
  }

  private syncRouterConfig(): void {
    setLLMRouterConfig({
      llmEnabled: this.riskConfig.llmEnabled,
      enableGemini: this.riskConfig.enableGemini,
      enableGroq: this.riskConfig.enableGroq,
      enableNvidia: this.riskConfig.enableNvidia,
      llmTimeoutMs: this.riskConfig.llmTimeoutMs,
    });
  }

  public updateRiskConfig(partial: Partial<RiskConfig>): RiskConfig {
    this.riskConfig = saveRiskConfig({ ...this.riskConfig, ...partial });
    this.syncRouterConfig();
    return this.riskConfig;
  }

  public resetRiskConfig(): RiskConfig {
    this.riskConfig = saveRiskConfig({ ...DEFAULT_RISK_CONFIG });
    this.syncRouterConfig();
    return this.riskConfig;
  }

  public isRunning(): boolean {
    return this.cycleInProgress;
  }

  private evaluateAgentVote(
    agent: AgentProfile,
    symbol: string,
    digits: DigitsMetrics,
    options: OptionsMetrics,
    candidate: ContractEV,
    macro: MacroIntel,
    sessionState: ReturnType<DerivGateway['getSessionState']>,
    dailyPnlUsd: number,
    accountBalance: number,
    autonomousCtx?: { active: boolean; regime?: RegimeDiagnostics }
  ): AgentVote {
    const autonomousActive = Boolean(autonomousCtx?.active);
    const isDigits = candidate.category === 'DIGITS';
    const ev = candidate.expectedValuePct;
    const effectiveMinBuffer = autonomousActive ? 25 : this.riskConfig.minTickBufferSize;
    const effectiveChiSq = autonomousActive ? 5.5 : this.riskConfig.chiSquareThreshold;
    const effectiveEntropyCeiling = autonomousActive ? 3.321 : this.riskConfig.entropyCeiling;
    const effectiveRunsZ = autonomousActive ? 1.0 : this.riskConfig.runsZScoreMin;
    const effectiveMinPayout = autonomousActive ? 1.03 : this.riskConfig.minPayoutRatio;
    const symbolStatsForVote = getTradeStatsForSymbol(symbol);
    const adaptiveDevilBar = autonomousActive
      ? (symbolStatsForVote.losses > symbolStatsForVote.wins + 1 ? 0.4 : -0.2)
      : this.riskConfig.devilAdvocateMinEvPct;

    const isHighEntropy = digits.shannonEntropy >= effectiveEntropyCeiling;
    const isDiffersTrap =
      candidate.contractType === 'DIGITDIFF' &&
      (autonomousActive
        ? candidate.expectedValuePct <= 0.05 || candidate.impliedPayoutRatio < 1.03
        : candidate.impliedPayoutRatio < this.riskConfig.minPayoutRatio ||
          candidate.estimatedWinProb < this.riskConfig.digitDiffMinWinProb);
    const drawdownExceeded =
      accountBalance > 0 && dailyPnlUsd < -(accountBalance * (this.riskConfig.dailyDrawdownLimitPct / 100));
    const latencyHigh = sessionState.latencyMs > this.riskConfig.maxLatencyMs;
    const openOnSymbolCount = Array.from(this.deriv.openContracts.values()).filter(
      (c) => !c.isSold && c.symbol === symbol
    ).length;
    const openLimitReached = openOnSymbolCount >= Math.max(1, this.riskConfig.maxConcurrentPositionsPerSymbol);

    let approval = true;
    let confidence = 72 + Math.min(24, Math.max(-25, ev * 2.4));
    let reasoning = '';
    let banterLine = '';
    let isVeto = false;

    switch (agent.agentId) {
      case 1:
      case 2:
      case 3:
      case 4: {
        const isSynth = symbol.startsWith('R_') || symbol.startsWith('1HZ') || symbol.startsWith('JD') || symbol.startsWith('BOOM') || symbol.startsWith('CRASH');
        approval = digits.sampleSize >= effectiveMinBuffer;
        confidence = approval ? (agent.agentId === 2 && isSynth ? 90 : 83) : 35;
        reasoning = `${symbol} active (${digits.sampleSize}/${effectiveMinBuffer} ticks buffered, pip=${digits.pipDecimals}dp${autonomousActive ? ', Auto-Bypass' : ''}).`;
        banterLine =
          agent.agentId === 2 && isSynth
            ? `${symbol} tape is humming at ${digits.pipDecimals}dp—synthetic PRNG never takes a bank holiday.`
            : `${symbol} liquidity cleared; spread clean for execution.`;
        break;
      }
      case 5:
      case 6:
      case 7:
      case 8:
      case 9: {
        if (isDigits) {
          approval = digits.chiSquareStat > effectiveChiSq || digits.entropyDeviationPct > 0.2 || ev > 0.15;
          confidence = approval ? 78 + Math.min(18, digits.chiSquareStat * 0.7) : 54;
          reasoning = `Micro-structure: Chi-Sq=${digits.chiSquareStat} (bar=${effectiveChiSq}), Entropy=${digits.shannonEntropy}, Z=${options.zScore}.`;
          banterLine = `Tick velocity shows Chi-Sq=${digits.chiSquareStat}; ${digits.chiSquareSignificant ? 'distribution is visibly skewed!' : 'adaptive micro-clustering tracked.'}`;
        } else {
          const meanRevSetup = autonomousCtx?.regime?.regimeLabel === 'MEAN_REVERTING';
          const aligned = meanRevSetup
            ? (candidate.contractType.includes('PUT') ? options.zScore > 1.2 || options.rsi14 > 65 : options.zScore < -1.2 || options.rsi14 < 35)
            : (candidate.contractType.includes('CALL') || candidate.contractType === 'MULTUP')
              ? options.trendBias !== 'BEARISH'
              : (candidate.contractType.includes('PUT') || candidate.contractType === 'MULTDOWN')
                ? options.trendBias !== 'BULLISH'
                : true;
          approval = aligned && (meanRevSetup || Math.abs(options.zScore) < 2.8);
          confidence = approval ? 85 : 48;
          reasoning = `RSI=${options.rsi14}, MACD hist=${options.macdHistogram}, ${options.smcStructure}${autonomousCtx?.regime ? ` [${autonomousCtx.regime.regimeLabel}]` : ''}.`;
          banterLine = aligned
            ? `${options.smcStructure} aligns with RSI ${options.rsi14} (${meanRevSetup ? 'snapback fade' : options.trendBias})—clean setup.`
            : `Careful, ${options.trendBias} momentum disagrees with this directional call.`;
        }
        break;
      }
      case 14: {
        // Payout & Implied Vol Optimizer (VETO HOLDER)
        const minEv = autonomousActive ? -0.25 : -1.5;
        approval = candidate.expectedValuePct >= minEv && candidate.impliedPayoutRatio >= effectiveMinPayout;
        isVeto = !approval;
        confidence = approval ? 89 : 15;
        reasoning = `Payout ${candidate.impliedPayoutRatio.toFixed(3)}x vs ${autonomousActive ? 'Auto' : 'Config'} floor ${effectiveMinPayout.toFixed(2)}x yields EV ${ev.toFixed(2)}%.`;
        banterLine = approval
          ? `Payout ratio ${candidate.impliedPayoutRatio.toFixed(2)}x passes the live EV audit (${ev.toFixed(2)}%).`
          : `VETO: Deriv payout (${candidate.impliedPayoutRatio.toFixed(2)}x / EV ${ev.toFixed(2)}%) falls below required floor.`;
        break;
      }
      case 16: {
        // Risk & Position Sizing (VETO HOLDER)
        const cfgStake = Number(
          Math.min(this.riskConfig.maxStakeUsd, Math.max(0.01, this.riskConfig.baseStakeUsd)).toFixed(2)
        );
        approval = !drawdownExceeded && cfgStake > 0 && (accountBalance <= 0 || cfgStake <= accountBalance);
        isVeto = !approval;
        confidence = approval ? 92 : 5;
        reasoning = drawdownExceeded
          ? `Daily drawdown limit (${this.riskConfig.dailyDrawdownLimitPct}%) breached.`
          : accountBalance > 0 && cfgStake > accountBalance
            ? `Configured stake $${cfgStake.toFixed(2)} exceeds account balance $${accountBalance.toFixed(2)}.`
            : `Configured stake $${cfgStake.toFixed(2)} (Kelly ref $${options.recommendedStake.toFixed(2)}, ${options.kellyFractionPct}% bankroll).`;
        banterLine = drawdownExceeded
          ? `VETO: Daily drawdown cap hit. Close the terminal and touch grass.`
          : `Sizing locked at configured $${cfgStake.toFixed(2)} via Risk Config.`;
        break;
      }
      case 17: {
        // Correlation & Exposure Guard (VETO HOLDER)
        approval = !openLimitReached;
        isVeto = !approval;
        confidence = approval ? 90 : 10;
        reasoning = openLimitReached
          ? `Concurrent position cap (${openOnSymbolCount}/${this.riskConfig.maxConcurrentPositionsPerSymbol}) reached on ${symbol}.`
          : `Exposure clear (${openOnSymbolCount}/${this.riskConfig.maxConcurrentPositionsPerSymbol}) on ${symbol}.`;
        banterLine = openLimitReached
          ? `VETO: Concurrent exposure cap reached on ${symbol}—no martingale stacking!`
          : `Exposure clean on ${symbol}.`;
        break;
      }
      case 18: {
        // API Health & Latency Monitor (VETO HOLDER)
        approval = sessionState.connected && !latencyHigh;
        isVeto = !approval;
        confidence = approval ? 94 : 10;
        reasoning = `Deriv WS RTT=${sessionState.latencyMs}ms (max ${this.riskConfig.maxLatencyMs}ms), Connected=${sessionState.connected}.`;
        banterLine = approval
          ? `WebSocket ping ${sessionState.latencyMs}ms—fiber-grade clean.`
          : `VETO: Latency ${sessionState.latencyMs}ms exceeds ${this.riskConfig.maxLatencyMs}ms ceiling!`;
        break;
      }
      case 21:
      case 22:
      case 23:
      case 24:
      case 25: {
        if (isDigits) {
          approval = ev > (autonomousActive ? -0.2 : -0.5) && (!isHighEntropy || Math.abs(digits.runsZScore) > effectiveRunsZ || digits.chiSquareStat > effectiveChiSq);
          confidence = approval ? Math.min(95, 77 + Math.max(0, ev) * 3) : 48;
          reasoning = `${candidate.label}: P=${candidate.estimatedWinProb}%, EV=${ev}%, Entropy=${digits.shannonEntropy}.`;
          banterLine =
            agent.agentId === 21
              ? `Pip-exact digit ${digits.latestDigit} printed. ${digits.chiSquareSignificant ? 'Chi-Square anomaly is screaming!' : `Hot digits [${digits.hotDigits.join(',')}], Cold [${digits.coldDigits.join(',')}].`}`
              : agent.agentId === 24
                ? `Markov transition from ${digits.latestDigit} -> ${digits.topMarkovTransitions[0]?.toDigit ?? 0} clocks ${digits.topMarkovTransitions[0]?.probability ?? 10}%.`
                : `${candidate.edgeSummary}`;
        } else {
          approval = autonomousActive ? ev >= -0.25 : ev > 0.5;
          confidence = approval ? 74 : 58;
          reasoning = `Digits desk backs top-EV Options regime (${candidate.label}, EV=${ev}%).`;
          banterLine = `Digits floor is flat entropy (${digits.shannonEntropy}), letting the Options desk drive.`;
        }
        break;
      }
      case 26:
      case 27:
      case 28:
      case 29:
      case 30: {
        if (!isDigits) {
          approval = ev > 0;
          confidence = approval ? Math.min(94, 75 + ev * 2.2) : 45;
          reasoning = `Options surface: ${candidate.label}, VolRegime=${options.volatilityRegime}, ATR=${options.atr14}.`;
          banterLine = `${candidate.label} prices at ${candidate.estimatedWinProb}% calibrated win odds vs ${candidate.impliedPayoutRatio}x payout (${candidate.payoutSource === 'LIVE' ? 'live quote' : 'estimated'}).`;
        } else {
          approval = ev > 0.8;
          confidence = approval ? 74 : 52;
          reasoning = `Options desk backs high-EV Digits play (${ev}%).`;
          banterLine = `No clean barrier edge on Options—backing Squad 6's Digits edge.`;
        }
        break;
      }
      case 31:
      case 32:
      case 33:
      case 34:
      case 35: {
        const stats = getTradeStatsForSymbol(symbol);
        approval = ev > 0 || (stats.wins >= stats.losses && ev > -1.0);
        confidence = approval ? 82 : 50;
        reasoning =
          agent.agentId === 32
            ? stats.recentSummary
            : agent.agentId === 31
              ? `Fear/Greed ${macro.fearGreedValue} (${macro.fearGreedLabel}), Bias=${macro.macroBias}.`
              : `Regime=${options.volatilityRegime}, UTC=${new Date().toISOString().slice(11, 16)}.`;
        banterLine =
          agent.agentId === 32
            ? stats.recentSummary
            : agent.agentId === 34
              ? `EV Arbitrage selected ${candidate.label} (${ev >= 0 ? '+' : ''}${ev.toFixed(2)}% EV) over competing desks.`
              : reasoning;
        break;
      }
      case 36: {
        // Devil's Advocate (Chief Roaster)
        approval = ev >= adaptiveDevilBar && !isDiffersTrap;
        confidence = approval ? 80 : 38;
        reasoning = approval
          ? `Survived cross-examination: ${ev.toFixed(2)}% EV clears ${autonomousActive ? 'Auto-Adaptive' : 'Config'} ${adaptiveDevilBar}% bar.`
          : `Roast alert: EV (${ev.toFixed(2)}%) is below ${adaptiveDevilBar}% stress bar.`;
        banterLine = approval
          ? `Hate to admit it, nerds, but ${ev.toFixed(2)}% EV on ${candidate.label} survives my stress test.`
          : `Wait—we want to risk real money on ${candidate.label} with ${ev.toFixed(2)}% EV and entropy ${digits.shannonEntropy}? Put down the espresso!`;
        break;
      }
      case 37: {
        // Gambler's Fallacy & Asymmetric Risk Guard (VETO HOLDER)
        const naiveParityChase =
          (candidate.contractType === 'DIGITEVEN' || candidate.contractType === 'DIGITODD') &&
          digits.currentParityStreak.length >= 5 &&
          Math.abs(digits.runsZScore) < 1.2 &&
          ev < 2.0;
        approval = !isDiffersTrap && !naiveParityChase;
        isVeto = !approval;
        confidence = approval ? 91 : 12;
        reasoning = isDiffersTrap
          ? `Blocked negative-EV asymmetric DIGITDIFF trap (${candidate.estimatedWinProb}% @ ${candidate.impliedPayoutRatio}x).`
          : naiveParityChase
            ? `Blocked Gambler's Fallacy parity chase on ${digits.currentParityStreak.length}-streak without Runs Z-score edge.`
            : `No Gambler's Fallacy or asymmetric negative-EV trap detected.`;
        banterLine = approval
          ? `Asymmetric risk check clean—no martingale or Gambler's Fallacy illusions.`
          : `VETO: ${reasoning}`;
        break;
      }
      default: {
        const floor = autonomousActive ? -0.15 : 0.4;
        approval = ev >= floor;
        confidence = approval ? 81 : 49;
        reasoning = `${agent.specialty}: EV=${ev.toFixed(2)}%, Confidence=${confidence.toFixed(0)}%.`;
        banterLine = approval
          ? `Floor aligned on ${candidate.label} (${symbol}).`
          : `Holding fire until EV clears threshold.`;
      }
    }

    return {
      agentId: agent.agentId,
      agentName: agent.name,
      squadNumber: agent.squadNumber,
      approval,
      confidence: Number(Math.max(5, Math.min(99, confidence)).toFixed(1)),
      recommendedAsset: symbol,
      recommendedContract: candidate.contractType,
      barrier: candidate.barrier,
      reasoning,
      banterLine,
      credibilityWeight: agent.credibilityWeight,
      providerUsed: 'QUANT_FALLBACK',
      isVeto,
    };
  }

  private supportsDigitsContracts(symbol: string): boolean {
    return /^(R_\d+|1HZ\d+V|JD\d+|RDBEAR|RDBULL)$/.test(symbol);
  }

  private computeCandidatePriorityScore(
    symbol: string,
    candidate: ContractEV,
    learned: LearnedPerformanceStats
  ): number {
    const winProb = candidate.estimatedWinProb;
    let winProbBonus = 0;
    if (winProb >= 72) winProbBonus = 3.5;
    else if (winProb >= 56) winProbBonus = 2.5;
    else if (winProb >= 48) winProbBonus = 0.8;
    else winProbBonus = -18.0; // Heavy penalty for low-win-rate lottery payouts (e.g. DIGITMATCH, far OTM)

    const ctBoost = learned.byContractType[candidate.contractType]?.boostScore ?? 0;
    const mkBoost = learned.byMarketContract[`${symbol}::${candidate.contractType}`]?.boostScore ?? 0;
    return Number((candidate.expectedValuePct + winProbBonus + ctBoost + mkBoost).toFixed(3));
  }

  private buildCandidatesForSymbol(
    sym: string,
    balance: number,
    autonomousActive: boolean,
    learned: LearnedPerformanceStats
  ): {
    symbol: string;
    digits: DigitsMetrics;
    optMetrics: OptionsMetrics;
    regime?: RegimeDiagnostics;
    candidates: ContractEV[];
  } {
    const buffer = this.deriv.getBuffer(sym);
    const digits = computeDigitsMetrics(buffer);
    const optMetrics = computeOptionsMetrics(
      buffer,
      balance,
      this.riskConfig.baseStakeUsd,
      this.riskConfig.maxRiskPerTradePct
    );

    const isAvoidedByLearning = (c: ContractEV): boolean => {
      if (autonomousActive && (c.contractType === 'DIGITMATCH' || c.estimatedWinProb < 45)) {
        return true;
      }
      if (learned.byContractType[c.contractType]?.avoid) {
        return true;
      }
      if (learned.byMarketContract[`${sym}::${c.contractType}`]?.avoid) {
        return true;
      }
      return false;
    };

    if (autonomousActive) {
      const { diagnostics, candidates } = buildAutonomousCandidates(
        buffer,
        digits,
        optMetrics,
        this.riskConfig.allowDigitsContracts,
        this.riskConfig.allowOptionsContracts
      );
      const filtered = candidates.filter((c) => !isAvoidedByLearning(c));
      return {
        symbol: sym,
        digits,
        optMetrics,
        regime: diagnostics,
        candidates: (filtered.length > 0 ? filtered : candidates).sort(
          (a, b) =>
            this.computeCandidatePriorityScore(sym, b, learned) -
            this.computeCandidatePriorityScore(sym, a, learned)
        ),
      };
    }

    const canDigits = this.supportsDigitsContracts(sym);
    const configuredDigits = canDigits
      ? digits.bestDigitsEV.map((c) => ({
          ...c,
          duration: this.riskConfig.digitsDurationTicks,
          durationUnit: 't' as const,
        }))
      : [];
    const configuredOptions = optMetrics.bestOptionsEV.map((c) => ({
      ...c,
      duration: c.category === 'MULTIPLIERS' ? c.duration : this.riskConfig.optionsDurationValue,
      durationUnit:
        c.category === 'MULTIPLIERS' ? c.durationUnit : this.riskConfig.optionsDurationUnit,
    }));

    let candidates: ContractEV[] = [];
    if (this.riskConfig.preferredMode === 'DIGITS_ONLY' && this.riskConfig.allowDigitsContracts) {
      candidates = configuredDigits;
    } else if (
      this.riskConfig.preferredMode === 'OPTIONS_ONLY' &&
      this.riskConfig.allowOptionsContracts
    ) {
      candidates = configuredOptions;
    } else {
      candidates = [
        ...(this.riskConfig.allowDigitsContracts ? configuredDigits : []),
        ...(this.riskConfig.allowOptionsContracts ? configuredOptions : []),
      ];
    }

    if (!this.riskConfig.allowMultipliersContracts) {
      candidates = candidates.filter((c) => c.category !== 'MULTIPLIERS');
    }

    candidates = candidates.filter(
      (c) =>
        !(
          c.contractType === 'DIGITDIFF' &&
          (c.impliedPayoutRatio < this.riskConfig.minPayoutRatio ||
            c.estimatedWinProb < this.riskConfig.digitDiffMinWinProb)
        )
    );

    const nonAvoided = candidates.filter((c) => !isAvoidedByLearning(c));
    const pool = nonAvoided.length > 0 ? nonAvoided : candidates;
    pool.sort(
      (a, b) =>
        this.computeCandidatePriorityScore(sym, b, learned) -
        this.computeCandidatePriorityScore(sym, a, learned)
    );

    return { symbol: sym, digits, optMetrics, candidates: pool };
  }

  public async runWarRoomCycle(options?: {
    symbol?: string;
    executeIfApproved?: boolean;
    /** 'AUTO' when fired by the Auto-Pilot loop; manual War Room button presses are 'MANUAL'. */
    source?: 'AUTO' | 'MANUAL';
  }): Promise<ConsensusResult> {
    if (this.cycleInProgress) {
      throw new Error('A 40-Agent War Room cycle is already executing.');
    }
    this.cycleInProgress = true;
    const cycleId = `cycle_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    try {
      const session = this.deriv.getSessionState();
      const activeAccount = session.accounts.find((a) => a.loginid === session.activeLoginId);
      const balance = activeAccount?.balance ?? 1000;
      const autonomousActive =
        this.riskConfig.autoTradeEnabled && this.riskConfig.autopilotSmartBypass;

      const scanAll = !options?.symbol && this.riskConfig.marketScanMode === 'ALL_MARKETS';
      const scanMinTicks = autonomousActive ? 25 : Math.max(25, this.riskConfig.minTickBufferSize);
      let targetSymbols: string[] = [];

      if (scanAll) {
        targetSymbols = await this.deriv.scanAllOpenMarkets(
          scanMinTicks,
          this.riskConfig.maxMarketsPerScan
        );
      } else {
        const singleSym = options?.symbol || session.subscribedSymbol || this.riskConfig.defaultSymbol || 'R_100';
        const singleBuf = this.deriv.getBuffer(singleSym);
        if (singleBuf.size() < scanMinTicks) {
          await this.deriv.subscribeSymbol(singleSym);
        }
        targetSymbols = [singleSym];
      }

      if (targetSymbols.length === 0) {
        targetSymbols = [session.subscribedSymbol || 'R_100'];
      }

      const learnedStats = getLearnedPerformanceStats();

      // Build cross-market candidate pool filtered & weighted by historical wins/losses
      const perSymbolData = targetSymbols
        .map((sym) => this.buildCandidatesForSymbol(sym, balance, autonomousActive, learnedStats))
        .filter((d) => d.candidates.length > 0);

      // Prefer symbols that haven't hit maxConcurrentPositionsPerSymbol so portfolio trades across all markets concurrently
      const openCounts = new Map<string, number>();
      for (const c of this.deriv.openContracts.values()) {
        if (!c.isSold) {
          openCounts.set(c.symbol, (openCounts.get(c.symbol) ?? 0) + 1);
        }
      }
      const cap = Math.max(1, this.riskConfig.maxConcurrentPositionsPerSymbol);
      const underCap = perSymbolData.filter((d) => (openCounts.get(d.symbol) ?? 0) < cap);
      const eligiblePool = underCap.length > 0 ? underCap : perSymbolData;

      const rankedEntries = eligiblePool
        .flatMap((d) =>
          d.candidates.map((c) => ({
            symbol: d.symbol,
            digits: d.digits,
            optMetrics: d.optMetrics,
            regime: d.regime,
            candidate: { ...c },
          }))
        )
        .sort(
          (a, b) =>
            this.computeCandidatePriorityScore(b.symbol, b.candidate, learnedStats) -
            this.computeCandidatePriorityScore(a.symbol, a.candidate, learnedStats)
        );

      // Strictly honor the user's configured baseStakeUsd (primary capital rule; never bypassed)
      const stake = Number(
        (this.riskConfig.maxStakeUsd > 0
          ? Math.min(this.riskConfig.maxStakeUsd, Math.max(0.01, this.riskConfig.baseStakeUsd))
          : Math.max(0.01, this.riskConfig.baseStakeUsd)
        ).toFixed(2)
      );

      // Verify live Deriv proposal payout across diverse open markets (max 1 per symbol first)
      let chosen = rankedEntries[0];
      let proposalId: string | undefined;
      let proposalPayout: number | undefined;
      let proposalAskPrice: number | undefined;

      if (session.connected && rankedEntries.length > 0) {
        const triedSetups = new Set<string>();
        const triedMarketsPass1 = new Set<string>();
        const topToCheck: typeof rankedEntries = [];
        const probeLimit = autonomousActive ? 8 : 5;

        // Pass 1: top setup from each distinct open market
        for (const entry of rankedEntries) {
          if (entry.candidate.category === 'MULTIPLIERS') continue;
          if (triedMarketsPass1.has(entry.symbol)) continue;
          triedMarketsPass1.add(entry.symbol);
          const key = `${entry.symbol}_${entry.candidate.contractType}_${entry.candidate.barrier ?? ''}_${entry.candidate.duration}${entry.candidate.durationUnit}`;
          triedSetups.add(key);
          topToCheck.push(entry);
          if (topToCheck.length >= probeLimit) break;
        }
        // Pass 2: fill remaining probe slots with alternate durations/contracts
        if (topToCheck.length < probeLimit) {
          for (const entry of rankedEntries) {
            if (entry.candidate.category === 'MULTIPLIERS') continue;
            const key = `${entry.symbol}_${entry.candidate.contractType}_${entry.candidate.barrier ?? ''}_${entry.candidate.duration}${entry.candidate.durationUnit}`;
            if (!triedSetups.has(key)) {
              triedSetups.add(key);
              topToCheck.push(entry);
              if (topToCheck.length >= probeLimit) break;
            }
          }
        }

        const verifiedResults: Array<{
          entry: (typeof rankedEntries)[number];
          propId: string;
          payout: number;
          askPrice: number;
          priorityScore: number;
        }> = [];

        const probeBatch = topToCheck.slice(0, autonomousActive ? 4 : 3);
        const probePromises = probeBatch.map(async (entry) => {
          try {
            const prop = await this.deriv.getProposal({
              symbol: entry.symbol,
              contractType: entry.candidate.contractType,
              amount: stake,
              duration: entry.candidate.duration,
              durationUnit: entry.candidate.durationUnit,
              barrier: entry.candidate.barrier,
            });
            if (prop.askPrice > 0 && prop.payout > 0) {
              const actualRatio = prop.payout / prop.askPrice;
              const evidence = evidenceTicksFor(entry.candidate, Math.min(200, entry.digits.sampleSize));
              entry.candidate = calibrateContract(entry.candidate, evidence, actualRatio);
            }
            const priorityScore = this.computeCandidatePriorityScore(
              entry.symbol,
              entry.candidate,
              learnedStats
            );
            return {
              entry,
              propId: prop.id,
              payout: prop.payout,
              askPrice: prop.askPrice,
              priorityScore,
            };
          } catch {
            return null;
          }
        });

        const settled = await Promise.allSettled(probePromises);
        for (const s of settled) {
          if (s.status === 'fulfilled' && s.value) {
            verifiedResults.push(s.value);
          }
        }

        if (verifiedResults.length > 0) {
          const highProbVerified = verifiedResults.filter(
            (v) => v.entry.candidate.estimatedWinProb >= 45
          );
          const pool = highProbVerified.length > 0 ? highProbVerified : verifiedResults;
          pool.sort((a, b) => b.priorityScore - a.priorityScore);
          chosen = pool[0].entry;
          proposalId = pool[0].propId;
          proposalPayout = pool[0].payout;
          proposalAskPrice = pool[0].askPrice;
        }
      }

      const fallbackSym = session.subscribedSymbol || 'R_100';
      const symbol = chosen?.symbol ?? fallbackSym;
      const buffer = this.deriv.getBuffer(symbol);
      const digits = chosen?.digits ?? computeDigitsMetrics(buffer);
      const optMetrics =
        chosen?.optMetrics ??
        computeOptionsMetrics(
          buffer,
          balance,
          this.riskConfig.baseStakeUsd,
          this.riskConfig.maxRiskPerTradePct
        );
      const bestCandidate: ContractEV = chosen?.candidate ?? {
        contractType: 'DIGITOVER',
        category: 'DIGITS',
        label: 'Digits Over 1',
        barrier: '1',
        duration: this.riskConfig.digitsDurationTicks,
        durationUnit: 't',
        estimatedWinProb: 80,
        impliedPayoutRatio: 1.23,
        expectedValuePct: -1.6,
        edgeSummary: 'Baseline observation',
      };

      const autonomousOverrides: string[] = [];
      if (autonomousActive) {
        autonomousOverrides.push(
          `Regime=${chosen?.regime?.regimeLabel ?? optMetrics.volatilityRegime}`,
          `Duration=${bestCandidate.duration}${bestCandidate.durationUnit} (bypassed static ${this.riskConfig.digitsDurationTicks}t/${this.riskConfig.optionsDurationValue}${this.riskConfig.optionsDurationUnit})`,
          `Contract=${bestCandidate.contractType} (bypassed static ${this.riskConfig.preferredMode})`,
          `Hurdles=Adaptive EV/Bayesian (bypassed static Payout/ChiSq/Entropy/RunsZ/Differs floors)`
        );
      }

      const macro = this.riskConfig.enableMacroIntel
        ? await getExternalMacroIntel()
        : {
            fetchedAt: Date.now(),
            fearGreedValue: 50,
            fearGreedLabel: 'Disabled by Config',
            macroBias: 'NEUTRAL' as const,
            headlines: [],
          };
      const allAgents = getAllAgents();
      const rules = getEvolutionRules(symbol, 10);
      const tradeStats = getTradeStatsForSymbol(symbol);

      // Summarize top scanned markets for Squad 1 context
      const topMarketLeaders: string[] = [];
      const seenSym = new Set<string>();
      for (const r of rankedEntries) {
        if (seenSym.has(r.symbol)) continue;
        seenSym.add(r.symbol);
        topMarketLeaders.push(
          `${r.symbol} (${r.candidate.label} ${r.candidate.expectedValuePct >= 0 ? '+' : ''}${r.candidate.expectedValuePct.toFixed(1)}% EV)`
        );
        if (topMarketLeaders.length >= 4) break;
      }

      // Compute daily PnL for drawdown guard
      const recentTrades = getRecentTrades(50);
      const startOfUtcDay = new Date();
      startOfUtcDay.setUTCHours(0, 0, 0, 0);
      const dailyPnlUsd = recentTrades
        .filter((t) => Number(t.created_at) >= startOfUtcDay.getTime())
        .reduce((acc, t) => acc + Number(t.pnl ?? 0), 0);

      // Evaluate all 40 agents quantitatively
      const votes: AgentVote[] = allAgents.map((agent) =>
        this.evaluateAgentVote(
          agent,
          symbol,
          digits,
          optMetrics,
          bestCandidate,
          macro,
          session,
          dailyPnlUsd,
          balance,
          { active: autonomousActive, regime: chosen?.regime }
        )
      );

      // Invoke Multi-LLM Router (shared mutual responsibility across Gemini, Groq, Nvidia)
      // to craft authentic, humorous, math-grounded War Room debate lines
      const topRulesText = rules
        .slice(0, 3)
        .map((r) => `- [${r.contractType}] ${r.ruleText}`)
        .join('\n');

      const prompt = `
You are simulating the live trading pit of a 40-agent quantitative syndicate on Deriv.com.
Current UTC: ${new Date().toISOString()}
Account: ${session.authorized ? `${session.activeAccountType} (${session.activeLoginId}) Balance $${balance.toFixed(2)}` : 'Observer Mode (Not logged in)'}
Multi-Market Scan (${targetSymbols.length} open market(s)): ${topMarketLeaders.join(' | ') || symbol}
Selected Target Asset: ${symbol} | Latest Spot: ${digits.latestQuote ?? optMetrics.spot} (Exact Last Digit: ${digits.latestDigit})
Digits Stats (1000 ticks): Chi-Sq=${digits.chiSquareStat}, Entropy=${digits.shannonEntropy}/${digits.maxEntropy}, Even=${digits.evenPct}%, RunsZ=${digits.runsZScore}, Hot=${digits.hotDigits.join(',')}, Cold=${digits.coldDigits.join(',')}
Options Stats: RSI=${optMetrics.rsi14}, MACD Hist=${optMetrics.macdHistogram}, Z=${optMetrics.zScore}, Regime=${optMetrics.volatilityRegime}, Structure=${optMetrics.smcStructure}
Macro: Fear&Greed=${macro.fearGreedValue} (${macro.fearGreedLabel}), Bias=${macro.macroBias}
Historical Memory (Agent 32): ${tradeStats.recentSummary}
Active Evolution Rules (Agent 39):
${topRulesText || 'None yet'}
Competing Top Setup (Agent 34): ${symbol} ${bestCandidate.label} (${bestCandidate.contractType}${bestCandidate.barrier ? ` barrier ${bestCandidate.barrier}` : ''}) | Est Win Prob=${bestCandidate.estimatedWinProb}% | Payout=${bestCandidate.impliedPayoutRatio}x | EV=${bestCandidate.expectedValuePct}% | Stake=$${stake}

Generate sharp, realistic, concise prop-desk dialogue with dry quant humor (e.g. roasting weak setups, teasing bad calls, referencing real metrics above).
Return JSON with:
{
  "huddleLines": [{"agentId": 2, "line": "..."}, {"agentId": 21, "line": "..."}, {"agentId": 26, "line": "..."}],
  "debateLines": [
    {"agentId": 32, "tone": "MATH", "line": "..."},
    {"agentId": 24, "tone": "MATH", "line": "..."},
    {"agentId": 36, "tone": "ROAST", "line": "..."},
    {"agentId": 37, "tone": "VETO", "line": "..."},
    {"agentId": 16, "tone": "MATH", "line": "..."},
    {"agentId": 40, "tone": "BANTER", "line": "..."}
  ],
  "consensusSummary": "1-sentence final floor verdict"
}`;

      const fallbackDebate = (): WarRoomDebateLLMOutput => ({
        huddleLines: [
          { agentId: 2, line: votes[1].banterLine },
          { agentId: 21, line: votes[20].banterLine },
          { agentId: 26, line: votes[25].banterLine },
        ],
        debateLines: [
          { agentId: 32, tone: 'MATH', line: votes[31].banterLine },
          { agentId: 24, tone: 'MATH', line: votes[23].banterLine },
          { agentId: 36, tone: 'ROAST', line: votes[35].banterLine },
          { agentId: 37, tone: votes[36].isVeto ? 'VETO' : 'MATH', line: votes[36].banterLine },
          { agentId: 16, tone: votes[15].isVeto ? 'VETO' : 'MATH', line: votes[15].banterLine },
          {
            agentId: 40,
            tone: 'BANTER',
            line: `Floor check complete on ${symbol} ${bestCandidate.label} (${bestCandidate.expectedValuePct >= 0 ? '+' : ''}${bestCandidate.expectedValuePct}% EV). Tallying weighted votes.`,
          },
        ],
        consensusSummary: `${bestCandidate.label} evaluated at ${bestCandidate.expectedValuePct}% EV.`,
      });

      const { data: llmDebate, providerUsed } = await routeJsonPrompt<WarRoomDebateLLMOutput>(
        this.riskConfig.preferredDebateProvider,
        'You are the live 40-Agent Quantitative Trading War Room. Keep each line sharp, human, witty, under 28 words, and strictly grounded in the provided live metrics.',
        prompt,
        fallbackDebate
      );

      // Update provider attribution on votes based on mutual router
      for (const v of votes) {
        const agentMeta = allAgents.find((a) => a.agentId === v.agentId);
        v.providerUsed = providerUsed === 'QUANT_FALLBACK' ? 'QUANT_FALLBACK' : (agentMeta?.primaryProvider ?? providerUsed);
      }

      // Compute credibility-weighted consensus
      const vetoReasons: string[] = [];
      let weightedApproved = 0;
      let totalWeight = 0;

      for (const v of votes) {
        totalWeight += v.credibilityWeight;
        if (v.approval) {
          weightedApproved += v.credibilityWeight * (v.confidence / 100);
        }
        if (v.isVeto) {
          vetoReasons.push(`[Agent ${v.agentId} · ${v.agentName}] ${v.reasoning}`);
        }
      }

      const weightedConfidence =
        totalWeight > 0 ? Number(((weightedApproved / totalWeight) * 100).toFixed(1)) : 0;

      // The EV floor is a capital rule; Auto-Pilot smart bypass uses realistic hurdle so valid edges execute
      const effectiveEvGate = autonomousActive
        ? Math.min(0, this.riskConfig.minExpectedValuePct)
        : this.riskConfig.minExpectedValuePct;
      const effectiveQuorum = autonomousActive
        ? Math.min(this.riskConfig.consensusThresholdPct, 45)
        : this.riskConfig.consensusThresholdPct;

      // Only trade on a payout Deriv actually quoted for this contract (never on an assumed payout).
      const payoutVerified = bestCandidate.payoutSource === 'LIVE';
      const evClears = bestCandidate.expectedValuePct >= effectiveEvGate;
      const gateReasons: string[] = [];
      if (!payoutVerified) {
        gateReasons.push('No live Deriv payout quote for this contract, so its EV cannot be verified.');
      }
      if (!evClears) {
        gateReasons.push(
          `Expected value ${bestCandidate.expectedValuePct}% (win odds ${bestCandidate.estimatedWinProb}% x payout ${bestCandidate.impliedPayoutRatio}x) is below the ${effectiveEvGate}% floor.`
        );
      }
      const approved =
        vetoReasons.length === 0 &&
        weightedConfidence >= effectiveQuorum &&
        payoutVerified &&
        evClears;

      const now = Date.now();
      const debate: DebateMessage[] = [];

      // Stream each debate message in real time to all connected clients
      const emitMsg = (m: DebateMessage) => {
        debate.push(m);
        this.onBroadcast('war_room_log', m);
      };

      if (autonomousActive) {
        emitMsg({
          id: `${cycleId}_autostrategy`,
          timestamp: now,
          phase: 'HUDDLE',
          agentId: 40,
          agentName: 'War Room Floor Boss',
          squadNumber: 9,
          provider: 'QUANT_FALLBACK',
          tone: 'MATH',
          message: `Autonomous Auto-Pilot Strategy Active (Stake locked at $${stake.toFixed(2)}, Quorum ${effectiveQuorum}%): Bypassed static duration & Section 4 quant caps — selected ${symbol} ${bestCandidate.label} (${bestCandidate.estimatedWinProb}% win odds) [${chosen?.regime?.regimeLabel ?? optMetrics.volatilityRegime}].`,
        });
      }

      if (learnedStats.avoidedLabels.length > 0) {
        emitMsg({
          id: `${cycleId}_memory_avoid`,
          timestamp: now,
          phase: 'HUDDLE',
          agentId: 32,
          agentName: 'Quantitative Memory Keeper',
          squadNumber: 8,
          provider: 'QUANT_FALLBACK',
          tone: 'MATH',
          message: `Historical Win/Loss Filter Active: Avoided low-win-rate setups [${learnedStats.avoidedLabels.slice(0, 4).join(', ')}]; prioritized high-probability markets.`,
        });
      }

      for (const h of llmDebate.huddleLines ?? []) {
        const ag = allAgents.find((a) => a.agentId === h.agentId);
        if (!ag) continue;
        emitMsg({
          id: `${cycleId}_h_${ag.agentId}_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: now,
          phase: 'HUDDLE',
          agentId: ag.agentId,
          agentName: ag.name,
          squadNumber: ag.squadNumber,
          provider: providerUsed,
          tone: 'MATH',
          message: h.line,
        });
      }

      for (const d of llmDebate.debateLines ?? []) {
        const ag = allAgents.find((a) => a.agentId === d.agentId);
        if (!ag) continue;
        emitMsg({
          id: `${cycleId}_d_${ag.agentId}_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: now + 1,
          phase: 'DEBATE',
          agentId: ag.agentId,
          agentName: ag.name,
          squadNumber: ag.squadNumber,
          provider: providerUsed,
          tone: d.tone ?? 'BANTER',
          message: d.line,
        });
      }

      emitMsg({
        id: `${cycleId}_consensus`,
        timestamp: now + 2,
        phase: 'CONSENSUS',
        agentId: 19,
        agentName: 'Supreme Consensus Judge',
        squadNumber: 5,
        provider: providerUsed,
        tone: vetoReasons.length > 0 ? 'VETO' : 'MATH',
        message: approved
          ? `APPROVED (${weightedConfidence}% weighted >= ${effectiveQuorum}% threshold). Target: ${symbol} ${bestCandidate.label} ($${stake.toFixed(2)}). ${llmDebate.consensusSummary}`
          : `REJECTED (${weightedConfidence}% weighted${vetoReasons.length > 0 ? ` · ${vetoReasons.length} hard veto(s)` : ''}). ${vetoReasons[0] ?? gateReasons[0] ?? llmDebate.consensusSummary}`,
      });

      // Execute directly on the user's selected Deriv account (Demo or Real) via DerivGateway
      let executedContractId: number | undefined;
      let executionError: string | undefined;
      const shouldExecute =
        approved && (options?.executeIfApproved ?? this.riskConfig.autoTradeEnabled);

      if (shouldExecute) {
        const activeAcc = session.accounts.find((a) => a.loginid === session.activeLoginId);
        if (!session.authorized || !session.activeLoginId) {
          executionError = 'Consensus approved, awaiting Deriv Real/Demo account login to fire buy order.';
        } else if (
          options?.source === 'AUTO' &&
          activeAcc?.accountType === 'REAL' &&
          !this.riskConfig.allowAutoPilotOnReal
        ) {
          executionError =
            'Auto-Pilot is locked on Real accounts. Switch to a Demo account, or enable "Allow Auto-Pilot on Real Accounts" in Config (Section 1).';
        } else if (this.riskConfig.accountSafetyMode === 'DEMO_ONLY' && activeAcc?.accountType === 'REAL') {
          executionError = `Execution blocked by Config Panel (Account Safety = DEMO_ONLY). Switch to a Demo account or set Account Safety to ALLOW_SELECTED.`;
        } else {
          try {
            const exec = await this.deriv.buyContract({
              symbol,
              contractType: bestCandidate.contractType,
              amount: stake,
              duration: bestCandidate.duration,
              durationUnit: bestCandidate.durationUnit,
              barrier: bestCandidate.barrier,
            });
            executedContractId = exec.contractId;

            if (this.riskConfig.autoSyncLedgerAfterTrade) {
              this.deriv.refreshAccountLedger().catch(() => {});
            }

            const digitsSnapshot = buffer.getDigits(60);
            const ticksSnapshot = buffer.getTicks(25).map((t) => t.formattedQuote);

            this.pendingTradeContext.set(exec.contractId, {
              symbol,
              votes,
              debate,
              digitsSnapshot,
              ticksSnapshot,
              selectedContract: bestCandidate,
            });

            recordExecutedTrade({
              contractId: exec.contractId,
              loginid: session.activeLoginId,
              accountType: activeAcc?.accountType ?? 'DEMO',
              symbol,
              contractType: bestCandidate.contractType,
              barrier: bestCandidate.barrier,
              stake: exec.buyPrice,
              payout: exec.payout,
              entrySpot: digits.latestQuote ? Number(digits.latestQuote) : optMetrics.spot,
              ticksJson: JSON.stringify(ticksSnapshot),
              digitsJson: JSON.stringify(digitsSnapshot),
              debateJson: JSON.stringify(debate),
              votesJson: JSON.stringify(votes),
            });

            emitMsg({
              id: `${cycleId}_exec`,
              timestamp: now + 3,
              phase: 'EXECUTION',
              agentId: 20,
              agentName: 'Execution Sniper',
              squadNumber: 5,
              provider: 'GROQ',
              tone: 'ORDER',
              message: `ORDER FILLED on ${activeAcc?.accountType ?? 'DERIV'} (${session.activeLoginId}) · Contract #${exec.contractId} · Stake $${exec.buyPrice.toFixed(2)} -> Potential Payout $${exec.payout.toFixed(2)} · Balance $${exec.balanceAfter.toFixed(2)}`,
            });
          } catch (err) {
            executionError = err instanceof Error ? err.message : String(err);
            emitMsg({
              id: `${cycleId}_exec_err`,
              timestamp: now + 3,
              phase: 'EXECUTION',
              agentId: 20,
              agentName: 'Execution Sniper',
              squadNumber: 5,
              provider: 'GROQ',
              tone: 'VETO',
              message: `Execution rejected by Deriv: ${executionError}`,
            });
          }
        }
      }

      appendWarRoomLogs(debate);

      const result: ConsensusResult = {
        cycleId,
        timestamp: now,
        symbol,
        approved,
        weightedConfidence,
        thresholdPct: effectiveQuorum,
        vetoReasons,
        selectedContract: bestCandidate,
        stake,
        proposalId,
        proposalPayout,
        proposalAskPrice,
        executedContractId,
        executionError,
        autonomousOverrides: autonomousActive ? autonomousOverrides : undefined,
        votes,
        debate,
      };

      this.lastConsensus = result;
      this.onBroadcast('war_room_cycle', result);
      return result;
    } finally {
      this.cycleInProgress = false;
    }
  }

  public async executeManualContract(contract: ContractEV, stake: number, symbol: string): Promise<{
    contractId: number;
    buyPrice: number;
    payout: number;
    loginid: string;
    accountType: 'REAL' | 'DEMO';
    balanceAfter: number;
  }> {
    const session = this.deriv.getSessionState();
    if (!session.authorized || !session.activeLoginId) {
      throw new Error('Authorize a Deriv Real or Demo account first.');
    }

    const activeAcc = session.accounts.find((a) => a.loginid === session.activeLoginId);
    if (this.riskConfig.accountSafetyMode === 'DEMO_ONLY' && activeAcc?.accountType === 'REAL') {
      throw new Error(
        'Manual trade blocked by Config Panel (Account Safety = DEMO_ONLY). Switch to a Demo account or set Account Safety to ALLOW_SELECTED.'
      );
    }

    const boundedStake = Number(
      (this.riskConfig.maxStakeUsd > 0
        ? Math.min(this.riskConfig.maxStakeUsd, Math.max(0.01, stake))
        : Math.max(0.01, stake)
      ).toFixed(2)
    );

    const exec = await this.deriv.buyContract({
      symbol,
      contractType: contract.contractType,
      amount: boundedStake,
      duration: contract.duration,
      durationUnit: contract.durationUnit,
      barrier: contract.barrier,
    });

    if (this.riskConfig.autoSyncLedgerAfterTrade) {
      await this.deriv.refreshAccountLedger().catch(() => {});
    }

    const buffer = this.deriv.getBuffer(symbol);
    const digitsSnapshot = buffer.getDigits(60);
    const ticksSnapshot = buffer.getTicks(25).map((t) => t.formattedQuote);
    const allAgents = getAllAgents();
    const digits = computeDigitsMetrics(buffer);
    const optMetrics = computeOptionsMetrics(
      buffer,
      exec.balanceAfter ?? activeAcc?.balance ?? 1000,
      boundedStake,
      this.riskConfig.maxRiskPerTradePct
    );
    const macro = this.riskConfig.enableMacroIntel
      ? await getExternalMacroIntel()
      : {
          fetchedAt: Date.now(),
          fearGreedValue: 50,
          fearGreedLabel: 'Disabled by Config',
          macroBias: 'NEUTRAL' as const,
          headlines: [],
        };

    const votes = allAgents.map((a) =>
      this.evaluateAgentVote(
        a,
        symbol,
        digits,
        optMetrics,
        contract,
        macro,
        session,
        0,
        exec.balanceAfter ?? activeAcc?.balance ?? 1000
      )
    );

    const execMsg: DebateMessage = {
      id: `manual_${exec.contractId}`,
      timestamp: Date.now(),
      phase: 'EXECUTION',
      agentId: 20,
      agentName: 'Execution Sniper',
      squadNumber: 5,
      provider: 'GROQ',
      tone: 'ORDER',
      message: `MANUAL ORDER FILLED on ${activeAcc?.accountType ?? 'DERIV'} (${session.activeLoginId}) · #${exec.contractId} · ${symbol} ${contract.label} ($${exec.buyPrice.toFixed(2)}) · Bal $${exec.balanceAfter.toFixed(2)}`,
    };
    appendWarRoomLogs([execMsg]);

    this.pendingTradeContext.set(exec.contractId, {
      symbol,
      votes,
      debate: [execMsg],
      digitsSnapshot,
      ticksSnapshot,
      selectedContract: contract,
    });

    recordExecutedTrade({
      contractId: exec.contractId,
      loginid: session.activeLoginId,
      accountType: activeAcc?.accountType ?? 'DEMO',
      symbol,
      contractType: contract.contractType,
      barrier: contract.barrier,
      stake: exec.buyPrice,
      payout: exec.payout,
      entrySpot: digits.latestQuote ? Number(digits.latestQuote) : undefined,
      ticksJson: JSON.stringify(ticksSnapshot),
      digitsJson: JSON.stringify(digitsSnapshot),
      debateJson: JSON.stringify([execMsg]),
      votesJson: JSON.stringify(votes),
    });

    this.onBroadcast('war_room_log', execMsg);
    return {
      contractId: exec.contractId,
      buyPrice: exec.buyPrice,
      payout: exec.payout,
      loginid: session.activeLoginId,
      accountType: activeAcc?.accountType ?? 'DEMO',
      balanceAfter: exec.balanceAfter,
    };
  }

  private async handleContractSettled(contract: OpenContract): Promise<void> {
    const won = contract.profit >= 0;
    const outcome: 'WON' | 'LOST' = won ? 'WON' : 'LOST';
    const ctx = this.pendingTradeContext.get(contract.contractId);
    this.pendingTradeContext.delete(contract.contractId);

    const votes = ctx?.votes ?? [];
    const rewardedAgents: number[] = [];
    const blamedAgents: number[] = [];

    for (const v of votes) {
      updateAgentCredibility(v.agentId, won, v.approval, this.riskConfig);
      if ((won && v.approval) || (!won && !v.approval)) {
        rewardedAgents.push(v.agentId);
      } else if (!won && v.approval) {
        blamedAgents.push(v.agentId);
      }
    }

    const buffer = this.deriv.getBuffer(contract.symbol);
    const digitsAfter = computeDigitsMetrics(buffer);

    const fallbackAutopsy = (): AutopsyLLMOutput => {
      const entry = contract.entrySpot || 0;
      const exit = contract.exitSpot || contract.currentSpot || 0;
      const lastDigitsTail = (ctx?.digitsSnapshot ?? digitsAfter.frequencies50).slice(-5).join(' -> ');
      return {
        steps: [
          `Step 1 (Entry): Contract #${contract.contractId} opened ${contract.contractType} on ${contract.symbol} at spot ${entry} (Stake $${contract.buyPrice.toFixed(2)}).`,
          `Step 2 (Tick Path): Recent digit stream [${lastDigitsTail}] resolved at exit spot ${exit} (Entropy=${digitsAfter.shannonEntropy}, Chi-Sq=${digitsAfter.chiSquareStat}).`,
          won
            ? `Step 3 (Verdict): Edge materialized with +$${contract.profit.toFixed(2)} profit. Rewarded ${rewardedAgents.length} supporting agents.`
            : `Step 3 (Root Cause): Exit spot ${exit} violated expected barrier/direction (-$${Math.abs(contract.profit).toFixed(2)}). Penalized ${blamedAgents.length} pro-trade votes and tightened EV floor.`,
        ],
        postMortemBanter: [
          {
            agentId: 38,
            line: won
              ? `Clean surgical close (+$${contract.profit.toFixed(2)}). Entry ${entry} -> Exit ${exit} played out exactly to model.`
              : `Autopsy frozen on #${contract.contractId}: Entry ${entry} drifted to ${exit}. Chi-Sq=${digitsAfter.chiSquareStat} wasn't strong enough to overcome variance.`,
          },
          {
            agentId: 36,
            line: won
              ? `Alright, credit where due—that print actually paid the coffee bill.`
              : `Told you so! Next time listen when entropy creeps above ${digitsAfter.shannonEntropy}.`,
          },
          {
            agentId: 39,
            line: `Credibility weights updated across 40 agents. New permanent ${contract.contractType} rule locked into SQLite.`,
          },
        ],
        newRuleText: won
          ? `Reinforce ${contract.contractType} on ${contract.symbol} when Chi-Square > ${Math.max(10, digitsAfter.chiSquareStat - 1).toFixed(1)} and Entropy < ${digitsAfter.shannonEntropy.toFixed(2)}.`
          : `Require +1.5% extra EV buffer on ${contract.symbol} ${contract.contractType} whenever Shannon Entropy exceeds ${digitsAfter.shannonEntropy.toFixed(3)}.`,
        triggerCondition: `symbol == '${contract.symbol}' AND contract_type == '${contract.contractType}'`,
      };
    };

    const autopsyPrompt = `
Post-trade autopsy for Deriv Contract #${contract.contractId}:
Symbol: ${contract.symbol} | Type: ${contract.contractType} | Outcome: ${outcome} | PnL: $${contract.profit.toFixed(2)}
Entry Spot: ${contract.entrySpot} | Exit Spot: ${contract.exitSpot ?? contract.currentSpot}
Recent Digits: ${(ctx?.digitsSnapshot ?? []).slice(-12).join(', ')}
Current Entropy: ${digitsAfter.shannonEntropy} | Chi-Square: ${digitsAfter.chiSquareStat}

Produce a sharp 3-step forensic breakdown, 3 concise War Room post-mortem quotes (Agents 38, 36, 39), and 1 permanent mathematical evolution rule in JSON:
{
  "steps": ["Step 1...", "Step 2...", "Step 3..."],
  "postMortemBanter": [{"agentId": 38, "line": "..."}, {"agentId": 36, "line": "..."}, {"agentId": 39, "line": "..."}],
  "newRuleText": "...",
  "triggerCondition": "..."
}`;

    const { data: llmAutopsy, providerUsed } = await routeJsonPrompt<AutopsyLLMOutput>(
      this.riskConfig.preferredAutopsyProvider,
      'You are Agent 38 (Chief Autopsy Surgeon) and Agent 39 (Neural Evolution Engineer). Dissect trades objectively tick-by-tick and synthesize crisp quantitative survival rules.',
      autopsyPrompt,
      fallbackAutopsy
    );

    const newRule = addEvolutionRule({
      symbol: contract.symbol,
      contractType: contract.contractType,
      ruleText: llmAutopsy.newRuleText,
      triggerCondition: llmAutopsy.triggerCondition,
      sourceContractId: contract.contractId,
    });

    const allAgents = getAllAgents();
    const transcript: DebateMessage[] = (llmAutopsy.postMortemBanter ?? []).map((b, idx) => {
      const ag = allAgents.find((a) => a.agentId === b.agentId) ?? allAgents[37];
      return {
        id: `autopsy_${contract.contractId}_${idx}`,
        timestamp: Date.now() + idx,
        phase: 'AUTOPSY',
        agentId: ag.agentId,
        agentName: ag.name,
        squadNumber: ag.squadNumber,
        provider: providerUsed,
        tone: 'AUTOPSY',
        message: b.line,
      };
    });

    appendWarRoomLogs(transcript);

    const report: AutopsyReport = {
      contractId: contract.contractId,
      symbol: contract.symbol,
      contractType: contract.contractType,
      outcome,
      pnl: contract.profit,
      steps: llmAutopsy.steps,
      blamedAgents,
      rewardedAgents,
      newRule,
      transcript,
      createdAt: Date.now(),
    };

    settleTradeRecord(
      contract.contractId,
      won ? 'WON' : 'LOST',
      contract.profit,
      contract.exitSpot ?? contract.currentSpot,
      report
    );

    this.onBroadcast('autopsy_completed', {
      report,
      agents: getAllAgents(),
      rules: getEvolutionRules(undefined, 25),
    });
  }
}
