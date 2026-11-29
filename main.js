/* ZM4 PC port - startup script.
 *
 * The Android build asks PatchStore for an offline patch path and then requires
 * offline-base.js. There is no Java layer on the Win32 runtime, so we go
 * straight to the bundled offline logic.
 */
require('pcbridge.js');

try {
    require('offline-base.js');
} catch (e) {
    console.log('[MAIN] offline-base failed: ' + e + '\n' + (e && e.stack));
    throw e;
}

/* Runtime probe + offline data fixes. Loaded after the bundle so the timers it
 * installs observe the real game state, not the engine bootstrap. */
try {
    require('pcprobe.js');
} catch (e) {
    console.log('[MAIN] pcprobe failed: ' + e + '\n' + (e && e.stack));
}
