// economy.domain.test.mjs — Domain routing tests for the delegation economy.
// The override and HOLD paths are covered end to end in mission.test.mjs.
import { test, describe, beforeEach, afterEach } from 'node:test';
import { strictEqual, deepStrictEqual, ok } from 'node:assert';
import { readFileSync, writeFileSync, existsSync, rmSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const TEST_DIR = mkdtempSync(join(tmpdir(), 'economy-domain-test-'));
const MODELS_FILE = join(TEST_DIR, 'models.json');
const TEMPLATE_FILE = join(TEST_DIR, 'ledger.template.json');
const CONFIG_FILE = join(TEST_DIR, 'config.json');
const POOL_STATUS_FILE = join(TEST_DIR, 'pool_status.json');

const CONFIG = {
  version: "delegate-fleet.v1",
  lanes: {},
  domain_rules: {
    default_domain: "both",
    cyber_patterns: [
      "flash", "deepseek", "glm", "nemotron-ultra", "mistral-large",
      "gpt-oss", "opus-thinking", "flint", "iceman", "beam",
      "longcat", "minimax", "mimo", "inkling"
    ],
    other_patterns: [
      "cohere", "aya", "muse", "gemma", "liquid", "dots",
      "north-mini", "poolside", "xingchen", "bolt", "lightning"
    ],
    both_patterns: [
      "nemotron-ultra-550b", "mistral-large-4", "gpt-oss-120b",
      "opus-4-6-thinking", "sonnet-4-6"
    ],
    cyber_skills: [
      "pentesting-agent", "sqli", "ssrf", "idor",
      "validator", "code-review", "security-review"
    ],
    soft_gate_env: "ALLOW_DOMAIN_OVERRIDE"
  }
};

const TEST_MODELS = {
  quotas: {
    pool_a: { window: 'daily', limit: 'inf' },
    pool_b: { window: 'daily', limit: 'inf' }
  },
  models: [
    { id: 'aider/nvidia_nim/deepseek-ai/deepseek-v4.1-flash', cli: 'aider', tier: 'T3', intelligence: 75, role: 'code', salary_dispatches: 'inf', quota_pool: 'pool_a', lane: 'l1', handover_to: [] },
    { id: 'opencode/cohere/command-r', cli: 'opencode', tier: 'T2', intelligence: 60, role: 'analysis', salary_dispatches: 'inf', quota_pool: 'pool_b', lane: 'l2', handover_to: [] },
    { id: 'aider/nvidia_nim/nvidia/nemotron-ultra-550b', cli: 'aider', tier: 'T1', intelligence: 90, role: 'deep', salary_dispatches: 'inf', quota_pool: 'pool_a', lane: 'l3', handover_to: [] },
    { id: 'unknown-model-id', cli: 'agy', tier: 'T2', intelligence: 65, role: 'analysis', salary_dispatches: 'inf', quota_pool: 'pool_a', lane: 'l4', handover_to: [] },
    { id: 'agy/gemini-3.8-flash-medium', cli: 'agy', tier: 'T3', intelligence: 55, role: 'code', salary_dispatches: 'inf', quota_pool: 'pool_a', lane: 'l5', handover_to: [] }
  ]
};

const TEMPLATE = {
  mission_id: '', started: '', objective: '',
  dispatches: {}, pool_used: {}, chokes: [], handovers: [], status: 'active'
};

function setup() {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
  mkdirSync(TEST_DIR, { recursive: true });
  writeFileSync(MODELS_FILE, JSON.stringify(TEST_MODELS, null, 2));
  writeFileSync(TEMPLATE_FILE, JSON.stringify(TEMPLATE, null, 2));
  writeFileSync(CONFIG_FILE, JSON.stringify(CONFIG, null, 2));
  writeFileSync(POOL_STATUS_FILE, JSON.stringify({ pools: { pool_a: { status: 'UP' }, pool_b: { status: 'UP' } } }, null, 2));
}

function teardown() {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
}

// Import economy.mjs with the test env
process.env.CONFIG_DIR = TEST_DIR;
process.env.MODELS_FILE = MODELS_FILE;
process.env.TEMPLATE_FILE = TEMPLATE_FILE;

// Stub process.exit and console.error during import
const _origExit = process.exit;
const _origErr = console.error;
process.exit = () => {};
console.error = () => {};
const econ = await import('./economy.mjs');
console.error = _origErr;
process.exit = _origExit;

const { getDomains, domainMatches, isEligible, pickBest, _resetDomainRules } = econ;

describe('Domain routing', () => {
  beforeEach(() => {
    setup();
    _resetDomainRules();
  });
  afterEach(teardown);

  // Test 1: deepseek-v4.1-flash with task.domain=cyber -> eligible
  test('1: deepseek-v4.1-flash eligible for cyber tasks', () => {
    const model = TEST_MODELS.models[0]; // deepseek-v4.1-flash
    const ledger = JSON.parse(JSON.stringify(TEMPLATE));
    ledger.mission_id = 'test-domain-1';
    const result = isEligible(model, ledger, TEST_MODELS, { domain: 'cyber' });
    strictEqual(result, true, 'deepseek-v4.1-flash should be eligible for cyber');
  });

  // Test 2: deepseek-v4.1-flash with domain=other -> ineligible
  test('2: deepseek-v4.1-flash ineligible for other tasks', () => {
    const model = TEST_MODELS.models[0]; // deepseek-v4.1-flash
    const ledger = JSON.parse(JSON.stringify(TEMPLATE));
    ledger.mission_id = 'test-domain-2';
    const result = isEligible(model, ledger, TEST_MODELS, { domain: 'other' });
    strictEqual(result, false, 'deepseek-v4.1-flash should be ineligible for other');
  });

  // Test 3: cohere/command-r with domain=cyber -> ineligible
  test('3: cohere/command-r ineligible for cyber tasks', () => {
    const model = TEST_MODELS.models[1]; // cohere/command-r
    const ledger = JSON.parse(JSON.stringify(TEMPLATE));
    ledger.mission_id = 'test-domain-3';
    const result = isEligible(model, ledger, TEST_MODELS, { domain: 'cyber' });
    strictEqual(result, false, 'cohere/command-r should be ineligible for cyber');
  });

  // Test 4: cohere/command-r with domain=other -> eligible
  test('4: cohere/command-r eligible for other tasks', () => {
    const model = TEST_MODELS.models[1]; // cohere/command-r
    const ledger = JSON.parse(JSON.stringify(TEMPLATE));
    ledger.mission_id = 'test-domain-4';
    const result = isEligible(model, ledger, TEST_MODELS, { domain: 'other' });
    strictEqual(result, true, 'cohere/command-r should be eligible for other');
  });

  // Test 5: nemotron-ultra-550b eligible for both cyber AND other (both domain)
  test('5: nemotron-ultra-550b eligible for both cyber and other', () => {
    const model = TEST_MODELS.models[2]; // nemotron-ultra-550b
    const ledger = JSON.parse(JSON.stringify(TEMPLATE));
    ledger.mission_id = 'test-domain-5';
    const cyberResult = isEligible(model, ledger, TEST_MODELS, { domain: 'cyber' });
    const otherResult = isEligible(model, ledger, TEST_MODELS, { domain: 'other' });
    strictEqual(cyberResult, true, 'nemotron-ultra-550b should be eligible for cyber');
    strictEqual(otherResult, true, 'nemotron-ultra-550b should be eligible for other');
    // Verify getDomains returns both
    const domains = getDomains(model.id);
    deepStrictEqual(domains, ['cyber', 'other'], 'nemotron-ultra-550b should have both domains');
  });

  // Test 6: unknown-model-id with domain=cyber -> eligible (default both)
  test('6: unknown model defaults to both domains', () => {
    const model = TEST_MODELS.models[3]; // unknown-model-id
    const ledger = JSON.parse(JSON.stringify(TEMPLATE));
    ledger.mission_id = 'test-domain-6';
    const domains = getDomains(model.id);
    deepStrictEqual(domains, ['cyber', 'other'], 'unknown model should default to both');
    const result = isEligible(model, ledger, TEST_MODELS, { domain: 'cyber' });
    strictEqual(result, true, 'unknown model should be eligible for cyber');
  });

  // Test 7: isEligible called without task arg -> backward-compatible (same as before)
  test('7: isEligible backward-compatible without task arg', () => {
    const model = TEST_MODELS.models[1]; // cohere - would fail if task={domain:'cyber'}
    const ledger = JSON.parse(JSON.stringify(TEMPLATE));
    ledger.mission_id = 'test-domain-7';
    // Without task arg, should be eligible (no domain filtering)
    const result = isEligible(model, ledger, TEST_MODELS);
    strictEqual(result, true, 'isEligible without task arg should remain backward-compatible');
    // With task domain=both, should also be eligible
    const resultBoth = isEligible(model, ledger, TEST_MODELS, { domain: 'both' });
    strictEqual(resultBoth, true, 'isEligible with domain=both should be eligible for all models');
  });
});
