// Preload (`node --import`) for test/mcp-transport.test.ts: once `filevora mcp`
// has taken over `console` (its stdout guard replaced `console.log`), print
// through every stdout-writing console method, as a chatty dependency would.
// The test asserts none of it reaches stdout.
import console from 'node:console';
import { clearInterval, setInterval } from 'node:timers';

const original = console.log;
const timer = setInterval(() => {
  if (console.log === original) return;
  clearInterval(timer);
  console.log('noise: log');
  console.info('noise: info');
  console.debug('noise: debug');
  console.dir({ noise: 'dir' });
  console.table([{ noise: 'table' }]);
  console.count('noise: count');
}, 20);
timer.unref();
