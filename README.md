# Tidepool — Solana 1H Bar Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/waz5211/u-bryanphan-solana-1h-bar-paper-fa2d5333/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/waz5211/u-bryanphan-solana-1h-bar-paper-fa2d5333/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-forward-72h`, ranked by net PnL). Entry page:
https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333

## Strategy

Tidepool is a trend-gated rotation bot. For each symbol it estimates drift
from 3h/8h/20h log returns (per-hour, volatility-discounted) and only holds
names whose drift clears a hurdle, with a positive 3h return, a solidly
positive 8h return, and price above its trailing 20h mean — a combination
downtrend bounces rarely produce. Total exposure is gated by market breadth
(the median asset's 8h return): up to 72% when breadth is strong, about half
when it is mildly positive, and cash when it is not. Positions are sized by
drift (max 24% each, top 3 names), rotated at most every 6 bars through an
8%-of-equity deadband to limit fees, and cut entirely if down more than 2.2%
from cost with non-positive drift. On the kit's dev window (a broad
downtrend) it returned about -2.3% against buy-and-hold's -8.7%.

The bot is a pure function of the bars it receives: no clock, no randomness,
no network. `main.ts` speaks the `agent-fun/bars-replay/v1` protocol via the
vendored shim in `vendor/makefun-bars.ts`.

## License

MIT — see [LICENSE](LICENSE).
