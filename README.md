# Reserve Rider — Solana memecoin paper-trading bot

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/AndhyzVancukers/solana-sprint-bot/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/AndhyzVancukers/solana-sprint-bot/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for the [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) bounty on [make.fun](https://make.fun). It trades 10 SOL of paper money on a replay of pump.fun bonding-curve data, chasing the coins whose real SOL reserves are building on buy-side flow, and riding them with a trailing stop.

## How it works

A memecoin's price follows the SOL flowing into its bonding curve, so the bot watches
each coin's lifetime buy/sell flow and enters young coins (5–120 trades) once the
1%-of-real-reserves size cap lets it in. Most coins round-trip back down, so every
position has a take-profit, a stop-loss, a trailing stop that arms once the coin is
up 30%, and a maximum hold time. Two tiers share the 5 position slots:

- **Alpha (2 slots, 0.20 SOL):** coins with at least 60% buy-side volume. 10x
  take-profit, 50% stop-loss, 35% trailing stop, up to ~3.6 h hold — built to
  catch a moonshot.
- **Breadth (3 slots, 0.02 SOL):** any young coin the cap lets in, with quick
  exits (1.5x / 20% stop / 25% trail). Tiny stakes keep the per-trip cost small
  while the round trips pile up past the 20-distinct-mints minimum.

All price comparisons are integer math on reserve ratios, so the bot is fully
deterministic: no clock, no randomness, no environment reads.

## Run it

`main.ts` is the entrypoint (Node 22, run as `node main.ts`); the replay shim
is vendored at `vendor/makefun-bot.ts`. Grade it locally with the bounty kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

## Files

- `main.ts` — the strategy (authored in agent sessions; see the transcripts)
- `vendor/makefun-bot.ts` — the kit's replay shim, copied unchanged
- `.makefun/owner.json` — the claim file naming the entry's payout wallet
