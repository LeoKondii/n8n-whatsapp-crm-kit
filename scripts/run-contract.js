import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { fixtureTokens, startMockServices } from '../mock/mockServices.js';
import { loadWorkflows, typeOf, validateWorkflows } from './validate-workflows.js';

const require = createRequire(import.meta.url);
const onlyCrypto = (module) => {
  assert.equal(module, 'crypto', 'Only crypto is allowed in workflow Code nodes');
  return require(module);
};
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const fakeSecret = 'synthetic-app-secret-not-for-deployment';
const fakeVerifyToken = 'synthetic-subscription-token';
const runWorkflows = loadWorkflows();
validateWorkflows(runWorkflows);
const [router, handoff, errors] = runWorkflows;
const inboundPath = '/' + router.nodes.find((node) => typeOf(node) === 'webhook').parameters.path;

export const syntheticPhone = '12025550142';

export function message(id, text = 'Please repair the heater.', phone = syntheticPhone) {
  return { from: phone, id: 'wamid.' + id, type: 'text', text: { body: text } };
}

export function envelope(messages) {
  return { object: 'whatsapp_business_account', entry: [{
    changes: [{
      field: 'messages',
      value: { metadata: { phone_number_id: '10001' }, messages },
    }],
  }] };
}

export async function startContractLab({ faults, timeoutMs, leaseMs, now, classifier = false,
  requestTimeout = 200 } = {}) {
  const mock = await startMockServices({ faults, timeoutMs: timeoutMs ?? 500, leaseMs, now });
  const env = {
    KIT_GATEWAY_URL: mock.origin, KIT_GATEWAY_TOKEN: fixtureTokens.gateway,
    KIT_TIMEOUT_MS: requestTimeout, KIT_CLASSIFIER_URL: classifier ? mock.origin + '/classify' : '',
    WHATSAPP_VERIFY_TOKEN: fakeVerifyToken, WHATSAPP_APP_SECRET: fakeSecret,
    WHATSAPP_GRAPH_BASE_URL: mock.origin, WHATSAPP_GRAPH_VERSION: 'v0.0',
    WHATSAPP_PHONE_NUMBER_ID: '10001', WHATSAPP_ACCESS_TOKEN: fixtureTokens.whatsapp,
    HANDOFF_WORKFLOW_ID: handoff.id,
  };
  const waits = [];
  let executionCounter = 0;

  // This interpreter models the exported kit's node contracts. Pairing, persistence and
  // runner configuration belong to real n8n and require a separate smoke test.
  async function execute(workflow, start, input, raw, executionId = String(++executionCounter)) {
    const nodes = new Map(workflow.nodes.map((node) => [node.name, node]));
    let outputs = new Map();
    const firstOutputs = new Map();
    const processed = [];
    let allItems;
    let messages;
    let messageIndex = 0;
    let item = { json: input, ...(raw && { binary: { data: {} } }) };
    let name = start;

    for (let steps = 0; name; steps++) {
      assert(steps < 250 + (messages?.length ?? 0) * 200, 'Contract loop exceeded safety limit');
      const node = nodes.get(name);
      const p = node.parameters;
      const type = typeOf(node);
      const $ = (nodeName) => {
        const priorOutput = outputs.get(nodeName);
        assert(priorOutput, 'Missing output from ' + nodeName);
        return { item: priorOutput, first: () => firstOutputs.get(nodeName) };
      };
      const evaluate = (expression) => {
        if (typeof expression !== 'string' || !expression.startsWith('={{ ')) return expression;
        assert(expression.endsWith(' }}'), 'Malformed n8n expression');
        return new Function('$json', '$env', '$', 'return (' + expression.slice(4, -3) + ')')
          (item.json, env, $);
      };
      let outputPort = 0;

      if (type === 'code') {
        const code = new AsyncFunction('$json', '$input', '$env', '$', '$execution', 'require', p.jsCode);
        const context = { helpers: { getBinaryDataBuffer: async (index, key) => {
          assert.equal(index, 0);
          assert.equal(key, 'data');
          assert(raw);
          return raw;
        } } };
        const result = await code.call(context, item.json, { item, first: () => item, all: () => allItems ?? [item] }, env, $,
          { id: executionId }, onlyCrypto);
        if (p.mode === 'runOnceForAllItems' && !messages) messages = result;
        else item = p.mode === 'runOnceForAllItems' ? result[0] : result;
      } else if (type === 'splitInBatches') {
        assert(messages && p.batchSize === 1);
        if (messageIndex > 0) processed.push(item);
        if (messageIndex < messages.length) {
          item = messages[messageIndex++];
          outputs = new Map();
          outputPort = 1;
        } else {
          allItems = processed;
          item = processed[0];
          outputs = new Map(firstOutputs);
        }
      } else if (type === 'if') {
        const result = evaluate(p.conditions.conditions[0].leftValue);
        assert.equal(typeof result, 'boolean');
        outputPort = result ? 0 : 1;
      } else if (type === 'wait') {
        waits.push({ node: name, seconds: evaluate(p.amount) });
      } else if (type === 'httpRequest') {
        const url = new URL(evaluate(p.url));
        assert.equal(url.origin, mock.origin, 'The lab only calls its loopback mock');
        const headers = Object.fromEntries(p.headerParameters.parameters.map((header) =>
          [header.name, evaluate(header.value)]));
        const body = JSON.stringify(evaluate(p.jsonBody));
        const timeout = evaluate(p.options.timeout);
        try {
          const response = await fetch(url, {
            method: p.method, headers: { ...headers, 'Content-Type': 'application/json' },
            body, signal: AbortSignal.timeout(timeout), redirect: 'manual',
          });
          item = { json: {
            statusCode: response.status, headers: Object.fromEntries(response.headers),
            body: await response.json().catch(() => null),
          } };
        } catch {
          item = { json: { error: 'transport_error' } };
        }
      } else if (type === 'executeWorkflow') {
        assert.equal(evaluate(p.workflowId.value), handoff.id);
        const trigger = handoff.nodes.find((n) => typeOf(n) === 'executeWorkflowTrigger');
        try {
          item = await execute(handoff, trigger.name, item.json);
        } catch (error) {
          if (node.onError !== 'continueRegularOutput') throw error;
          item = { json: { error: 'subworkflow_error' } };
        }
      } else if (type === 'respondToWebhook') {
        return { status: evaluate(p.options.responseCode), body: evaluate(p.responseBody),
          headers: Object.fromEntries(p.options.responseHeaders.entries.map(({ name, value }) => [name, value])) };
      } else if (type === 'stopAndError') {
        throw Object.assign(new Error(p.errorMessage), { nodeName: name, workflowName: workflow.name });
      } else {
        assert(['webhook', 'errorTrigger', 'executeWorkflowTrigger'].includes(type), 'Unsupported runtime node: ' + type);
      }
      outputs.set(name, item);
      if (!firstOutputs.has(name)) firstOutputs.set(name, item);
      name = workflow.connections[name]?.main[outputPort]?.[0]?.node;
    }
    return item;
  }

  async function reportError(record) {
    const trigger = errors.nodes.find((node) => typeOf(node) === 'errorTrigger');
    return execute(errors, trigger.name, record);
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const trigger = router.nodes.find((node) =>
      typeOf(node) === 'webhook' && node.parameters.httpMethod === req.method);
    if (url.pathname !== inboundPath || !trigger) {
      res.writeHead(404).end();
      return;
    }
    let outcome;
    const executionId = String(++executionCounter);
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      outcome = await execute(router, trigger.name, { query: Object.fromEntries(url.searchParams),
        headers: req.headers }, req.method === 'POST' ? Buffer.concat(chunks) : null, executionId);
    } catch (error) {
      try {
        await reportError({ execution: { id: executionId, error: { message: error.message },
          lastNodeExecuted: error.nodeName }, workflow: { name: error.workflowName } });
      } catch {
        // The error workflow never invokes itself when its own sink is unavailable.
      }
      outcome = { status: 500, body: 'Workflow unavailable', headers: { 'Content-Type': 'text/plain' } };
    }
    res.writeHead(outcome.status, outcome.headers).end(outcome.body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const webhookUrl = 'http://127.0.0.1:' + server.address().port + inboundPath;

  return {
    mock, waits, reportError,
    challenge({ token = fakeVerifyToken, value = '00741', mode = 'subscribe' } = {}) {
      const params = new URLSearchParams({
        'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': value,
      });
      return fetch(webhookUrl + '?' + params);
    },
    post(payload, { signature, original } = {}) {
      const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
      const signedBody = original ?? body;
      const mac = signature ?? 'sha256=' + createHmac('sha256', fakeSecret).update(signedBody).digest('hex');
      return fetch(webhookUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': mac }, body,
      });
    },
    async close() {
      await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
      await mock.close();
    },
  };
}
