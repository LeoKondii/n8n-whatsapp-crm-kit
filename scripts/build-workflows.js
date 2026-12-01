import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const IDS = {
  router: 'HarborlineRouter',
  handoff: 'HarborlineHumans',
  errors: 'HarborlineErrors',
};
const json = (expression) => '={{ ' + expression + ' }}';
const from = (name) => '$(' + JSON.stringify(name) + ').item.json';
const gateway = '$env.KIT_GATEWAY_URL';
const timeout = json('Number($env.KIT_TIMEOUT_MS || 1500)');
const gatewayHeaders = [
  { name: 'Authorization', value: json('"Bearer " + $env.KIT_GATEWAY_TOKEN') },
];
const emergencyTerms = [
  /\b(?:fire|flames?|burning|smoke|sparks?|flood(?:s|ing|ed)?|carbon\s+monoxide)\b/,
  /\bgas[\s-]+(?:(?:is\s+|has\s+been\s+)?leak(?:s|ing|ed)?|smells?|odou?r)\b/,
  /\b(?:leaking|leak\s+of|(?:smell|odou?r)(?:s|ing)?(?:\s+(?:like|of))?)\s+(?:natural\s+)?gas\b/,
  /\bgas(?:\s+(?:line|pipe|stove|heater))?\s+(?:(?:is|was)\s+)?(?:leak(?:s|ing|ed)?|escaping)\b/,
  /\bleak(?:ing)?\s+(?:in|from|at)\s+(?:the\s+|a\s+|my\s+)?gas\s+(?:line|pipe|stove|heater)\b/,
  /\b(?:burst\s+pipes?|pipes?\s+(?:(?:has|have)\s+)?(?:just\s+)?burst)\b/,
  /\bpipes?\s+(?:(?:is|are)\s+)?(?:bursting|exploded)\b/,
  /\b(?:sparking\s+outlets?|(?:outlets?|wiring)\s+(?:(?:is|are)\s+)?sparking)\b/,
  /\b(?:outlets?|wiring)\s+(?:(?:is|are)\s+)?smoking\b/,
  /\bco\s+(?:alarm|detector|monitor)\b/,
  /\bwater(?:['’]s)?\s+(?:is\s+)?(?:pouring|gushing)\b/,
];
const emergencyPattern = new RegExp(emergencyTerms.map((rule) => rule.source).join('|'), 'i');

function createWorkflow(id, name, errorWorkflow) {
  const workflow = {
    id, name, active: false,
    nodes: [], connections: {},
    settings: {
      executionOrder: 'v1', saveDataSuccessExecution: 'none',
      saveDataErrorExecution: 'none', saveManualExecutions: false,
      saveExecutionProgress: false, ...(errorWorkflow && { errorWorkflow }),
    },
    meta: { templateCredsSetupCompleted: false },
    pinData: {}, tags: [],
  };

  function add(name, type, typeVersion, parameters, extra = {}) {
    const nodeId = createHash('sha256').update(id + '/' + name).digest('hex').slice(0, 32);
    const uuid = nodeId.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
    const index = workflow.nodes.length;
    workflow.nodes.push({
      id: uuid, name, type: 'n8n-nodes-base.' + type, typeVersion, parameters,
      position: [240 * (index % 8), 200 * Math.floor(index / 8)],
      ...(['webhook', 'wait'].includes(type) && { webhookId: uuid }),
      ...extra,
    });
    return name;
  }

  function link(source, target, output = 0) {
    const entry = workflow.connections[source] ??= { main: [] };
    while (entry.main.length <= output) entry.main.push([]);
    entry.main[output].push({ node: target, type: 'main', index: 0 });
  }

  function code(name, fn, ...args) {
    const source = 'return await (' + fn.toString() + ').call(this' +
      args.map((arg) => ', ' + arg).join('') + ');';
    return add(name, 'code', 2, { mode: 'runOnceForEachItem', jsCode: source });
  }

  function condition(name, expression) {
    return add(name, 'if', 2.2, {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [{
          id: 'condition', leftValue: json(expression), rightValue: '',
          operator: { type: 'boolean', operation: 'true', singleValue: true },
        }],
        combinator: 'and',
      },
      options: {},
    });
  }

  function http(name, url, body, headers = gatewayHeaders) {
    return add(name, 'httpRequest', 4.2, {
      method: 'POST', url: json(url),
      sendHeaders: true, specifyHeaders: 'keypair', headerParameters: { parameters: headers },
      sendBody: true, contentType: 'json', specifyBody: 'json', jsonBody: json(body),
      options: {
        timeout, redirect: { redirect: { followRedirects: false } },
        response: { response: { fullResponse: true, neverError: true, responseFormat: 'autodetect' } },
      },
    }, { onError: 'continueRegularOutput', retryOnFail: false });
  }

  function retry(name, path, body, count = 3) {
    const result = code(name + ' Result', summarizeHttp, '$json');
    const requests = Array.from({ length: count }, (_, i) =>
      http(name + ' Attempt ' + (i + 1), gateway + ' + ' + JSON.stringify(path), body));
    for (let i = 0; i < requests.length - 1; i++) {
      const retryable = condition(name + ' Retry ' + (i + 1),
        '$json.statusCode === undefined || [408, 429, 500, 502, 503, 504].includes(Number($json.statusCode))');
      const delay = add(name + ' Backoff ' + (i + 1), 'wait', 1.1, {
        resume: 'timeInterval', unit: 'seconds',
        amount: json('Math.max(' + (i + 1) + ', Math.min(5, Number($json.headers?.["retry-after"]) || 0))'),
      });
      link(requests[i], retryable);
      link(retryable, delay);
      link(delay, requests[i + 1]);
      link(retryable, result, 1);
    }
    link(requests.at(-1), result);
    return { entry: requests[0], result };
  }

  return { workflow, add, code, condition, http, retry, link };
}

function verifyChallenge(input, configuredToken) {
  const { timingSafeEqual } = require('crypto');
  if (typeof configuredToken !== 'string' || !configuredToken) {
    return { json: { status: 503, challenge: 'Unavailable' } };
  }
  const query = input.query ?? {};
  const token = query['hub.verify_token'];
  const challenge = query['hub.challenge'];
  const expected = Buffer.from(configuredToken);
  if (query['hub.mode'] !== 'subscribe' || typeof token !== 'string' ||
      typeof challenge !== 'string' || !/^\d{1,64}$/.test(challenge) ||
      Buffer.byteLength(token) !== expected.length ||
      !timingSafeEqual(Buffer.from(token), expected)) {
    return { json: { status: 403, challenge: 'Forbidden' } };
  }
  return { json: { status: 200, challenge } };
}

async function readWebhook(item, secret, phoneNumberId, emergencyPattern) {
  const { createHmac, createHash, timingSafeEqual } = require('crypto');
  const reject = (status) => ({ json: { status, messages: [] } });
  const quarantine = (raw, status, invalidCount) => ({
    intakeStatus: status, invalidCount,
    batchKey: createHmac('sha256', secret).update('quarantine:').update(raw).digest('hex'),
  });
  if (!secret || !/^\d{1,25}$/.test(phoneNumberId ?? '')) return reject(503);

  const signatures = Object.entries(item.json.headers ?? {})
    .filter(([name]) => name.toLowerCase() === 'x-hub-signature-256');
  const signature = signatures.length === 1 ? signatures[0][1] : undefined;
  if (typeof signature !== 'string' || !/^sha256=[0-9a-f]{64}$/i.test(signature)) {
    return reject(401);
  }

  if (!item.binary?.data) return reject(400);
  const raw = await this.helpers.getBinaryDataBuffer(0, 'data');
  if (!raw?.length) return reject(400);
  const expected = createHmac('sha256', secret).update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) return reject(401);
  if (raw.length > 3 * 1024 * 1024) {
    return { json: { status: 413, messages: [quarantine(raw, 413, null)] } };
  }

  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return reject(400);
  }
  if (payload?.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) {
    return reject(400);
  }

  const messages = new Map();
  let invalidCount = 0;
  for (const entry of payload.entry) {
    if (!Array.isArray(entry?.changes)) {
      invalidCount++;
      continue;
    }
    for (const change of entry.changes) {
      if (change?.field !== 'messages') continue;
      const value = change.value;
      if (!value || value.metadata?.phone_number_id !== phoneNumberId) continue;
      if (value.messages === undefined) continue;
      if (!Array.isArray(value.messages)) {
        invalidCount++;
        continue;
      }
      for (const message of value.messages) {
        if (typeof message?.id !== 'string' || !/^wamid\.[A-Za-z0-9_+=/-]{1,245}$/.test(message.id) ||
            typeof message.from !== 'string' || !/^[1-9]\d{7,14}$/.test(message.from) ||
            typeof message.type !== 'string' ||
            (message.type === 'text' && typeof message.text?.body !== 'string')) {
          invalidCount++;
          continue;
        }
        const eventKey = createHash('sha256').update(phoneNumberId + ':' + message.id).digest('hex');
        if (messages.has(eventKey)) continue;
        const rawText = message.type === 'text' ? message.text.body :
          ['image', 'video', 'document'].includes(message.type) ? message[message.type]?.caption :
            message.type === 'button' ? message.button?.text :
              message.type === 'interactive'
                ? message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title
                : '';
        const text = typeof rawText === 'string' ? rawText.trim() : '';
        const triageText = text.replace(/\bsmoke\s+(?:alarm|detector)\s+(?:(?:needs?|requires?)\s+(?:a\s+)?(?:new\s+)?batter(?:y|ies)|battery\s+(?:is\s+)?low)\b/gi, '');
        messages.set(eventKey, {
          eventKey, phone: '+' + message.from, text: text.slice(0, 4000),
          emergency: emergencyPattern.test(triageText),
          messageType: message.type === 'text' ? 'text' : 'other',
        });
      }
    }
  }
  const batch = [...messages.values()].sort((a, b) => Number(b.emergency) - Number(a.emergency));
  const status = invalidCount && !batch.length ? 400 : 200;
  if (invalidCount) batch.push(quarantine(raw, 400, invalidCount));
  return { json: { status, messages: batch } };
}

