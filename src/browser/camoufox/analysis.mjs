import { AnalysisExporter } from '../analysis/export.mjs';
import { Cases } from '../analysis/cases.mjs';
import { Investigation } from '../analysis/investigation.mjs';
import { validateAnalysisArgs } from '../../shared/analysis/contract.mjs';
import { BrowserHostError, fail } from '../../shared/contract.mjs';

export class HostAnalysis {
  #exporter;
  #investigation;
  #cases;

  constructor(registry, dataRoot, channel) {
    this.registry = registry;
    this.#exporter = new AnalysisExporter({ dataRoot, channel, engine: 'camoufox' });
    this.#investigation = new Investigation(dataRoot);
    this.#cases = new Cases({ dataRoot, investigation: this.#investigation });
    this.#investigation.onDisposed = id => this.#cases.onSnapshotDisposed(id);
  }

  invalidateExport(page) {
    this.#exporter.invalidate(page);
  }

  invalidate(page, options) {
    this.#investigation.invalidate(page, options);
    this.invalidateExport(page);
  }

  revoke() {
    this.#investigation.close();
    this.#cases.close();
    this.#exporter.close();
  }

  close() {
    const pending = [this.#exporter.close(), this.#investigation.close()];
    this.#cases.close();
    return pending;
  }

  async analyze(unchecked, caller, signal) {
    try {
      this.registry.assertCaller(caller, signal);
      const args = validateAnalysisArgs(unchecked);
      const owned = tabId => this.registry.owned(tabId, caller, signal);
      if (args.action === 'report') {
        if (args.op === 'publish') {
          return await this.#exporter.publishCase(args, caller, signal, report => this.#cases.publication(report, owned, caller.sessionId));
        }
        return await this.#exporter.export(args, caller, signal, owned,
          report => this.#investigation.selection(report, owned, caller.sessionId));
      }
      if (args.action === 'snapshot') return await this.#cases.snapshot(args, owned, caller, signal);
        if (args.action === 'case') return this.#cases.caseOp(args, caller.sessionId, owned);
      if (args.action === 'attach') return await this.#cases.attach(args, owned, caller.sessionId);
      if (args.action === 'correlate') return this.#cases.correlate(args, owned, caller.sessionId);
      if (args.action === 'reproduce') return this.#cases.reproduce(args, owned, caller.sessionId);
      if (args.caseId && (args.action === 'compare' || args.action === 'get')) {
        return this.#cases[args.action](args, owned, caller.sessionId);
      }
      if (args.action === 'help' || args.action === 'status') fail('INVALID_ARGUMENT', 'Discovery is handled by the MCP gateway');
      return this.#investigation.read(args, owned, caller.sessionId);
    } catch (error) {
      if (error instanceof BrowserHostError) error.requestedInputDispatched = false;
      throw error;
    }
  }
}
