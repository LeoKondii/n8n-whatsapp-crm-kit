import assert from 'node:assert/strict';
import { test } from 'node:test';
import { envelope, message, startContractLab, syntheticPhone } from '../scripts/run-contract.js';
import { fixtureTokens } from '../mock/mockServices.js';

async function labFor(t, options) {
  const lab = await startContractLab(options);
  t.after(() => lab.close());
  return lab;
}
const statuses = (lab, service) => lab.mock.logs.filter((entry) => entry.service === service)
  .map((entry) => entry.status ?? entry.outcome);

async function expectPost(lab, messages, status = 200, options) {
  const response = await lab.post(envelope(messages), options);
  const body = await response.text();
  assert.equal(response.status, status, body);
  return body;
}

test('GET checks mode and verify token and returns exact plain-text challenge', async (t) => {
  const lab = await labFor(t);
  const good = await lab.challenge({ value: '0000431' });
  assert.equal(good.status, 200);
  assert.match(good.headers.get('content-type'), /^text\/plain/);
  assert.equal(await good.text(), '0000431');
  for (const query of [{ token: 'wrong' }, { mode: 'other' }, { value: 'unsafe' }]) {
    assert.equal((await lab.challenge(query)).status, 403);
  }
});

test('POST verifies exact raw bytes and quarantines invalid signed batches', async (t) => {
  const lab = await labFor(t);
  const body = JSON.stringify(envelope([message('hmac')]));
  assert.equal((await lab.post(body + '\n', { original: body })).status, 401);
  await expectPost(lab, [message('bad')], 401, { signature: 'sha256=' + '0'.repeat(64) });
  assert.equal((await lab.post('invalid json')).status, 400);
  assert.deepEqual(lab.mock.logs, []);
  assert.equal((await lab.post({ object: 'whatsapp_business_account', entry: [null] })).status, 400);
  await expectPost(lab, [message('badPhone', 'hello', '555-0142')], 400);
  await expectPost(lab, [message('oversized', 'x'.repeat(3 * 1024 * 1024))], 413);
  assert.deepEqual(lab.mock.logs.map(({ kind }) => kind), Array(3).fill('intake_rejection'));
  assert.equal(lab.mock.state.tickets.size, 0);
  assert.equal((await lab.post(body + '\n')).status, 200);
});

test('status-only and other-number deliveries are acknowledged without CRM work', async (t) => {
  const lab = await labFor(t);
  const status = envelope(undefined);
  status.entry[0].changes[0].value.statuses = [{ status: 'delivered' }];
  assert.equal((await lab.post(status)).status, 200);
  const other = envelope([message('wrongNumber')]);
  other.entry[0].changes[0].value.metadata.phone_number_id = '99999';
  assert.equal((await lab.post(other)).status, 200);
  assert.deepEqual(lab.mock.logs, []);
});

test('batch traversal normalizes input, handles media, and deduplicates two types of replay', async (t) => {
  const lab = await labFor(t);
  const first = message('batch-a', '  The heater requires repair.  ');
  const second = { ...message('batch-b'), type: 'image', text: undefined };
  const data = envelope([first, first]);
  data.entry.push(envelope([second]).entry[0]);
  assert.equal((await lab.post(data)).status, 200);
  await expectPost(lab, [first, second]);
  const tickets = [...lab.mock.state.tickets.values()];
  assert.equal(lab.mock.state.contacts.size, 1);
  assert.deepEqual(tickets.map(({ text, intent, messageType }) => [text, intent, messageType]),
    [['The heater requires repair.', 'maintenance', 'text'], ['', 'general', 'other']]);
  assert.deepEqual(statuses(lab, '/events/claim'), [201, 201, 200, 200]);
});

