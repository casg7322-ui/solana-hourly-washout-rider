# Breadth-Gated Washout Rider — Hourly Solana Trading Bot

![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)
![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/casg7322-ui/solana-hourly-washout-rider/rank.svg)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/casg7322-ui/solana-hourly-washout-rider/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)

Entry for the make.fun bounty
[Hourly Solana Trading Bot Challenge (Dec 22)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04):
a deterministic TypeScript bot for the `agent-fun/bars-replay/v1` harness,
trading hourly bars across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF.
Long-only, no leverage, cash by default. Two runs produce byte-identical
action logs: no clock, no randomness, no network, no file writes.

## Strategy

- **Cash is the default seat.** Exposure is capped at 50% of equity across at
  most 3 positions, so a persistent downtrend cannot do buy-and-hold damage.
- **Washout rider (16% seat):** a symbol down at least 6% from its 24h high
  and at least 2.5% over 12h that has actually started bouncing (last 3h up
  more than 0.5%, close above its 5-bar EMA). Capitulation plus confirmation,
  not catching a falling knife on the first green tick.
- **Trend seat (14%):** only with breadth confirmation (at least 4 of 7
  symbols up over 6h), 6h return at least 1.4%, 12h return positive, close
  and fast EMA above the 12-bar EMA.
- **Probe (4%):** mild strength with healthy breadth while fewer than two
  positions are open — cheap information that also keeps the bot active
  enough to clear the minimum-trades guardrail in a quiet window. An
  activity floor probes the strongest symbol if trading has been too quiet.
- **Exits:** hard -2.5% stop at any age; after a 6-bar minimum hold
  (fee-aware, no churn): +4% take profit, 1.2% trailing stop once up more
  than 1.5%, 18-bar time stop if not up 0.5%, trend seats leave on an EMA
  break, washout seats leave into a fading bounce, and positions de-risk if
  12h breadth collapses. Four-bar cooldown per symbol after an exit.

Parameters were chosen for robustness across rolling 72-hour slices of the
dev window (the final window is 3 whole UTC days), not fitted to a single
path: fewer, larger, confirmed seats beat hourly churn after the 10 bps fee
plus 5 bps slippage charged on each side.

## Run

The grader runs `node main.ts`; the bot speaks the bars-replay line protocol
on stdin/stdout via the vendored SDK in `vendor/makefun-bars.ts`.

New to make.fun? Join here: https://make.fun/r/e0ar5hn0

## License

MIT — see `LICENSE`.
