// INT-040 probe (pending): the failure needs a live Cloudflare Workers Builds
// check run. It is not reproducible offline, so the runner never executes this.
export default async function probe() {
  throw new Error("requires_external_service: not reproducible offline");
}
