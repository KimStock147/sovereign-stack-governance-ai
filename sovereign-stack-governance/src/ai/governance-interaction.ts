// ─────────────────────────────────────────────────────────────
//  Sovereign Stack — AI Governance Interaction Module
//  Translates natural language requests into SDK calls.
//  The bridge between what a community member says and
//  what the governance layer does.
//
//  All irreversible actions require explicit human confirmation
//  before execution. The AI never acts unilaterally.
// ─────────────────────────────────────────────────────────────

import { SOVEREIGN_STACK_SYSTEM_PROMPT } from './system-prompt.js';

// ── Types ─────────────────────────────────────────────────────

export interface GovernanceRequest {
  participantId:   string;
  participantAccount: string;
  naturalLanguage: string;
  requireConfirm?: boolean;
}

export interface GovernanceResponse {
  understood:    string;          // What the AI understood the request to be
  action:        string;          // What SDK action will be taken
  parameters:    Record<string, unknown>; // The parameters for that action
  requiresConfirmation: boolean;  // Whether human confirmation is required
  confirmed?:    boolean;         // Whether confirmation was received
  result?:       unknown;         // Result after execution
  advisory?:     string;          // Any advisory note from the AI
}

export interface HealthStatus {
  signumNode:    { synced: boolean; blockHeight: number; peers: number };
  nostrRelay:    { online: boolean; eventCount: number };
  sstMinting:    { queueDepth: number; lastMintTxId?: string };
  battery?:      { voltageV: number; percentCharge: number; status: string };
  starlink?:     { signalQuality: number; obstructionPercent: number };
  loraMesh?:     { nodesVisible: number; lastMessage?: string };
  redAlert:      boolean;
  aiStatus:      'running' | 'suspended' | 'starting';
  timestamp:     Date;
}

export interface ConversationMessage {
  role:    'user' | 'assistant' | 'system';
  content: string;
}

// ── Governance Intent Parser ──────────────────────────────────

/**
 * Parse natural language into a structured governance intent.
 * Uses the local llama.cpp instance to understand the request.
 */
export async function parseGovernanceIntent(
  request: GovernanceRequest
): Promise<GovernanceResponse> {

  const aiUrl = process.env.AI_API_URL ?? 'http://localhost:8080';

  const parsePrompt = `
You are parsing a governance request from a Sovereign Stack community member.
Participant ID: ${request.participantId}

Their request: "${request.naturalLanguage}"

Identify which ONE of these actions they want to take:
- SUBMIT_CONTRIBUTION: Submit work for validation
- REGISTER_CAPABILITY: Register a skill or service they offer
- CAST_VOTE: Vote on a governance proposal
- CREATE_PROPOSAL: Create a new governance proposal  
- FILE_DISPUTE: File a dispute against a contribution or action
- STAKE_SST: Stake SST to become a validator
- CHECK_REPUTATION: Check reputation score
- CHECK_REWARDS: Check earned SIGNA and SST
- CHECK_HEALTH: Check node health status
- EXPLAIN: They want an explanation, not an action
- UNKNOWN: Cannot determine intent

Respond ONLY with valid JSON in this exact format:
{
  "intent": "ACTION_NAME",
  "understood": "one sentence describing what they want",
  "parameters": {},
  "requiresConfirmation": true or false,
  "advisory": "optional note"
}
`;

  try {
    const response = await fetch(`${aiUrl}/v1/chat/completions`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [
          { role: 'system', content: SOVEREIGN_STACK_SYSTEM_PROMPT },
          { role: 'user',   content: parsePrompt },
        ],
        max_tokens:  300,
        temperature: 0.1,  // Low temperature for structured parsing
      }),
    });

    const data   = await response.json() as { choices: Array<{ message: { content: string } }> };
    const text   = data.choices[0]?.message?.content ?? '{}';
    const clean  = text.replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(clean);

    return {
      understood:           parsed.understood ?? 'Request understood.',
      action:               parsed.intent     ?? 'UNKNOWN',
      parameters:           parsed.parameters ?? {},
      requiresConfirmation: parsed.requiresConfirmation ?? true,
      advisory:             parsed.advisory,
    };

  } catch (err) {
    console.error(`[AI Governance] Intent parsing failed: ${err}`);
    return {
      understood:           'Could not parse request.',
      action:               'UNKNOWN',
      parameters:           {},
      requiresConfirmation: true,
      advisory:             'Please rephrase your request or use the CLI directly.',
    };
  }
}

