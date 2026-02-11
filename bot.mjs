import 'dotenv/config';
import { Client, GatewayIntentBits } from 'discord.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const OPENCLAW_BIN = process.env.OPENCLAW_BIN;

// Repo path for git + file operations
const NBA_SORA_REPO_PATH = process.env.NBA_SORA_REPO_PATH; // e.g. /Users/lamargourdine/Documents/nba_sora

// n8n CLI command (optional). If not set, defaults to `n8n`.
const N8N_BIN = process.env.N8N_BIN || 'n8n';

// FastAPI base for curl calls
const FASTAPI_BASE = process.env.FASTAPI_BASE || 'http://127.0.0.1:8000';

// n8n webhook base URL (webhook-triggered workflows)
const N8N_WEBHOOK_BASE = process.env.N8N_WEBHOOK_BASE || 'http://localhost:5678/webhook';

// OpenAI API key (optional; only needed for !openai commands)
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

if (!DISCORD_TOKEN || !OPENCLAW_BIN) {
  console.error('Missing DISCORD_TOKEN or OPENCLAW_BIN in .env');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

function runOpenClaw(args) {
  return new Promise((resolve, reject) => {
    const p = spawn('node', [OPENCLAW_BIN, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d.toString());
    p.stderr.on('data', d => err += d.toString());
    p.on('close', code => code === 0
      ? resolve(out.trim())
      : reject(new Error((err || out || `openclaw exited ${code}`).trim()))
    );
  });
}

// Run a command with optional cwd, returning stdout (trimmed). Throws on non-zero exit.
function runCmd(cmd, args, opts = {}) {
  const { cwd, input } = opts;
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d.toString());
    p.stderr.on('data', d => err += d.toString());
    p.on('close', code => {
      if (code === 0) return resolve(out.trim());
      const msg = (err || out || `${cmd} ${args.join(' ')} exited ${code}`).trim();
      reject(new Error(msg));
    });
    if (input) p.stdin.write(input);
    p.stdin.end();
  });
}

// Hard refuse any push attempts from this process (you said only you push to GitHub)
async function git(cmdArgs, cwd) {
  const joined = cmdArgs.join(' ').toLowerCase();
  if (joined.startsWith('push') || joined.includes(' push ')) {
    throw new Error('Blocked: git push is disabled on this machine via clawbot.');
  }
  return runCmd('git', cmdArgs, { cwd });
}

function safeTruncate(text, max = 1900) {
  if (!text) return '';
  return text.length > max ? text.slice(0, max) + '…' : text;
}

async function ensureRepoConfigured() {
  if (!NBA_SORA_REPO_PATH) {
    throw new Error('NBA_SORA_REPO_PATH is missing in .env (set it to your local nba_sora folder).');
  }
  if (!fs.existsSync(NBA_SORA_REPO_PATH)) {
    throw new Error(`NBA_SORA_REPO_PATH does not exist: ${NBA_SORA_REPO_PATH}`);
  }
  const gitDir = path.join(NBA_SORA_REPO_PATH, '.git');
  if (!fs.existsSync(gitDir)) {
    throw new Error(`Not a git repo (missing .git): ${NBA_SORA_REPO_PATH}`);
  }
}

async function repoStatus() {
  await ensureRepoConfigured();
  const cwd = NBA_SORA_REPO_PATH;

  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  const sha = await git(['rev-parse', '--short', 'HEAD'], cwd);
  const porcelain = await git(['status', '--porcelain'], cwd);
  const clean = porcelain.length === 0;

  return { cwd, branch, sha, clean, porcelain };
}

async function repoDiff() {
  await ensureRepoConfigured();
  const cwd = NBA_SORA_REPO_PATH;
  const diff = await git(['diff'], cwd);
  return diff || '(no diff)';
}

async function repoPatchToFile() {
  await ensureRepoConfigured();
  const cwd = NBA_SORA_REPO_PATH;
  const diff = await git(['diff'], cwd);
  if (!diff) return { file: null, bytes: 0 };

  const outDir = path.join(cwd, 'clawbot_out');
  fs.mkdirSync(outDir, { recursive: true });
  const filename = `clawbot_patch_${new Date().toISOString().replace(/[:.]/g, '-')}.diff`;
  const filePath = path.join(outDir, filename);
  fs.writeFileSync(filePath, diff, 'utf8');
  return { file: filePath, bytes: Buffer.byteLength(diff, 'utf8') };
}

