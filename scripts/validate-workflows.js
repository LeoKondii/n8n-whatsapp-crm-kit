import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const files = [
  '01-whatsapp-inbound-crm-router.json',
  '02-human-handoff-escalation.json',
  '03-global-error-handler.json',
];
const prefix = 'n8n-nodes-base.';
export const typeOf = (node) => node.type.replace(prefix, '');
const workflowDir = new URL('../workflows/', import.meta.url);
const allowedTypes = new Set([
  'webhook', 'respondToWebhook', 'code', 'if', 'httpRequest', 'wait',
  'splitInBatches', 'executeWorkflow', 'executeWorkflowTrigger', 'errorTrigger', 'stopAndError',
]);

export function loadWorkflows() {
  assert.deepEqual(readdirSync(workflowDir).filter((name) => name.endsWith('.json')).sort(), files);
  return files.map((name) => JSON.parse(readFileSync(new URL(name, workflowDir), 'utf8')));
}

function checkHttp(workflow, node, nodes) {
  const p = node.parameters;
  assert.match(p.url, /^=\{\{ \$env\./, node.name + ' must use an environment URL');
  assert.match(p.options?.timeout, /KIT_TIMEOUT_MS \|\| 1500/, node.name + ' is missing its timeout');
  assert.equal(p.options?.redirect?.redirect?.followRedirects, false, node.name + ' allows redirects');
  assert.equal(p.options?.response?.response?.neverError, true);
  assert.equal(p.options?.response?.response?.fullResponse, true);
  assert.equal(node.onError, 'continueRegularOutput');
  assert.equal(node.retryOnFail, false);
  const headers = p.headerParameters?.parameters ?? [];
  const token = node.name === 'Send WhatsApp Acknowledgment' ? 'WHATSAPP_ACCESS_TOKEN' : 'KIT_GATEWAY_TOKEN';
  assert.deepEqual(headers, node.name === 'Optional Intent Classifier' ? [] : [
    { name: 'Authorization', value: '={{ "Bearer " + $env.' + token + ' }}' },
  ], node.name + ' must use the expected environment credential');

  const attempt = node.name.match(/^(.+) Attempt (\d+)$/);
  const next = workflow.connections[node.name]?.main?.[0]?.[0]?.node;
  if (!attempt) {
    assert(['Optional Intent Classifier', 'Send WhatsApp Acknowledgment'].includes(node.name));
    assert(next, node.name + ' lacks fallback handling');
    return;
  }
  const [, operation, step] = attempt;
  const last = operation === 'Claim Event' ? 1 : operation === 'Complete Event' ? 2 : 3;
  assert(Number(step) >= 1 && Number(step) <= last);
  if (Number(step) === last) {
    assert.equal(next, operation + ' Result');
    return;
  }
  assert.equal(next, operation + ' Retry ' + step);
  assert.equal(typeOf(nodes.get(next)), 'if');
  const [retry, finish] = workflow.connections[next].main;
  assert.equal(retry[0].node, operation + ' Backoff ' + step);
  assert.equal(finish[0].node, operation + ' Result');
  const delay = nodes.get(retry[0].node);
  assert.equal(typeOf(delay), 'wait');
  assert.match(delay.parameters.amount, new RegExp('^=\\{\\{ Math\\.max\\(' + step));
  assert.equal(delay.parameters.unit, 'seconds');
  assert.equal(workflow.connections[delay.name].main[0][0].node,
    operation + ' Attempt ' + (Number(step) + 1));
}

export function validateWorkflows(workflows = loadWorkflows()) {
  const [router, handoff, errors] = workflows;
  assert.equal(workflows.length, 3);
  const ids = new Set();
  const workflowIds = new Set();
  for (const workflow of workflows) {
    assert.match(workflow.id, /^[A-Za-z0-9]{8,36}$/);
    assert(!workflowIds.has(workflow.id), 'Duplicate workflow ID');
    workflowIds.add(workflow.id);
    assert.equal(typeof workflow.name, 'string');
    assert.equal(workflow.active, false);
    assert.equal(workflow.meta?.templateCredsSetupCompleted, false);
    assert.equal(workflow.settings?.executionOrder, 'v1');
    assert.equal(workflow.settings.saveDataSuccessExecution, 'none');
    assert.equal(workflow.settings.saveDataErrorExecution, 'none');
    assert.equal(workflow.settings.saveManualExecutions, false);
    assert.equal(workflow.settings.saveExecutionProgress, false);
    assert.equal(workflow.settings.errorWorkflow, workflow === errors ? undefined : errors.id);
    assert(workflow.nodes.length && workflow.connections && !Array.isArray(workflow.connections));
    assert.deepEqual(workflow.pinData, {}, 'Pin data may store webhook payloads');

    const source = JSON.stringify(workflow);
    assert(!source.includes('\u2014'), 'Contains U+2014');
    assert(!/(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{20,}|EAA[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{20,}))/i
      .test(source), 'A recognizable credential pattern was detected');

    const nodes = new Map();
    for (const node of workflow.nodes) {
      assert.match(node.id, /^[0-9a-f-]{36}$/);
      assert(!ids.has(node.id), 'Duplicate node ID: ' + node.id);
      ids.add(node.id);
      assert(node.name && !nodes.has(node.name), 'Missing or duplicate node name');
      assert(node.type.startsWith(prefix) && allowedTypes.has(typeOf(node)), 'Unsupported node type');
      assert(Number.isFinite(node.typeVersion) && node.typeVersion > 0);
      assert(Array.isArray(node.position) && node.position.length === 2 && node.position.every(Number.isFinite));
      assert(node.parameters && typeof node.parameters === 'object');
      assert(!node.credentials, 'Credential bindings must be configured after import');
      nodes.set(node.name, node);
    }

    const triggerTypes = workflow === router ? ['webhook', 'webhook'] :
      workflow === handoff ? ['executeWorkflowTrigger'] : ['errorTrigger'];
    const roots = workflow.nodes.filter((node) => ['webhook', 'executeWorkflowTrigger', 'errorTrigger'].includes(typeOf(node)));
    assert.deepEqual(roots.map(typeOf), triggerTypes);
    const incoming = new Set();
    for (const [sourceName, connection] of Object.entries(workflow.connections)) {
      assert(nodes.has(sourceName), 'Unknown connection source: ' + sourceName);
      const ports = connection.main;
      assert(Array.isArray(ports) && ports.length > 0, 'Missing main ports');
      assert.equal(ports.length, ['if', 'splitInBatches'].includes(typeOf(nodes.get(sourceName))) ? 2 : 1);
      for (const edges of ports) {
        assert(Array.isArray(edges) && edges.length === 1, 'Unbound port or unexpected fan-out: ' + sourceName);
        for (const edge of edges) {
          assert(nodes.has(edge.node), 'Unknown destination: ' + edge.node);
          assert.equal(edge.type, 'main');
          assert.equal(edge.index, 0);
          incoming.add(edge.node);
        }
      }
    }
    assert(roots.every((node) => !incoming.has(node.name)), 'Trigger has incoming connections');
    const visited = new Set();
    const queue = roots.map((node) => node.name);
    while (queue.length) {
      const name = queue.pop();
      if (visited.has(name)) continue;
      visited.add(name);
      for (const edge of (workflow.connections[name]?.main ?? []).flat()) queue.push(edge.node);
    }
    assert.equal(visited.size, nodes.size, 'Unreachable nodes: ' +
      [...nodes.keys()].filter((name) => !visited.has(name)).join(', '));
    for (const node of workflow.nodes.filter((n) => typeOf(n) === 'httpRequest')) checkHttp(workflow, node, nodes);
  }

  const [get, post] = router.nodes.filter((node) => typeOf(node) === 'webhook');
  assert.equal(get.parameters.httpMethod, 'GET');
  assert.equal(post.parameters.httpMethod, 'POST');
  assert.equal(get.parameters.path, post.parameters.path);
  assert.equal(get.parameters.responseMode, 'responseNode');
  assert.equal(post.parameters.responseMode, 'responseNode');
  assert.equal(post.parameters.options.rawBody, true);
  const exec = router.nodes.find((node) => typeOf(node) === 'executeWorkflow');
  assert.equal(exec?.parameters.workflowId?.value, '={{ $env.HANDOFF_WORKFLOW_ID }}');
  assert.equal(exec?.parameters.options.waitForSubWorkflow, true);
  assert.equal(handoff.nodes.find((node) => typeOf(node) === 'executeWorkflowTrigger').parameters.inputSource, 'passthrough');
  return { workflows: workflows.length, nodes: ids.size };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify({ result: 'valid', ...validateWorkflows() }));
}
