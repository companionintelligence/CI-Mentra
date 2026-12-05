/// <reference types="node" />
// Shared by the specs of the build scripts: run a script in a throwaway directory with stubbed
// tools. Scripts run with /bin/bash, which on macOS is bash 3.2.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const created: string[] = [];

export function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'companion-ci-'));
  created.push(directory);
  return directory;
}

export function removeScratch(): void {
  for (const directory of created.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function file(path: string, contents: string | Buffer): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
  return path;
}

/** An executable shell script standing in for a tool. */
export function stub(directory: string, name: string, body: string): void {
  const path = file(join(directory, name), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
  chmodSync(path, 0o755);
}

export interface Result {
  status: number | null;
  output: string;
}

export function execute(command: string, args: string[], env: Record<string, string> = {}, input?: string): Result {
  const result = spawnSync(command, args, {
    // Only PATH is inherited, so nothing from the surrounding environment reaches a script.
    env: { PATH: process.env.PATH ?? '', ...env } as unknown as NodeJS.ProcessEnv,
    encoding: 'utf8',
    input,
  });
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

export function bash(script: string, args: string[], env: Record<string, string>): Result {
  return execute('/bin/bash', [join(__dirname, script), ...args], env);
}