async function repoSyncMain() {
  await ensureRepoConfigured();
  const cwd = NBA_SORA_REPO_PATH;

  const porcelain = await git(['status', '--porcelain'], cwd);
  if (porcelain.length) {
    throw new Error('Refusing to sync: working tree is dirty. Commit/stash changes first.');
  }

  await git(['fetch', 'origin'], cwd);
  await git(['checkout', 'main'], cwd);
  await git(['pull', '--ff-only', 'origin', 'main'], cwd);

  const sha = await git(['rev-parse', '--short', 'HEAD'], cwd);
  return `main is up to date at ${sha}`;
}

async function repoCommit(message) {
  await ensureRepoConfigured();
  const cwd = NBA_SORA_REPO_PATH;

  const porcelain = await git(['status', '--porcelain'], cwd);
  if (!porcelain.length) return 'Nothing to commit (working tree clean).';

  await git(['add', '-A'], cwd);
  await git(['commit', '-m', message], cwd);

  const sha = await git(['rev-parse', '--short', 'HEAD'], cwd);
  return `Committed locally: ${sha}`;
}

// ---- Allowlisted workflow files (import to n8n) ----
const WORKFLOWS = {
  accuracy_analysis: '/Users/lamargourdine/Documents/nba_sora/NBA Accuracy Analysis.json',
  accuracy_analysis_patched: '/Users/lamargourdine/Documents/nba_sora/NBA Accuracy Analysis.patched.json',
  props_prediction: '/Users/lamargourdine/Documents/nba_sora/NBA Props Prediction.json',
  player_params_apply_params: '/Users/lamargourdine/Documents/nba_sora/Player Params — Apply params.json',
  player_params_tweak: '/Users/lamargourdine/Documents/nba_sora/Player Params Tweak.json',

  n8n_player_params_apply: '/Users/lamargourdine/Documents/nba_sora/n8n_Workflows/player_params_apply.json',
  n8n_player_params_bootstrap_from_csv: '/Users/lamargourdine/Documents/nba_sora/n8n_Workflows/player_params_bootstrap_from_csv.json',
  n8n_player_params_tweak: '/Users/lamargourdine/Documents/nba_sora/n8n_Workflows/player_params_tweak.json',
};

function listWorkflows() {
  const keys = Object.keys(WORKFLOWS);
  return ['Allowlisted workflow files:', ...keys.map(k => `- \`${k}\``)].join('\n');
}

function resolveWorkflow(name) {
  const p = WORKFLOWS[name];
  if (!p) throw new Error(`Unknown workflow name: ${name}`);
  if (!fs.existsSync(p)) throw new Error(`File not found:\n${p}`);
  return p;
}

async function n8nImportWorkflow(filePath) {
  const out = await runCmd(N8N_BIN, ['import:workflow', '--input', filePath]);
  return out || `Imported: ${path.basename(filePath)}`;
}

async function n8nImportByName(name) {
  const filePath = resolveWorkflow(name);
  const out = await n8nImportWorkflow(filePath);
  return `✅ Imported \`${name}\`\n\`${filePath}\`\n\n${safeTruncate(out, 1600)}`;
}

async function n8nImportAll() {
  const results = [];
  for (const name of Object.keys(WORKFLOWS)) {
    const filePath = resolveWorkflow(name);
    await n8nImportWorkflow(filePath);
    results.push(`✅ ${name}`);
  }
  return results.join('\n');
}

// ---- Allowlisted n8n webhooks (execute workflows) ----
// Key -> webhook path (NOT full URL). Bot will POST to `${N8N_WEBHOOK_BASE}/${path}`
const N8N_WEBHOOKS = {
  // NBA Props Prediction workflow webhook you showed:
  nba_props_batch: 'nba-props-batch',
};

let lastWfResponse = null;

