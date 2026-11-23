// Farm plans with the money worked out. A plan is a deposit held for some weeks; its worth is the expected
// share of a token drop, less the fees it costs to get in, stay and get out.
//
//   expected drop = drop share x implied value x deposit / (TVL + deposit)
//   fees          = gas per transaction x (weeks + 6 transactions) + 0.1% of the deposit in swap friction
//   net           = expected drop - fees                    (the verdict is made on this)
//   T-bill        = deposit x 4% a year x weeks / 52        (what the same money earns doing nothing)
//   FARM when net beats the T-bill, MARGINAL when net is positive but does not, SKIP when net is zero or less
//
// The implied value already carries the token odds, so the expected drop is a probability-weighted figure.
// Gas is a fixed table, not a feed. Nothing here says a token or an airdrop will come.

import type { SnapshotProtocol } from './model.ts';
import { M } from './radar-model.ts';

// The plan's figures and money come from dashboard/model.js (ECON, GAS_USD, planSize, chainFor, economics), the
// same code the page runs when a reader changes the deposit, the drop share or the weeks.
export const ECON: Record<string, number> = M.ECON;
export const GAS_USD: Record<string, number> = M.GAS_USD;

export type Verdict = 'FARM' | 'MARGINAL' | 'SKIP';

export interface Money {
  drop: number;
  fees: number;
  net: number;
  tbill: number;
  hours: number;
  verdict: Verdict;
}

export const planSize: (tvl: number) => number = M.planSize;
export const chainFor: (p: SnapshotProtocol) => { chain: string; gasTx: number; first: string } = M.chainFor;
export const economics: (deposit: number, tvl: number, implied: number, gasTx: number, weeks: number, dropShare: number) => Money = M.economics;

export interface Plan {
  chain: string;
  gas_tx_usd: number;
  deposit_usd: number;
  weeks: number;
  txs: number;
  drop_usd: number;
  fees_usd: number;
  net_usd: number;
  tbill_usd: number;
  hours: number;
  verdict: Verdict;
}

/** A protocol's plan at the default settings: the figures and seven steps, each an action with its cost and time. */
export function farmPlan(p: SnapshotProtocol, implied: number, odds: number, _change7d: number | null): { plan: Plan; steps: string[] } {
  const { chain, gasTx, first } = chainFor(p);
  const deposit = planSize(p.tvl_usd);
  const weeks = ECON.weeks;
  const m = economics(deposit, p.tvl_usd, implied, gasTx, weeks, ECON.drop_share);
  const txs = weeks + ECON.fixed_txs;
  // The seven steps come from dashboard/model.js farmSteps(), the code the page ships.
  const steps: string[] = M.farmSteps(p, { chain, gasTx, first }, deposit, weeks, m, implied, odds);
  return {
    plan: {
      chain,
      gas_tx_usd: gasTx,
      deposit_usd: deposit,
      weeks,
      txs,
      drop_usd: round2(m.drop),
      fees_usd: round2(m.fees),
      net_usd: round2(m.net),
      tbill_usd: round2(m.tbill),
      hours: round2(m.hours),
      verdict: m.verdict,
    },
    steps,
  };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
