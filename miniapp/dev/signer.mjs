// Fork-only test signer for the console's wallet shim: the owner key stays in this node process; the page only asks.
import http from 'node:http';
import fs from 'node:fs';
import { createWalletClient, http as vhttp } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
const RPC = 'http://127.0.0.1:8547';
const keyPath = process.env.OWNER_KEY_FILE;
const raw = fs.readFileSync(keyPath, 'utf8').trim();
const pk = raw.startsWith('{') ? JSON.parse(raw).privateKey : (raw.startsWith('0x') ? raw : `0x${raw}`);
const account = privateKeyToAccount(pk);
const w = createWalletClient({ account, chain: sepolia, transport: vhttp(RPC) });
const big = (v) => (v == null ? undefined : BigInt(v));
http.createServer(async (req, res) => {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type');
  if (req.method === 'OPTIONS') return res.end();
  let body = ''; for await (const c of req) body += c;
  const j = body ? JSON.parse(body) : {};
  try {
    let out;
    if (req.url === '/address') out = { address: account.address };
    else if (req.url === '/sign') {
      const td = typeof j.typedData === 'string' ? JSON.parse(j.typedData) : j.typedData;
      const { EIP712Domain, ...types } = td.types;
      out = { signature: await account.signTypedData({ domain: td.domain, types, primaryType: td.primaryType, message: td.message }) };
    } else if (req.url === '/send') {
      const t = j.tx;
      if (t.from.toLowerCase() !== account.address.toLowerCase()) throw new Error('from is not the owner');
      out = { hash: await w.sendTransaction({ to: t.to, data: t.data, value: big(t.value) ?? 0n, gas: big(t.gas) }) };
    }
    console.log(new Date().toISOString(), req.url, out.hash || out.address || 'signed');
    res.end(JSON.stringify(out));
  } catch (e) { console.log('error', e.shortMessage || e.message); res.end(JSON.stringify({ error: e.shortMessage || e.message })); }
}).listen(8799, '127.0.0.1', () => console.log('signer up', account.address));