function prepareMessage(message) {
  const { randomUUID } = require('crypto');
  const text = message.text.toLowerCase();
  let intent = 'general';
  if (/\b(invoice|billing|refund|payment)\b/.test(text)) intent = 'billing';
  if (/\b(repair|leak|plumb\w*|broken|maintenance|heating|air conditioning)\b/.test(text)) {
    intent = 'maintenance';
  }
  const priority = message.emergency ? 'urgent' : 'normal';
  return { json: { ...message, leaseToken: randomUUID(), intent, priority } };
}

function summarizeHttp(input) {
  const status = Number(input.statusCode) || 0;
  const body = typeof input.body === 'object' && input.body !== null ? input.body : {};
  return { json: { status, body } };
}

function classifyClaim(result) {
  if (result.status === 201 && result.body.state === 'claimed') {
    const route = result.body.route ?? null;
    if (route === null || route === 'crm') return { json: { state: 'claimed', route } };
    if (route === 'handoff' && ['emergency', 'crm_failure'].includes(result.body.reason)) {
      return { json: { state: 'claimed', route, reason: result.body.reason, status: result.body.failureStatus } };
    }
  }
  if (result.status === 200 && result.body.state === 'complete') return { json: { state: 'complete' } };
  if (result.status === 409 && result.body.state === 'busy') return { json: { state: 'busy' } };
  return { json: { state: 'failed', status: result.status } };
}

