import { runScript } from '../runner/run.mjs';
import { hostRunOptions } from '../common/script-options.mjs';

export class HostScripts {
  constructor(connection) {
    this.connection = connection;
    this.host = connection.host;
  }

  async runScript(args, caller, signal) {
    const initialTab = args.tabId ? this.connection.registry.owned(args.tabId, caller, signal, true) : null;
    return runScript({
      ...hostRunOptions(args, initialTab?.id, caller, signal, this.connection.registry.pages),
      execute: (opArgs, opCaller) => this.host.execute(opArgs, opCaller, opCaller.signal),
      createSandbox: this.host.createRunnerSandbox,
      finalView: async (id, viewSignal) => {
        const both = AbortSignal.any([signal, viewSignal]);
        const t = this.connection.registry.owned(id, caller, both);
        if (t.dialog) return this.connection.observation.dialogFirst(t, caller, 'observe').text;
        const res = await this.connection.queue.run(t.id, async laneSignal => {
          this.connection.registry.owned(t.id, caller, laneSignal);
          t.presentation.assertObservable();
          const liveUrl = t.driver.rootFrame()?.url || t.currentUrl;
          const fresh = t.model && t.modelFresh
            && t.modelFresh.generation === t.presentation.generation
            && t.modelFresh.url === liveUrl
            && (Date.now() - t.modelFresh.at) <= 100
            && t.connected && t.presentation.mode === 'automation';
          const model = fresh ? t.model : await this.connection.observation.perceive(t, caller, laneSignal);
          return this.connection.observation.present(t, model, caller, { action: 'run', disposition: 'executed', tabId: t.id }, { snapshot: 'diff' });
        }, both);
        return res.text;
      },
    });
  }
}
