// Entrypoint for the pump.fun 6h paper sprint bot (second version).
// The grader runs `node /bot/main.ts`; decisions live in strategy.ts and
// the wire protocol in the vendored SDK shim.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
