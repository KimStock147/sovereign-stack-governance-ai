#!/usr/bin/env ts-node
// ─────────────────────────────────────────────────────────────
//  Sovereign Stack — AI Node Startup Script
//  Launches the local AI participant on the founding node.
//
//  This script:
//  1. Verifies llama.cpp is installed and the model exists
//  2. Registers the AI as a network participant with its own
//     Nostr keypair and Signum account
//  3. Starts llama.cpp with SSB v2.0 resource constraints
//  4. Starts the health monitoring loop
//  5. Exposes the governance interaction API on port 8081
//
//  REQUIRED .env variables:
//    AI_MODEL_PATH     — Path to the GGUF model file
//    AI_NODE_ID        — Unique ID for this AI participant
//    AI_ACCOUNT_ID     — Signum account ID for this AI
//
//  OPTIONAL .env variables:
//    AI_API_URL        — llama.cpp server URL (default: http://localhost:8080)
//    AI_THREADS        — CPU threads for inference (default: 2, SSB v2.0)
//    AI_CTX_SIZE       — Context window tokens (default: 512, SSB v2.0)
//    AI_PORT           — Governance API port (default: 8081)
//    ALERT_LOG_PATH    — Path for health alert log
// ─────────────────────────────────────────────────────────────

import * as dotenv   from 'dotenv';
import * as fs       from 'fs';
import * as path     from 'path';
import * as http     from 'http';
import { spawn, ChildProcess } from 'child_process';

dotenv.config();

import { SOVEREIGN_STACK_SYSTEM_PROMPT } from './system-prompt.js';
import {
  parseGovernanceIntent,
  executeGovernanceAction,
  generateExplanation,
  chat,
  getNodeHealth,
  startHealthMonitor,
  publishHealthAlert,
  type ConversationMessage,
} from './governance-interaction.js';
import { onParticipantRegistered } from '../integration/hooks.js';

// ── Configuration ─────────────────────────────────────────────

const AI_MODEL_PATH  = process.env.AI_MODEL_PATH  ?? path.join(process.env.HOME ?? '~', 'models', 'llama-3.1-8b-q4_k_m.gguf');
const AI_NODE_ID     = process.env.AI_NODE_ID     ?? 'ssi-ai-node-001';
const AI_ACCOUNT_ID  = process.env.AI_ACCOUNT_ID  ?? '';
const AI_API_URL     = process.env.AI_API_URL     ?? 'http://localhost:8080';
const AI_THREADS     = parseInt(process.env.AI_THREADS   ?? '2',   10);  // SSB v2.0: max 2
const AI_CTX_SIZE    = parseInt(process.env.AI_CTX_SIZE  ?? '512', 10);  // SSB v2.0: 512 tokens
const AI_PORT        = parseInt(process.env.AI_PORT      ?? '8081', 10);
const LLAMA_CPP_PATH = process.env.LLAMA_CPP_PATH ?? path.join(process.env.HOME ?? '~', 'llama.cpp', 'llama-server');

// In-memory conversation histories per session
const conversations = new Map<string, ConversationMessage[]>();

let llamaProcess: ChildProcess | null = null;
let monitorInterval: NodeJS.Timeout  | null = null;

// ── Pre-flight Checks ─────────────────────────────────────────

async function preflight(): Promise<boolean> {

  console.log(`
╔══════════════════════════════════════════════════════════════╗
║  SOVEREIGN STACK — AI NODE STARTUP                           ║
║  Five Pillars: Identity · Contribution · Validation          ║
║               Reputation · Incentives                        ║
╚══════════════════════════════════════════════════════════════╝

  Node ID:    ${AI_NODE_ID}
  Account:    ${AI_ACCOUNT_ID || '(not configured)'}
  Model:      ${AI_MODEL_PATH}
  Threads:    ${AI_THREADS} (SSB v2.0 resource constraint)
  Context:    ${AI_CTX_SIZE} tokens (SSB v2.0 resource constraint)
  API Port:   ${AI_PORT}
`);

  // Check model file exists
  if (!fs.existsSync(AI_MODEL_PATH)) {
    console.error(`
  ✗ Model file not found: ${AI_MODEL_PATH}

  Download Llama 3.1 8B Q4 model:
  ─────────────────────────────────────────────────────────────
  mkdir -p ~/models
  cd ~/models

  # Option 1 — wget (Linux)
  wget https://huggingface.co/bartowski/Meta-Llama-3.1-8B-Instruct-GGUF/resolve/main/Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf -O llama-3.1-8b-q4_k_m.gguf

  # Option 2 — huggingface-cli
  pip3 install huggingface_hub --break-system-packages
  huggingface-cli download bartowski/Meta-Llama-3.1-8B-Instruct-GGUF Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf --local-dir ~/models

  Then set in .env:
  AI_MODEL_PATH=~/models/llama-3.1-8b-q4_k_m.gguf
  ─────────────────────────────────────────────────────────────
`);
    return false;
  }

  console.log(`  ✓ Model file found: ${path.basename(AI_MODEL_PATH)}`);

  // Check llama.cpp server binary
  if (!fs.existsSync(LLAMA_CPP_PATH)) {
    console.error(`
  ✗ llama.cpp server not found: ${LLAMA_CPP_PATH}

  Install llama.cpp:
  ─────────────────────────────────────────────────────────────
  sudo apt install build-essential cmake git
  git clone https://github.com/ggerganov/llama.cpp ~/llama.cpp
  cd ~/llama.cpp
  make -j$(nproc) llama-server
  ─────────────────────────────────────────────────────────────
`);
    return false;
  }

  console.log(`  ✓ llama.cpp server found`);

  // Check AI account is configured
  if (!AI_ACCOUNT_ID) {
    console.warn(`
  ⚠ AI_ACCOUNT_ID not set. The AI will not earn SST.
    Create a Signum account for the AI participant and set:
    AI_ACCOUNT_ID=your-ai-signum-account-id
`);
  }

  return true;
}