function listWebhooks() {
  const base = N8N_WEBHOOK_BASE.replace(/\/$/, '');
  return [
    `N8N_WEBHOOK_BASE: \`${base}\``,
    'Allowed webhooks:',
    ...Object.keys(N8N_WEBHOOKS).map(k => `- \`${k}\` → \`${base}/${N8N_WEBHOOKS[k]}\``),
    '',
    'Commands:',
    '- `!wf webhooks`',
    '- `!wf run <webhookKey> <json>`',
    '- `!wf run-file <webhookKey> <relative_path_in_repo>`',
    '- `!wf last`',
  ].join('\n');
}

function resolveWebhook(key) {
  const p = N8N_WEBHOOKS[key];
  if (!p) throw new Error(`Webhook not allowed: ${key}`);
  return p;
}

async function n8nWebhookPost(webhookKey, jsonObj) {
  const webhookPath = resolveWebhook(webhookKey);
  const base = N8N_WEBHOOK_BASE.replace(/\/$/, '');
  const url = `${base}/${webhookPath}`;

  // Safety: enforce local-only by default
  if (!/^http:\/\/(localhost|127\.0\.0\.1):5678\/webhook/i.test(url)) {
    throw new Error(`Blocked webhook URL (must be local n8n): ${url}`);
  }

  const body = JSON.stringify(jsonObj, null, 2);

  const args = [
    '-sS', url,
    '-H', 'Content-Type: application/json',
    '-d', '@-',
  ];

  const out = await runCmd('curl', args, { input: body });
  lastWfResponse = out;
  return out || '(no response body)';
}

// ---- Allowlisted FastAPI endpoints (curl POST) ----
// Add more keys as you decide they're safe to expose.
const API_ENDPOINTS = {
  player_params_bootstrap: '/sheets/player_params_bootstrap',
  // player_params_apply: '/sheets/player_params_apply',
  // player_params_tweak: '/sheets/player_params_tweak',
};

let lastApiResponse = null;

function listApi() {
  return [
    `FASTAPI_BASE: \`${FASTAPI_BASE}\``,
    'Allowed endpoints:',
    ...Object.keys(API_ENDPOINTS).map(k => `- \`${k}\` → \`${API_ENDPOINTS[k]}\``),
    '',
    'Commands:',
    '- `!api`',
    '- `!api post <endpointKey> <json>`',
    '- `!api file <endpointKey> <relative_path_in_repo>`',
    '- `!api last`',
    '',
    'Tip: save big payloads under your repo, e.g. `requests/pp_bootstrap.json`, then run `!api file player_params_bootstrap requests/pp_bootstrap.json`.',
  ].join('\n');
}

function resolveRepoFile(relPath) {
  if (!NBA_SORA_REPO_PATH) {
    throw new Error('NBA_SORA_REPO_PATH missing in .env.');
  }

  // Normalize and block path traversal
  const cleaned = relPath.replace(/^\.\//, '');
  const full = path.resolve(NBA_SORA_REPO_PATH, cleaned);
  const repoRoot = path.resolve(NBA_SORA_REPO_PATH);

  if (!full.startsWith(repoRoot + path.sep) && full !== repoRoot) {
    throw new Error('Blocked path traversal: file must be inside NBA_SORA_REPO_PATH.');
  }
  if (!fs.existsSync(full)) {
    throw new Error(`File not found: ${full}`);
  }
  return full;
}

async function apiPost(endpointKey, jsonObj) {
  const rel = API_ENDPOINTS[endpointKey];
  if (!rel) throw new Error(`Endpoint not allowed: ${endpointKey}`);

  const url = FASTAPI_BASE.replace(/\/$/, '') + rel;
  const body = JSON.stringify(jsonObj, null, 2);

  const args = [
    '-sS', url,
    '-H', 'Content-Type: application/json',
    '-d', '@-',
  ];

  const out = await runCmd('curl', args, { input: body });
  lastApiResponse = out;
  return out || '(no response body)';
}

function parseJsonStrict(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`Invalid JSON: ${String(e.message || e)}`);
  }
}

// Parse OpenClaw json payload to a reply string (keeps your current logic)
function parseOpenClawReply(raw) {
  let replyText = raw;
  try {
    const data = JSON.parse(raw);

    const payloads = data?.result?.payloads ?? data?.payloads ?? [];
    const texts = Array.isArray(payloads)
      ? payloads.map(p => p?.text).filter(Boolean)
      : [];

    replyText =
      texts.length ? texts.join('\n\n')
      : data?.reply?.text ?? data?.text ?? data?.message ?? data?.output ?? raw;

  } catch {
    replyText = raw;
  }
  return replyText;
}

