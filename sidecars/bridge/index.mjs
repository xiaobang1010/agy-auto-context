import { startSidecar } from '../../src/sidecar.mjs';

startSidecar().catch((err) => {
  process.stderr.write(`[dynamic-context-sidecar] ${err?.message || err}\n`);
  process.exit(1);
});
