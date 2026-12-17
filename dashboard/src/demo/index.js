import healthFixture from './health.json';
import overviewFixture from './overview.json';
import experimentsFixture from './experiments.json';
import iterationsFixture from './iterations.json';
import bestConfigFixture from './bestConfig.json';
import adaptersFixture from './adapters.json';
import adapterDetailsFixture from './adapterDetails.json';
import questionEvaluationsFixture from './questionEvaluations.json';
import promotionEvalFixture from './promotionEval.json';

export const demoFixtures = {
  getHealth: () => ({ ...healthFixture }),
  getOverviewSummary: () => ({ ...overviewFixture }),
  getExperiments: () => [...experimentsFixture],
  getIterations: (experimentId = null) => {
    const list = [...iterationsFixture];
    if (experimentId) {
      return list.filter((item) => item.experiment_id === experimentId);
    }
    return list;
  },
  getBestConfig: () => ({ ...bestConfigFixture }),
  getAdapters: () => ({ ...adaptersFixture }),
  getAdapterDetail: (adapterId) => {
    const detail = adapterDetailsFixture[adapterId];
    if (detail) return { ...detail };
    const firstKey = Object.keys(adapterDetailsFixture)[0];
    return { ...adapterDetailsFixture[firstKey], adapter_id: adapterId };
  },
  getTrialEvaluations: (trialId) => {
    return questionEvaluationsFixture[trialId]
      ? [...questionEvaluationsFixture[trialId]]
      : [...(questionEvaluationsFixture._default || [])];
  },
  evaluatePromotionPreview: () => ({ ...promotionEvalFixture }),
  generateSampleReportMarkdown: () => {
    const lines = [
      '# AutoTune 2.0 Sample Optimization Report (Demo Mode)',
      '',
      '> **Notice:** This report was generated client-side from simulated Demo Mode fixtures.',
      '> Switch the AutoTune Console to **Live Mode** against a running FastAPI backend to export live database telemetry.',
      '',
      `- **Study ID:** \`${bestConfigFixture.experiment_id}\``,
      `- **Champion Trial:** #${bestConfigFixture.iteration_number}`,
      `- **Simulated Tuning Score:** ${bestConfigFixture.score}`,
      `- **Simulated Composite Score:** ${bestConfigFixture.composite_score}`,
      `- **Simulated Holdout Score:** ${bestConfigFixture.holdout_score}`,
      `- **Simulated Mean Latency:** ${bestConfigFixture.avg_latency_ms} ms`,
      '',
      '## Baseline vs Champion Sample Parameters',
      '```json',
      JSON.stringify({
        baseline: bestConfigFixture.baseline_config,
        champion: bestConfigFixture.candidate_config
      }, null, 2),
      '```'
    ];
    return lines.join('\n');
  }
};
