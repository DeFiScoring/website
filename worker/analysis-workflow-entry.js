import { WorkflowEntrypoint } from 'cloudflare:workers';
import { consumeAnalysisQueue, runAgentWorkflow } from './lib/agent-workflow.js';

export class AnalysisWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const result = await runAgentWorkflow(step, event, this.env);
    return JSON.parse(JSON.stringify(result, (_, value) => typeof value === 'bigint' ? String(value) : value));
  }
}

export default {
  queue(batch, env) {
    return consumeAnalysisQueue(batch, env.ANALYSIS_WORKFLOW);
  },
};