function prepareItemFailure(message, stage, status = null) {
  return { json: {
    kind: 'inbound_failure', key: 'inbound-' + message.eventKey + '-' + stage,
    eventKey: message.eventKey, workflow: 'router', stage, status,
    maskedPhone: '***' + message.phone.slice(-4),
    alert: 'Check gateway availability and the event state before redelivery.',
  } };
}

function prepareQuarantine(input) {
  return { json: {
    kind: 'intake_rejection', key: 'intake-' + input.batchKey, workflow: 'router',
    status: input.intakeStatus, invalidCount: input.invalidCount,
    alert: 'Inspect provider delivery metadata for rejected batch members or size limits.',
  } };
}

function chooseTriage(message, classifier = {}) {
  const body = classifier.body;
  const valid = classifier.statusCode === 200 && ['maintenance', 'billing', 'general'].includes(body?.intent) &&
    ['urgent', 'normal'].includes(body?.priority);
  const intent = valid ? body.intent : message.intent;
  const urgent = message.priority === 'urgent' || (valid && body.priority === 'urgent');
  const priority = urgent ? 'urgent' : 'normal';
  return { json: { intent, priority } };
}

function prepareHandoff(input) {
  if (typeof input.eventKey !== 'string' || !/^[0-9a-f]{64}$/.test(input.eventKey) ||
      typeof input.phone !== 'string' || !/^\+[1-9]\d{7,14}$/.test(input.phone) ||
      !['emergency', 'crm_failure'].includes(input.reason)) {
    throw new Error('invalid_handoff_input');
  }
  const status = Number.isInteger(input.failureStatus) &&
    input.failureStatus >= 100 && input.failureStatus <= 599 ? input.failureStatus : 0;
  const priority = input.reason === 'emergency' ? 'urgent' : 'high';
  const maskedPhone = '***' + input.phone.slice(-4);
  return {
    json: {
      eventKey: input.eventKey, priority, phone: input.phone, maskedPhone,
      noticeToken: require('crypto').randomUUID(),
      reason: input.reason, text: typeof input.text === 'string' ? input.text.slice(0, 4000) : '',
      failureStatus: input.reason === 'crm_failure' ? status : null,
      customerReply: priority === 'urgent'
        ? 'Your report has been flagged for our team. If anyone is in immediate danger, leave the area if safe and call 911. Do not wait for a WhatsApp reply.'
        : 'Our team will follow up on your message. Thank you for your patience.',
    },
  };
}

