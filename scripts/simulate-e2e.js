import assert from 'node:assert/strict';
import { envelope, message, startContractLab } from './run-contract.js';

async function example(name, options, exercise) {
  const lab = await startContractLab(options);
  try {
    const responses = await exercise(lab);
    const { state, logs } = lab.mock;
    console.log(JSON.stringify({
      scenario: name, responses, http: logs, backoff: lab.waits,
      persisted: { contacts: state.contacts.size, tickets: state.tickets.size,
        handoffs: state.handoffs.size, deadLetters: state.deadLetters.size },
      acknowledgments: state.outbound.length,
    }));
  } finally {
    await lab.close();
  }
}

async function post(lab, messages, status, options) {
  const response = await lab.post(envelope(messages), options);
  await response.text();
  assert.equal(response.status, status);
  return response.status;
}

await example('challenge-and-signature', {}, async (lab) => {
  const challenge = await lab.challenge();
  assert.equal(await challenge.text(), '00741');
  const rejected = await post(lab, [message('invalid-signature')], 401, { signature: 'invalid' });
  assert.equal(lab.mock.logs.length, 0);
  return [challenge.status, rejected];
});

await example('normalize-and-deduplicate', {}, async (lab) => {
  const messages = [message('one', ' Please repair my heater. '), message('two', 'Question about my invoice.')];
  const result = [await post(lab, messages, 200), await post(lab, messages, 200)];
  assert.equal(lab.mock.state.contacts.size, 1);
  assert.deepEqual([...lab.mock.state.tickets.values()].map(({ text, intent }) => [text, intent]),
    [['Please repair my heater.', 'maintenance'], ['Question about my invoice.', 'billing']]);
  return result;
});

await example('retry-503-and-429', { faults: { '/tickets': [503, 429, 200] } }, async (lab) => {
  const status = await post(lab, [message('recover')], 200);
  assert.equal(lab.mock.state.tickets.size, 1);
  assert.deepEqual(lab.waits.map(({ seconds }) => seconds), [1, 2]);
  return [status];
});

await example('unknown-delivery-after-send-timeout', {
  faults: { '/v0.0/10001/messages': ['timeout-after-write'] },
}, async (lab) => {
  const incoming = [message('notification-timeout', 'The gas line is leaking.')];
  const statuses = [await post(lab, incoming, 200), await post(lab, incoming, 200)];
  const [failure] = lab.mock.state.deadLetters.values();
  assert.equal(failure.delivery, 'unknown');
  assert.equal(lab.mock.state.outbound.length, 1);
  return statuses;
});

await example('emergency-and-crm-failure', { faults: { '/contacts/upsert': [503, 503, 503] } }, async (lab) => {
  const status = await post(lab, [message('fallback'), message('emergency', 'There is a gas leak.')], 200);
  assert.deepEqual([...lab.mock.state.handoffs.values()].map(({ reason }) => reason),
    ['emergency', 'crm_failure']);
  assert.equal(lab.mock.state.outbound.length, 2);
  return [status];
});

await example('handoff-sink-down', {
  faults: { '/tickets': [400], '/handoffs': [503, 503, 503] },
}, async (lab) => {
  const status = await post(lab, [message('dlq')], 500);
  assert.equal([...lab.mock.state.deadLetters.values()][0].kind, 'inbound_failure');
  await lab.reportError({ execution: { id: '9001', error: { httpCode: 503 } } });
  assert.equal(lab.mock.state.deadLetters.get('execution-9001').classification, 'transient');
  assert.equal(lab.mock.state.outbound.length, 0);
  return [status];
});
