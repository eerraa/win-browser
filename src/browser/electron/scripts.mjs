import { runScript } from '../runner/run.mjs';
import { hostRunOptions } from '../common/script-options.mjs';

export class HostScripts {
  constructor(connection) {
    this.connection = connection;
    this.host = connection.host;
  }

  async runScript(args, caller, signal) {
    if (args.tabId !== undefined) await this.connection.registry.owned(args.tabId, caller, signal, true).ready;
    return runScript({
      ...hostRunOptions(args, args.tabId, caller, signal, this.connection.registry.pages),
      execute: (stepArgs, stepCaller) => this.host.execute(stepArgs, stepCaller),
      createSandbox: options => this.host.createRunnerSandbox({ ...options, preloadPath: this.host.runnerPreloadPath }),
      finalView: async (tabId, viewSignal) => {
        const both = AbortSignal.any([signal, viewSignal]);
        const p = this.connection.registry.owned(tabId, caller, both);
        if (p.dialog) return this.connection.observation.dialogFirst(p, caller, 'observe').text;
        const canReuse = p.model && p.modelFresh
          && p.modelFresh.generation === p.presentation.generation
          && p.modelFresh.url === p.contents.getURL()
          && (Date.now() - p.modelFresh.at) <= 100
          && p.connected && p.presentation.mode === 'automation';
        if (canReuse) {
          const result = await this.connection.queue.run(p.id, async laneSignal => {
            this.connection.registry.owned(p.id, caller, laneSignal);
            p.presentation.assertObservable();
            const stillFresh = p.model && p.modelFresh
              && p.modelFresh.generation === p.presentation.generation
              && p.modelFresh.url === p.contents.getURL()
              && (Date.now() - p.modelFresh.at) <= 100;
            const model = stillFresh ? p.model : await this.connection.observation.perceive(p, caller, laneSignal);
            return this.connection.observation.present(p, model, caller, { action: 'run', disposition: 'executed', tabId: p.id }, { snapshot: 'diff' });
          }, both);
          return result.text;
        }
        const result = await this.connection.actions.run(p, { action: 'observe', tabId, after: 'run' }, caller, both);
        return result.text;
      },
    });
  }
}
