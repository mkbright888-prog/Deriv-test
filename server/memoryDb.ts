import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import type {
  AgentProfile,
  AutopsyReport,
  DebateMessage,
  EvolutionRule,
  RiskConfig,
} from './types.js';
import { DEFAULT_RISK_CONFIG } from './types.js';
import { INITIAL_AGENTS } from './agentsRegistry.js';

const DATA_DIR = path.resolve(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'syndicate.db');
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS agents (
    agent_id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    squad_number INTEGER NOT NULL,
    squad_name TEXT NOT NULL,
    specialty TEXT NOT NULL,
    primary_provider TEXT NOT NULL,
    persona TEXT NOT NULL,
    credibility_weight REAL NOT NULL DEFAULT 1.0,
    wins INTEGER NOT NULL DEFAULT 0,
    losses INTEGER NOT NULL DEFAULT 0,
    is_veto_holder INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS trades (
    contract_id INTEGER PRIMARY KEY,
    loginid TEXT NOT NULL,
    account_type TEXT NOT NULL,
    symbol TEXT NOT NULL,
    contract_type TEXT NOT NULL,
    barrier TEXT,
    stake REAL NOT NULL,
    payout REAL NOT NULL,
    pnl REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'OPEN',
    entry_spot REAL,
    exit_spot REAL,
    ticks_json TEXT,
    digits_json TEXT,
    debate_json TEXT,
    votes_json TEXT,
    autopsy_json TEXT,
    created_at INTEGER NOT NULL,
    settled_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS evolution_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    contract_type TEXT NOT NULL,
    rule_text TEXT NOT NULL,
    trigger_condition TEXT NOT NULL,
    source_contract_id INTEGER,
    hit_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS war_room_logs (
    id TEXT PRIMARY KEY,
    timestamp INTEGER NOT NULL,
    phase TEXT NOT NULL,
    agent_id INTEGER NOT NULL,
    agent_name TEXT NOT NULL,
    squad_number INTEGER NOT NULL,
    provider TEXT NOT NULL,
    tone TEXT NOT NULL,
    message TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS system_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    config_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

const insertAgentStmt = db.prepare(`
  INSERT OR IGNORE INTO agents (
    agent_id, name, squad_number, squad_name, specialty, primary_provider, persona, credibility_weight, wins, losses, is_veto_holder
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const seedAgentsTx = db.transaction(() => {
  for (const a of INITIAL_AGENTS) {
    insertAgentStmt.run(
      a.agentId,
      a.name,
      a.squadNumber,
      a.squadName,
      a.specialty,
      a.primaryProvider,
      a.persona,
      a.credibilityWeight,
      a.wins,
      a.losses,
      a.isVetoHolder ? 1 : 0
    );
  }
});
seedAgentsTx();

// Seed one foundational rule if table is completely empty
const ruleCount = (db.prepare(`SELECT COUNT(*) as c FROM evolution_rules`).get() as { c: number }).c;
if (ruleCount === 0) {
  db.prepare(`
    INSERT INTO evolution_rules (symbol, contract_type, rule_text, trigger_condition, source_contract_id, hit_count, created_at)
    VALUES (?, ?, ?, ?, NULL, 0, ?)
  `).run(
    'ALL',
    'DIGITDIFF',
    'Agent 37 Asymmetric Survival Law: Never enter DIGITDIFF below 9.5% net return unless combined 200-tick and Markov avoidance exceeds 92.2%.',
    'payout_ratio < 1.095 AND empirical_avoidance < 0.922',
    Date.now()
  );
}

export function getAllAgents(): AgentProfile[] {
  const rows = db
    .prepare(`SELECT * FROM agents ORDER BY agent_id ASC`)
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    agentId: Number(r.agent_id),
    name: String(r.name),
    squadNumber: Number(r.squad_number),
    squadName: String(r.squad_name),
    specialty: String(r.specialty),
    primaryProvider: String(r.primary_provider) as AgentProfile['primaryProvider'],
    persona: String(r.persona),
    credibilityWeight: Number(Number(r.credibility_weight).toFixed(3)),
    wins: Number(r.wins),
    losses: Number(r.losses),
    isVetoHolder: Number(r.is_veto_holder) === 1,
  }));
}

export function getStoredRiskConfig(): RiskConfig {
  const row = db
    .prepare(`SELECT config_json FROM system_config WHERE id = 1`)
    .get() as { config_json: string } | undefined;
  if (!row) return { ...DEFAULT_RISK_CONFIG };
  try {
    const parsed = JSON.parse(row.config_json) as Partial<RiskConfig>;
    return { ...DEFAULT_RISK_CONFIG, ...parsed };
  } catch {
    return { ...DEFAULT_RISK_CONFIG };
  }
}

export function saveRiskConfig(config: RiskConfig): RiskConfig {
  db.prepare(`
    INSERT INTO system_config (id, config_json, updated_at)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at
  `).run(JSON.stringify(config), Date.now());
  return config;
}

export function updateAgentCredibility(
  agentId: number,
  won: boolean,
  approvedTrade: boolean,
  cfg?: Pick<RiskConfig, 'credibilityGainOnWin' | 'credibilityPenaltyOnLoss' | 'minAgentCredibility' | 'maxAgentCredibility'>
): number {
  const row = db
    .prepare(`SELECT credibility_weight, wins, losses FROM agents WHERE agent_id = ?`)
    .get(agentId) as { credibility_weight: number; wins: number; losses: number } | undefined;
  if (!row) return 1.0;

  const gain = cfg?.credibilityGainOnWin ?? DEFAULT_RISK_CONFIG.credibilityGainOnWin;
  const penalty = cfg?.credibilityPenaltyOnLoss ?? DEFAULT_RISK_CONFIG.credibilityPenaltyOnLoss;
  const minW = cfg?.minAgentCredibility ?? DEFAULT_RISK_CONFIG.minAgentCredibility;
  const maxW = cfg?.maxAgentCredibility ?? DEFAULT_RISK_CONFIG.maxAgentCredibility;

  let weight = row.credibility_weight;
  let wins = row.wins;
  let losses = row.losses;

  if (won && approvedTrade) {
    weight = Math.min(maxW, weight + gain);
    wins += 1;
  } else if (!won && !approvedTrade) {
    weight = Math.min(maxW, weight + gain * 1.33);
    wins += 1;
  } else if (!won && approvedTrade) {
    weight = Math.max(minW, weight - penalty);
    losses += 1;
  } else {
    weight = Math.max(minW, weight - penalty * 0.25);
  }

  db.prepare(`UPDATE agents SET credibility_weight = ?, wins = ?, losses = ? WHERE agent_id = ?`).run(
    Number(weight.toFixed(3)),
    wins,
    losses,
    agentId
  );
  return Number(weight.toFixed(3));
}

export function recordExecutedTrade(params: {
  contractId: number;
  loginid: string;
  accountType: string;
  symbol: string;
  contractType: string;
  barrier?: string;
  stake: number;
  payout: number;
  entrySpot?: number;
  ticksJson: string;
  digitsJson: string;
  debateJson: string;
  votesJson: string;
}): void {
  db.prepare(`
    INSERT OR REPLACE INTO trades (
      contract_id, loginid, account_type, symbol, contract_type, barrier, stake, payout, pnl, status,
      entry_spot, ticks_json, digits_json, debate_json, votes_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'OPEN', ?, ?, ?, ?, ?, ?)
  `).run(
    params.contractId,
    params.loginid,
    params.accountType,
    params.symbol,
    params.contractType,
    params.barrier ?? null,
    params.stake,
    params.payout,
    params.entrySpot ?? null,
    params.ticksJson,
    params.digitsJson,
    params.debateJson,
    params.votesJson,
    Date.now()
  );
}

export function settleTradeRecord(
  contractId: number,
  status: 'WON' | 'LOST' | 'SOLD',
  pnl: number,
  exitSpot: number,
  autopsy?: AutopsyReport
): void {
  db.prepare(`
    UPDATE trades
    SET status = ?, pnl = ?, exit_spot = ?, autopsy_json = ?, settled_at = ?
    WHERE contract_id = ?
  `).run(
    status,
    pnl,
    exitSpot,
    autopsy ? JSON.stringify(autopsy) : null,
    Date.now(),
    contractId
  );
}

export function getRecentTrades(limit = 30, symbol?: string): Array<Record<string, unknown>> {
  if (symbol) {
    return db
      .prepare(`SELECT * FROM trades WHERE symbol = ? ORDER BY created_at DESC LIMIT ?`)
      .all(symbol, limit) as Array<Record<string, unknown>>;
  }
  return db
    .prepare(`SELECT * FROM trades ORDER BY created_at DESC LIMIT ?`)
    .all(limit) as Array<Record<string, unknown>>;
}

export function getTradeStatsForSymbol(symbol: string): {
  total: number;
  wins: number;
  losses: number;
  netPnl: number;
  recentSummary: string;
} {
  const rows = db
    .prepare(
      `SELECT contract_type, status, pnl, barrier FROM trades WHERE symbol = ? AND status != 'OPEN' ORDER BY created_at DESC LIMIT 20`
    )
    .all(symbol) as Array<{ contract_type: string; status: string; pnl: number; barrier: string | null }>;

  let wins = 0;
  let losses = 0;
  let netPnl = 0;
  for (const r of rows) {
    if (r.status === 'WON' || r.pnl > 0) wins++;
    else losses++;
    netPnl += r.pnl;
  }

  const recentSummary =
    rows.length === 0
      ? `No closed syndicate trades recorded on ${symbol} yet.`
      : `Last ${rows.length} trades on ${symbol}: ${wins}W-${losses}L (Net $${netPnl.toFixed(2)}). Latest: ${rows[0].contract_type}${rows[0].barrier ? `(${rows[0].barrier})` : ''} -> ${rows[0].status} ($${rows[0].pnl.toFixed(2)}).`;

  return { total: rows.length, wins, losses, netPnl: Number(netPnl.toFixed(2)), recentSummary };
}

export interface LearnedBucketStats {
  total: number;
  wins: number;
  losses: number;
  winRate: number;
  netPnl: number;
  recentStreakLosses: number;
  avoid: boolean;
  boostScore: number;
}

export interface LearnedPerformanceStats {
  byContractType: Record<string, LearnedBucketStats>;
  byMarketContract: Record<string, LearnedBucketStats>;
  avoidedLabels: string[];
}

function summarizeBucket(
  rows: Array<{ status: string; pnl: number }>
): LearnedBucketStats {
  let wins = 0;
  let losses = 0;
  let netPnl = 0;
  let recentStreakLosses = 0;
  let streakBroken = false;

  for (const r of rows) {
    const isWin = r.status === 'WON' || r.pnl > 0;
    if (isWin) {
      wins++;
      streakBroken = true;
    } else {
      losses++;
      if (!streakBroken) recentStreakLosses++;
    }
    netPnl += r.pnl;
  }

  const total = rows.length;
  const winRate = total > 0 ? wins / total : 0.5;
  const avoid =
    (total >= 2 && winRate < 0.35 && netPnl < 0) ||
    recentStreakLosses >= 3 ||
    (total >= 4 && winRate < 0.45 && netPnl < 0);

  let boostScore = 0;
  if (avoid) {
    boostScore = -30;
  } else if (total >= 2 && winRate >= 0.65 && netPnl > 0) {
    boostScore = 4.0;
  } else if (total >= 2 && winRate >= 0.55 && netPnl >= 0) {
    boostScore = 2.0;
  } else if (total >= 2 && netPnl < 0) {
    boostScore = -3.5;
  }

  return {
    total,
    wins,
    losses,
    winRate: Number(winRate.toFixed(3)),
    netPnl: Number(netPnl.toFixed(2)),
    recentStreakLosses,
    avoid,
    boostScore,
  };
}

export function getLearnedPerformanceStats(): LearnedPerformanceStats {
  const rows = db
    .prepare(
      `SELECT symbol, contract_type, status, pnl
       FROM trades
       WHERE status != 'OPEN'
       ORDER BY created_at DESC
       LIMIT 250`
    )
    .all() as Array<{
    symbol: string;
    contract_type: string;
    status: string;
    pnl: number;
  }>;

  const byContractRows = new Map<string, Array<{ status: string; pnl: number }>>();
  const byMarketContractRows = new Map<string, Array<{ status: string; pnl: number }>>();

  for (const r of rows) {
    const cList = byContractRows.get(r.contract_type) ?? [];
    cList.push({ status: r.status, pnl: Number(r.pnl ?? 0) });
    byContractRows.set(r.contract_type, cList);

    const mkKey = `${r.symbol}::${r.contract_type}`;
    const mkList = byMarketContractRows.get(mkKey) ?? [];
    mkList.push({ status: r.status, pnl: Number(r.pnl ?? 0) });
    byMarketContractRows.set(mkKey, mkList);
  }

  const byContractType: Record<string, LearnedBucketStats> = {};
  const avoidedLabels: string[] = [];
  for (const [ct, list] of byContractRows.entries()) {
    const summary = summarizeBucket(list);
    byContractType[ct] = summary;
    if (summary.avoid) {
      avoidedLabels.push(`${ct} (${summary.wins}W-${summary.losses}L)`);
    }
  }

  const byMarketContract: Record<string, LearnedBucketStats> = {};
  for (const [key, list] of byMarketContractRows.entries()) {
    const summary = summarizeBucket(list);
    byMarketContract[key] = summary;
    if (summary.avoid) {
      const [sym, ct] = key.split('::');
      if (!byContractType[ct]?.avoid) {
        avoidedLabels.push(`${sym} ${ct} (${summary.wins}W-${summary.losses}L)`);
      }
    }
  }

  return { byContractType, byMarketContract, avoidedLabels };
}

export function addEvolutionRule(rule: {
  symbol: string;
  contractType: string;
  ruleText: string;
  triggerCondition: string;
  sourceContractId: number | null;
}): EvolutionRule {
  const createdAt = Date.now();
  const info = db
    .prepare(
      `INSERT INTO evolution_rules (symbol, contract_type, rule_text, trigger_condition, source_contract_id, hit_count, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`
    )
    .run(rule.symbol, rule.contractType, rule.ruleText, rule.triggerCondition, rule.sourceContractId, createdAt);

  return {
    id: Number(info.lastInsertRowid),
    symbol: rule.symbol,
    contractType: rule.contractType,
    ruleText: rule.ruleText,
    triggerCondition: rule.triggerCondition,
    sourceContractId: rule.sourceContractId,
    hitCount: 0,
    createdAt,
  };
}

export function getEvolutionRules(symbol?: string, limit = 25): EvolutionRule[] {
  const rows = symbol
    ? (db
        .prepare(
          `SELECT * FROM evolution_rules WHERE symbol = ? OR symbol = 'ALL' ORDER BY created_at DESC LIMIT ?`
        )
        .all(symbol, limit) as Array<Record<string, unknown>>)
    : (db
        .prepare(`SELECT * FROM evolution_rules ORDER BY created_at DESC LIMIT ?`)
        .all(limit) as Array<Record<string, unknown>>);

  return rows.map((r) => ({
    id: Number(r.id),
    symbol: String(r.symbol),
    contractType: String(r.contract_type),
    ruleText: String(r.rule_text),
    triggerCondition: String(r.trigger_condition),
    sourceContractId: r.source_contract_id === null ? null : Number(r.source_contract_id),
    hitCount: Number(r.hit_count),
    createdAt: Number(r.created_at),
  }));
}

export function appendWarRoomLogs(messages: DebateMessage[]): void {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO war_room_logs (id, timestamp, phase, agent_id, agent_name, squad_number, provider, tone, message)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const tx = db.transaction(() => {
    for (const m of messages) {
      stmt.run(
        m.id,
        m.timestamp,
        m.phase,
        m.agentId,
        m.agentName,
        m.squadNumber,
        m.provider,
        m.tone,
        m.message
      );
    }
  });
  tx();
}

export function getRecentWarRoomLogs(limit = 80): DebateMessage[] {
  const rows = db
    .prepare(`SELECT * FROM war_room_logs ORDER BY timestamp DESC LIMIT ?`)
    .all(limit) as Array<Record<string, unknown>>;
  return rows.reverse().map((r) => ({
    id: String(r.id),
    timestamp: Number(r.timestamp),
    phase: String(r.phase) as DebateMessage['phase'],
    agentId: Number(r.agent_id),
    agentName: String(r.agent_name),
    squadNumber: Number(r.squad_number),
    provider: String(r.provider) as DebateMessage['provider'],
    tone: String(r.tone) as DebateMessage['tone'],
    message: String(r.message),
  }));
}

export function getRecentAutopsies(limit = 15): AutopsyReport[] {
  const rows = db
    .prepare(`SELECT autopsy_json FROM trades WHERE autopsy_json IS NOT NULL ORDER BY settled_at DESC LIMIT ?`)
    .all(limit) as Array<{ autopsy_json: string }>;
  const results: AutopsyReport[] = [];
  for (const r of rows) {
    try {
      results.push(JSON.parse(r.autopsy_json) as AutopsyReport);
    } catch {
      // skip corrupted JSON
    }
  }
  return results;
}
