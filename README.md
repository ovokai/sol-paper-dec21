# Hourly SOL/USDC Paper Trading Challenge (Dec 21)

[![competition](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/ovokai/sol-paper-dec21/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/ovokai/sol-paper-dec21/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

A deterministic hourly paper-trading bot for the
[Hourly SOL/USDC Paper Trading Challenge (Dec 21)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
on make.fun. It speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout:
single file (`main.ts`), zero dependencies, Node 22 standard library only.

## Strategy

Dip-buying mean reversion across the 7-symbol universe, picked over a
cross-sectional momentum variant by backtest on the kit's dev window
(136 hourly bars, $10,000 paper capital, fees/slippage/price impact modelled,
orders filling at the next bar's open):

- Momentum (top 3 by trailing 12-bar return, rebalance every 12 bars):
  net PnL -$150, max drawdown 4.6%. Buy-and-hold: -$869, drawdown 10.9%.
- Dip-buying (this bot): net PnL +$499, max drawdown 5.5%, 36 trades.
  In-sample numbers, not a live expectation.

Rules: buy the deepest dips (close >1.5% below its close 6 bars ago), at most
4 positions, each sized to at most 24.5% of equity; sell at +2.5% over cost,
-6% under cost, or after 30 bars held. A fallback guarantees the 8-trade
minimum if no dip has triggered by scored bar 40.
