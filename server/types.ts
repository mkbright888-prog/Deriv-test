export type AccountType = 'REAL' | 'DEMO';

export interface DerivAccount {
  loginid: string;
  accountType: AccountType;
  currency: string;
  balance: number;
  isVirtual: boolean;
  hasToken: boolean;
  email?: string;
  fullname?: string;
  landingCompany?: string;
}

export interface DerivSessionState {
  connected: boolean;
  authorized: boolean;
  appId: string;
  authMode: 'NONE' | 'TOKEN' | 'OAUTH';
  apiFlavor?: 'MODERN_V1' | 'LEGACY_V3';
  activeLoginId: string | null;
  activeAccountType: AccountType | null;
  accounts: DerivAccount[];
  latencyMs: number;
  lastError: string | null;
  subscribedSymbol: string;
  pipSize: number;
}

export interface TickPoint {
  epoch: number;
  quote: number;
  formattedQuote: string;
  lastDigit: number;
}

export interface MarkovTransition {
  fromDigit: number;
  toDigit: number;
  probability: number;
  count: number;
}

export interface ContractEV {
  contractType: string;
  category: 'DIGITS' | 'OPTIONS' | 'MULTIPLIERS';
  label: string;
  barrier?: string;
  duration: number;
  durationUnit: 't' | 's' | 'm';
  estimatedWinProb: number;
  impliedPayoutRatio: number;
  expectedValuePct: number;
  edgeSummary: string;
  /** 'LIVE' = payout ratio quoted by Deriv's proposal API; 'ESTIMATED' = typical payout, not yet verified. */
  payoutSource?: 'LIVE' | 'ESTIMATED';
  /** Raw win probability (%) from the pattern model before calibration toward the contract's true odds. */
  modelWinProb?: number;
  /** Theoretical win probability (%) for this contract on a fair random index (e.g. 50 for Rise/Fall, 10 for Match). */
  baseWinProb?: number;
}

export interface DigitsMetrics {
  symbol: string;
  pipDecimals: number;
  sampleSize: number;
  latestDigit: number | null;
  latestQuote: string | null;
  frequencies1000: number[];
  frequencies200: number[];
  frequencies50: number[];
  chiSquareStat: number;
  chiSquareSignificant: boolean;
  shannonEntropy: number;
  maxEntropy: number;
  entropyDeviationPct: number;
  evenPct: number;
  oddPct: number;
  runsZScore: number;
  currentParityStreak: { parity: 'EVEN' | 'ODD'; length: number };
  markovMatrix: number[][];
  topMarkovTransitions: MarkovTransition[];
  hotDigits: number[];
  coldDigits: number[];
  bestDigitsEV: ContractEV[];
}

export interface OptionsMetrics {
  symbol: string;
  sampleSize: number;
  spot: number;
  rsi14: number;
  macdLine: number;
  macdSignal: number;
  macdHistogram: number;
  bbUpper: number;
  bbMiddle: number;
  bbLower: number;
  bbBandwidthPct: number;
  atr14: number;
  zScore: number;
  trendBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  smcStructure: string;
  volatilityRegime: 'COMPRESSION' | 'NORMAL' | 'EXPANSION' | 'SPIKE';
  kellyFractionPct: number;
  recommendedStake: number;
  bestOptionsEV: ContractEV[];
}

export type LLMProvider = 'GEMINI' | 'GROQ' | 'NVIDIA' | 'QUANT_FALLBACK';

export interface AgentProfile {
  agentId: number;
  name: string;
  squadNumber: number;
  squadName: string;
  specialty: string;
  primaryProvider: LLMProvider;
  persona: string;
  credibilityWeight: number;
  wins: number;
  losses: number;
  isVetoHolder: boolean;
}

export interface AgentVote {
  agentId: number;
  agentName: string;
  squadNumber: number;
  approval: boolean;
  confidence: number;
  recommendedAsset: string;
  recommendedContract: string;
  barrier?: string;
  reasoning: string;
  banterLine: string;
  credibilityWeight: number;
  providerUsed: LLMProvider;
  isVeto: boolean;
}

export interface DebateMessage {
  id: string;
  timestamp: number;
  phase: 'HUDDLE' | 'DEBATE' | 'CONSENSUS' | 'EXECUTION' | 'AUTOPSY';
  agentId: number;
  agentName: string;
  squadNumber: number;
  provider: LLMProvider;
  tone: 'BANTER' | 'MATH' | 'ROAST' | 'VETO' | 'ORDER' | 'AUTOPSY';
  message: string;
}

export interface ConsensusResult {
  cycleId: string;
  timestamp: number;
  symbol: string;
  approved: boolean;
  weightedConfidence: number;
  thresholdPct: number;
  vetoReasons: string[];
  selectedContract: ContractEV | null;
  stake: number;
  proposalId?: string;
  proposalPayout?: number;
  proposalAskPrice?: number;
  executedContractId?: number;
  executionError?: string;
  autonomousOverrides?: string[];
  votes: AgentVote[];
  debate: DebateMessage[];
}

export interface OpenContract {
  contractId: number;
  loginid: string;
  accountType: AccountType;
  symbol: string;
  contractType: string;
  shortcode: string;
  buyPrice: number;
  payout: number;
  currentSpot: number;
  entrySpot: number;
  exitSpot?: number;
  profit: number;
  profitPercentage: number;
  status: 'open' | 'won' | 'lost' | 'sold';
  isSold: boolean;
  isValidToSell: boolean;
  dateStart: number;
  dateExpiry: number;
  tickCount?: number;
  currentTick?: number;
  prediction?: string;
}

