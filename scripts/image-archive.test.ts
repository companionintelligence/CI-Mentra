// scripts/image-archive.sh against a made-up OCI archive, with skopeo stubbed; nothing is pushed.
// Also checks how .github/workflows/publish-image.yml gates publishing.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(__dirname, 'image-archive.sh');
const hasTools = ['jq', 'shasum', 'tar'].every((tool) => spawnSync(tool, ['--version']).status === 0);
const withTools = hasTools ? describe : describe.skip;

const created: string[] = [];
afterAll(() => created.forEach((directory) => rmSync(directory, { recursive: true, force: true })));

function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'mentra-image-'));
  created.push(directory);
  return directory;
}

const sha256 = (data: string) => `sha256:${createHash('sha256').update(data).digest('hex')}`;

function archive(platforms: string[]) {
  const directory = scratch();
  const nested = JSON.stringify({
    schemaVersion: 2,
    manifests: platforms.map((platform) => {
      const [os, architecture] = platform.split('/');
      return { digest: sha256(platform), platform: { os, architecture } };
    }),
  });
  const digest = sha256(nested);
  mkdirSync(join(directory, 'blobs', 'sha256'), { recursive: true });
  writeFileSync(join(directory, 'blobs', 'sha256', digest.slice(7)), nested);
  writeFileSync(join(directory, 'index.json'), JSON.stringify({ schemaVersion: 2, manifests: [{ digest }] }));
  const path = join(scratch(), 'image.tar');
  expect(spawnSync('tar', ['-C', directory, '-cf', path, 'index.json', 'blobs']).status).toBe(0);
  return { path, digest, nested };
}

