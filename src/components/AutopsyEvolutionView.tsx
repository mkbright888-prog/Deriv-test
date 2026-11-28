import React from 'react';
import type { AutopsyReport, EvolutionRule } from '../types';

interface AutopsyEvolutionViewProps {
  autopsies: AutopsyReport[];
  rules: EvolutionRule[];
}

export const AutopsyEvolutionView: React.FC<AutopsyEvolutionViewProps> = ({
  autopsies,
  rules,
}) => {
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      {/* Left: Step-by-Step Post-Trade Autopsies */}
      <section className="lg:col-span-7 space-y-4">
        <div className="rounded border border-slate-800/90 bg-[#0F1523] p-4">
          <h2 className="text-base font-semibold text-slate-100">
            Agent 38 Step-by-Step Trade Autopsies
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Triggered automatically the moment any Deriv contract settles—dissecting entry/exit ticks and assigning accountability across all 40 agents.
          </p>
        </div>

        {autopsies.length === 0 ? (
          <div className="rounded border border-slate-800/90 bg-[#0F1523] p-8 text-center text-xs text-slate-400">
            No settled syndicate trades dissected yet. Execute a trade via the War Room or EV Matrix—Agent 38 will dissect it immediately upon settlement.
          </div>
        ) : (
          autopsies.map((a, idx) => {
            const won = a.outcome === 'WON';
            return (
              <div
                key={`${a.contractId}_${a.createdAt}_${idx}`}
                className="rounded border border-slate-800/90 bg-[#0F1523] p-4 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
                  <div className="flex items-center gap-2 text-xs">
                    <span className="font-mono font-semibold text-slate-100">
                      Contract #{a.contractId}
                    </span>
                    <span className="text-slate-500">·</span>
                    <span className="font-medium text-slate-200">
                      {a.symbol} {a.contractType}
                    </span>
                    <span className="text-slate-500">·</span>
                    <span className="font-mono text-slate-400">
                      {new Date(a.createdAt).toISOString().slice(11, 19)} UTC
                    </span>
                  </div>
                  <div
                    className={`font-mono text-xs font-bold tabular-nums ${
                      won ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {a.outcome} ({won ? '+' : ''}${a.pnl.toFixed(2)})
                  </div>
                </div>

                <ol className="space-y-1.5 text-xs text-slate-200">
                  {a.steps.map((step, i) => (
                    <li key={i} className="leading-relaxed">
                      {step}
                    </li>
                  ))}
                </ol>

                {a.newRule && (
                  <div className="rounded border border-slate-800 bg-[#0A0E17] p-3 text-xs">
                    <div className="font-semibold text-amber-400">
                      Agent 39 Synthesized Adaptation Rule
                    </div>
                    <div className="mt-1 text-slate-200">{a.newRule.ruleText}</div>
                    <div className="mt-1 font-mono text-[11px] text-slate-400">
                      Trigger: {a.newRule.triggerCondition}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </section>

      {/* Right: Permanent Evolution Rules Registry */}
      <section className="lg:col-span-5 space-y-3">
        <div className="rounded border border-slate-800/90 bg-[#0F1523] p-4">
          <h2 className="text-base font-semibold text-slate-100">
            Agent 39 Permanent Evolution Rules
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Injected into every War Room pre-trade prompt by Agent 32 so the syndicate never repeats a mistake.
          </p>
        </div>

        <div className="divide-y divide-slate-800/80 rounded border border-slate-800/90 bg-[#0F1523]">
          {rules.map((r, idx) => (
            <div key={`${r.id}_${idx}`} className="p-4 text-xs">
              <div className="mb-1 flex items-center justify-between text-[11px] text-slate-400 font-mono">
                <span>
                  Rule #{r.id} · {r.symbol} · {r.contractType}
                </span>
                <span>{new Date(r.createdAt).toISOString().slice(0, 10)}</span>
              </div>
              <p className="leading-relaxed text-slate-100">{r.ruleText}</p>
              <div className="mt-1.5 font-mono text-[11px] text-amber-400/90">
                Condition: {r.triggerCondition}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