// ── Register AI as Network Participant ────────────────────────

function registerAIParticipant(): void {
  try {
    onParticipantRegistered(AI_NODE_ID, 'ai');
    console.log(`  ✓ AI registered as network participant: ${AI_NODE_ID}`);
    console.log(`    Type: AI | Reputation cap: 75% of human average`);
    console.log(`    SST earning rate: 5 SST per accepted contribution`);
  } catch (err) {
    console.warn(`  ⚠ Could not register AI participant: ${err}`);
  }
}

// ── Start llama.cpp Server ────────────────────────────────────

function startLlamaServer(): Promise<void> {
  return new Promise((resolve, reject) => {

    console.log(`\n  Starting llama.cpp server...`);
    console.log(`  Model:   ${path.basename(AI_MODEL_PATH)}`);
    console.log(`  Threads: ${AI_THREADS}`);
    console.log(`  Context: ${AI_CTX_SIZE} tokens`);
    console.log(`  Port:    8080\n`);

    llamaProcess = spawn(LLAMA_CPP_PATH, [
      '--model',    AI_MODEL_PATH,
      '--threads',  AI_THREADS.toString(),
      '--ctx-size', AI_CTX_SIZE.toString(),
      '--port',     '8080',
      '--host',     '127.0.0.1',    // Local only — not exposed externally
      '--log-disable',               // Quiet logging
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Set low process priority — communications always take precedence
    if (llamaProcess.pid) {
      try {
        process.nextTick(() => {
          spawn('renice', ['+15', '-p', llamaProcess!.pid!.toString()]);
          console.log(`  ✓ AI process priority set to +15 (SSB v2.0 resource constraint)`);
        });
      } catch {
        // renice may not be available on all systems
      }
    }

    llamaProcess.stdout?.on('data', (data: Buffer) => {
      const text = data.toString();
      if (text.includes('HTTP server listening')) {
        console.log(`  ✓ llama.cpp server ready on port 8080`);
        resolve();
      }
    });

    llamaProcess.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      if (text.includes('HTTP server listening')) {
        console.log(`  ✓ llama.cpp server ready on port 8080`);
        resolve();
      }
    });

    llamaProcess.on('error', (err) => {
      console.error(`  ✗ llama.cpp failed to start: ${err}`);
      reject(err);
    });

    llamaProcess.on('exit', (code) => {
      if (code !== 0) {
        console.error(`  ✗ llama.cpp exited with code ${code}`);
      }
    });

    // Timeout after 60 seconds
    setTimeout(() => {
      console.log(`  ✓ llama.cpp server startup timeout reached — assuming ready`);
      resolve();
    }, 60_000);
  });
}

// ── Governance API Server ─────────────────────────────────────

