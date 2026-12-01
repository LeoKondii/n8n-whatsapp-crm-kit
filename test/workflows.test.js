import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { files, loadWorkflows, validateWorkflows } from '../scripts/validate-workflows.js';

test('three inactive exports pass the structural validator', () => {
  assert.equal(validateWorkflows().workflows, 3);
});

test('workflow regeneration produces the committed exports without writing to the checkout', (t) => {
  const target = mkdtempSync(join(tmpdir(), 'harborline-workflows-'));
  t.after(() => {
    for (const name of files) rmSync(join(target, name), { force: true });
    rmdirSync(target);
  });
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/build-workflows.js', import.meta.url)), target]);
  for (const name of files) {
    assert.equal(readFileSync(join(target, name), 'utf8'),
      readFileSync(new URL('../workflows/' + name, import.meta.url), 'utf8'));
  }
});

test('validator rejects duplicate IDs, dangling links, unreachable nodes, hardcoded headers and missing retry', () => {
  const mutations = [
    (router) => { router.nodes[1].id = router.nodes[0].id; },
    (router) => { router.connections['WhatsApp Events'].main[0][0].node = 'Missing Node'; },
    (router) => {
      router.nodes.push({ ...router.nodes[1], name: 'Orphan', id: '00000000-0000-0000-0000-000000000000' });
    },
    (router) => {
      router.nodes.find((n) => n.name === 'Upsert Contact Attempt 1')
        .parameters.headerParameters.parameters[0].value = 'Bearer placeholder-literal';
    },
    (router) => {
      router.connections['Upsert Contact Attempt 1'].main[0][0].node = 'Upsert Contact Result';
    },
    (router) => { delete router.settings.errorWorkflow; },
  ];
  for (const mutate of mutations) {
    const candidate = loadWorkflows();
    mutate(candidate[0]);
    assert.throws(() => validateWorkflows(candidate));
  }
});
