// Spike rider v2: a paper bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). The strategy lives in strategy.ts — picky entries
// on fresh launches, loose exits with a trailing stop so winners can run.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
