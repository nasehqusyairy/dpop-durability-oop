import { authorize, audit } from '../../scripts/rq3-workflow.mjs';

/** In-process API for RQ3 authorization and final integrity audit. */
export class RQ3WorkflowService {
  authorize(outputPath) { return authorize(outputPath); }
  audit(primaryRunId, rq3RunId, outputPath) { return audit(primaryRunId, rq3RunId, outputPath); }
}