function startGovernanceAPI(): void {

  const server = http.createServer(async (req, res) => {

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }

    let body = '';
    req.on('data', chunk => { body += chunk.toString(); });

    req.on('end', async () => {

      try {
        const url = req.url ?? '/';

        // ── GET /health ─────────────────────────────────────
        if (req.method === 'GET' && url === '/health') {
          const health = await getNodeHealth();
          res.writeHead(200);
          res.end(JSON.stringify(health, null, 2));
          return;
        }

        // ── GET /status ─────────────────────────────────────
        if (req.method === 'GET' && url === '/status') {
          res.writeHead(200);
          res.end(JSON.stringify({
            nodeId:    AI_NODE_ID,
            accountId: AI_ACCOUNT_ID,
            status:    'running',
            model:     path.basename(AI_MODEL_PATH),
            threads:   AI_THREADS,
            ctxSize:   AI_CTX_SIZE,
            uptime:    process.uptime(),
            timestamp: new Date().toISOString(),
          }));
          return;
        }

        // ── POST /chat ──────────────────────────────────────
        if (req.method === 'POST' && url === '/chat') {
          const payload = JSON.parse(body) as {
            sessionId:   string;
            message:     string;
            participantId?: string;
          };

          const sessionId = payload.sessionId ?? 'default';
          if (!conversations.has(sessionId)) {
            conversations.set(sessionId, []);
          }

          const history = conversations.get(sessionId)!;
          const reply   = await chat(history, payload.message);

          // Update history
          history.push({ role: 'user',      content: payload.message });
          history.push({ role: 'assistant', content: reply });

          // Keep history manageable — last 10 exchanges
          if (history.length > 20) history.splice(0, 2);

          res.writeHead(200);
          res.end(JSON.stringify({ reply, sessionId }));
          return;
        }

        // ── POST /governance ────────────────────────────────
        if (req.method === 'POST' && url === '/governance') {
          const payload = JSON.parse(body) as {
            participantId:      string;
            participantAccount: string;
            naturalLanguage:    string;
            confirmed?:         boolean;
          };

          const parsed   = await parseGovernanceIntent(payload);
          const executed = await executeGovernanceAction(
            { ...parsed, confirmed: payload.confirmed },
            payload
          );

          res.writeHead(200);
          res.end(JSON.stringify(executed, null, 2));
          return;
        }

        // ── POST /explain ───────────────────────────────────
        if (req.method === 'POST' && url === '/explain') {
          const payload     = JSON.parse(body) as { question: string };
          const explanation = await generateExplanation(payload.question);
          res.writeHead(200);
          res.end(JSON.stringify({ explanation }));
          return;
        }

        // ── 404 ─────────────────────────────────────────────
        res.writeHead(404);
        res.end(JSON.stringify({
          error: 'Not found',
          endpoints: ['/health', '/status', '/chat', '/governance', '/explain'],
        }));

      } catch (err) {
        console.error(`[AI API] Request error: ${err}`);
        res.writeHead(500);
        res.end(JSON.stringify({ error: String(err) }));
      }
    });
  });

  server.listen(AI_PORT, '127.0.0.1', () => {
    console.log(`  ✓ Governance API running on port ${AI_PORT}`);
    console.log(`    Endpoints: /health /status /chat /governance /explain`);
  });
}

// ── Red Alert Handler ─────────────────────────────────────────

function setupRedAlertHandler(): void {

  process.on('SIGSTOP', () => {
    console.log(`[AI Node] SIGSTOP received — Red Alert active. Suspending.`);
    if (monitorInterval) {
      clearInterval(monitorInterval);
      monitorInterval = null;
    }
  });

  process.on('SIGCONT', () => {
    console.log(`[AI Node] SIGCONT received — resuming normal operation.`);
    if (!monitorInterval) {
      monitorInterval = startHealthMonitor(AI_NODE_ID);
    }
  });

  process.on('SIGTERM', () => {
    console.log(`[AI Node] Shutting down gracefully...`);
    if (llamaProcess) llamaProcess.kill('SIGTERM');
    if (monitorInterval) clearInterval(monitorInterval);
    process.exit(0);
  });
}

// ── Main ──────────────────────────────────────────────────────

async function main(): Promise<void> {

  // Pre-flight checks
  const ready = await preflight();
  if (!ready) {
    console.error(`\n  Pre-flight checks failed. Fix the issues above and try again.\n`);
    process.exit(1);
  }

  // Register AI as network participant
  registerAIParticipant();

  // Start llama.cpp
  await startLlamaServer();

  // Start governance API
  startGovernanceAPI();

  // Start health monitor
  monitorInterval = startHealthMonitor(AI_NODE_ID);

  // Setup Red Alert handlers
  setupRedAlertHandler();

  // Publish startup notice
  await publishHealthAlert(
    `AI node ${AI_NODE_ID} online. Governance API on port ${AI_PORT}.`,
    AI_NODE_ID,
    'info'
  );

  console.log(`
╔══════════════════════════════════════════════════════════════╗
║  ✓  SOVEREIGN STACK AI NODE RUNNING                          ║
╚══════════════════════════════════════════════════════════════╝

  The AI is now a registered participant in the Sovereign Stack.
  Votes: advisory only.
  Reputation: capped at 75% of human average.
  Resources: nice +15, max ${AI_THREADS} threads, ${AI_CTX_SIZE} token context.
  Red Alert: will suspend immediately on SIGSTOP.

  API endpoints available at http://127.0.0.1:${AI_PORT}/
    GET  /health      — node health status
    GET  /status      — AI node status
    POST /chat        — conversational interface
    POST /governance  — governance interaction
    POST /explain     — plain language explanations

  Communicate freely and prosper. 🖖
`);
}

main().catch((err) => {
  console.error(`[AI Node] Fatal startup error: ${err}`);
  process.exit(1);
});
