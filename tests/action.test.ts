import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { discoverConfigs } from '../src/index.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const ACTION_RUNNER_PATH = path.join(REPO_ROOT, 'dist', 'src', 'action-runner.js');
const MOCK_STDIO_SERVER = path.join(REPO_ROOT, 'tests', 'fixtures', 'mock-stdio-server.mjs');

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fp-action-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function parseGithubOutputs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const heredocMatch = line.match(/^([^=<]+)<<(.+)$/);
    if (heredocMatch) {
      const key = heredocMatch[1];
      const delim = heredocMatch[2];
      const valueLines: string[] = [];
      i += 1;
      while (i < lines.length && lines[i] !== delim) {
        valueLines.push(lines[i]);
        i += 1;
      }
      out[key] = valueLines.join('\n');
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx !== -1) {
      out[line.slice(0, eqIdx)] = line.slice(eqIdx + 1);
    }
  }
  return out;
}

test('discoverConfigs auto-discovers workspace mcp.json alongside .mcp.json', async () => {
  await withTempDir(async (dir) => {
    await fs.writeFile(
      path.join(dir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          rootMcp: {
            command: process.execPath,
            args: [MOCK_STDIO_SERVER, '--clean-stdout', '--no-resources'],
          },
        },
      }),
      'utf8'
    );

    const res = await discoverConfigs({
      cwd: dir,
      includeGlobal: false,
      env: {},
    });

    assert.equal(res.diagnostics.length, 0);
    assert.equal(res.servers.length, 1);
    assert.equal(res.servers[0].name, 'rootMcp');
    assert.equal(res.servers[0].configPath, path.join(dir, 'mcp.json'));
  });
});

test('GitHub Action runner auto-scans workspace mcp.json, passes within max-tokens, writes GITHUB_OUTPUT and GITHUB_STEP_SUMMARY with utm_source=mcp-action', async () => {
  await withTempDir(async (dir) => {
    await fs.writeFile(
      path.join(dir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          docs: {
            command: process.execPath,
            args: [MOCK_STDIO_SERVER, '--clean-stdout', '--no-resources'],
          },
        },
      }),
      'utf8'
    );

    const githubOutput = path.join(dir, 'github_output.txt');
    const githubSummary = path.join(dir, 'github_summary.md');
    await fs.writeFile(githubOutput, '', 'utf8');
    await fs.writeFile(githubSummary, '', 'utf8');

    const { stdout, stderr } = await execFileAsync(process.execPath, [ACTION_RUNNER_PATH], {
      cwd: dir,
      env: {
        ...process.env,
        INPUT_MAX_TOKENS: '5000',
        INPUT_WRITE_SUMMARY: 'true',
        INPUT_FAIL_ON_ERROR: 'true',
        GITHUB_OUTPUT: githubOutput,
        GITHUB_STEP_SUMMARY: githubSummary,
      },
    });

    assert.equal(stderr.trim(), '');
    assert.ok(stdout.includes('## MCP Footprint Report (PASS)'));

    const outputs = parseGithubOutputs(await fs.readFile(githubOutput, 'utf8'));
    const totalTokens = Number(outputs.total_tokens);
    assert.ok(Number.isFinite(totalTokens) && totalTokens > 0, `Expected positive total_tokens, got ${outputs.total_tokens}`);
    assert.equal(outputs.server_count, '1');
    assert.equal(outputs.over_budget, 'false');
    assert.equal(outputs.passed, 'true');
    assert.ok(
      outputs.calculator_url.includes('https://nodebudget.dev/tools/mcp-token-overhead-calculator/'),
      `Unexpected calculator_url: ${outputs.calculator_url}`
    );
    assert.ok(outputs.calculator_url.includes('utm_source=mcp-action'));
    assert.ok(outputs.calculator_url.includes('utm_medium=ci'));

    const summary = await fs.readFile(githubSummary, 'utf8');
    assert.ok(summary.includes('## MCP Footprint Report (PASS)'));
    assert.ok(summary.includes('| Server | Client | Transport | Status | Tools | Tokens | Calls |'));
    assert.ok(summary.includes('`docs`'));
    assert.ok(summary.includes('utm_source=mcp-action&utm_medium=ci'));
  });
});

