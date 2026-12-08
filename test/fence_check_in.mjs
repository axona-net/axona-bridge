// test/fence_check_in.mjs — 2.200.0: a return is a check-in.
// A node whose socket closed and whose mesh channel is still open is recorded
// in the registry; a node that left is not. Pure: no socket, no clock.
import { GraduatedRegistry, noteCheckIn, CHECK_IN_GRACE_MS } from '../src/graduated_registry.js';
let passed = 0, failed = 0;
const check = (label, ok, extra = '') => { console.log(`  ${ok ? '✓' : '✗'} ${label}${ok ? '' : ' ' + extra}`); ok ? passed++ : failed++; };
const hex = (b, tag) => b + tag.toString(16).padStart(64, '0');
const RELAY = hex('89', 1), TAB = hex('89', 2), OTHER = hex('80', 3);
const T = Date.now();   // the registry sweeps entries a day old, so the scene uses the clock
const reg = new GraduatedRegistry({ lRegMs: 86_400_000, mReg: 8 });
check('1 a node the bridge still holds a channel to is recorded', noteCheckIn(reg, RELAY, [OTHER, RELAY], T) === true && reg.size === 1);
check('2 a node with no channel (it left) is not recorded', noteCheckIn(reg, TAB, [OTHER, RELAY], T) === false && reg.size === 1);
check('3 the case of the id does not matter', noteCheckIn(reg, OTHER.toUpperCase(), [OTHER], T + 1) === true && reg.size === 2);
check('4 the sample then names it', reg.sample(16, { now: T + 2 }).includes(RELAY));
check('5 a second check-in refreshes the entry and adds none', noteCheckIn(reg, RELAY, [RELAY], T + 3) === true && reg.size === 2);
check('6 no registry, no id, or no list: nothing', noteCheckIn(null, RELAY, [RELAY]) === false && noteCheckIn(reg, null, [RELAY]) === false && noteCheckIn(reg, RELAY, null) === false);
check('7 an id that is not 66 hex is refused by the registry', noteCheckIn(reg, 'c-self-1', ['c-self-1'], T + 4) === false && reg.size === 2);
check('8 the wait before the check is 5 s: under the 30 s a return holds the bridge', CHECK_IN_GRACE_MS === 5000);
console.log(`\nfence_check_in: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