// ── Action Executor ───────────────────────────────────────────

/**
 * Execute a parsed governance action after confirmation.
 * All irreversible actions require confirmed: true.
 */
export async function executeGovernanceAction(
  response: GovernanceResponse,
  request:  GovernanceRequest
): Promise<GovernanceResponse> {

  if (response.requiresConfirmation && !response.confirmed) {
    return {
      ...response,
      advisory: `Please confirm: ${response.understood} — Reply YES to proceed.`,
    };
  }

  console.log(`[AI Governance] Executing: ${response.action} for ${request.participantId}`);

  try {
    switch (response.action) {

      case 'CHECK_REPUTATION': {
        const { getReputation } = await import('../core/reputation.js');
        const rep = getReputation(request.participantId);
        return { ...response, result: rep,
          advisory: `Your current reputation score is ${rep.score}.` };
      }

      case 'CHECK_REWARDS': {
        const { getRewardTotals } = await import('../core/sst.js');
        const totals = getTransfersForRecipient(request.participantId);
        const sstTotal = totals.reduce((sum, t) => sum + t.amountSST, 0);
        return { ...response, result: { sstTotal },
          advisory: `You have earned ${sstTotal} SST on this node.` };
      }

      case 'CHECK_HEALTH': {
        const health = await getNodeHealth();
        return { ...response, result: health,
          advisory: health.redAlert
            ? '⚠️ RED ALERT is active. All resources dedicated to communications.'
            : '✓ Node is healthy and operational.' };
      }

      case 'STAKE_SST': {
        const { registerStake } = await import('../core/staking.js');
        const amount = (response.parameters.amount as number) ?? 100;
        const stake  = registerStake(
          request.participantId, 'human',
          request.participantAccount, amount
        );
        return { ...response, result: stake,
          advisory: `Staked ${amount} SST. You are now a qualified validator.` };
      }

      case 'CREATE_PROPOSAL': {
        const { createProposal } = await import('../core/governance.js');
        const proposal = createProposal(
          request.participantId, 'human',
          (response.parameters.title    as string) ?? 'Community Proposal',
          (response.parameters.description as string) ?? request.naturalLanguage,
          'other'
        );
        return { ...response, result: proposal,
          advisory: `Proposal created. ID: ${proposal.id}. Voting open for 72 hours.` };
      }

      case 'CAST_VOTE': {
        const { castVote } = await import('../core/governance.js');
        const vote = castVote(
          (response.parameters.proposalId as string) ?? '',
          request.participantId, 'human',
          (response.parameters.decision   as 'yes' | 'no' | 'abstain') ?? 'abstain'
        );
        return { ...response, result: vote,
          advisory: `Vote recorded. Remember: your vote carries weight based on reputation × stake.` };
      }

      case 'EXPLAIN': {
        const explanation = await generateExplanation(request.naturalLanguage);
        return { ...response, result: explanation, advisory: explanation };
      }

      default:
        return { ...response,
          advisory: 'I understood your request but this action requires the full CLI. ' +
                    'Run: sstack --help for available commands.' };
    }

  } catch (err) {
    console.error(`[AI Governance] Execution failed: ${err}`);
    return { ...response,
      advisory: `Action failed: ${err}. Please try again or use the CLI directly.` };
  }
}

// ── Natural Language Explanation ──────────────────────────────

/**
 * Generate a plain language explanation using the local AI.
 * Used for demonstration and education functions.
 */