test('GitHub Action runner fails CI with exit code 1 when max-tokens is exceeded and still writes summary & outputs', async () => {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, '.mcp.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          docs: {
            command: process.execPath,
            args: [MOCK_STDIO_SERVER, '--clean-stdout', '--no-resources'],
          },
        },
      }),
      'utf8'
    );

    const githubOutput = path.join(dir, 'github_output.txt');
    const githubSummary = path.join(dir, 'github_summary.md');
    await fs.writeFile(githubOutput, '', 'utf8');
    await fs.writeFile(githubSummary, '', 'utf8');

    let exitCode = 0;
    let stderrText = '';
    try {
      await execFileAsync(process.execPath, [ACTION_RUNNER_PATH], {
        cwd: dir,
        env: {
          ...process.env,
          INPUT_CONFIG_PATH: configPath,
          INPUT_MAX_TOKENS: '20',
          INPUT_WRITE_SUMMARY: 'true',
          GITHUB_OUTPUT: githubOutput,
          GITHUB_STEP_SUMMARY: githubSummary,
        },
      });
    } catch (err) {
      const e = err as { code?: number; stderr?: string };
      exitCode = e.code ?? 0;
      stderrText = e.stderr ?? '';
    }

    assert.equal(exitCode, 1);
    assert.ok(stderrText.includes('::error::MCP footprint'));
    assert.ok(stderrText.includes('exceeded max-tokens (20)'));

    const outputs = parseGithubOutputs(await fs.readFile(githubOutput, 'utf8'));
    assert.equal(outputs.over_budget, 'true');
    assert.equal(outputs.passed, 'false');
    assert.equal(outputs.server_count, '1');
    assert.ok(Number(outputs.total_tokens) > 20);
    assert.ok(outputs.calculator_url.includes('utm_source=mcp-action'));

    const summary = await fs.readFile(githubSummary, 'utf8');
    assert.ok(summary.includes('FAIL (Budget Exceeded)'));
    assert.ok(summary.includes('EXCEEDED'));
  });
});

test('GitHub Action runner respects write-summary=false, fail-on-error=false, and rejects invalid max-tokens', async () => {
  await withTempDir(async (dir) => {
    const snapPath = path.join(dir, 'snapshot.json');
    await fs.writeFile(
      snapPath,
      JSON.stringify({
        servers: {
          demo: {
            tools: [
              {
                name: 'query_db',
                description: 'Run a read-only SQL query against analytics tables.',
                inputSchema: { type: 'object', properties: { sql: { type: 'string' } } },
              },
            ],
          },
        },
      }),
      'utf8'
    );

    const githubOutput = path.join(dir, 'github_output.txt');
    const githubSummary = path.join(dir, 'github_summary.md');
    await fs.writeFile(githubOutput, '', 'utf8');
    await fs.writeFile(githubSummary, '', 'utf8');

    // Soft-check mode with write-summary disabled
    await execFileAsync(process.execPath, [ACTION_RUNNER_PATH], {
      cwd: dir,
      env: {
        ...process.env,
        INPUT_STATIC_PATH: snapPath,
        INPUT_MAX_TOKENS: '5',
        INPUT_WRITE_SUMMARY: 'false',
        INPUT_FAIL_ON_ERROR: 'false',
        GITHUB_OUTPUT: githubOutput,
        GITHUB_STEP_SUMMARY: githubSummary,
      },
    });

    const outputs = parseGithubOutputs(await fs.readFile(githubOutput, 'utf8'));
    assert.equal(outputs.over_budget, 'true');
    assert.equal(outputs.passed, 'false');
    assert.equal(await fs.readFile(githubSummary, 'utf8'), '');

    // Invalid max-tokens must exit non-zero
    let badExitCode = 0;
    try {
      await execFileAsync(process.execPath, [ACTION_RUNNER_PATH], {
        cwd: dir,
        env: {
          ...process.env,
          INPUT_STATIC_PATH: snapPath,
          INPUT_MAX_TOKENS: 'not-a-number',
        },
      });
    } catch (err) {
      badExitCode = (err as { code?: number }).code ?? 0;
    }
    assert.equal(badExitCode, 1);
  });
});

test('README.md and action.yml enforce UTM attribution and expose required Action interface & Pro Early Access links', async () => {
  const readme = await fs.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const actionYml = await fs.readFile(path.join(REPO_ROOT, 'action.yml'), 'utf8');

  // Every nodebudget.dev link in README.md must carry utm_source=
  const nodebudgetLinks = [...readme.matchAll(/https:\/\/nodebudget\.dev\/[^\s)]+/g)].map((m) => m[0]);
  assert.ok(nodebudgetLinks.length >= 4, `Expected >=4 nodebudget.dev links, got ${nodebudgetLinks.length}`);
  for (const url of nodebudgetLinks) {
    assert.ok(url.includes('utm_source='), `Missing utm_source on link: ${url}`);
  }

  // Pro Early Access links & honest Early Access framing
  assert.ok(readme.includes('utm_source=mcp-action&utm_medium=pro_intent&intent=pro15'));
  assert.ok(readme.includes('mailto:hello@lyq705.com?subject=mcp-footprint%20Pro%20Early%20Access'));
  assert.ok(readme.includes('Early Access'));

  // action.yml declares required inputs and outputs
  for (const token of ['config-path:', 'max-tokens:', 'write-summary:', 'total_tokens:', 'server_count:', 'over_budget:', 'calculator_url:']) {
    assert.ok(actionYml.includes(token), `Missing ${token} in action.yml`);
  }
});