// ---- OpenAI smoke test (auth check) ----
async function openAiPing() {
  const key = OPENAI_API_KEY || process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY missing in clawbot .env');

  const out = await runCmd('curl', [
    '-sS',
    'https://api.openai.com/v1/models',
    '-H', `Authorization: Bearer ${key}`,
  ]);

  // Parse and return a tiny confirmation (don’t dump the whole response to Discord)
  const data = JSON.parse(out);
  const example = data?.data?.[0]?.id || '(no models returned)';
  return `✅ OpenAI auth OK. Example model: \`${example}\``;
}

client.on('messageCreate', async (msg) => {
  if (msg.author.bot) return;

  const content = msg.content.trim();

  try {
    // --- Repo commands (no push) ---
    if (content === '!repo') {
      await msg.channel.sendTyping();
      const s = await repoStatus();
      const lines = [
        `Repo: \`${s.cwd}\``,
        `Branch: \`${s.branch}\``,
        `HEAD: \`${s.sha}\``,
        `Status: ${s.clean ? 'clean ✅' : 'dirty ⚠️'}`,
      ];
      if (!s.clean) lines.push('', 'Changes:', '```', safeTruncate(s.porcelain, 1800), '```');
      return msg.reply(lines.join('\n'));
    }

    if (content === '!diff') {
      await msg.channel.sendTyping();
      const diff = await repoDiff();
      return msg.reply('```diff\n' + safeTruncate(diff, 1800) + '\n```');
    }

    if (content === '!patch') {
      await msg.channel.sendTyping();
      const { file, bytes } = await repoPatchToFile();
      if (!file) return msg.reply('No changes to patch (git diff is empty).');
      return msg.reply(`Wrote patch (${bytes} bytes): \`${file}\``);
    }

    if (content === '!sync') {
      await msg.channel.sendTyping();
      const result = await repoSyncMain();
      return msg.reply(result);
    }

    if (content.startsWith('!commit ')) {
      const message = content.slice('!commit '.length).trim();
      if (!message) return msg.reply('Usage: `!commit <message>`');
      await msg.channel.sendTyping();
      const result = await repoCommit(message);
      return msg.reply(result);
    }

    // --- Workflow commands (allowlisted files) ---
    if (content === '!wf') {
      return msg.reply(listWorkflows());
    }

    if (content.startsWith('!wf show ')) {
      const name = content.slice('!wf show '.length).trim();
      if (!name) return msg.reply('Usage: `!wf show <name>`');
      const filePath = resolveWorkflow(name);
      return msg.reply(`\`${name}\` → \`${filePath}\``);
    }

    if (content.startsWith('!wf import ')) {
      const name = content.slice('!wf import '.length).trim();
      if (!name) return msg.reply('Usage: `!wf import <name>`');
      await msg.channel.sendTyping();
      const result = await n8nImportByName(name);
      return msg.reply(safeTruncate(result, 1900));
    }

    if (content === '!wf import-all') {
      await msg.channel.sendTyping();
      const result = await n8nImportAll();
      return msg.reply(safeTruncate(result, 1900));
    }

    // --- n8n webhook execution commands (allowlisted webhooks only) ---
    if (content === '!wf webhooks') {
      return msg.reply(listWebhooks());
    }

    if (content === '!wf last') {
      if (!lastWfResponse) return msg.reply('No workflow response stored yet.');
      return msg.reply('```json\n' + safeTruncate(lastWfResponse, 1800) + '\n```');
    }

    // Usage: !wf run <webhookKey> <json>
    if (content.startsWith('!wf run ')) {
      const rest = content.slice('!wf run '.length).trim();
      const firstSpace = rest.indexOf(' ');
      if (firstSpace === -1) return msg.reply('Usage: `!wf run <webhookKey> <json>`');

      const webhookKey = rest.slice(0, firstSpace).trim();
      const jsonText = rest.slice(firstSpace + 1).trim();
      const obj = parseJsonStrict(jsonText);

      await msg.channel.sendTyping();
      const out = await n8nWebhookPost(webhookKey, obj);
      return msg.reply('```json\n' + safeTruncate(out, 1800) + '\n```');
    }

    // Usage: !wf run-file <webhookKey> <relative_path_in_repo>
    if (content.startsWith('!wf run-file ')) {
      await ensureRepoConfigured();

      const rest = content.slice('!wf run-file '.length).trim();
      const firstSpace = rest.indexOf(' ');
      if (firstSpace === -1) return msg.reply('Usage: `!wf run-file <webhookKey> <relative_path_in_repo>`');

      const webhookKey = rest.slice(0, firstSpace).trim();
      const relPath = rest.slice(firstSpace + 1).trim();
      if (!relPath) return msg.reply('Usage: `!wf run-file <webhookKey> <relative_path_in_repo>`');

      const fullPath = resolveRepoFile(relPath);
      const jsonText = fs.readFileSync(fullPath, 'utf8');
      const obj = parseJsonStrict(jsonText);

      await msg.channel.sendTyping();
      const out = await n8nWebhookPost(webhookKey, obj);

      return msg.reply(
        `Posted to webhook \`${webhookKey}\` from \`${relPath}\`\n` +
        '```json\n' + safeTruncate(out, 1700) + '\n```'
      );
    }

    // --- FastAPI curl commands (allowlisted endpoints only) ---
    if (content === '!api') return msg.reply(listApi());

    if (content === '!api last') {
      if (!lastApiResponse) return msg.reply('No API response stored yet.');
      return msg.reply('```json\n' + safeTruncate(lastApiResponse, 1800) + '\n```');
    }

    // Usage: !api post <endpointKey> <json>
    if (content.startsWith('!api post ')) {
      const rest = content.slice('!api post '.length).trim();
      const firstSpace = rest.indexOf(' ');
      if (firstSpace === -1) return msg.reply('Usage: `!api post <endpoint> <json>`');
      const endpointKey = rest.slice(0, firstSpace).trim();
      const jsonText = rest.slice(firstSpace + 1).trim();

      const obj = parseJsonStrict(jsonText);

      await msg.channel.sendTyping();
      const out = await apiPost(endpointKey, obj);
      lastApiResponse = out;
      return msg.reply('```json\n' + safeTruncate(out, 1800) + '\n```');
    }

    // Usage: !api file <endpointKey> <relative_path_in_repo>
    if (content.startsWith('!api file ')) {
      await ensureRepoConfigured();
      const rest = content.slice('!api file '.length).trim();
      const firstSpace = rest.indexOf(' ');
      if (firstSpace === -1) return msg.reply('Usage: `!api file <endpoint> <relative_path_in_repo>`');
      const endpointKey = rest.slice(0, firstSpace).trim();
      const relPath = rest.slice(firstSpace + 1).trim();
      if (!relPath) return msg.reply('Usage: `!api file <endpoint> <relative_path_in_repo>`');

      const fullPath = resolveRepoFile(relPath);
      const jsonText = fs.readFileSync(fullPath, 'utf8');
      const obj = parseJsonStrict(jsonText);

      await msg.channel.sendTyping();
      const out = await apiPost(endpointKey, obj);
      return msg.reply(
        `Posted from \`${relPath}\` → \`${endpointKey}\`\n` +
        '```json\n' + safeTruncate(out, 1700) + '\n```'
      );
    }

    // --- OpenAI test command ---
    // Usage: !openai ping
    if (content === '!openai ping') {
      await msg.channel.sendTyping();
      const result = await openAiPing();
      return msg.reply(result);
    }

    // --- Existing OpenClaw command ---
    if (!content.startsWith('!claw ')) return;

    const prompt = content.slice('!claw '.length).trim();
    if (!prompt) return msg.reply('Usage: `!claw <message>`');

    const sessionId = msg.channelId;

    await msg.channel.sendTyping();
    const raw = await runOpenClaw([
      'agent',
      '--session-id', sessionId,
      '--message', prompt,
      '--json'
    ]);

    let replyText = parseOpenClawReply(raw);
    replyText = safeTruncate(replyText, 1900);
    return msg.reply(replyText);

  } catch (e) {
    const err = String(e?.message || e);
    return msg.reply('Error:\n```' + safeTruncate(err, 1800) + '```');
  }
});

client.once('ready', () => console.log(`Clawbot logged in as ${client.user.tag}`));
client.login(DISCORD_TOKEN);