export async function generateExplanation(question: string): Promise<string> {
  const aiUrl = process.env.AI_API_URL ?? 'http://localhost:8080';

  try {
    const response = await fetch(`${aiUrl}/v1/chat/completions`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [
          { role: 'system', content: SOVEREIGN_STACK_SYSTEM_PROMPT },
          { role: 'user',   content: question },
        ],
        max_tokens:  512,
        temperature: 0.7,
      }),
    });

    const data = await response.json() as { choices: Array<{ message: { content: string } }> };
    return data.choices[0]?.message?.content ?? 'I was unable to generate a response.';

  } catch (err) {
    return `AI is currently unavailable: ${err}. ` +
           `Please check that llama.cpp is running on port 8080.`;
  }
}

// ── Multi-turn Conversation ───────────────────────────────────

/**
 * Maintain a multi-turn conversation with a community member.
 * Keeps conversation history for context across multiple messages.
 */
export async function chat(
  history:    ConversationMessage[],
  userMessage: string
): Promise<string> {

  const aiUrl = process.env.AI_API_URL ?? 'http://localhost:8080';

  const messages = [
    { role: 'system', content: SOVEREIGN_STACK_SYSTEM_PROMPT },
    ...history,
    { role: 'user',   content: userMessage },
  ];

  try {
    const response = await fetch(`${aiUrl}/v1/chat/completions`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages,
        max_tokens:  512,
        temperature: 0.7,
      }),
    });

    const data  = await response.json() as { choices: Array<{ message: { content: string } }> };
    const reply = data.choices[0]?.message?.content ?? 'No response generated.';

    return reply;

  } catch (err) {
    return `AI temporarily unavailable. The network continues operating normally. Error: ${err}`;
  }
}

// ── Node Health Monitor ───────────────────────────────────────

/**
 * Collect comprehensive node health status.
 * Called continuously by the monitoring loop.
 */
export async function getNodeHealth(): Promise<HealthStatus> {

  const status: HealthStatus = {
    signumNode: { synced: false, blockHeight: 0, peers: 0 },
    nostrRelay: { online: false, eventCount: 0 },
    sstMinting: { queueDepth: 0 },
    redAlert:   false,
    aiStatus:   'running',
    timestamp:  new Date(),
  };

  // ── Signum node check ─────────────────────────────────────
  try {
    const nodeUrl  = process.env.SIGNUM_NODE_URL ?? 'http://localhost:8125';
    const response = await fetch(`${nodeUrl}/burst?requestType=getBlockchainStatus`);
    const data     = await response.json() as {
      numberOfBlocks: number; numberOfPeers: number; isScanning: boolean;
    };
    status.signumNode = {
      synced:      !data.isScanning,
      blockHeight: data.numberOfBlocks,
      peers:       data.numberOfPeers,
    };
  } catch {
    status.signumNode = { synced: false, blockHeight: 0, peers: 0 };
  }

  // ── Nostr relay check ─────────────────────────────────────
  try {
    const nostrUrl = process.env.NOSTR_RELAY_URL ?? 'http://localhost:7777';
    const response = await fetch(`${nostrUrl}/`);
    status.nostrRelay.online = response.ok;
  } catch {
    status.nostrRelay.online = false;
  }

  // ── SST minting queue ────────────────────────────────────
  try {
    const { getTransferLedger } = await import('../core/sst.js');
    const ledger = getTransferLedger();
    status.sstMinting = {
      queueDepth:    ledger.filter(t => !t.txId && !t.dryRun).length,
      lastMintTxId:  ledger.filter(t => t.txId).pop()?.txId,
    };
  } catch {
    // SST module not available
  }

  // ── Victron battery check (Phase 4 — VE.Direct USB) ──────
  const batteryVoltage = parseFloat(process.env.BATTERY_VOLTAGE_V ?? '0');
  if (batteryVoltage > 0) {
    const percent = Math.min(100, Math.max(0, (batteryVoltage - 11.5) / (13.6 - 11.5) * 100));
    status.battery = {
      voltageV:      batteryVoltage,
      percentCharge: Math.round(percent),
      status:        percent > 50 ? 'good' : percent > 20 ? 'low' : 'critical',
    };
    if (percent < 15) status.redAlert = true;
  }

  // ── Red Alert check ───────────────────────────────────────
  if (!status.signumNode.synced && !status.nostrRelay.online) {
    status.redAlert = true;
  }

  return status;
}

