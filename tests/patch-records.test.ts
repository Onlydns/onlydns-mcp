import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createOnlyDNSServer } from '../src/server.js';

test('patch_records sends one PATCH, reports the changes and relays API errors', async () => {
  const requests: { method?: string; url: string; body: unknown }[] = [];
  let status = 204;
  const mockFetch: typeof fetch = async (input, init) => {
    requests.push({ method: init?.method, url: String(input), body: JSON.parse(init?.body as string) });
    return status === 204
      ? new Response(null, { status })
      : new Response(JSON.stringify({ title: 'Conflict', description: ['Record already exists'] }), { status });
  };
  const { server } = createOnlyDNSServer({ apiToken: 't', baseUrl: 'https://api.onlydns.com/v1', fetch: mockFetch });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
  const call = async (changes: unknown) => {
    const result = await client.callTool({ name: 'patch_records', arguments: { domainName: 'Example.com', changes } });
    return { isError: result.isError, text: (result as { content: { text: string }[] }).content[0].text };
  };

  const { tools } = await client.listTools();
  assert.equal(tools.find((t) => t.name === 'patch_records')?.annotations?.destructiveHint, true);

  const changes = [
    { action: 'create', name: 'api', type: 'a', ttl: 300, records: ['192.0.2.1'] },
    { action: 'delete', name: '@', type: 'TXT' },
  ];
  const ok = await call(changes);
  assert.equal(ok.isError, undefined);
  assert.match(ok.text, /Applied 2 change\(s\) to "example\.com"/);
  assert.deepEqual(requests, [{
    method: 'PATCH',
    url: 'https://api.onlydns.com/v1/dns/example.com/records',
    body: [
      { action: 'create', name: 'api.example.com.', type: 'A', ttl: 300, records: ['192.0.2.1'] },
      { action: 'delete', name: 'example.com.', type: 'TXT' },
    ],
  }]);

  status = 409;
  const conflict = await call(changes);
  assert.equal(conflict.isError, true);
  assert.match(conflict.text, /Record already exists/);
  await client.close();
});
