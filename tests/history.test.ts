import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createOnlyDNSServer } from '../src/server.js';

const HID = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function connect(fetchImpl: typeof fetch) {
  const { server } = createOnlyDNSServer({ apiToken: 't', baseUrl: 'https://api.onlydns.com/v1', fetch: fetchImpl });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
  return client;
}

function text(result: unknown): string {
  return (result as { content: { text: string }[] }).content[0].text;
}

test('history tools are listed with the right annotations', async () => {
  const client = await connect(async () => json([]));
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

  for (const name of ['list_zone_history', 'get_zone_history_records', 'diff_zone_history']) {
    assert.equal(byName[name]?.annotations?.readOnlyHint, true, name);
  }
  const restore = byName.restore_zone_history;
  assert.equal(restore.annotations?.destructiveHint, true);
  assert.equal(restore.annotations?.idempotentHint, false);
  assert.match(restore.description ?? '', /diff_zone_history/);
  assert.match(restore.description ?? '', /confirmation/);
  await client.close();
});

test('history tools call the API and return versions, records and diffs', async () => {
  const requests: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push(`${init?.method} ${url}`);
    if (init?.method === 'POST') return new Response(null, { status: 204 });
    if (url.includes(`/history/${HID}/records`)) {
      return json([
        { name: 'www.example.com.', type: 'A', ttl: 300, records: ['192.0.2.1'] },
        { name: 'old.example.com.', type: 'A', ttl: 300, records: ['192.0.2.9'] },
      ]);
    }
    if (url.includes('/history')) {
      return json([{ historyId: HID, serial: 2026121001, createdAt: '2026-12-10T08:00:00.000Z' }]);
    }
    return json([{ name: 'www.example.com.', type: 'A', ttl: 300, records: ['192.0.2.2'] }]);
  };
  const client = await connect(mockFetch);

  const list = JSON.parse(text(await client.callTool({
    name: 'list_zone_history',
    arguments: { domainName: 'Example.COM.', limit: 5, offset: 1 },
  })));
  assert.equal(list.domain, 'example.com');
  assert.equal(list.versions[0].serial, 2026121001);
  assert.match(requests.at(-1)!, /GET .*\/dns\/example\.com\/history\?offset=1&limit=5$/);

  const recs = JSON.parse(text(await client.callTool({
    name: 'get_zone_history_records',
    arguments: { domainName: 'example.com', historyId: HID },
  })));
  assert.equal(recs.count, 2);

  const diff = JSON.parse(text(await client.callTool({
    name: 'diff_zone_history',
    arguments: { domainName: 'example.com', historyId: HID },
  })));
  assert.equal(diff.from.serial, 2026121001);
  assert.equal(diff.to, 'current records');
  assert.match(diff.summary, /^Since this version: 0 record sets added, 1 deleted, 1 changed\. Restoring/);
  assert.deepEqual(diff.added, []);
  assert.deepEqual(diff.deleted.map((r: { name: string }) => r.name), ['old.example.com.']);
  assert.deepEqual(diff.changed[0].from.records, ['192.0.2.1']);
  assert.deepEqual(diff.changed[0].to.records, ['192.0.2.2']);
  assert.match(diff.restoring, /adds back the deleted ones/);

  const against = JSON.parse(text(await client.callTool({
    name: 'diff_zone_history',
    arguments: { domainName: 'example.com', historyId: HID, againstHistoryId: HID },
  })));
  assert.deepEqual(against.to, { historyId: HID });
  assert.equal(against.restoring, undefined);
  assert.match(against.summary, /^From this version to version/);

  const restored = await client.callTool({
    name: 'restore_zone_history',
    arguments: { domainName: 'example.com', historyId: HID },
  });
  assert.equal(restored.isError, undefined);
  assert.match(text(restored), /serial 2026121001/);
  assert.match(requests.at(-1)!, new RegExp(`POST .*/dns/example\\.com/history/${HID}/restore$`));
  await client.close();
});

test('history tools explain 403 and 409 answers', async () => {
  let status = 409;
  const client = await connect(async (input, init) => {
    if (init?.method === 'POST') return json({ title: 'Refused' }, status);
    if (String(input).includes('/history')) return json([]);
    return json([]);
  });

  const conflict = await client.callTool({ name: 'restore_zone_history', arguments: { domainName: 'example.com', historyId: HID } });
  assert.equal(conflict.isError, true);
  assert.match(text(conflict), /no records/);

  status = 403;
  const forbidden = await client.callTool({ name: 'restore_zone_history', arguments: { domainName: 'example.com', historyId: HID } });
  assert.equal(forbidden.isError, true);
  assert.match(text(forbidden), /not included in the account's package/);
  await client.close();
});