function checkNoticeReservation(result) {
  const { failedStatus, outcome } = result.body;
  const failureCode = Number.isInteger(failedStatus) && failedStatus >= 300 && failedStatus <= 599;
  const valid = outcome === 'failed' ? failureCode :
    ['reserved', 'sent', 'unknown'].includes(outcome) && failedStatus === null;
  if (result.status < 200 || result.status >= 300 || !valid) {
    throw new Error('notification_reservation_unavailable');
  }
  return { json: { outcome, failedStatus } };
}

function requireStored(result, label) {
  if (result.status < 200 || result.status >= 300) throw new Error(label);
  return { json: { accepted: true } };
}

function globalError(input, executionId, knownWorkflows) {
  const error = input.execution?.error ?? input.trigger?.error ?? {};
  const rawStatus = Number(error.httpCode ?? error.statusCode ?? error.response?.statusCode);
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : null;
  const knownTransient = new Set([
    'event_claim_unavailable', 'event_complete_unavailable',
    'handoff_store_unavailable', 'notification_reservation_unavailable',
    'notification_outcome_unavailable', 'notification_dlq_unavailable',
    'inbound_alert_sink_unavailable',
  ]);
  const errorLabel = typeof error.message === 'string' ? error.message.split(' [line ', 1)[0] : '';
  const transient = [408, 429, 500, 502, 503, 504].includes(status) ||
    ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED'].includes(error.code) ||
    knownTransient.has(errorLabel);
  const candidate = String(input.execution?.id ?? '');
  const safeId = /^[0-9]{1,32}$/.test(candidate) ? candidate : null;
  const handlerId = /^[0-9]{1,32}$/.test(String(executionId))
    ? String(executionId) : require('crypto').randomUUID();
  const known = knownWorkflows.find((workflow) => workflow.name === input.workflow?.name);
  const node = input.execution?.lastNodeExecuted ?? error.node?.name;
  return {
    json: {
      kind: 'workflow_error', key: safeId ? 'execution-' + safeId : 'trigger-' + handlerId,
      executionRef: safeId, workflow: known?.label ?? 'unknown',
      node: known?.nodes.includes(node) ? node : null,
      classification: transient ? 'transient' : 'permanent_or_unknown',
      status, alert: 'Check this workflow and node in the runbook or monitored n8n error metadata.',
    },
  };
}

