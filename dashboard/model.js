// The radar's model, one file run by both sides: main.ts loads it to build board.json, and this page loads it to
// price every row again from the snapshot's own figures and compare. What it holds:
//   groupOf()    which of the 758 protocols are pre-token (ranked), which trade (comps) and which are set aside
//   features()   what the models read: ln TVL, 7-day growth, years listed with no token, chains, category
//   price()      value if it launches (fitted multiple x TVL) x token odds x the two stated haircuts = implied value
//   economics()  the money of a farm plan: expected drop, fees, net, the T-bill it must beat, and the verdict
// The fitted coefficients (terms, categories, beta) come from lib/learn.ts, which fits them held-out; they are
// written into data.js, so the page prices with the very numbers main.ts used. No protocol name is special cased.
(function (root) {
  'use strict';
  const HAIRCUT = 0.5;
  const DAY_MS = 86400000;

  // ---- what a protocol is: every protocol lands in exactly one group --------------------------------------
  const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
  const BRIDGES = new Set(['Bridge', 'Canonical Bridge']);
  const STAKING = new Set(['Liquid Staking', 'Liquid Restaking', 'Restaked BTC']);
  const WRAPPED_WORDS = /\b(wrapped|staked|staking)\b/i;
  const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)/;
  /** Curators and allocators run vaults on other protocols, so their TVL is also counted in those protocols. */
  const DOUBLE_COUNTED = /curator|allocator/i;

  /** The record shows no token at all: no market cap, no CoinGecko id, no ticker. */
  const isPreToken = (p) => p.mcap_usd === null && p.gecko_id === null && p.symbol === null;

  /** The house's reason to set a protocol aside (a bridged, staked, exchange, versioned or wrapped product), or null. */
  function setAsideReason(p) {
    if (p.category !== null && BRIDGES.has(p.category)) return 'bridge';
    if (p.category !== null && STAKING.has(p.category)) return 'staking';
    if (p.category === 'CEX' || EXCHANGE_PREFIX.test(p.name)) return 'exchange';
    if (VERSIONED.test(p.name)) return 'versioned';
    if (WRAPPED_WORDS.test(p.name)) return 'wrapped';
    return null;
  }
  /** A peer's token, if it has one, is its own. */
  const isPeer = (p) => setAsideReason(p) === null;

  /** The one group a protocol belongs to: a token on record first, then the set-aside reasons, then the ranked tiers. */
  function groupOf(p, floorUsd, watchlist) {
    if (!isPreToken(p)) return isPeer(p) && p.mcap_usd !== null && p.mcap_usd > 0 ? 'comp' : 'rec';
    if (watchlist.has(p.slug)) return 'watch';
    const reason = setAsideReason(p);
    if (reason !== null) return reason === 'wrapped' ? 'versioned' : reason;
    return p.tvl_usd >= floorUsd ? 'off' : 'early';
  }

  // ---- what the models read ---------------------------------------------------------------------------
  /** Whole days from the listing date to the snapshot date, or null when either is absent or bad. */
  function ageDays(asOf, listedAt) {
    if (listedAt === null) return null;
    const a = Date.parse(asOf + 'T00:00:00Z');
    const b = Date.parse(listedAt + 'T00:00:00Z');
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return Math.max(0, Math.floor((a - b) / DAY_MS));
  }

  /** The features of one protocol. medianYears stands in for a missing listing date; kin comes from the caller. */
  function features(p, asOf, medianYears, kin) {
    const a = ageDays(asOf, p.listed_at);
    return {
      slug: p.slug,
      lnTvl: Math.log(p.tvl_usd / 1e8), // ln(TVL / $100M)
      growth: Math.max(-30, Math.min(60, p.change_7d ?? 0)) / 100, // 7-day change, capped at -30% to +60%
      ageYears: a === null ? medianYears : Math.min(a, 1825) / 365, // years listed with no token, capped at 5
      lnChains: Math.log(Math.max(1, p.chains.length)),
      cat: p.category ?? '',
      kin,
      listed: p.listed_at,
    };
  }

  /** One row of the design matrix: an intercept, then each kept term (a category is one column per category). */
  function design(f, terms, cats) {
    const r = [1];
    for (const t of terms) {
      if (t === 'size') r.push(f.lnTvl);
      else if (t === 'growth') r.push(f.growth);
      else if (t === 'age') r.push(f.ageYears);
      else if (t === 'chains') r.push(f.lnChains);
      else if (t === 'kin') r.push(f.kin);
      else for (const c of cats) r.push(f.cat === c ? 1 : 0);
    }
    return r;
  }
  function dot(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
  }
  const sigmoid = (z) => 1 / (1 + Math.exp(-z));
  /** ln(market cap / TVL) the value fit predicts. */
  const lnMultiple = (fit, f) => dot(design(f, fit.terms, fit.cats), fit.beta);
  /** The chance a peer like this records a token, from the odds fit. */
  const tokenOdds = (fit, f) => sigmoid(dot(design(f, fit.terms, fit.cats), fit.beta));

  /**
   * The odds fit's logit, split by term: each kept term's coefficient times this protocol's own figure (kin at 0,
   * as price() uses it). The parts add up to the logit, and odds = 1 / (1 + e^-logit). This is where years listed
   * with no token and 7-day growth move a row's implied value.
   */
  function oddsParts(fit, f) {
    const x = design(Object.assign({}, f, { kin: 0 }), fit.terms, fit.cats);
    const parts = [{ term: 'base', logit: fit.beta[0] }];
    let i = 1;
    for (const t of fit.terms) {
      if (t === 'category') {
        let s = 0;
        for (let k = 0; k < fit.cats.length; k++, i++) s += x[i] * fit.beta[i];
        parts.push({ term: t, value: f.cat, logit: s });
      } else {
        parts.push({ term: t, value: x[i], coef: fit.beta[i], logit: x[i] * fit.beta[i] });
        i++;
      }
    }
    return parts;
  }

  /**
   * The implied value of one pre-token protocol.
   *   launch  = TVL x exp(lnMultiple)            what the token would be worth at its peers' multiple
   *   odds    = tokenOdds with kin set to 0      kin may mean a sibling's token covers it: no launch to wait for
   *   implied = launch x odds x haircuts          x0.5 for curators (TVL counted twice), x0.5 off-list (a child)
   * low and high are the P25 and P75 of the value fit's held-out errors (q), applied the same way.
   */
  function price(p, tier, f, valueFit, oddsFit, q) {
    const multiple = Math.exp(lnMultiple(valueFit, f));
    const launch = p.tvl_usd * multiple;
    const odds = tokenOdds(oddsFit, Object.assign({}, f, { kin: 0 }));
    const doubleCount = DOUBLE_COUNTED.test(p.category ?? '') ? HAIRCUT : 1;
    const offList = tier === 'off-list' ? HAIRCUT : 1;
    const adj = doubleCount * offList;
    const implied = Math.max(1, Math.round(launch * odds * adj));
    const low = Math.max(1, Math.min(implied, Math.round(launch * Math.exp(q.p25) * odds * adj)));
    const high = Math.max(implied, Math.round(launch * Math.exp(q.p75) * odds * adj));
    return { multiple, launch, odds, doubleCount, offList, implied, low, high };
  }

  // ---- the money of a farm plan -----------------------------------------------------------------------
  const ECON = { drop_share: 0.07, weeks: 12, tbill: 0.04, friction: 0.001, fixed_txs: 7, min_net: 10, plan_share: 0.0002, plan_min: 250, plan_max: 5000, hours_fixed: 0.75, hours_per_week: 1 / 6 };
  /** Rough cost of one transaction in US dollars, by chain: a fixed table, not a price feed. */
  const GAS_USD = {
    Ethereum: 6, Solana: 0.02, Binance: 0.2, Base: 0.15, Arbitrum: 0.2, Optimism: 0.15, Polygon: 0.05, Avalanche: 0.3,
    Linea: 0.2, Scroll: 0.2, Blast: 0.15, Mantle: 0.1, Unichain: 0.1, Sonic: 0.05, 'Hyperliquid L1': 0.05, Sui: 0.05, Aptos: 0.05, Tron: 0.5, Ton: 0.05,
    Bitcoin: 3, Monad: 0.05, 'Robinhood Chain': 0.1, Plasma: 0.05, Ripple: 0.01, Fantom: 0.05, Berachain: 0.05, xDai: 0.01, Arc: 0.05, Celo: 0.02, 'zkSync Era': 0.2, Cardano: 0.2,
    Ink: 0.05, 'World Chain': 0.05, Manta: 0.05, Starknet: 0.05, Ronin: 0.02, Kava: 0.02, Klaytn: 0.02, Flare: 0.02, RISE: 0.02, Fluent: 0.02, 'Reya Network': 0.02, Strato: 0.05,
    Stellar: 0.001, Algorand: 0.001, Proton: 0.001, Qubic: 0.001, Provenance: 0.01, Noble: 0.01, XION: 0.01, Bittensor: 0.01, Tempo: 0.01, Canton: 0.1,
    BSquared: 0.1, RSK: 0.1, Stacks: 0.1, Mezo: 0.05,
  };
  const GAS_UNKNOWN_USD = 1;
  /** The default deposit: 0.02% of the pool, so it never moves it, between $250 and $5,000. */
  function planSize(tvl) {
    const raw = Math.round((tvl * ECON.plan_share) / 50) * 50;
    return Math.min(ECON.plan_max, Math.max(ECON.plan_min, raw));
  }
  /** The chain to use: the cheapest of the first three, when its gas is under half of the first's. */
  function chainFor(p) {
    const gasOn = (c) => GAS_USD[c] ?? GAS_UNKNOWN_USD;
    const first = p.chains[0] ?? 'its main chain';
    const cheapest = p.chains.slice(0, 3).filter((c) => c in GAS_USD).reduce((best, c) => (gasOn(c) < gasOn(best) ? c : best), first);
    const chain = gasOn(cheapest) < gasOn(first) / 2 ? cheapest : first;
    return { chain, gasTx: gasOn(chain), first };
  }
  const BTC_CHAINS = new Set(['Bitcoin', 'BSquared', 'RSK', 'Stacks', 'Mezo']);
  /** The money in a step: cents under a dollar, whole dollars above. */
  function usd(n) {
    const a = Math.abs(n);
    const s = a < 1 ? a.toFixed(2) : a >= 1e9 ? (a / 1e9).toFixed(2) + 'B' : a >= 1e6 ? (a / 1e6).toFixed(1) + 'M' : String(Math.round(a)).replace(/\B(?=(\d{3})+$)/g, ',');
    return (n < 0 ? '-' : '') + '$' + s;
  }
  /** Each category's entry step and weekly step; the first match wins. a is the asset: BTC on Bitcoin rails, else USDC. */
  const ACTIONS = [
    [/^chain$/i, (n, c, k, a) => 'Bridge ' + usd(k) + ' of ' + a + ' to ' + n + ' through its official bridge and put it to work in one of its native apps.', 'Make one transaction on the network, such as a swap or a stake.'],
    [/restak|collateral market/i, (n, c, k) => 'Deposit ' + usd(k) + ' of a restakable asset (an ETH or BTC staking token) into ' + n + ' on ' + c + ' and keep the receipt.', 'Check the vaults and operators your deposit backs, and move it if one is slashed or paused.'],
    [/^cdp/i, (n, c, k, a) => 'Lock ' + usd(k) + ' of ' + a + ' as collateral in ' + n + ' on ' + c + ' and mint a small amount of its stablecoin, well under the liquidation line.', 'Repay part of the debt and mint again, so the position shows activity.'],
    [/perp|derivative|option|basis/i, (n, c, k, a) => 'Deposit ' + usd(k) + ' of ' + a + ' as margin on ' + n + ' (' + c + ') and open one small position at 1x leverage.', 'Open and close one small trade, so the account shows real trading volume.'],
    [/uncollateral|credit/i, (n, c, k, a) => 'Supply ' + usd(k) + ' of ' + a + ' to a ' + n + ' lending pool on ' + c + ' and keep the receipt token.', "Check the pool's health and top up or rebalance if the rate changes."],
    [/lend|borrow|collateral/i, (n, c, k, a) => 'Supply ' + usd(k) + ' of ' + a + ' to ' + n + ' on ' + c + ', then borrow a small stable amount against it.', 'Repay and re-borrow a small amount, so both supply and borrow activity are counted.'],
    [/curator|allocator/i, (n, c, k, a) => 'Deposit ' + usd(k) + ' of ' + a + ' into a ' + n + ' vault on ' + c + '. The vault lends it on to other markets, so check which ones first.', 'Check the vault allocation page and add a small top-up.'],
    [/leveraged|yield|aggregator|farm|vault|staking pool/i, (n, c, k) => 'Deposit ' + usd(k) + " of the vault's base asset into " + n + ' on ' + c + ' and keep the vault shares.', 'Compound or rebalance once, as the vault allows.'],
    [/dex|amm|liquidity/i, (n, c, k) => 'Add ' + usd(k) + ' of liquidity to ' + n + "'s deepest stable pool on " + c + ' and keep the LP token.', 'Make one swap through the pool and re-center the range if it drifted.'],
    [/rwa|treasury|real/i, (n, c, k) => 'Mint ' + usd(k) + ' of ' + n + "'s yield asset on " + c + '; check whether the app asks for identity checks first.', 'Check the yield accrual and the redemption window.'],
    [/payment|card/i, (n, c, k, a) => 'Load ' + usd(k) + ' of ' + a + ' into ' + n + ' on ' + c + ' and make one real payment or transfer with it.', 'Make one small payment through the app.'],
    [/stable/i, (n, c, k) => 'Mint or deposit ' + usd(k) + ' through ' + n + ' on ' + c + ' and hold the resulting stable asset.', "Move a small amount through the protocol's own transfer or savings feature."],
    [/predict|bet|gam/i, (n, c, k) => 'Fund ' + usd(k) + ' on ' + n + ' (' + c + ') and place one small position in an open market.', 'Place one more small position in a new market.'],
    [/insur|cover/i, (n, c, k) => 'Buy ' + usd(k) + ' of cover from ' + n + ' on ' + c + ' for the cheapest listed risk.', 'Renew or extend the cover if it is about to lapse.'],
    [/./, (n, c, k, a) => 'Deposit ' + usd(k) + ' of ' + a + ' into ' + n + ' on ' + c + ' through its main app page and keep the receipt.', 'Make one more small qualifying action in the app, such as a deposit, a swap or a vote.'],
  ];

  /**
   * A protocol's farm plan as seven steps, each an action with its cost and its time. Its transactions add up to the
   * fees economics() charges: 1 to fund the wallet, 3 to enter, 1 a week, 3 to exit (weeks + ECON.fixed_txs).
   */
  function farmSteps(p, ch, deposit, weeks, m, implied, odds) {
    const g = ch.gasTx;
    const a = BTC_CHAINS.has(ch.chain) || /btc/i.test(p.category ?? '') ? 'BTC' : 'USDC';
    const act = ACTIONS.find((x) => x[0].test(p.category ?? ''));
    const d = p.change_7d;
    const choice = ch.chain !== ch.first ? ' The record lists ' + ch.chain + ' among its first chains and its gas is under half of ' + ch.first + "'s, so confirm the app runs there before you send funds." : '';
    const move = d === null ? '' : d >= 10 ? ' Its TVL rose ' + d.toFixed(0) + '% in the last 7 days, so expect busier pages and higher fees.' : d <= -10 ? ' Its TVL fell ' + Math.abs(d).toFixed(0) + '% in the last 7 days: find out why before you deposit.' : '';
    return [
      'Open a fresh wallet that holds only the farm funds, send it ' + usd(deposit + m.fees) + ' on ' + ch.chain + ' (the ' + usd(deposit) + ' deposit plus ' + usd(m.fees) + ' of fees), and keep the seed phrase offline. Cost: about ' + usd(g) + ' to move the funds in. Time: 10 minutes.' + choice,
      'Read ' + p.name + "'s own docs and app for a points, rewards or season page before you deposit, and leave the app if it asks for a seed phrase. Cost: free. Time: 10 minutes." + move,
      act[1](p.name, ch.chain, deposit, a) + ' Cost: ' + usd(deposit) + ' of capital (returned when you exit, less friction) and about ' + usd(g * 3) + ' of gas for approve, deposit and one check. Time: 15 minutes.',
      'Every week, repeat one action. ' + act[2] + ' Cost: about ' + usd(g) + ' of gas a week, ' + usd(g * weeks) + ' over ' + weeks + ' weeks. Time: 10 minutes a week.',
      'Keep the position open for ' + weeks * 7 + ' days, so it is counted in more than one snapshot. Cost: the ' + usd(deposit) + ' stays locked in the position and misses ' + usd(m.tbill) + ' that a T-bill would pay. Time: ' + weeks * 7 + ' days.',
      'Before you withdraw, claim anything only from the link the app itself publishes, then revoke the token approvals you gave it. Cost: about ' + usd(g * 3) + ' of gas. Time: 15 minutes.',
      'Economics: expected drop ' + usd(m.drop) + ' (' + Math.round(ECON.drop_share * 1000) / 10 + '% of the ' + usd(implied) + ' implied value, which already holds the ' + Math.round(odds * 100) + '% token odds, times your share of the pool) against ' + usd(m.fees) + ' of fees, so ' + usd(m.net) + ' net, ' + usd(m.net / m.hours) + ' an hour over ' + m.hours.toFixed(1) + ' hours. Verdict ' + m.verdict + '. Estimates from the snapshot: no token or airdrop is promised.',
    ];
  }

  /**
   * expected drop = drop share x implied value x deposit / (TVL + deposit)
   * fees          = gas per transaction x (weeks + 6 transactions) + 0.1% of the deposit in swap friction
   * net           = drop - fees, against a T-bill = deposit x rate x weeks / 52 on the same money
   * FARM when net beats the T-bill, MARGINAL when net clears $10 but not the T-bill, SKIP when it is under $10.
   */
  function economics(deposit, tvl, implied, gasTx, weeks, dropShare, tbillRate) {
    const drop = (dropShare * implied * deposit) / (tvl + deposit);
    const fees = gasTx * (weeks + ECON.fixed_txs) + ECON.friction * deposit;
    const net = drop - fees;
    const tbill = (deposit * (tbillRate ?? ECON.tbill) * weeks) / 52;
    const hours = ECON.hours_fixed + weeks * ECON.hours_per_week;
    return { drop, fees, net, tbill, hours, verdict: net < ECON.min_net ? 'SKIP' : net > tbill ? 'FARM' : 'MARGINAL' };
  }

  root.RadarModel = { HAIRCUT, DOUBLE_COUNTED, ECON, GAS_USD, isPreToken, setAsideReason, isPeer, groupOf, ageDays, features, design, dot, sigmoid, lnMultiple, tokenOdds, oddsParts, price, planSize, chainFor, economics, usd, farmSteps };
})(globalThis);
