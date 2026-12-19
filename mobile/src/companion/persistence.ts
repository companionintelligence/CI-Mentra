// Settings and the glasses queue, kept as JSON in the app's private documents folder.
import { File, Paths } from 'expo-file-system';

import type { CaptureRecord, CaptureKind } from './records';
import { isQueueScope, QUEUE_LIMIT, type SavedQueue } from './queue';
import { LEGACY_PORTAL_ISSUER } from './config';
import type { CompanionSettings } from './settings';
import type { Ed25519OnlyUntil } from './tokenAlg';

const SETTINGS_FILE = 'companion-settings.json';
// The old file has no owner or appliance identity. Never replay it automatically.
const LEGACY_QUEUE_FILE = 'companion-capture-queue.json';
const QUEUES_FILE = 'companion-capture-queues-v2.json';
const ED25519_ONLY_FILE = 'companion-token-algs.json';

const KINDS: readonly CaptureKind[] = ['speech', 'input', 'device'];

function fileNamed(name: string): File {
  return new File(Paths.document, name);
}

async function readJson(name: string): Promise<unknown> {
  const file = fileNamed(name);
  if (!file.exists) {
    return null;
  }
  try {
    return JSON.parse(await file.text());
  } catch {
    // A damaged file means "nothing saved"; the next write replaces it.
    return null;
  }
}

function writeJson(name: string, value: unknown): void {
  const file = fileNamed(name);
  file.create({ intermediates: true, overwrite: true });
  file.write(JSON.stringify(value));
}

function isRecord(value: unknown): value is CaptureRecord {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const fields = value as Record<string, unknown>;
  return (
    typeof fields.id === 'string' &&
    typeof fields.at === 'string' &&
    typeof fields.text === 'string' &&
    typeof fields.kind === 'string' &&
    (KINDS as readonly string[]).includes(fields.kind)
  );
}

export function loadSettings(): Promise<unknown> {
  return readJson(SETTINGS_FILE);
}

export async function saveSettings(settings: CompanionSettings): Promise<void> {
  writeJson(SETTINGS_FILE, settings);
}

/** Appliances that refused an ML-DSA-65 token, and until when they get Ed25519 tokens (tokenAlg.ts). */
export function loadEd25519Only(): Promise<unknown> {
  return readJson(ED25519_ONLY_FILE);
}

export async function saveEd25519Only(until: Ed25519OnlyUntil): Promise<void> {
  writeJson(ED25519_ONLY_FILE, until);
}

export function parseQueueStore(raw: unknown): SavedQueue[] {
  if (!raw || typeof raw !== 'object') return [];
  const store = raw as { version?: unknown; queues?: unknown };
  if ((store.version !== 2 && store.version !== 3) || !Array.isArray(store.queues)) return [];
  return store.queues.flatMap((entry: unknown): SavedQueue[] => {
    if (!entry || typeof entry !== 'object') return [];
    const value = entry as { scope?: unknown; records?: unknown };
    // Version 2 was written only by the fixed public Portal build, so its
    // otherwise unlabelled issuer can be safely migrated to that issuer.
    const scope = store.version === 2 && value.scope && typeof value.scope === 'object'
      ? { ...value.scope, portalIssuer: LEGACY_PORTAL_ISSUER }
      : value.scope;
    if (!isQueueScope(scope) || !Array.isArray(value.records)) return [];
    const records = value.records.filter(isRecord).slice(-QUEUE_LIMIT);
    return records.length ? [{ scope, records }] : [];
  });
}

export async function loadQueueStore(): Promise<{ saved: SavedQueue[]; legacyPendingCount: number }> {
  const [raw, legacy] = await Promise.all([readJson(QUEUES_FILE), readJson(LEGACY_QUEUE_FILE)]);
  return {
    saved: parseQueueStore(raw),
    legacyPendingCount: Array.isArray(legacy) ? legacy.filter(isRecord).length : 0,
  };
}

export async function saveQueueStore(saved: readonly SavedQueue[]): Promise<void> {
  writeJson(QUEUES_FILE, { version: 3, queues: saved });
}
