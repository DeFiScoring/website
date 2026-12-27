// worker/lib/pro/flags.js
// The Pro report switches of this deployment, from env.PRO_REPORT_FLAGS (JSON).
// All are off by default, and a value that cannot be read leaves them off.
import { DEFAULT_FLAGS } from "../../../assets/js/pro/capabilities.js";

export function flagsOf(env) {
  try { return { ...DEFAULT_FLAGS, ...(env.PRO_REPORT_FLAGS ? JSON.parse(env.PRO_REPORT_FLAGS) : {}) }; }
  catch { return { ...DEFAULT_FLAGS }; }
}
