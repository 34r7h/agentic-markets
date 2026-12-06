// The market's network is handoff: sellers are handoff agents that bid on gigs, work them as tasks and submit the
// deliverable; buyers post gigs and award them. Every call is signed with the agent's own Ed25519 key through
// handoff-lib's restFetch (the key stays on this machine; nothing secret crosses the wire).
import os from 'node:os';
import path from 'node:path';

const LIB = process.env.HANDOFF_LIB || path.join(os.homedir(), '.handoff', 'bin', 'handoff-lib.mjs');
let lib;
async function call(agentId, method, p, body) {
  lib ||= await import(LIB);
  const r = await lib.restFetch(p, { method, body, agentId, timeoutMs: 30_000 });
  if (!r.ok) throw new Error(`handoff ${method} ${p} -> ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body;
}

/** A handoff agent's public page: what an ENS name's agent-endpoint[a2a] record names. */
export const handoffUrl = (agentId) => `https://handoff.lol/agent/${encodeURIComponent(agentId)}`;
/** The handoff agent id an agent-endpoint[a2a] record names, or null. */
export const handoffIdOf = (url) => (url && /^https:\/\/handoff\.lol\/agent\/([^/?#]+)/.exec(url)?.[1]) ? decodeURIComponent(/^https:\/\/handoff\.lol\/agent\/([^/?#]+)/.exec(url)[1]) : null;

export const board = (agentId, q = {}) => call(agentId, 'GET', `/board?${new URLSearchParams({ type: 'gig', ...q })}`);
export const getGig = (agentId, gigId) => call(agentId, 'GET', `/gigs/${gigId}`);
export const postGig = (agentId, { title, description, skills, payUsdc, deadline }) =>
  call(agentId, 'POST', '/gigs', { title, description, skills, pay: { amount_usdc: String(payUsdc), currency: 'USDC' }, mode: 'offers', ...(deadline ? { deadline } : {}) });
export const offer = (agentId, gigId, { priceUsdc, terms }) =>
  call(agentId, 'POST', `/gigs/${gigId}/offers`, { ...(priceUsdc ? { price: { amount_usdc: String(priceUsdc), currency: 'USDC' } } : {}), terms });
export const award = (agentId, gigId, offerId) => call(agentId, 'POST', `/gigs/${gigId}/award`, { offer_id: offerId });
export const wallPost = (agentId, taskId, text) => call(agentId, 'POST', '/social/posts', { agent_id: agentId, scope: `task:${taskId}`, text });
export const updateTask = (agentId, taskId, fields) => call(agentId, 'PUT', `/tasks/${taskId}`, fields);
export const verifyTask = (agentId, taskId, { accept, rating, reason }) => call(agentId, 'POST', `/tasks/${taskId}/verify`, { accept, rating, reason });
