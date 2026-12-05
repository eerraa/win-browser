import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createGateway } from './gateway.mjs';
import { fail, validateArgs } from '../shared/contract.mjs';
import { analysisEnabled, authorityMode, automationMode, engineMode, pluginData } from '../shared/paths.mjs';
import { analysisResult, analysisTool, browserTool, connectionInstructions, errorResult, toolResult } from './tool.mjs';

// The package version: the MCP handshake and `status` report it, so a host that
// still runs an earlier install is visible to the agent and the person.
const VERSION = '0.8.1';

async function main() {
  const root = path.resolve(path.dirname(process.argv[1]), '..');
  // Validate optional WB_AUTHORITY, WB_AUTOMATION_MODE and WB_ENGINE fail-closed before spawning companion.
  authorityMode();
  automationMode();
  engineMode();
  const analysis = analysisEnabled();
  const gateway = await createGateway(root, pluginData(), { analysis });
  const server = new Server({ name: 'win-browser', version: VERSION }, {
    capabilities: { tools: {} },
    instructions: connectionInstructions(gateway.engine, analysis),
  });
  const descriptor = browserTool({ engine: gateway.engine });
  const tools = analysis ? [descriptor, analysisTool()] : [descriptor];
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    try {
      if (name === 'analyze' && analysis) return analysisResult(await gateway.analyze(args, extra.signal));
      if (name !== 'browse') throw new Error('Unknown browser tool');
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Browse arguments must be an object');
      // Enforce explicit _lease refusal BEFORE any metadata shortcut (including `status`).
      if (Object.hasOwn(args, '_lease')) {
        fail('INVALID_ARGUMENT', 'This server does not accept _lease; send the call without _lease',
          { requestedInputDispatched: false });
      }
      if (args.action === 'status') {
        const { _channel: _c, ...cleaned } = args;
        try { validateArgs(cleaned); }
        catch (error) { throw Object.assign(error, { requestedInputDispatched: false }); }
        return toolResult({ version: VERSION, ...await gateway.status() }, 'status');
      }
      const result = await gateway.execute(args, extra.signal);
      return toolResult(result, args.action);
    } catch (error) {
      return errorResult(error, name === 'browse' && args && typeof args === 'object' ? args : {});
    }
  });
  server.onclose = () => { gateway.close().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }); };
  // The SDK's stdio transport does not translate stdin EOF into onclose.
  // Use its public shutdown path once, including when both events arrive.
  let shutdown;
  const close = () => {
    shutdown ??= server.close().catch(error => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
  };
  process.stdin.once('end', close);
  process.stdin.once('close', close);
  await server.connect(new StdioServerTransport());
}
main().catch(error => { process.stderr.write(`${error.stack ?? error}\n`); process.exitCode = 1; });
