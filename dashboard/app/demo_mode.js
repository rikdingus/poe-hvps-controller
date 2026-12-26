// =====================================================================
//  demo_mode.js -- Project Korstmos
//
//  The one place that decides whether DEMO_MODE is on. A value that is
//  neither true nor false (for example "1" or "yes") is an error: guessing
//  would either contact real hardware during a demo, or silently disable
//  the safety cut path in production.
// =====================================================================

export function isDemoMode() {
    const raw   = process.env.DEMO_MODE;
    const value = (raw ?? '').trim().toLowerCase();
    if (value === 'true') return true;
    if (value === 'false' || value === '') return false;
    throw new Error(`DEMO_MODE must be 'true' or 'false', got '${raw}'. Refusing to start.`);
}
