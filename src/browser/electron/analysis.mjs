import { AnalysisExporter } from '../analysis/export.mjs';
export class HostAnalysis {
  #exporter;

  constructor(registry, dataRoot, channel) {
    this.registry = registry;
    this.#exporter = new AnalysisExporter({ dataRoot, channel, engine: 'electron' });
  }

  invalidateExport(page) {
    this.#exporter.invalidate(page);
  }

  close() {
    return this.#exporter.close();
  }

  analyze(args, caller, signal) {
    return this.#exporter.export(args, caller, signal, tabId => this.registry.owned(tabId, caller, signal));
  }
}