test('concurrent delivery creates one ticket and completed deliveries return 200', async (t) => {
  const lab = await labFor(t);
  const messages = [message('concurrent')];
  const responses = await Promise.all([lab.post(envelope(messages)), lab.post(envelope(messages))]);
  assert(responses.some((response) => response.status === 200));
  assert(responses.every((response) => [200, 500].includes(response.status)));
  for (const response of responses) await response.text();
  await expectPost(lab, messages);
  assert.equal(lab.mock.state.tickets.size, 1);
  assert.equal(statuses(lab, '/tickets').length, 1);
});

test('503 followed by 429 retries a ticket with bounded backoff', async (t) => {
  const lab = await labFor(t, { faults: { '/tickets': [503, 429, 200] } });
  await expectPost(lab, [message('eventual')]);
  assert.deepEqual(statuses(lab, '/tickets'), [503, 429, 201]);
  assert.deepEqual(lab.waits.map(({ seconds }) => seconds), [1, 2]);
  assert.equal(lab.mock.state.tickets.size, 1);
});

test('other transient responses retry and Retry-After increases the delay up to five seconds', async (t) => {
  const lab = await labFor(t, { faults: {
    '/contacts/upsert': [408, 500, 200],
    '/tickets': [{ status: 502, body: {}, headers: { 'Retry-After': '25' } }, 504, 200],
  } });
  await expectPost(lab, [message('all-transient')]);
  assert.deepEqual(statuses(lab, '/contacts/upsert'), [408, 500, 200]);
  assert.deepEqual(statuses(lab, '/tickets'), [502, 504, 201]);
  assert.deepEqual(lab.waits.map(({ seconds }) => seconds), [1, 2, 5, 2]);
});

test('lost response after a ticket write retries without creating a second ticket', async (t) => {
  const lab = await labFor(t, { faults: { '/tickets': ['timeout-after-write', 200] } });
  await expectPost(lab, [message('ambiguous')]);
  assert.deepEqual(statuses(lab, '/tickets'), ['timeout-after-write', 200]);
  assert.equal(lab.mock.state.tickets.size, 1);
  assert.equal(lab.mock.state.handoffs.size, 0);
});

test('timeout exhaustion creates one handoff after all three contact attempts', async (t) => {
  const lab = await labFor(t, { faults: { '/contacts/upsert': ['timeout', 'timeout', 'timeout'] } });
  await expectPost(lab, [message('outage')]);
  assert.deepEqual(statuses(lab, '/contacts/upsert'), ['timeout', 'timeout', 'timeout']);
  const [entry] = lab.mock.state.handoffs.values();
  assert.equal(entry.reason, 'crm_failure');
  assert.equal(entry.failureStatus, 0);
  assert.equal(entry.maskedPhone, '***0142');
  assert.deepEqual(statuses(lab, '/tickets'), []);
});

test('permanent CRM 400 routes directly to handoff without retry', async (t) => {
  const lab = await labFor(t, { faults: { '/tickets': [400] } });
  await expectPost(lab, [message('permanent')]);
  assert.deepEqual(statuses(lab, '/tickets'), [400]);
  assert.deepEqual(lab.waits, []);
  const [entry] = lab.mock.state.handoffs.values();
  assert.equal(entry.failureStatus, 400);
  assert.equal(entry.priority, 'high');
  assert.match(lab.mock.state.outbound[0].text.body, /team will follow up/i);
});

test('permanent CRM 400 without a body retains its status and does not retry', async (t) => {
  const lab = await labFor(t, { faults: { '/contacts/upsert': [{ status: 400 }] } });
  await expectPost(lab, [message('empty-400')]);
  assert.deepEqual(statuses(lab, '/contacts/upsert'), [400]);
  assert.equal(lab.mock.state.tickets.size, 0);
  assert.equal(lab.mock.state.handoffs.size, 1);
  assert.equal([...lab.mock.state.handoffs.values()][0].failureStatus, 400);
});

