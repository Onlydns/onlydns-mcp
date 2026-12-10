import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { OnlyDNSClient, APIError, diffRecords } from '@onlydns/sdk';
import type { DNSHistoryPoint } from '@onlydns/sdk';
import { normalizeDomain } from '../utils/dns.js';

/** Explains the history-specific API errors in plain words for the model. */
function errorText(action: string, domainName: string, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof APIError && err.statusCode === 403) {
    return (
      `Error ${action} for "${domainName}": ${message}. Zone history is not included in the account's package, ` +
      'the version is older than the package keeps, the token lacks the needed scope, or the account is suspended.'
    );
  }
  if (err instanceof APIError && err.statusCode === 409) {
    return `Error ${action} for "${domainName}": this version has no records, so it cannot be restored.`;
  }
  return `Error ${action} for "${domainName}": ${message}`;
}

function textResult(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

function errorResult(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}

async function findPoint(
  client: OnlyDNSClient,
  domain: string,
  historyId: string
): Promise<DNSHistoryPoint | null> {
  const points = await client.listHistory(domain, { limit: 1000 });
  return points.find((p) => p.historyId === historyId) ?? null;
}

const historyIdSchema = z
  .string()
  .min(1)
  .describe('History ID (UUID) of a saved version, from list_zone_history');

export function registerHistoryTools(server: McpServer, client: OnlyDNSClient): void {
  server.registerTool(
    'list_zone_history',
    {
      title: 'List zone history',
      description:
        'List the saved versions of a DNS zone, newest first. A version is saved each time the zone\'s SOA serial ' +
        'changes (each published change). Each entry has historyId, serial and createdAt (ISO 8601, UTC). ' +
        'How many versions and how many days are kept depends on the account\'s package.',
      inputSchema: {
        domainName: z.string().describe('Domain name (e.g. example.com)'),
        limit: z.number().int().min(1).max(1000).optional().describe('Maximum versions to return (default 200, max 1000)'),
        offset: z.number().int().min(0).optional().describe('Number of versions to skip'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ domainName, limit, offset }) => {
      try {
        const cleanDomain = normalizeDomain(domainName);
        const versions = await client.listHistory(cleanDomain, { limit, offset });
        return textResult({ domain: cleanDomain, count: versions.length, versions });
      } catch (err: unknown) {
        return errorResult(errorText('listing zone history', domainName, err));
      }
    }
  );

  server.registerTool(
    'get_zone_history_records',
    {
      title: 'Get records of a zone version',
      description:
        'Get the DNS records of a saved zone version, in the same form as list_records.',
      inputSchema: {
        domainName: z.string().describe('Domain name (e.g. example.com)'),
        historyId: historyIdSchema,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ domainName, historyId }) => {
      try {
        const cleanDomain = normalizeDomain(domainName);
        const records = await client.getHistoryRecords(cleanDomain, historyId);
        return textResult({ domain: cleanDomain, historyId, count: records.length, records });
      } catch (err: unknown) {
        return errorResult(errorText('getting zone history records', domainName, err));
      }
    }
  );

  server.registerTool(
    'diff_zone_history',
    {
      title: 'Compare a zone version',
      description:
        'Show what restoring a saved zone version would change: record sets that would be added, removed or ' +
        'changed compared with the current records. With againstHistoryId, compare two saved versions instead ' +
        '(changes from againstHistoryId to historyId). Record sets are matched by name and type; a set is ' +
        'changed when its TTL or values differ.',
      inputSchema: {
        domainName: z.string().describe('Domain name (e.g. example.com)'),
        historyId: historyIdSchema,
        againstHistoryId: z
          .string()
          .min(1)
          .optional()
          .describe('Optional: compare with this saved version instead of the current records'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ domainName, historyId, againstHistoryId }) => {
      try {
        const cleanDomain = normalizeDomain(domainName);
        const [target, base, point] = await Promise.all([
          client.getHistoryRecords(cleanDomain, historyId),
          againstHistoryId
            ? client.getHistoryRecords(cleanDomain, againstHistoryId)
            : client.getRecords(cleanDomain),
          findPoint(client, cleanDomain, historyId),
        ]);
        const diff = diffRecords(base, target);
        return textResult({
          domain: cleanDomain,
          version: point ?? { historyId },
          comparedWith: againstHistoryId ? { historyId: againstHistoryId } : 'current records',
          summary: {
            added: diff.added.length,
            removed: diff.removed.length,
            changed: diff.changed.length,
          },
          ...diff,
        });
      } catch (err: unknown) {
        return errorResult(errorText('comparing zone history', domainName, err));
      }
    }
  );

  server.registerTool(
    'restore_zone_history',
    {
      title: 'Restore a zone version',
      description:
        'Replace ALL current DNS records of a zone with those of a saved version. Destructive: records added ' +
        'since that version are removed. Before calling this, call diff_zone_history for the same version, show ' +
        'the user what will change, and get their explicit confirmation. The restore is itself saved as a new ' +
        'version, so it can be undone the same way. It is never blocked by the daily change limit. Requires the ' +
        'records:write scope.',
      inputSchema: {
        domainName: z.string().describe('Domain name (e.g. example.com)'),
        historyId: historyIdSchema,
      },
      annotations: { destructiveHint: true, idempotentHint: false, readOnlyHint: false, openWorldHint: true },
    },
    async ({ domainName, historyId }) => {
      try {
        const cleanDomain = normalizeDomain(domainName);
        const point = await findPoint(client, cleanDomain, historyId).catch(() => null);
        await client.restoreHistory(cleanDomain, historyId);
        const what = point
          ? `version ${historyId} (serial ${point.serial}, saved ${point.createdAt})`
          : `version ${historyId}`;
        return {
          content: [
            {
              type: 'text' as const,
              text:
                `Restored "${cleanDomain}" to ${what}. A new history version will appear once the change is ` +
                'published.',
            },
          ],
        };
      } catch (err: unknown) {
        return errorResult(errorText('restoring zone history', domainName, err));
      }
    }
  );
}
