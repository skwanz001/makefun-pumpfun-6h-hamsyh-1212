# Second-Wave Ledger

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/skwanz001/makefun-pumpfun-6h-hamsyh-1212/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/skwanz001/makefun-pumpfun-6h-hamsyh-1212/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A pump.fun paper-trading bot for make.fun's
[Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
bounty. `main.ts` (Node 22, standard library only, no dependencies)
speaks the replay protocol: it reads the `hello` message and each
`batch` of chain events on stdin and answers every batch with `orders`
for that `slot`.

## Strategy

Most fresh coins die quietly, and the first frantic minute is usually a
few wallets passing the bag around. This bot waits for the second wave:
a young coin that already pulled at least 10 SOL into its curve, has not
yet doubled from first sight, and suddenly gets a broad burst of many
distinct *small* buyers (at least 10 distinct buyers, at least 3 SOL net
buy flow in about a minute, average buy at most 0.5 SOL, no single buy
above a quarter of the flow, sells at most a quarter of flow). Whale-led
bursts and already-doubled coins tested consistently negative on the
dev window, however strong the headline flow looked.

Exits are mechanical: stop at -18%, bank half at +40%, trail the rest
22% below its peak once up 25%, and free the position slot after about
12 minutes (or about 3 minutes sideways). Orders are capped just under
the harness limit of 1% of real reserve. Tiny paced probe round trips
on near-miss coins keep the 20-coin guardrail safe without betting the
book on them. Everything is deterministic — no clocks, no randomness —
so the two graded runs produce byte-identical action logs.

## Run it

```sh
node main.ts   # then feed it hello/batch lines on stdin
```
