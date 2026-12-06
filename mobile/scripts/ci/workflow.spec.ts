/// <reference types="node" />
// Rules the Mobile app workflow keeps: started by hand only, signing off unless asked, secrets
// only in the steps that sign or upload, and no expressions inside shell text.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const workflow = readFileSync(join(__dirname, '../../../.github/workflows/mobile.yml'), 'utf8');
const lines = workflow.split('\n');

const indentation = (line: string) => line.length - line.trimStart().length;

/** The lines nested under the line that matches, up to the next line at its indentation. */
function block(from: string[], pattern: RegExp): string[] {
  const start = from.findIndex((line) => pattern.test(line));
  expect(start).toBeGreaterThanOrEqual(0);
  const depth = indentation(from[start] ?? '');
  const rest = from.slice(start + 1);
  const end = rest.findIndex((line) => line.trim() !== '' && indentation(line) <= depth);
  return end === -1 ? rest : rest.slice(0, end);
}

function shellText(): string[] {
  const text: string[] = [];
  lines.forEach((line, index) => {
    const run = /^(\s*)(?:- )?run:\s*(.*)$/.exec(line);
    if (!run) return;
    if (run[2] !== '|') {
      text.push(run[2] ?? '');
      return;
    }
    text.push(block(lines.slice(index), /run:/).join('\n'));
  });
  return text;
}

describe('.github/workflows/mobile.yml', () => {
  test('runs only when started by hand', () => {
    const triggers = block(lines, /^on:$/).filter((line) => indentation(line) === 2 && line.trim() !== '');
    expect(triggers).toEqual(['  workflow_dispatch:']);
  });

  test('signing and uploading are off unless ticked', () => {
    const inputs = block(lines, /^ {4}inputs:$/);
    for (const input of ['sign', 'testflight']) {
      expect(block(inputs, new RegExp(`^ {6}${input}:$`)).join('\n')).toContain('default: false');
    }
  });

  test('a secret reaches a step only when the plan says that step signs or uploads', () => {
    const uses = lines.filter((line) => line.includes('secrets.') && !line.trimStart().startsWith('#'));
    expect(uses.length).toBeGreaterThan(10);
    for (const line of uses) {
      const presence = /^\s+HAS_(\w+): \$\{\{ secrets\.(\w+) != '' \}\}$/.exec(line);
      if (presence) {
        expect(presence[1]).toBe(presence[2]);
        continue;
      }
      const gated = /^\s+(\w+): \$\{\{ needs\.plan\.outputs\.(\w+) == 'true' && secrets\.(\w+) \|\| '' \}\}$/.exec(line);
      expect([line, gated !== null]).toEqual([line, true]);
      const [, variable = '', gate = '', secret = ''] = gated ?? [];
      expect(variable).toBe(secret);
      const allowed = secret.startsWith('ANDROID_') ? ['android_sign'] : secret.startsWith('APPSTORE_') ? ['testflight'] : ['ios_sign', 'testflight'];
      expect(allowed).toContain(gate);
      expect(workflow).toContain(`HAS_${secret}: \${{ secrets.${secret} != '' }}`);
    }
  });

  test('expressions never reach shell text', () => {
    const text = shellText();
    expect(text.length).toBeGreaterThan(10);
    expect(text.filter((script) => script.includes('${{'))).toEqual([]);
  });

  test('the plan job asks only whether secrets exist', () => {
    const plan = block(lines, /^ {2}plan:$/).join('\n');
    expect(plan.match(/secrets\./g)).not.toBeNull();
    expect(plan).not.toMatch(/&& secrets\./);
  });
});
