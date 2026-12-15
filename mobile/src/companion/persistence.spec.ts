const mockFiles = new Map<string, string>();

jest.mock('expo-file-system', () => ({
  Paths: { document: {} },
  File: class {
    constructor(_folder: unknown, private readonly name: string) {}
    get exists() { return mockFiles.has(this.name); }
    text() { return Promise.resolve(mockFiles.get(this.name) ?? ''); }
    create() {}
    write(value: string) { mockFiles.set(this.name, value); }
  },
}));

import { loadQueueStore, parseQueueStore, saveQueueStore } from './persistence';
import type { CaptureRecord } from './records';

const record: CaptureRecord = { id: 'capture-1', kind: 'speech', at: '2026-12-14T12:00:00.000Z', text: 'Private words' };
const scope = { portalIssuer: 'https://hub.companionintelligence.com', applianceUrl: 'https://mentra.example.ts.net', subject: 'wearer-1' };

beforeEach(() => mockFiles.clear());

it('does not replay the old unlabelled queue under whichever account signs in next', async () => {
  mockFiles.set('companion-capture-queue.json', JSON.stringify([record]));

  expect(await loadQueueStore()).toEqual({ saved: [], legacyPendingCount: 1 });
});

it('stores and restores records with their account and appliance identity', async () => {
  await saveQueueStore([{ scope, records: [record] }]);

  expect(await loadQueueStore()).toEqual({ saved: [{ scope, records: [record] }], legacyPendingCount: 0 });
  expect(mockFiles.get('companion-capture-queues-v2.json')).toContain('"version":3');
});

it('rejects unversioned and malformed queue entries', () => {
  expect(parseQueueStore([record])).toEqual([]);
  expect(parseQueueStore({ version: 3, queues: [
    { scope: { applianceUrl: '', subject: 'someone' }, records: [record] },
    { scope, records: [{ ...record, kind: 'unknown' }, record] },
  ] })).toEqual([{ scope, records: [record] }]);
});

it('migrates version 2 captures to the original fixed Portal issuer only', () => {
  const { portalIssuer: _oldIssuer, ...legacyScope } = scope;
  expect(parseQueueStore({ version: 2, queues: [{ scope: legacyScope, records: [record] }] }))
    .toEqual([{ scope, records: [record] }]);
});

it('never relabels old captures with the new default Portal issuer', () => {
  const { portalIssuer: _oldIssuer, ...legacyScope } = scope;
  const [saved] = parseQueueStore({ version: 2, queues: [{ scope: legacyScope, records: [record] }] });
  expect(saved.scope.portalIssuer).toBe('https://hub.companionintelligence.com');
  expect(saved.scope.portalIssuer).not.toBe('https://hub.ci.computer');
});