function run(mode: string, path: string, env: Record<string, string>) {
  const result = spawnSync('/bin/bash', [SCRIPT, mode, path], {
    env: { PATH: process.env.PATH ?? '', ...env } as NodeJS.ProcessEnv,
    encoding: 'utf8',
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function skopeo(served: string) {
  const directory = scratch();
  writeFileSync(join(directory, 'served'), served);
  const stub = `#!/usr/bin/env bash
echo "$*" >>"${directory}/calls"
if [ "$1" = login ]; then cat >"${directory}/token"; env >"${directory}/login-env"; fi
if [ "$1" = inspect ]; then cat "${directory}/served"; fi
if [ "$1" = copy ]; then
  copies=$(($(cat "${directory}/copies" 2>/dev/null || echo 0) + 1))
  echo "$copies" >"${directory}/copies"
  [ "$copies" != "\${FAIL_COPY:-0}" ] || { echo "skopeo: could not push" >&2; exit 1; }
  env >"${directory}/copy-env"
fi
`;
  writeFileSync(join(directory, 'skopeo'), stub);
  chmodSync(join(directory, 'skopeo'), 0o755);
  return {
    directory,
    env: { PATH: `${directory}:${process.env.PATH ?? ''}`, RUNNER_TEMP: directory, GHCR_USER: 'someone', GHCR_TOKEN: 'example-token' },
    read: (name: string) => readFileSync(join(directory, name), 'utf8'),
  };
}

// A stand-in for a real tool: it notes the environment it was started with, then runs the real one.
function watch(directory: string, tool: string) {
  const real = spawnSync('/bin/bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(directory, tool), `#!/bin/bash\nenv >>"${directory}/${tool}-env"\nexec "${real}" "$@"\n`);
  chmodSync(join(directory, tool), 0o755);
}

const TAGS = 'ghcr.io/companionintelligence/ci-mentra:v1.2.3\nghcr.io/companionintelligence/ci-mentra:sha-abc1234';

withTools('image-archive.sh', () => {
  test('accepts the archive of the built image with both platforms', () => {
    const { path, digest } = archive(['linux/amd64', 'linux/arm64', 'unknown/unknown']);
    const result = run('check', path, { DIGEST: digest, PLATFORMS: 'linux/amd64 linux/arm64' });
    expect(result.output).toContain(`The archive holds ${digest}`);
    expect(result.status).toBe(0);
  });

  test('refuses a missing platform or another image', () => {
    const single = archive(['linux/amd64']);
    const missing = run('check', single.path, { DIGEST: single.digest, PLATFORMS: 'linux/amd64 linux/arm64' });
    expect(missing.status).toBe(1);
    expect(missing.output).toContain('no linux/arm64 build');

    const other = run('check', single.path, { DIGEST: sha256('something else'), PLATFORMS: 'linux/amd64' });
    expect(other.status).toBe(1);
    expect(other.output).toContain('not the built');
  });

  test('pushes every tag unchanged and keeps the token off the command line', () => {
    const image = archive(['linux/amd64', 'linux/arm64']);
    const registry = skopeo(image.nested);
    const result = run('publish', image.path, { ...registry.env, DIGEST: image.digest, TAGS });
    expect(result.status).toBe(0);
    const calls = registry.read('calls').trim().split('\n');
    expect(calls.filter((call) => call.startsWith('copy --all --preserve-digests'))).toHaveLength(2);
    expect(calls.join('\n')).toContain('docker://ghcr.io/companionintelligence/ci-mentra:sha-abc1234');
    expect(calls.join('\n')).not.toContain('example-token');
    expect(registry.read('token')).toBe('example-token');
    expect(registry.read('login-env')).not.toContain('GHCR_TOKEN');
    expect(registry.read('copy-env')).not.toContain('example-token');
  });

  test('fails when the registry serves something else', () => {
    const image = archive(['linux/amd64', 'linux/arm64']);
    const registry = skopeo('{"another":"manifest"}');
    const result = run('publish', image.path, { ...registry.env, DIGEST: image.digest, TAGS });
    expect(result.status).toBe(1);
    expect(result.output).toContain('instead of');
  });

  test('keeps the registry token out of the environment of every tool but the login', () => {
    const image = archive(['linux/amd64', 'linux/arm64']);
    const registry = skopeo(image.nested);
    const tools = ['tar', 'jq', 'shasum', 'cut'];
    tools.forEach((tool) => watch(registry.directory, tool));
    const result = run('publish', image.path, { ...registry.env, DIGEST: image.digest, TAGS });
    expect(result.status).toBe(0);
    for (const tool of tools) {
      // Reading the file fails if the tool never ran, so this cannot pass without looking.
      const seen = registry.read(`${tool}-env`);
      expect(seen).not.toContain('GHCR_TOKEN');
      expect(seen).not.toContain('example-token');
    }
    expect(registry.read('token')).toBe('example-token');
  });

  test('refuses to publish without a token, before it starts any registry tool', () => {
    const image = archive(['linux/amd64']);
    const registry = skopeo(image.nested);
    const env: Record<string, string> = { ...registry.env };
    delete env.GHCR_TOKEN;
    const result = run('publish', image.path, { ...env, DIGEST: image.digest, TAGS });
    expect(result.status).toBe(1);
    expect(result.output).toContain('GHCR_TOKEN is not set');
    expect(existsSync(join(registry.directory, 'calls'))).toBe(false);
  });

  test('lists each tag in the job summary as soon as it is pushed, even when a later push fails', () => {
    const image = archive(['linux/amd64', 'linux/arm64']);
    const registry = skopeo(image.nested);
    const summary = join(registry.directory, 'summary.md');
    const result = run('publish', image.path, { ...registry.env, DIGEST: image.digest, TAGS, FAIL_COPY: '2', GITHUB_STEP_SUMMARY: summary });
    expect(result.status).toBe(1);
    const listed = registry.read('summary.md');
    expect(listed).toContain('### Tags pushed to GHCR');
    expect(listed).toContain('`ghcr.io/companionintelligence/ci-mentra:v1.2.3`');
    expect(listed).not.toContain('sha-abc1234');
  });

  test('lists a tag that the registry then serves differently', () => {
    const image = archive(['linux/amd64', 'linux/arm64']);
    const registry = skopeo('{"another":"manifest"}');
    const summary = join(registry.directory, 'summary.md');
    const result = run('publish', image.path, { ...registry.env, DIGEST: image.digest, TAGS, GITHUB_STEP_SUMMARY: summary });
    expect(result.status).toBe(1);
    expect(registry.read('summary.md')).toContain('`ghcr.io/companionintelligence/ci-mentra:v1.2.3`');
  });
});

describe('.github/workflows/publish-image.yml', () => {
  const workflow = readFileSync(join(__dirname, '../.github/workflows/publish-image.yml'), 'utf8');

  test('publishes only when `publish` is ticked, from the one job that may write packages', () => {
    const live = workflow.slice(workflow.indexOf('\non:\n'));
    expect(live).toMatch(/publish:\n {8}description: .*\n {8}type: boolean\n {8}default: false/);
    expect(workflow.match(/packages: write/g)).toHaveLength(1);
    const publish = live.slice(live.indexOf('\n  publish:\n    name:'));
    expect(publish).toMatch(/\n {4}if: inputs\.publish\n/);
    expect(publish).toContain('packages: write');
    const build = live.slice(live.indexOf('\n  build:\n'), live.indexOf('\n  publish:\n    name:'));
    expect(build).not.toContain('secrets.');
    expect(build).not.toContain('push: true');
  });

  // The shell of one `if: always()` summary step, run with the outcomes a test supplies.
  function summary(step: string, env: Record<string, string>): string {
    const found = workflow.match(new RegExp(`- name: ${step}\\n {8}if: always\\(\\)\\n {8}run: \\|\\n((?: {10}.*\\n)+)`));
    if (!found) throw new Error(`no summary step called ${step}`);
    const file = join(scratch(), 'summary.md');
    writeFileSync(file, '');
    const result = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', found[1].replace(/^ {10}/gm, '')], {
      env: { PATH: process.env.PATH ?? '', GITHUB_STEP_SUMMARY: file, ...env } as NodeJS.ProcessEnv,
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    return readFileSync(file, 'utf8');
  }

  test('points to the publish job only when every build step succeeded', () => {
    const steps = { TEST: 'success', BUILD: 'success', CHECK: 'success', UPLOAD: 'success', ARTIFACT: 'image-oci', DIGEST: 'sha256:abc' };
    expect(summary('Summarise', { ...steps, PUBLISH: 'true' })).toContain('Published: see the Publish to GHCR job');
    for (const failed of Object.keys(steps).slice(0, 4)) {
      const text = summary('Summarise', { ...steps, [failed]: 'failure', PUBLISH: 'true' });
      expect(text).toContain('Published: no, the build job did not succeed');
      expect(text).not.toContain('Publish to GHCR job');
    }
    const skipped = summary('Summarise', { ...steps, TEST: 'failure', BUILD: 'skipped', CHECK: 'skipped', UPLOAD: 'skipped', PUBLISH: 'true' });
    expect(skipped).toContain('Tests and TypeScript build: failure');
    expect(summary('Summarise', { ...steps, PUBLISH: 'false' })).toContain('Published: no, `publish` was not ticked');
  });

  test('does not call a push that stopped part-way a push of nothing', () => {
    const pin = { IMAGE: 'ghcr.io/example/image', VERSION: 'v1.2.3', DIGEST: 'sha256:abc' };
    expect(summary('Digest to pin', { ...pin, PUSH: 'success' })).toContain('ghcr.io/example/image:v1.2.3@sha256:abc');
    const stopped = summary('Digest to pin', { ...pin, PUSH: 'failure' });
    expect(stopped).toContain('The push did not finish');
    expect(stopped).toContain('are already on GHCR');
    expect(stopped).not.toContain('Not published');
    expect(stopped).not.toContain('@sha256');
  });
});