function router() {
  const { workflow, add, code, condition, http, retry, link } =
    createWorkflow(IDS.router, 'Harborline | WhatsApp Inbound to CRM', IDS.errors);
  const webhook = (name, method, options = {}) => add(name, 'webhook', 2, {
    httpMethod: method, path: 'harborline-whatsapp', responseMode: 'responseNode', options,
  });
  const respond = (name, expression, status) => add(name, 'respondToWebhook', 1.1, {
    respondWith: 'text', responseBody: json(expression), options: {
      responseCode: json(status),
      responseHeaders: { entries: [{ name: 'Content-Type', value: 'text/plain; charset=utf-8' }] },
    },
  });
  const verify = code('Check Subscription', verifyChallenge, '$json', '$env.WHATSAPP_VERIFY_TOKEN');
  link(webhook('WhatsApp Challenge', 'GET'), verify);
  link(verify, respond('Return Challenge', '$json.challenge', '$json.status'));

  const read = code('Verify Raw Signature and Read Batch', readWebhook, '$input.item',
    '$env.WHATSAPP_APP_SECRET', '$env.WHATSAPP_PHONE_NUMBER_ID', emergencyPattern.toString());
  link(webhook('WhatsApp Events', 'POST', { rawBody: true }), read);
  const batch = condition('Has Items to Process', '$json.messages.length > 0');
  link(read, batch);
  link(batch, respond('Return Intake Status', '$json.status === 200 ? "OK" : "Rejected"', '$json.status'), 1);
  const split = add('Split Messages', 'code', 2, {
    mode: 'runOnceForAllItems',
    jsCode: 'return $input.first().json.messages.map(json => ({ json, pairedItem: { item: 0 } }));',
  });
  const loop = add('Loop Messages', 'splitInBatches', 3, { batchSize: 1, options: {} });
  link(batch, split);
  link(split, loop);
  const batchOutcome = add('Summarize Batch Results', 'code', 2, {
    mode: 'runOnceForAllItems',
    jsCode: 'const results = $input.all(); return [{ json: { failed: results.some(item => item.json.failed === true), alertFailed: results.some(item => item.json.alertFailed === true) } }];',
  });
  link(loop, batchOutcome);
  const alertFailed = condition('Alert Sink Exhausted', '$json.alertFailed');
  link(batchOutcome, alertFailed);
  link(alertFailed, add('Raise Failed Alert', 'stopAndError', 1, {
    errorType: 'errorMessage', errorMessage: 'inbound_alert_sink_unavailable',
  }));
  const originalStatus = '$(' + JSON.stringify(read) + ').first().json.status';
  link(alertFailed, respond('Acknowledge Batch', '$json.failed ? "Retry later" : (' +
    originalStatus + ' === 200 ? "OK" : "Rejected")', '$json.failed ? 500 : ' + originalStatus), 1);
  const isQuarantine = condition('Is Quarantine Record', '!!$json.batchKey');
  link(loop, isQuarantine, 1);
  const quarantine = code('Describe Intake Rejection', prepareQuarantine, '$json');
  link(isQuarantine, quarantine);
  const quarantineWrite = retry('Store Intake Rejection', '/dead-letter', from(quarantine));
  link(quarantine, quarantineWrite.entry);
  const quarantineResult = code('Return Quarantine Result', function (result) {
    const alertFailed = result.status < 200 || result.status >= 300;
    return { json: { failed: alertFailed, alertFailed } };
  }, '$json');
  link(quarantineWrite.result, quarantineResult);
  link(quarantineResult, loop);
  const message = code('Build Message Context', prepareMessage, '$json');
  link(isQuarantine, message, 1);

  const m = from(message);
  const failed = code('Return Failed Item', function () {
    return { json: { failed: true } };
  });
  const itemFailure = code('Describe Item Failure', prepareItemFailure, m, '$json.stage', '$json.status');
  const storeFailure = retry('Store Item Failure', '/dead-letter', from(itemFailure));
  link(itemFailure, storeFailure.entry);
  const failureResult = code('Return Failed Item With Alert Status', function (result) {
    return { json: { failed: true, alertFailed: result.status < 200 || result.status >= 300 } };
  }, '$json');
  link(storeFailure.result, failureResult);
  link(failureResult, loop);
  link(failed, loop);

  const lease = '({ eventKey: ' + m + '.eventKey, leaseToken: ' + m + '.leaseToken })';
  // Claim is single-shot so a lost response cannot be mistaken for a fresh lease.
  const claim = retry('Claim Event', '/events/claim', lease, 1);
  link(message, claim.entry);
  const claimResult = code('Check Lease', classifyClaim, '$json');
  link(claim.result, claimResult);
  const claimed = condition('Lease Acquired', '$json.state === "claimed"');
  link(claimResult, claimed);
  const resumeCrm = condition('Resume Committed Ticket', '$json.route === "crm"');
  const resumeHandoff = condition('Resume Committed Handoff', '$json.route === "handoff"');
  link(claimed, resumeCrm);
  link(resumeCrm, resumeHandoff, 1);
  const alreadyDone = condition('Event Already Complete', '$json.state === "complete"');
  link(claimed, alreadyDone, 1);
  link(alreadyDone, loop);
  const busy = condition('Lease Held by Another Run', '$json.state === "busy"');
  link(alreadyDone, busy, 1);
  link(busy, failed);
  const claimFailed = code('Mark Failed Claim', failureStage, '"claim"', '$json.status');
  link(busy, claimFailed, 1);
  link(claimFailed, itemFailure);
  const useClassifier = condition('Classifier Enabled',
    m + '.priority !== "urgent" && ' + m + '.text.length > 0 && !!$env.KIT_CLASSIFIER_URL');
  link(resumeHandoff, useClassifier, 1);
  const classifier = http('Optional Intent Classifier', '$env.KIT_CLASSIFIER_URL',
    '({ text: ' + m + '.text })', []);
  const triage = code('Resolve Intent and Priority', chooseTriage, m, '$json');
  link(useClassifier, classifier);
  link(useClassifier, triage, 1);
  link(classifier, triage);

  const t = from(triage);
  const urgent = condition('Emergency', '$json.priority === "urgent"');
  link(triage, urgent);
  const contact = retry('Upsert Contact', '/contacts/upsert', '({ phone: ' + m + '.phone })');
  link(urgent, contact.entry, 1);
  const validContact = condition('Contact Available',
    '$json.status >= 200 && $json.status < 300 && typeof $json.body.id === "string" && $json.body.id.length > 0');
  link(contact.result, validContact);
  const contactRef = from(contact.result);
  const ticket = retry('Create Ticket', '/tickets', '({ eventKey: ' + m + '.eventKey, contactId: ' +
    contactRef + '.body.id, intent: ' + t + '.intent, messageType: ' + m +
    '.messageType, text: ' + m + '.text })');
  link(validContact, ticket.entry);
  const validTicket = condition('Ticket Created',
    '$json.status >= 200 && $json.status < 300 && typeof $json.body.id === "string" && $json.body.id.length > 0');
  link(ticket.result, validTicket);
  const emergency = code('Prepare Emergency', buildHandoffInput, m, '"emergency"', 'null');
  const fallback = code('Prepare CRM Fallback', buildHandoffInput, m, '"crm_failure"', '$json.status');
  link(urgent, emergency);
  link(validContact, fallback, 1);
  link(validTicket, fallback, 1);
  const priorHandoff = code('Restore Handoff Route', buildHandoffInput, m, '$json.reason', '$json.status');
  link(resumeHandoff, priorHandoff);
  const handoff = add('Call Human Handoff', 'executeWorkflow', 1.2, {
    source: 'database',
    workflowId: { __rl: true, value: json('$env.HANDOFF_WORKFLOW_ID'), mode: 'id' },
    mode: 'each', options: { waitForSubWorkflow: true },
  }, { onError: 'continueRegularOutput' });
  link(emergency, handoff);
  link(fallback, handoff);
  link(priorHandoff, handoff);
  const complete = retry('Complete Event', '/events/complete', lease, 2);
  link(validTicket, complete.entry);
  link(resumeCrm, complete.entry);
  const handoffAccepted = condition('Handoff Accepted', '$json.accepted === true');
  link(handoff, handoffAccepted);
  link(handoffAccepted, complete.entry);
  const handoffFailed = code('Mark Failed Handoff', failureStage, '"handoff"');
  link(handoffAccepted, handoffFailed, 1);
  link(handoffFailed, itemFailure);
  const completed = condition('Event Completed', '$json.status >= 200 && $json.status < 300');
  link(complete.result, completed);
  link(completed, loop);
  const completionFailed = code('Mark Failed Completion', failureStage, '"completion"', '$json.status');
  link(completed, completionFailed, 1);
  link(completionFailed, itemFailure);
  return workflow;
}

