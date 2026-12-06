(() => {
  const S = 'http://127.0.0.1:8799';
  const RPC = 'http://127.0.0.1:8547';
  let addr;
  window.__walletCalls = [];
  const post = async (p, b) => { const j = await (await fetch(S + p, { method: 'POST', body: JSON.stringify(b || {}) })).json(); if (j.error) throw new Error(j.error); return j; };
  window.ethereum = {
    isShim: true,
    on() {}, removeListener() {},
    async request({ method, params }) {
      window.__walletCalls.push(method);
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') { addr ||= (await post('/address')).address; return [addr]; }
      if (method === 'eth_chainId') return '0xaa36a7';
      if (method === 'wallet_switchEthereumChain') return null;
      if (method === 'eth_signTypedData_v4') return (await post('/sign', { typedData: params[1] })).signature;
      if (method === 'eth_sendTransaction') return (await post('/send', { tx: params[0] })).hash;
      const r = await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params || [] }) })).json();
      if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code, data: r.error.data });
      return r.result;
    },
  };
})();