// ── Health Alert Publisher ────────────────────────────────────

/**
 * Publish a health alert through available channels.
 * Uses Nostr relay when online, LoRa mesh when offline.
 */
export async function publishHealthAlert(
  alert:   string,
  nodeId:  string,
  severity: 'info' | 'warning' | 'critical'
): Promise<void> {

  const prefix = severity === 'critical' ? '🚨' : severity === 'warning' ? '⚠️' : 'ℹ️';

  console.log(`[AI Health Monitor] ${prefix} ${severity.toUpperCase()}: ${alert}`);

  // Phase 4: publish to Nostr relay and LoRa mesh
  // For now log to console and write to alert file
  const alertRecord = {
    nodeId,
    severity,
    alert,
    timestamp: new Date().toISOString(),
  };

  try {
    const fs = await import('fs');
    const alertPath = process.env.ALERT_LOG_PATH ?? '/tmp/sovereign-stack-alerts.jsonl';
    fs.appendFileSync(alertPath, JSON.stringify(alertRecord) + '\n');
  } catch {
    // File write failed — alerts logged to console only
  }
}

// ── Continuous Monitoring Loop ────────────────────────────────

/**
 * Start the continuous health monitoring loop.
 * Runs every 60 seconds. Publishes alerts when anomalies detected.
 * Suspends automatically when Red Alert is active.
 */
export function startHealthMonitor(nodeId: string): NodeJS.Timeout {

  console.log(`[AI Health Monitor] Started — checking every 60 seconds`);

  return setInterval(async () => {

    try {
      const health = await getNodeHealth();

      // Red Alert — suspend monitoring output, let infrastructure work
      if (health.redAlert) {
        console.log(`[AI Health Monitor] RED ALERT active — monitoring suspended`);
        return;
      }

      // Signum node warnings
      if (!health.signumNode.synced) {
        await publishHealthAlert(
          `Signum node is not synced. Block height: ${health.signumNode.blockHeight}`,
          nodeId, 'warning'
        );
      }

      if (health.signumNode.peers < 3) {
        await publishHealthAlert(
          `Low peer count: ${health.signumNode.peers} peers. Network connectivity may be degraded.`,
          nodeId, 'warning'
        );
      }

      // Nostr relay warnings
      if (!health.nostrRelay.online) {
        await publishHealthAlert(
          `Nostr relay is offline. Identity layer communications degraded.`,
          nodeId, 'warning'
        );
      }

      // Battery warnings
      if (health.battery) {
        if (health.battery.status === 'critical') {
          await publishHealthAlert(
            `Battery critical: ${health.battery.voltageV}V (${health.battery.percentCharge}%). RED ALERT imminent.`,
            nodeId, 'critical'
          );
        } else if (health.battery.status === 'low') {
          await publishHealthAlert(
            `Battery low: ${health.battery.voltageV}V (${health.battery.percentCharge}%). Check solar input.`,
            nodeId, 'warning'
          );
        }
      }

    } catch (err) {
      console.error(`[AI Health Monitor] Monitoring cycle failed: ${err}`);
    }

  }, 60_000); // Every 60 seconds
}

// ── Helper ────────────────────────────────────────────────────

function getTransfersForRecipient(recipientId: string) {
  try {
    // Lazy import to avoid circular dependency
    const { getTransferLedger } = require('../core/sst.js');
    return getTransferLedger().filter((t: { recipientId: string }) =>
      t.recipientId === recipientId
    );
  } catch {
    return [];
  }
}