test('emergency skips CRM and the optional classifier and sends one safe reply', async (t) => {
  const lab = await labFor(t, { classifier: true });
  const incoming = [message('urgent', 'A gas leak in my apartment.')];
  await expectPost(lab, incoming);
  await expectPost(lab, incoming);
  assert.deepEqual(statuses(lab, '/classify'), []);
  assert.deepEqual(statuses(lab, '/contacts/upsert'), []);
  assert.equal(lab.mock.state.handoffs.size, 1);
  assert.equal(lab.mock.state.outbound.length, 1);
  assert.match(lab.mock.state.outbound[0].text.body, /call 911/i);
  assert.doesNotMatch(lab.mock.state.outbound[0].text.body, /gas leak|CRM|stack|503/i);
});

test('optional classifier overrides only contracted values and falls back on 503', async (t) => {
  const lab = await labFor(t, { classifier: true, faults: { '/classify': [200, 503] } });
  await expectPost(lab, [message('llm-success'), message('llm-fallback')]);
  assert.deepEqual(statuses(lab, '/classify'), [200, 503]);
  assert.deepEqual([...lab.mock.state.tickets.values()].map(({ intent }) => intent),
    ['billing', 'maintenance']);
});

test('an invalid classifier field rejects the whole classification', async (t) => {
  const lab = await labFor(t, { classifier: true, faults: { '/classify': [
    { status: 200, body: { intent: 'invalid', priority: 'urgent' } },
    { status: 200, body: { intent: 'billing', priority: 'invalid' } },
  ] } });
  await expectPost(lab, [message('invalid-intent'), message('invalid-priority')]);
  assert.equal(lab.mock.state.handoffs.size, 0);
  assert.deepEqual([...lab.mock.state.tickets.values()].map(({ intent }) => intent),
    ['maintenance', 'maintenance']);
});

test('notification reservation rejects nonnumeric status without copying private content into dead letters', async (t) => {
  const lab = await labFor(t, { faults: { '/handoffs/notice': [
    { status: 200, body: { outcome: 'failed', failedStatus: { text: 'PRIVATE_FIXTURE' } } },
  ] } });
  await expectPost(lab, [message('bad-notice', 'There is a gas leak.')], 500);
  assert.equal(lab.mock.state.outbound.length, 0);
  const records = [...lab.mock.state.deadLetters.values()];
  assert.deepEqual(records.map(({ kind, stage }) => [kind, stage]), [['inbound_failure', 'handoff']]);
  assert(!JSON.stringify(records).includes('PRIVATE_FIXTURE'));
});

test('emergency classification examines the full signed text before truncating private context', async (t) => {
  const lab = await labFor(t, { classifier: true });
  await expectPost(lab, [message('long-urgent', 'a'.repeat(4000) + ' gas leak')]);
  assert.deepEqual(statuses(lab, '/classify'), []);
  assert.equal(lab.mock.state.tickets.size, 0);
  const [entry] = lab.mock.state.handoffs.values();
  assert.equal(entry.priority, 'urgent');
  assert.equal(entry.privateContact.text.length, 4000);
  assert.equal(lab.mock.state.outbound.length, 1);
});

test('lost responses from handoff storage and reservation recover one acknowledgment', async (t) => {
  let now = 0;
  const lab = await labFor(t, { now: () => now, leaseMs: 100, faults: {
    '/handoffs': ['timeout-after-write', 200],
    '/handoffs/notice': ['timeout-after-write', 200],
    '/events/complete': [503, 503],
  } });
  const incoming = [message('handoff-lost-response', 'There is a gas leak.')];
  await expectPost(lab, incoming, 500);
  assert.deepEqual(statuses(lab, '/handoffs'), ['timeout-after-write', 200]);
  assert.deepEqual(statuses(lab, '/handoffs/notice'), ['timeout-after-write', 200]);
  assert.equal(lab.mock.state.handoffs.size, 1);
  assert.equal(lab.mock.state.outbound.length, 1);
  now = 101;
  await expectPost(lab, incoming);
  assert.equal(lab.mock.state.handoffs.size, 1);
  assert.equal(lab.mock.state.outbound.length, 1);
});

