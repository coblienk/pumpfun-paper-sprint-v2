// Spike rider v2: a paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). Buys fresh launches whose opening tape looks real,
// then lets positions live — no effective take-profit or stop, a 10% trailing
// stop once up 10%, up to 300 slots held — so winners can run and losers drift
// back toward flat instead of being sold at the noise bottom. See strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
