import React, { useState } from 'react';
import type { AgentProfile, AgentVote } from '../types';

interface AgentsMatrixViewProps {
  agents: AgentProfile[];
  latestVotes: AgentVote[];
}

const SQUAD_LABELS: Record<number, string> = {
  0: 'All 40 Agents',
  1: 'Squad 1 · Scanners',
  2: 'Squad 2 · Technical',
  3: 'Squad 3 · Strategists',
  4: 'Squad 4 · Risk & Macro',
  5: 'Squad 5 · Consensus & Exec',
  6: 'Squad 6 · Digits Quants',
  7: 'Squad 7 · Options Veterans',
  8: 'Squad 8 · External & Memory',
  9: 'Squad 9 · War Room & Autopsy',
};

export const AgentsMatrixView: React.FC<AgentsMatrixViewProps> = ({ agents, latestVotes }) => {
  const [selectedSquad, setSelectedSquad] = useState<number>(0);

  const voteMap = new Map<number, AgentVote>();
  for (const v of latestVotes) {
    voteMap.set(v.agentId, v);
  }

  const filtered =
    selectedSquad === 0 ? agents : agents.filter((a) => a.squadNumber === selectedSquad);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-slate-800/90 bg-[#0F1523] p-4">
        <div>
          <h2 className="text-base font-semibold text-slate-100">
            40-Agent Syndicate Roster & Live Credibility Weights
          </h2>
          <p className="text-xs text-slate-400">
            Credibility scores (0.10–2.50) update automatically in SQLite after every trade settlement via Agent 39.
          </p>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {Object.entries(SQUAD_LABELS).map(([numStr, label]) => {
            const num = Number(numStr);
            return (
              <button
                key={num}
                type="button"
                onClick={() => setSelectedSquad(num)}
                className={`rounded px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  selectedSquad === num
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'border border-slate-800 bg-[#0A0E17] text-slate-300 hover:bg-slate-800'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="overflow-x-auto rounded border border-slate-800/90 bg-[#0F1523]">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-slate-800 text-slate-400">
              <th className="px-4 py-3 font-medium">ID</th>
              <th className="px-3 py-3 font-medium">Agent & Persona</th>
              <th className="px-3 py-3 font-medium">Squad</th>
              <th className="px-3 py-3 font-medium">Primary LLM</th>
              <th className="px-3 py-3 font-medium text-right">Weight</th>
              <th className="px-3 py-3 font-medium text-right">W / L</th>
              <th className="px-4 py-3 font-medium">Latest Vote & Reasoning</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {filtered.map((a) => {
              const vote = voteMap.get(a.agentId);
              return (
                <tr key={a.agentId} className="hover:bg-slate-800/25">
                  <td className="px-4 py-3 font-mono font-semibold text-amber-400 tabular-nums">
                    #{a.agentId}
                  </td>
                  <td className="px-3 py-3 max-w-xs">
                    <div className="font-semibold text-slate-100">
                      {a.name}
                      {a.isVetoHolder ? ' · Veto Power' : ''}
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-400">{a.persona}</div>
                  </td>
                  <td className="px-3 py-3 text-slate-300 whitespace-nowrap">
                    S{a.squadNumber} · {a.squadName}
                  </td>
                  <td className="px-3 py-3 font-mono text-slate-300">{a.primaryProvider}</td>
                  <td className="px-3 py-3 text-right font-mono font-semibold tabular-nums text-slate-100">
                    {a.credibilityWeight.toFixed(2)}x
                  </td>
                  <td className="px-3 py-3 text-right font-mono tabular-nums text-slate-300">
                    <span className="text-emerald-400">{a.wins}</span> /{' '}
                    <span className="text-rose-400">{a.losses}</span>
                  </td>
                  <td className="px-4 py-3 max-w-md">
                    {vote ? (
                      <div>
                        <span
                          className={`font-semibold ${
                            vote.isVeto
                              ? 'text-rose-400'
                              : vote.approval
                                ? 'text-emerald-400'
                                : 'text-amber-300'
                          }`}
                        >
                          {vote.isVeto ? 'VETO' : vote.approval ? 'APPROVE' : 'HOLD'} ({vote.confidence}%)
                        </span>
                        <span className="text-slate-500"> · </span>
                        <span className="text-slate-300">{vote.reasoning}</span>
                      </div>
                    ) : (
                      <span className="text-slate-500">Awaiting next War Room cycle</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};