test('outbound timeout after acceptance enters DLQ without resending to WhatsApp', async (t) => {
  const lab = await labFor(t, { faults: { '/v0.0/10001/messages': ['timeout-after-write'] } });
  const incoming = [message('reply-may-have-delivered', 'There is a fire.')];
  await expectPost(lab, incoming);
  await expectPost(lab, incoming);
  assert.equal(lab.mock.state.outbound.length, 1);
  assert.deepEqual(statuses(lab, '/v0.0/10001/messages'), ['timeout-after-write']);
  const [failure] = lab.mock.state.deadLetters.values();
  assert.equal(failure.kind, 'notification_failure');
  assert.equal(failure.delivery, 'unknown');
  assert.equal(failure.status, null);
  assert.equal(failure.maskedPhone, '***0142');
  assert(!JSON.stringify(failure).includes(syntheticPhone));
});

test('handoff sink failure enters DLQ, avoids ACK, then replays after lease expiry', async (t) => {
  let now = 0;
  const lab = await labFor(t, { now: () => now, leaseMs: 100,
    faults: { '/handoffs': [503, 503, 503] } });
  const incoming = [message('lease-redelivery', 'There is a fire.')];
  await expectPost(lab, incoming, 500);
  await expectPost(lab, incoming, 500);
  assert.equal(lab.mock.state.handoffs.size, 0);
  assert.equal(lab.mock.state.outbound.length, 0);
  assert.deepEqual(statuses(lab, '/events/claim'), [201, 409]);
  assert.deepEqual([...lab.mock.state.deadLetters.values()].map(({ kind, stage }) => [kind, stage]),
    [['inbound_failure', 'handoff']]);
  now = 101;
  await expectPost(lab, incoming);
  assert.equal(lab.mock.state.handoffs.size, 1);
  assert.equal(lab.mock.state.outbound.length, 1);
});

test('error workflow retries its sink, classifies both classes, and strips arbitrary PII', async (t) => {
  const lab = await labFor(t, { faults: { '/dead-letter': [429, 200] } });
  const sensitive = 'phone +12025550142 email nobody@example.invalid customer=Example';
  await lab.reportError({ execution: { id: '101', error: {
    message: 'handoff_store_unavailable [line 17]', stack: sensitive }, lastNodeExecuted: 'Check Handoff Record' },
    workflow: { name: 'Harborline | Human Handoff' } });
  await lab.reportError({ trigger: { error: { httpCode: 400, message: sensitive, node: { name: sensitive } } },
    workflow: { name: 'Harborline | Human Handoff' } });
  const records = [...lab.mock.state.deadLetters.values()];
  assert.deepEqual(records.map(({ classification }) => classification), ['transient', 'permanent_or_unknown']);
  assert.deepEqual(records.map(({ status }) => status), [null, 400]);
  assert.equal(records[0].executionRef, '101');
  assert.equal(records[0].workflow, 'handoff');
  assert.equal(records[0].node, 'Check Handoff Record');
  assert.equal(records[1].executionRef, null);
  assert.equal(records[1].node, null);
  assert.match(records[1].key, /^trigger-/);
  assert(!JSON.stringify(records).includes('nobody'));
  assert(!JSON.stringify(records).includes(syntheticPhone));
  assert.deepEqual(statuses(lab, '/dead-letter'), [429, 200, 200]);
});

test('mock rejects malformed service contracts with proper HTTP responses', async (t) => {
  const lab = await labFor(t);
  const contactUrl = lab.mock.origin + '/contacts/upsert';
  assert.equal((await fetch(contactUrl)).status, 405);
  assert.equal((await fetch(contactUrl, { method: 'POST', body: '{}' })).status, 401);
  const headers = { Authorization: 'Bearer ' + fixtureTokens.gateway };
  for (const body of ['{', 'null', '{}', '[]']) {
    assert.equal((await fetch(contactUrl, { method: 'POST', body, headers })).status, 400);
  }
  const missing = await fetch(lab.mock.origin + '/missing', { method: 'POST', body: '{}', headers });
  assert.equal(missing.status, 404);
});