export interface LedgerTrade {
  contractId: number;
  transactionId: number;
  loginid: string;
  symbol: string;
  contractType: string;
  shortcode: string;
  buyPrice: number;
  sellPrice: number;
  pnl: number;
  purchaseTime: number;
  sellTime: number;
  appId?: number;
}

export interface EvolutionRule {
  id: number;
  symbol: string;
  contractType: string;
  ruleText: string;
  triggerCondition: string;
  sourceContractId: number | null;
  hitCount: number;
  createdAt: number;
}

export interface AutopsyReport {
  contractId: number;
  symbol: string;
  contractType: string;
  outcome: 'WON' | 'LOST';
  pnl: number;
  steps: string[];
  blamedAgents: number[];
  rewardedAgents: number[];
  newRule: EvolutionRule | null;
  transcript: DebateMessage[];
  createdAt: number;
}

export interface MacroIntel {
  fetchedAt: number;
  fearGreedValue: number;
  fearGreedLabel: string;
  macroBias: 'RISK_ON' | 'RISK_OFF' | 'NEUTRAL';
  headlines: { title: string; source: string; pubDate: string; impact: 'HIGH' | 'MEDIUM' | 'LOW' }[];
}

export interface RiskConfig {
  // 1. Account & Execution Routing
  defaultSymbol: string;
  marketScanMode: 'ALL_MARKETS' | 'SINGLE_MARKET';
  maxMarketsPerScan: number;
  accountSafetyMode: 'ALLOW_SELECTED' | 'DEMO_ONLY';
  proposalTimeoutMs: number;
  autoSyncLedgerAfterTrade: boolean;
  /** When false (default), the Auto-Pilot loop will not place trades on a REAL account. */
  allowAutoPilotOnReal: boolean;

  // 2. Position Sizing & Capital Risk (Agents 16, 17, 18)
  baseStakeUsd: number;
  maxStakeUsd: number;
  maxRiskPerTradePct: number;
  kellyFractionMultiplier: number;
  dailyDrawdownLimitPct: number;
  maxConcurrentPositionsPerSymbol: number;
  maxLatencyMs: number;

  // 3. War Room Consensus & Auto-Pilot (Agents 19, 20, 40)
  autoTradeEnabled: boolean;
  autopilotSmartBypass: boolean;
  autoLoopIntervalSec: number;
  consensusThresholdPct: number;
  minExpectedValuePct: number;
  minTickBufferSize: number;
  preferredMode: 'AUTO_BEST_EV' | 'DIGITS_ONLY' | 'OPTIONS_ONLY';
  allowDigitsContracts: boolean;
  allowOptionsContracts: boolean;
  allowMultipliersContracts: boolean;

  // 4. Quant Engine & Veto Thresholds (Agents 14, 21-30, 36, 37)
  digitsDurationTicks: number;
  optionsDurationValue: number;
  optionsDurationUnit: 't' | 's' | 'm';
  minPayoutRatio: number;
  chiSquareThreshold: number;
  entropyCeiling: number;
  runsZScoreMin: number;
  digitDiffMinWinProb: number;
  devilAdvocateMinEvPct: number;

  // 5. Multi-LLM Router & Mutual Failover
  llmEnabled: boolean;
  preferredDebateProvider: Exclude<LLMProvider, 'QUANT_FALLBACK'>;
  preferredAutopsyProvider: Exclude<LLMProvider, 'QUANT_FALLBACK'>;
  enableGemini: boolean;
  enableGroq: boolean;
  enableNvidia: boolean;
  llmTimeoutMs: number;

  // 6. Autopsy, Macro & Evolution Engine (Agents 31, 38, 39)
  enableAutoAutopsy: boolean;
  enableMacroIntel: boolean;
  credibilityGainOnWin: number;
  credibilityPenaltyOnLoss: number;
  minAgentCredibility: number;
  maxAgentCredibility: number;
}

export const DEFAULT_RISK_CONFIG: RiskConfig = {
  defaultSymbol: 'R_100',
  marketScanMode: 'ALL_MARKETS',
  maxMarketsPerScan: 0,
  accountSafetyMode: 'ALLOW_SELECTED',
  proposalTimeoutMs: 10000,
  autoSyncLedgerAfterTrade: true,
  allowAutoPilotOnReal: false,

  baseStakeUsd: 2.0,
  maxStakeUsd: 50.0,
  maxRiskPerTradePct: 2.5,
  kellyFractionMultiplier: 0.25,
  dailyDrawdownLimitPct: 10.0,
  maxConcurrentPositionsPerSymbol: 1,
  maxLatencyMs: 600,

  autoTradeEnabled: false,
  autopilotSmartBypass: true,
  autoLoopIntervalSec: 30,
  consensusThresholdPct: 80,
  minExpectedValuePct: -0.5,
  minTickBufferSize: 50,
  preferredMode: 'AUTO_BEST_EV',
  allowDigitsContracts: true,
  allowOptionsContracts: true,
  allowMultipliersContracts: false,

  digitsDurationTicks: 1,
  optionsDurationValue: 5,
  optionsDurationUnit: 'm',
  minPayoutRatio: 1.09,
  chiSquareThreshold: 7.5,
  entropyCeiling: 3.31,
  runsZScoreMin: 1.35,
  digitDiffMinWinProb: 91.8,
  devilAdvocateMinEvPct: 2.0,

  llmEnabled: true,
  preferredDebateProvider: 'GROQ',
  preferredAutopsyProvider: 'GEMINI',
  enableGemini: true,
  enableGroq: true,
  enableNvidia: true,
  llmTimeoutMs: 9000,

  enableAutoAutopsy: true,
  enableMacroIntel: true,
  credibilityGainOnWin: 0.06,
  credibilityPenaltyOnLoss: 0.12,
  minAgentCredibility: 0.1,
  maxAgentCredibility: 2.5,
};
