import readline from 'node:readline';
import { spawn } from 'node:child_process';

// A stdio MCP client for one server process.
export async function connect(args, env) {
  const child = spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const pending = new Map();
  let seq = 0;
  readline.createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); pending.get(m.id)?.(m); });
  const send = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error(`no reply to ${method}`)), 60000);
    pending.set(id, (m) => { clearTimeout(timer); pending.delete(id); resolve(m); });
    send({ id, method, params });
  });
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'demo-agent', version: '1' } });
  send({ method: 'notifications/initialized' });
  return {
    call: async (name, input) => {
      const m = await request('tools/call', { name, arguments: input });
      if (m.error || m.result.isError) throw new Error(`${name}: ${JSON.stringify(m.error ?? m.result)}`);
      return m.result.content[0].text;
    },
    close: () => new Promise((resolve) => { child.on('close', resolve); child.stdin.end(); }),
  };
}
