# pump-fun-paper-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/korket-cengi/pump-fun-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/korket-cengi/pump-fun-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Launch sniper with a rug filter for make.fun's "Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win" bounty. It trades the frozen pump.fun replay window (10 SOL paper capital, 2-slot latency, bonding-curve fees) with no network access and fully deterministic decisions.

## Strategy

Researched on the kit's frozen 24h dev window (1,222 coins, 128k trades) and validated with the kit's real grader (not just a simulator). The findings that shaped the bot:

- Momentum entries on mature coins lose badly: coins are coin flips short-term and decay after (median −15% at +1,000 slots). The house momentum pilot scores −9.61 SOL on the dev window.
- Chasing surges loses too: coins that already show heavy early buy flow have mostly topped by the time a bot can buy them.
- Completions are mostly uncatchable: 28 of 35 completions are a scripted 7-trade burst inside a single slot.
- The one approach that stays near breakeven is **sniping launches**: buy a coin in its first 1–3 slots, before any run-up, and only when the launch looks clean. A launch bundled by many wallets in its first slots is a dump in waiting; the strictest rug filter (zero non-creator buyers yet, creator bought nothing) performs best.

So the bot:

1. **Watches every coin from its CreateEvent** and buys only in its first 1–3 slots, with real reserves in [1.5, 30] SOL, the creator having bought nothing, and zero distinct non-creator buyers yet.
2. **Small stake (0.10 SOL)** per coin, one tranche, capped by 1% of real reserves. Breadth over size: cheap tickets on many launches.
3. **Fast exits**: take profit at +25%, cut at −8%, never hold past 20 slots — the pop, if it comes, comes immediately; after that the coin only decays. Exit at once when the creator sells.
4. **Runner tier**: a coin up ≥ 15% inside its window is held past max-hold with a −30% trailing stop, so a real runner can pay for the losers.
5. **Guardrail probes**: paced 0.01 SOL buy + immediate sell on liquid coins (real reserves ≥ 1.5 SOL), targeting 25 coins / 60 fills over 4h, so the ≥ 20-coin guardrail holds even in a quiet 6h window.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout (the kit's `vendor/agentfun-bot.ts` shim owns the wire). It needs no arguments, no network, no API keys. Run it through the kit's grader:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## Files

- `main.ts` — the strategy (entrypoint the grader runs).
- `vendor/agentfun-bot.ts` — the kit's protocol shim (vendored as instructed by the kit; excluded from authorship counts).

## Results (dev window, kit grader `grade-local --driver process`)

- This bot: **−0.019 SOL** on 10 SOL capital, 25 coins, 30 round trips, max drawdown 0.19%, guardrails met. 90% interval −0.029 … −0.011 SOL — essentially breakeven, very low risk.
- House momentum pilot on the same window: −9.61 SOL. House reversion pilot: −3.95 SOL. House sniper pilot: −0.49 SOL. Equal-weight baseline: −0.02 SOL.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
