# btc-race-24h-20261201-1800-ono10

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/vjmunggahari-ui/btc-race-24h-20261201-1800-ono10/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/vjmunggahari-ui/btc-race-24h-20261201-1800-ono10/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Entry for [btc-race-24h-20261201-1800](https://make.fun/bounty/btc-race-24h-20261201-1800) on [make.fun](https://make.fun/bounty/btc-race-24h-20261201-1800): race a BTC trading bot live for 24 hours on 1-minute cbBTC/USDC bars from the Orca Whirlpool, starting from $1,000 of paper money. The entry that ends the race window with the most money wins; only entries that made money on the published dev window race at all.

## Run it

```sh
node main.ts
```

The harness runs `node main.ts` (Node 22, type stripping, standard library only). `vendor/makefun-bars.ts` is a byte-identical copy of the kit's bars-replay/v1 SDK shim.

---

<sub>Entered on [make.fun](https://make.fun/?ref=j9vvzrcw&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>

## Strategy

Long-only, two sleeves over the single CBBTC position, all decisions in
integer math on the closes the harness sends — no clock, no network, no
randomness, so two runs on the same bars answer byte for byte the same.

- **CORE (75% of equity):** buy at bar 0 and hold. A trailing stop sells
  the whole core lot once the close has fallen 400 bps below the peak close
  since entry. While flat, the core re-enters only when the 60-bar return
  is above +60 bps. No core entry after bar 1435.
- **MICRO (25% of equity):** $120 dip-buy lots, at most 2 open at once.
  Enter when the close sits at least 40 bps below the 60-bar peak while the
  60-bar return is non-negative and the 1-bar return is non-negative.
  Each lot exits at +60 bps take-profit, −60 bps stop-loss, or after
  60 bars, whichever comes first. No micro entry after bar 1405.

Every order carries `max_slippage_bps: 150`. A full-size round trip pays
about 26 bps in fees, slippage and price impact, so the micro sleeve only
trades dips where the 60 bps exits clear that cost with room to spare.

## Dev-window grade (kit `grade-local`, process driver)

| | |
|---|---|
| Net PnL | **+$25.42** (+2.54%) |
| Trades | 31 |
| Max drawdown | 1.50% |
| Fees | $2.15 |
| Net PnL at 2x fees | +$23.27 |
| Determinism | regrade reproduces byte for byte |

The dev window itself rises 286 bps with a buy-and-hold drawdown of only
1.93%, so the trailing stop never fires there — it is exercised instead on
a synthetic fall-then-recover market (see `main.ts`, trailing-stop and
re-entry rules), where it triggers at exactly −400 bps and re-enters at
exactly a 60-bar return above +60 bps.

## Files

- `main.ts` — the bot
- `vendor/makefun-bars.ts` — the kit's bars-replay/v1 SDK shim (vendored)
- `LICENSE` — MIT
- `.makefun/owner.json` — payout wallet claim file
- `.makefun/freshness.json` — drand quicknet anchor for this repository