test('natural emergency phrases and media captions bypass CRM', async (t) => {
  const lab = await labFor(t);
  const examples = ['There is a smell of gas in my unit', 'The gas is leaking', 'Our pipes burst',
    'A pipe burst in the bathroom', 'Burst pipes everywhere', 'gas\nleak',
    'The outlet is sparking', 'My CO alarm is going off', 'Water is pouring through the ceiling',
    'There is a gas smell in my kitchen', 'Strong gas odor in the hallway', 'Leaking gas from the stove',
    'A pipe has burst', 'The pipe just burst', 'Sparking outlet in the bedroom', 'The outlets are sparking',
    'CO detector is going off', "Water's pouring in", 'The basement floods',
    'I smell natural gas', 'There is a leak of gas', 'We have a gas-leak',
    'The gas smells really strong', 'My gas has been leaking', 'gas leaked',
    'a pipe is bursting', 'Something is burning', 'there are flames',
    'The gas line is leaking', 'The gas pipe is leaking', 'Gas stove is leaking',
    'Gas line leak in the basement', 'There is a leak in the gas line', 'I think gas is escaping',
    'The outlet is smoking', 'A pipe exploded', 'Water is gushing from the ceiling', 'CO monitor keeps beeping'];
  const media = { ...message('caption'), type: 'image', image: { caption: 'Gas leak in my kitchen' } };
  const button = { ...message('interactive'), type: 'interactive',
    interactive: { button_reply: { title: 'Gas leak' } } };
  await expectPost(lab, [...examples.map((text, index) => message('emergency' + index, text)),
    media, button, message('battery', 'The smoke detector needs a new battery.')]);
  assert.equal(lab.mock.state.handoffs.size, examples.length + 2);
  assert.equal(lab.mock.state.tickets.size, 1);
});

test('a large authenticated batch handles the emergency before nonurgent CRM work', async (t) => {
  const lab = await labFor(t);
  const batch = [...Array.from({ length: 25 }, (_, i) => message('ordinary-' + i, 'x'.repeat(12_000))),
    message('urgent-at-end', 'There is a fire.')];
  await expectPost(lab, batch);
  assert.equal(lab.mock.state.handoffs.size, 1);
  assert.equal(lab.mock.state.tickets.size, 25);
  const services = lab.mock.logs.map(({ service }) => service);
  assert(services.indexOf('/handoffs') < services.indexOf('/contacts/upsert'));
});

test('redelivery resumes a committed handoff instead of creating a CRM ticket', async (t) => {
  let now = 0;
  const lab = await labFor(t, { now: () => now, leaseMs: 100,
    faults: { '/tickets': [400], '/events/complete': [503, 503] } });
  const incoming = [message('stable-handoff')];
  await expectPost(lab, incoming, 500);
  now = 101;
  await expectPost(lab, incoming);
  assert.deepEqual(statuses(lab, '/tickets'), [400]);
  assert.equal(lab.mock.state.tickets.size, 0);
  assert.equal(lab.mock.state.handoffs.size, 1);
  assert.equal(lab.mock.state.outbound.length, 1);
});

test('a CRM ticket that committed before three lost responses remains the only work item', async (t) => {
  const lab = await labFor(t, { faults: { '/tickets': Array(3).fill('timeout-after-write') } });
  await expectPost(lab, [message('ambiguous-crm')]);
  assert.equal(lab.mock.state.tickets.size, 1);
  assert.equal(lab.mock.state.handoffs.size, 0);
});

test('redelivery completes a committed ticket without another call to the CRM', async (t) => {
  let now = 0;
  const lab = await labFor(t, { now: () => now, leaseMs: 100,
    faults: { '/events/complete': [503, 503] } });
  const incoming = [message('stable-ticket')];
  await expectPost(lab, incoming, 500);
  now = 101;
  await expectPost(lab, incoming);
  assert.deepEqual(statuses(lab, '/tickets'), [201]);
  assert.equal(lab.mock.state.handoffs.size, 0);
});

