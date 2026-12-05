import { test } from 'node:test';
import assert from 'node:assert/strict';
import { erc7930, parseErc7930List, agentRegistrationKey, agentRecords, recordCalls, preferredToken } from '../src/ens.js';

test('ERC-7930 matches the ENSIP-25 mainnet example byte for byte', () => {
  assert.equal(erc7930(1, '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432'), '0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432');
  assert.equal(agentRegistrationKey(1, '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432', 167),
    'agent-registration[0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432][167]');
});

test('ERC-7930 Sepolia registry and the ENSIP-31 62-byte example', () => {
  assert.equal(erc7930(11155111, '0x8004A818BFB912233c491871b3d84c89A494BD9e'), '0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e');
  const rec = agentRecords({
    chainId: 1, registry: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432', agentId: 1,
    paymentPreference: [
      { chainId: 1, address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
      { chainId: 8453, address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
      { chainId: 1 },
    ],
  });
  const want = '0x00010000010114a0b86991c6218b36c1d19d4a2e9eb0ce3606eb480001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda0291300010000010100';
  assert.equal(rec.data['payment-preference'], want);
  assert.equal((want.length - 2) / 2, 62);
  const parsed = parseErc7930List(want);
  assert.deepEqual(parsed.map((p) => [p.chainId, p.address]), [
    [1n, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'], [8453n, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'], [1n, null]]);
  assert.equal(preferredToken(parsed, 8453), '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
  assert.equal(preferredToken(parsed, 10), null);
});

test('a malformed payment-preference is rejected whole', () => {
  assert.throws(() => parseErc7930List('0x00010000010114a0b86991'));
  assert.throws(() => parseErc7930List('0x0002000001010100'));
  assert.deepEqual(parseErc7930List('0x'), []);
});

test('agent records hold the attestation, context, endpoints and address, written by one multicall', () => {
  const rec = agentRecords({
    chainId: 11155111, registry: '0x8004A818BFB912233c491871b3d84c89A494BD9e', agentId: 7, name: 'scout.example.eth',
    payee: '0xc38D2103b94A96eFF161E75fE2d720754e6d542A', endpoints: { mcp: 'https://x.test/mcp' },
  });
  assert.equal(rec.texts['agent-registration[0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e][7]'], '1');
  assert.deepEqual(JSON.parse(rec.texts['agent-context']).registrations,
    [{ agentRegistry: 'eip155:11155111:0x8004A818BFB912233c491871b3d84c89A494BD9e', agentId: '7' }]);
  assert.equal(rec.texts['agent-endpoint[mcp]'], 'https://x.test/mcp');
  assert.equal(recordCalls('scout.example.eth', rec).length, 1 + Object.keys(rec.texts).length + 1);
  assert.throws(() => agentRegistrationKey(1, '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432', 'a]b'));
});