function failureStage(stage, status = null) {
  return { json: { stage, status } };
}

function buildHandoffInput(message, reason, failureStatus) {
  return { json: { eventKey: message.eventKey, phone: message.phone, text: message.text, reason, failureStatus } };
}

function handoff() {
  const { workflow, add, code, condition, http, retry, link } =
    createWorkflow(IDS.handoff, 'Harborline | Human Handoff', IDS.errors);
  const trigger = add('Receive Handoff', 'executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' });
  const prepare = code('Build Handoff Record', prepareHandoff, '$json');
  link(trigger, prepare);
  const h = from(prepare);
  const save = retry('Store Handoff', '/handoffs',
    '({ eventKey: ' + h + '.eventKey, priority: ' + h + '.priority, reason: ' + h +
    '.reason, failureStatus: ' + h + '.failureStatus, maskedPhone: ' + h + '.maskedPhone, ' +
    'privateContact: { phone: ' + h + '.phone, text: ' + h + '.text } })');
  link(prepare, save.entry);
  const confirmed = code('Check Handoff Record', function (result) {
    if (result.status < 200 || result.status >= 300 || !['crm', 'handoff'].includes(result.body.route)) {
      throw new Error('handoff_store_unavailable');
    }
    return { json: { route: result.body.route } };
  }, '$json');
  link(save.result, confirmed);
  const success = code('Return Accepted Handoff', accepted);
  const crmAlreadyCommitted = condition('Ticket Already Exists', '$json.route === "crm"');
  link(confirmed, crmAlreadyCommitted);
  link(crmAlreadyCommitted, success);
  const reserve = retry('Reserve Acknowledgment', '/handoffs/notice', '({ eventKey: ' + h +
    '.eventKey, noticeToken: ' + h + '.noticeToken })');
  link(crmAlreadyCommitted, reserve.entry, 1);
  const reservation = code('Check Acknowledgment Reservation', checkNoticeReservation, '$json');
  link(reserve.result, reservation);
  const notify = condition('Acknowledgment Reserved Here', '$json.outcome === "reserved"');
  link(reservation, notify);
  const send = http('Send WhatsApp Acknowledgment',
    '$env.WHATSAPP_GRAPH_BASE_URL + "/" + $env.WHATSAPP_GRAPH_VERSION + "/" + $env.WHATSAPP_PHONE_NUMBER_ID + "/messages"',
    '({ messaging_product: "whatsapp", to: ' + h + '.phone.slice(1), type: "text", ' +
    'text: { body: ' + h + '.customerReply } })',
    [{ name: 'Authorization', value: json('"Bearer " + $env.WHATSAPP_ACCESS_TOKEN') }]);
  link(notify, send);
  const needsAlert = condition('Delivery Needs Review', '$json.outcome !== "sent"');
  link(notify, needsAlert, 1);
  link(needsAlert, success, 1);
  const capture = code('Capture Notification Outcome', function (result) {
    const code = Number(result.statusCode);
    if (code >= 200 && code < 300) return { json: { outcome: 'sent', failedStatus: null } };
    if (Number.isInteger(code) && code >= 300 && code <= 599) {
      return { json: { outcome: 'failed', failedStatus: code } };
    }
    return { json: { outcome: 'unknown', failedStatus: null } };
  }, '$json');
  link(send, capture);
  const persist = retry('Persist Notification Outcome', '/handoffs/notice-outcome',
    '({ eventKey: ' + h + '.eventKey, noticeToken: ' + h + '.noticeToken, status: ' +
    from(capture) + '.failedStatus, outcome: ' + from(capture) + '.outcome })');
  link(capture, persist.entry);
  const check = code('Check Persisted Outcome', function (result, failure) {
    if (result.status < 200 || result.status >= 300) throw new Error('notification_outcome_unavailable');
    return { json: failure };
  }, '$json', from(capture));
  link(persist.result, check);
  const notice = code('Prepare Notification DLQ', noticeFailure, h, '$json');
  link(check, needsAlert);
  link(needsAlert, notice);
  const saveNotice = retry('Store Notification Failure', '/dead-letter', from(notice));
  link(notice, saveNotice.entry);
  link(saveNotice.result, code('Verify Notification Record', requireStored, '$json', '"notification_dlq_unavailable"'));
  return workflow;
}

