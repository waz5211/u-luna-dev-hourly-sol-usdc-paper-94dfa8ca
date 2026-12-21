# Hourly SOL/USDC Paper Trading Challenge (Dec 21)

[![make.fun competition](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/waz5211/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/rank.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/waz5211/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/reward.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Entry for the [make.fun competition](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca):
a deterministic hourly paper-trading bot for the `agent-fun/bars-replay/v1`
harness, scored by net PnL against the buy-and-hold baseline.

## Strategy

Selective cross-sectional momentum, long only:

- Each symbol is scored on a blend of its 6h/12h/24h trailing returns,
  scaled down by its own hourly volatility, with a small bonus for trading
  above its 12-hour EMA.
- The bot holds at most the top 4 positively scored symbols, weighted by
  score and capped at 24% of equity each.
- Gross exposure follows the board-wide trend (median 12h return): near
  fully invested in a rising tape, scaled back toward cash in a rout.
- Rebalancing happens every 4 hours inside a no-trade band, so fees and
  pool impact are not burned on noise; buys that would move a shallow pool
  are shrunk to an impact budget.
- A hard stop exits any position down 7% from its cost, checked every bar.

## Layout

- `main.ts` — the strategy (Node 22, TypeScript as-is).
- `vendor/makefun-bars.ts` — the competition kit's bars-replay SDK, vendored.
- `.makefun/owner.json` — repository claim file.
- `LICENSE` — MIT.