test('redelivery records unknown delivery after lost reservation responses or a failed outcome write', async (t) => {
  for (const faults of [
    { '/handoffs/notice': Array(3).fill('timeout-after-write') },
    { '/v0.0/10001/messages': [503], '/handoffs/notice-outcome': [503, 503, 503] },
  ]) {
    let now = 0;
    const lab = await labFor(t, { now: () => now, leaseMs: 100, faults });
    const incoming = [message('unknown-notice', 'There is a fire.')];
    await expectPost(lab, incoming, 500);
    now = 101;
    await expectPost(lab, incoming);
    assert.equal(lab.mock.state.outbound.length, 0);
    const failure = [...lab.mock.state.deadLetters.values()].find(({ kind }) => kind === 'notification_failure');
    assert.equal(failure.delivery, 'unknown');
    assert.equal(failure.status, null);
    assert.equal(failure.maskedPhone, '***0142');
  }
});

test('a failed item and a malformed item do not prevent a later valid item', async (t) => {
  let now = 0;
  const lab = await labFor(t, { now: () => now, leaseMs: 100,
    faults: { '/tickets': [400], '/handoffs': [503, 503, 503] } });
  const messages = [message('failed'), message('badphone', 'Example', 'invalid-phone'),
    message('later', 'Question about an invoice.')];
  await expectPost(lab, messages, 500);
  await expectPost(lab, messages, 500);
  assert.equal(lab.mock.state.tickets.size, 1);
  const records = [...lab.mock.state.deadLetters.values()];
  assert.deepEqual(records.map(({ kind }) => kind), ['inbound_failure', 'intake_rejection']);
  assert.equal(records[1].invalidCount, 1);
  assert.equal(records[0].maskedPhone, '***0142');
  assert(!JSON.stringify(records).includes(syntheticPhone));
  assert(!JSON.stringify(records).includes('invalid-phone'));
  now = 101;
  await expectPost(lab, messages);
  assert.equal(lab.mock.state.tickets.size, 2);
});

test('exhausted item alert attempts surface as an unexpected error and reach the global workflow', async (t) => {
  const lab = await labFor(t, { faults: {
    '/events/claim': [503], '/dead-letter': [503, 503, 503, 200],
  } });
  await expectPost(lab, [message('alert-failure')], 500);
  assert.deepEqual(statuses(lab, '/dead-letter'), [503, 503, 503, 200]);
  const [record] = lab.mock.state.deadLetters.values();
  assert.equal(record.kind, 'workflow_error');
  assert.equal(record.executionRef, '1');
  assert.equal(record.workflow, 'router');
  assert.equal(record.node, 'Raise Failed Alert');
  assert.equal(record.classification, 'transient');
});

test('known delivery failure is durably recoverable after the DLQ is down', async (t) => {
  let now = 0;
  const lab = await labFor(t, { now: () => now, leaseMs: 100,
    faults: { '/v0.0/10001/messages': [503], '/dead-letter': [503, 503, 503] } });
  const incoming = [message('recover-failed-notification', 'There is a gas leak.')];
  await expectPost(lab, incoming, 500);
  assert.deepEqual(statuses(lab, '/v0.0/10001/messages'), [503]);
  now = 101;
  await expectPost(lab, incoming);
  assert.deepEqual(statuses(lab, '/v0.0/10001/messages'), [503]);
  const failure = [...lab.mock.state.deadLetters.values()].find(({ kind }) => kind === 'notification_failure');
  assert.equal(failure.status, 503);
  assert.equal(failure.delivery, 'failed');
  assert.equal(failure.maskedPhone, '***0142');
  assert.match(failure.eventKey, /^[0-9a-f]{64}$/);
});
