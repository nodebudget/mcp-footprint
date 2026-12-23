import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeFootprint, inspectStaticSnapshot } from './analyzer.js';
import { generatePruningDiff } from './diff.js';
import { buildCalculatorDeepLink, formatJson, formatMarkdown } from './formatters.js';
import type { FootprintReport, TokenizerName } from './types.js';

export interface ActionRunResult {
  report: FootprintReport;
  markdown: string;
  json: string;
  calculatorUrl: string;
  overBudget: boolean;
  shouldFail: boolean;
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === '') return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return defaultValue;
}

function parseOptionalPositiveInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number, received "${value}"`);
  }
  return Math.floor(parsed);
}

function parseTokenizer(value: string | undefined): TokenizerName {
  const trimmed = (value ?? '').trim();
  if (!trimmed || trimmed === 'cl100k_base') return 'cl100k_base';
  if (trimmed === 'o200k_base') return 'o200k_base';
  throw new Error(`Unsupported tokenizer "${trimmed}". Use cl100k_base or o200k_base.`);
}

export async function runGitHubAction(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): Promise<ActionRunResult> {
  const configPath = (env.INPUT_CONFIG_PATH ?? '').trim();
  const staticPath = (env.INPUT_STATIC_PATH ?? '').trim();
  const maxTokens = parseOptionalPositiveInt(env.INPUT_MAX_TOKENS, 'max-tokens');
  const tokenizer = parseTokenizer(env.INPUT_TOKENIZER);
  const noProbe = parseBool(env.INPUT_NO_PROBE, false);
  const writeSummary = parseBool(env.INPUT_WRITE_SUMMARY, true);
  const failOnError = parseBool(env.INPUT_FAIL_ON_ERROR, true);
  const markdownOutputPath = (env.INPUT_MARKDOWN_OUTPUT ?? '').trim();

  const report = staticPath
    ? await inspectStaticSnapshot(staticPath, {
        tokenizer,
        maxTokens,
      })
    : await analyzeFootprint({
        cwd,
        configPaths: configPath ? [configPath] : undefined,
        includeGlobal: false,
        noProbe,
        tokenizer,
        maxTokens,
        env,
      });

  const diff = generatePruningDiff(report);
  const utmOptions = { utmSource: 'mcp-action', utmMedium: 'ci' };
  const calculatorUrl = buildCalculatorDeepLink(report, utmOptions);
  const json = formatJson(report, diff);
  const baseMarkdown = formatMarkdown(report, diff, utmOptions);
  const markdown =
    report.summary.totalTokens > 0 || report.summary.serverCount > 0
      ? baseMarkdown
      : `${baseMarkdown}\nInteractive monthly token cost & gateway payback calculator (no PII): ${calculatorUrl}\n`;

  const overBudget = Boolean(report.summary.budgetExceeded);
  const passed = !overBudget;

  if (markdownOutputPath) {
    await fs.writeFile(markdownOutputPath, markdown, 'utf8');
  }

  if (env.GITHUB_OUTPUT) {
    const delimJson = `EOF_JSON_${crypto.randomBytes(8).toString('hex')}`;
    const delimMd = `EOF_MD_${crypto.randomBytes(8).toString('hex')}`;
    const outLines = [
      `total_tokens=${report.summary.totalTokens}`,
      `server_count=${report.summary.serverCount}`,
      `tool_count=${report.summary.totalTools}`,
      `diagnostic_count=${report.summary.diagnosticCount}`,
      `over_budget=${overBudget}`,
      `passed=${passed}`,
      `calculator_url=${calculatorUrl}`,
      `report_json<<${delimJson}`,
      json.trimEnd(),
      delimJson,
      `report_markdown<<${delimMd}`,
      markdown.trimEnd(),
      delimMd,
      '',
    ].join('\n');
    await fs.appendFile(env.GITHUB_OUTPUT, outLines, 'utf8');
  }

  if (writeSummary && env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(env.GITHUB_STEP_SUMMARY, `${markdown.trimEnd()}\n\n`, 'utf8');
  }

  const shouldFail = failOnError && overBudget;

  return {
    report,
    markdown,
    json,
    calculatorUrl,
    overBudget,
    shouldFail,
  };
}

async function main(): Promise<void> {
  try {
    const result = await runGitHubAction(process.env, process.cwd());
    process.stdout.write(result.markdown);
    if (result.shouldFail) {
      process.stderr.write(
        `::error::MCP footprint (${result.report.summary.totalTokens} tokens) exceeded max-tokens (${result.report.summary.maxTokensBudget}).\n`
      );
      process.exitCode = 1;
    }
  } catch (err) {
    process.stderr.write(`::error::${(err as Error).message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
