// Test worker for test/workerd-recovery-fence.mjs. No production config binds this class.
export { RecoveryControlDO } from "../../../worker/do/recovery-control-do.js";
export default { fetch: () => new Response("recovery drill") };
