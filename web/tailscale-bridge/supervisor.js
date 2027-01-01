// Keeps the Tailscale bridge alive: respawns it after any exit with
// exponential backoff, and records lifecycle events to bridge.log.
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const sDir = fileURLToPath(new URL('./', import.meta.url));
const log = sMessage => { try { appendFileSync(`${sDir}bridge.log`, `${new Date().toISOString()} [supervisor] ${sMessage}\n`); } catch {} };

let iBackoff = 3000;
const startChild = () => {
  const oChild = spawn(process.execPath, [`${sDir}bridge.js`], { stdio: 'ignore' });
  log(`spawned pid ${oChild.pid}`);
  oChild.on('exit', (iCode, sSignal) => {
    log(`exit code=${iCode} signal=${sSignal}; respawn in ${iBackoff}ms`);
    setTimeout(startChild, iBackoff);
    iBackoff = Math.min(iBackoff * 2, 60_000);
  });
  // A minute of healthy runtime resets the backoff.
  setTimeout(() => { iBackoff = 3000; }, 60_000).unref();
};
log('supervisor starting');
startChild();