function accepted() {
  return { json: { accepted: true } };
}

function noticeFailure(handoff, delivery) {
  return { json: {
    kind: 'notification_failure', key: 'notification-' + handoff.eventKey,
    eventKey: handoff.eventKey, maskedPhone: handoff.maskedPhone,
    delivery: delivery.outcome, status: delivery.failedStatus,
    alert: 'Verify delivery before sending any follow-up.',
  } };
}

function errorHandler(router, handoff) {
  const { workflow, add, code, retry, link } = createWorkflow(IDS.errors, 'Harborline | Global Error Handler');
  const trigger = add('On Workflow Error', 'errorTrigger', 1, {});
  const knownWorkflows = [router, handoff].map((item, i) => ({
    name: item.name, label: i === 0 ? 'router' : 'handoff', nodes: item.nodes.map((node) => node.name),
  }));
  const prepare = code('Build Safe Error Record', globalError, '$json', '$execution.id', JSON.stringify(knownWorkflows));
  link(trigger, prepare);
  const save = retry('Write Error and Alert', '/dead-letter', from(prepare));
  link(prepare, save.entry);
  link(save.result, code('Verify Dead Letter Write', requireStored, '$json', '"error_sink_unavailable"'));
  return workflow;
}

const routerWorkflow = router();
const handoffWorkflow = handoff();
const output = {
  '01-whatsapp-inbound-crm-router': routerWorkflow,
  '02-human-handoff-escalation': handoffWorkflow,
  '03-global-error-handler': errorHandler(routerWorkflow, handoffWorkflow),
};
const outputDir = process.argv[2] ?? fileURLToPath(new URL('../workflows/', import.meta.url));
for (const [file, workflow] of Object.entries(output)) {
  writeFileSync(join(outputDir, file + '.json'),
    JSON.stringify(workflow, null, 2) + '\n');
}
