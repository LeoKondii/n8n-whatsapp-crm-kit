import { createServer } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

const validKey = (key) => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key);
const validPhone = (phone) => typeof phone === 'string' && /^\+[1-9]\d{7,14}$/.test(phone);
const validLease = (token) => typeof token === 'string' && /^[0-9a-f-]{36}$/.test(token);
const reply = (status, body, headers) => ({ status, body, headers });
export const fixtureTokens = {
  gateway: 'synthetic-gateway-token', whatsapp: 'synthetic-outbound-token',
};

export async function startMockServices({ faults = {}, timeoutMs = 250, leaseMs = 120_000,
  now = Date.now, port = 0, onObservation = () => {} } = {}) {
  const state = {
    events: new Map(), contacts: new Map(), tickets: new Map(),
    handoffs: new Map(), notices: new Map(), deadLetters: new Map(), outbound: [],
  };
  const faultQueue = new Map(Object.entries(faults).map(([path, sequence]) => [path, [...sequence]]));
  const logs = [];
  const record = (entry) => { logs.push(entry); onObservation(entry); };
  const invalid = () => reply(400, { code: 'invalid_contract' });

  function handle(path, body) {
    if (path === '/events/claim' || path === '/events/complete') {
      const { eventKey, leaseToken } = body;
      if (!validKey(eventKey) || !validLease(leaseToken)) return invalid();
      const event = state.events.get(eventKey);
      if (path === '/events/complete') {
        if (event?.leaseToken !== leaseToken) return reply(409, { state: 'lease_lost' });
        state.events.set(eventKey, { state: 'complete', leaseToken });
        return reply(200, { state: 'complete' });
      }
      if (event?.state === 'complete') return reply(200, { state: 'complete' });
      if (event?.leaseUntil > now()) return reply(409, { state: 'busy' });
      state.events.set(eventKey, { state: 'claimed', leaseToken, leaseUntil: now() + leaseMs });
      const handoff = state.handoffs.get(eventKey);
      if (handoff) return reply(201, { state: 'claimed', route: 'handoff',
        reason: handoff.reason, failureStatus: handoff.failureStatus });
      return reply(201, { state: 'claimed', route: state.tickets.has(eventKey) ? 'crm' : null });
    }
    if (path === '/contacts/upsert') {
      if (!validPhone(body.phone)) return invalid();
      if (!state.contacts.has(body.phone)) {
        state.contacts.set(body.phone, { id: 'contact-' + (state.contacts.size + 1) });
      }
      return reply(200, state.contacts.get(body.phone));
    }
    if (path === '/tickets') {
      if (!validKey(body.eventKey) || ![...state.contacts.values()].some((entry) => entry.id === body.contactId) ||
          !['maintenance', 'billing', 'general'].includes(body.intent) ||
          !['text', 'other'].includes(body.messageType) ||
          typeof body.text !== 'string' || body.text.length > 4000) return invalid();
      const existing = state.tickets.get(body.eventKey);
      if (existing) return reply(200, { id: existing.id });
      if (state.handoffs.has(body.eventKey)) return reply(409, { code: 'handoff_committed' });
      const id = 'ticket-' + (state.tickets.size + 1);
      state.tickets.set(body.eventKey, { ...body, id });
      return reply(201, { id });
    }
    if (path === '/handoffs') {
      const phone = body.privateContact?.phone;
      if (!validKey(body.eventKey) || !validPhone(phone) || body.maskedPhone !== '***' + phone.slice(-4) ||
          !['urgent', 'high'].includes(body.priority) || !['emergency', 'crm_failure'].includes(body.reason)) {
        return invalid();
      }
      if (state.tickets.has(body.eventKey)) return reply(200, { route: 'crm' });
      if (state.handoffs.has(body.eventKey)) return reply(200, { route: 'handoff' });
      state.handoffs.set(body.eventKey, body);
      return reply(201, { route: 'handoff' });
    }
    if (path === '/handoffs/notice') {
      const { eventKey, noticeToken } = body;
      if (!state.handoffs.has(eventKey) || !validLease(noticeToken)) return invalid();
      if (!state.notices.has(eventKey)) state.notices.set(eventKey, {
        token: noticeToken, outcome: 'reserved', failedStatus: null,
      });
      const notice = state.notices.get(eventKey);
      const outcome = notice.outcome === 'reserved' && notice.token !== noticeToken ? 'unknown' : notice.outcome;
      return reply(200, { outcome,
        failedStatus: notice.failedStatus });
    }
    if (path === '/handoffs/notice-outcome') {
      const { eventKey, noticeToken, status, outcome } = body;
      const notice = state.notices.get(eventKey);
      const valid = ['sent', 'unknown'].includes(outcome) ? status === null : outcome === 'failed' &&
        Number.isInteger(status) && status >= 300 && status <= 599;
      if (!notice || notice.token !== noticeToken || !valid) return invalid();
      notice.outcome = outcome;
      notice.failedStatus = status;
      return reply(200, { stored: true });
    }
    if (path === '/dead-letter') {
      if (typeof body.key !== 'string' ||
          !['workflow_error', 'notification_failure', 'inbound_failure', 'intake_rejection'].includes(body.kind) ||
          typeof body.alert !== 'string') return invalid();
      state.deadLetters.set(body.key, body);
      return reply(200, { stored: true });
    }
    if (path === '/v0.0/10001/messages') {
      if (body.messaging_product !== 'whatsapp' || body.type !== 'text' ||
          !validPhone('+' + body.to) || typeof body.text?.body !== 'string') return invalid();
      state.outbound.push(body);
      return reply(200, { messaging_product: 'whatsapp', messages: [{ id: 'wamid.mock-outbound' }] });
    }
    if (path === '/classify') return reply(200, { intent: 'billing', priority: 'normal' });
    return reply(404, { code: 'unknown_route' });
  }

  const server = createServer(async (req, res) => {
    function send(result) {
      res.writeHead(result.status, { 'Content-Type': 'application/json', ...result.headers });
      res.end(JSON.stringify(result.body));
    }
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (req.method !== 'POST') return send(reply(405, { code: 'method_not_allowed' }));
    const token = path === '/v0.0/10001/messages' ? fixtureTokens.whatsapp : fixtureTokens.gateway;
    if (path !== '/classify' && req.headers.authorization !== 'Bearer ' + token) {
      return send(reply(401, { code: 'bad_fixture_authentication' }));
    }

    let body;
    try {
      let raw = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 64 * 1024) return send(reply(413, { code: 'body_too_large' }));
      }
      body = JSON.parse(raw);
    } catch {
      if (!res.destroyed) send(invalid());
      return;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return send(invalid());

    const fault = faultQueue.get(path)?.shift();
    // Injected 200 lets the request use the endpoint's normal success contract.
    if (fault === 'timeout' || fault === 'timeout-after-write') {
      const result = fault === 'timeout-after-write' ? handle(path, body) : invalid();
      record({ service: path, outcome: fault });
      const timer = setTimeout(() => send(result), timeoutMs);
      res.once('close', () => clearTimeout(timer));
      return;
    }
    const result = fault && typeof fault === 'object' ? fault :
      [400, 408, 429, 500, 502, 503, 504].includes(fault)
        ? reply(fault, { code: 'injected_failure' }, fault === 429 ? { 'Retry-After': '1' } : {})
        : handle(path, body);
    record({ service: path, status: result.status,
      ...(result.status < 300 && path === '/handoffs' && { priority: body.priority }),
      ...(result.status < 300 && path === '/dead-letter' && { kind: body.kind, classification: body.classification }),
      ...(result.status < 300 && path === '/v0.0/10001/messages' && {
        safeReplyMatches: /^(Your report has been flagged for our team\.|Our team will follow up on your message\.)/
          .test(body.text.body) && !/CRM|stack|503/i.test(body.text.body),
      }),
    });
    send(result);
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    logs, state,
    close: () => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const service = await startMockServices({ port: Number(process.env.KIT_MOCK_PORT || 8794),
    onObservation: (entry) => console.log(JSON.stringify(entry)) });
  console.log(JSON.stringify({ listening: service.origin, mode: 'synthetic-loopback' }));
}
