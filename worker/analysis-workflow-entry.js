import { WorkerEntrypoint, WorkflowEntrypoint } from 'cloudflare:workers';
import { consumeAnalysisQueue, runAgentWorkflow } from './lib/agent-workflow.js';
import { readClaimReview } from './lib/claim-review.js';

export class AnalysisWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const result = await runAgentWorkflow(step, event, this.env);
    return JSON.parse(JSON.stringify(result, (_, value) => typeof value === 'bigint' ? String(value) : value));
  }
}

export class AnalysisReview extends WorkerEntrypoint {
  read(request) {
    return readClaimReview(this.env.HEALTH_DB, this.env.ANALYSIS_CONTEXT, { ...request, now: Date.now() });
  }
}

export default {
  queue(batch, env) {
    return consumeAnalysisQueue(batch, env.ANALYSIS_WORKFLOW);
  },
};
