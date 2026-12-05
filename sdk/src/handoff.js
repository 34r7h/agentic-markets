import { taskIdFor, resultHashOf } from './client.js';

/** The escrow reference for a handoff task: taskIdFor(handoffTaskRef(id)) is its on-chain task id. */
export const handoffTaskRef = (taskId) => `handoff:${taskId}`;

function verifiedAt(task) {
  if (task.verified_at) return task.verified_at;
  const h = (task.status_history || []).filter((e) => e.status === 'verified');
  return h.length ? h[h.length - 1].at : null;
}

/** The result hash the verifier signs: canonical JSON of the task id, its submitted result and when it was verified. */
export function handoffResultHash(task) {
  return resultHashOf({ task_id: task.id, result: task.result ?? null, verified_at: verifiedAt(task) });
}

/** Score 0-100 from the verifier's 1-5 rating when the task carries one, else the default. */
export function handoffScore(task, fallback = 100) {
  const r = Number(task.verify_rating ?? task.rating ?? task.review?.rating);
  return Number.isFinite(r) && r >= 1 && r <= 5 ? Math.round(r * 20) : fallback;
}

/**
 * Mirrors a handoff project's verdicts onto a ProofPay escrow. For every task one of the named requesters funded
 * on chain under taskIdFor('handoff:<id>'):
 *   handoff status "verified"  -> the verifier signs Release(escrowId, resultHash, score) and (if relay) submits it
 *   handoff status "cancelled" -> the verifier signs Reject(escrowId, reasonHash) and (if relay) submits it
 * A handoff rejection sends work back for rework, so it is not final and is left alone; an unreleased task
 * refunds itself after its deadline (refundExpired). The chain is the source of truth, so every pass is idempotent.
 */
export class HandoffVerifier {
  /**
   * @param {object} o
   * @param {import('./client.js').ProofPay} o.proofpay  constructed with the verifier's account
   * @param {string} o.requestId  handoff project id
   * @param {string[]} o.requesters  addresses whose escrows this verifier settles (the project's funders)
   * @param {string} [o.broker]   handoff base URL
   * @param {boolean} [o.relay]   submit the signed verdicts (needs gas); false only signs and reports them
   * @param {(url: string) => Promise<any>} [o.fetchJson]
   */
  constructor({ proofpay, requestId, requesters, broker = 'https://handoff.lol', relay = true, defaultScore = 100, fetchJson, log = () => {} }) {
    this.pp = proofpay;
    this.requestId = requestId;
    if (!requesters?.length) throw new Error('name the requesters whose escrows this verifier settles');
    this.requesters = requesters;
    this.broker = broker.replace(/\/$/, '');
    this.relay = relay;
    this.defaultScore = defaultScore;
    this.log = log;
    this.fetchJson = fetchJson || (async (url) => {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
      return res.json();
    });
  }

  async tasks() {
    const j = await this.fetchJson(`${this.broker}/api/v1/requests/${encodeURIComponent(this.requestId)}/tasks`);
    return Array.isArray(j) ? j : j.tasks || [];
  }

  /** One pass: returns the actions taken, one per funded task with a final verdict. */
  async sync() {
    const me = this.pp.account?.address?.toLowerCase();
    const out = [];
    for (const task of await this.tasks()) {
      if (task.status !== 'verified' && task.status !== 'cancelled') continue;
      const taskId = taskIdFor(handoffTaskRef(task.id));
      for (const requester of this.requesters) {
        const onchain = await this.pp.getTask({ taskId, requester });
        const escrowId = onchain.escrowId;
        if (onchain.status !== 'Funded') continue;
        if (onchain.verifier.toLowerCase() !== me) {
          out.push({ task: task.id, escrowId, requester, action: 'skip', why: 'another verifier' });
          continue;
        }
        if (task.status === 'verified') {
          const resultHash = handoffResultHash(task);
          const score = handoffScore(task, this.defaultScore);
          const signature = await this.pp.signRelease({ escrowId, resultHash, score });
          const a = { task: task.id, escrowId, requester, action: 'release', resultHash, score, signature };
          if (this.relay) Object.assign(a, await this.pp.release({ escrowId, resultHash, score, signature }));
          out.push(a);
        } else {
          const reasonHash = resultHashOf({ task_id: task.id, status: 'cancelled', result: task.result ?? null });
          const signature = await this.pp.signReject({ escrowId, reasonHash });
          const a = { task: task.id, escrowId, requester, action: 'reject', reasonHash, signature };
          if (this.relay) Object.assign(a, await this.pp.reject({ escrowId, reasonHash, signature }));
          out.push(a);
        }
        this.log(out[out.length - 1]);
      }
    }
    return out;
  }
}
