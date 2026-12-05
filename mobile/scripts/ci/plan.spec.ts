/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ConfigContext } from 'expo/config';

import appConfig from '../../app.config';
import { bash, execute, file, removeScratch, scratch } from './spec-helpers';

const IOS = ['IOS_DIST_CERT_P12_BASE64', 'IOS_DIST_CERT_PASSWORD', 'IOS_PROVISIONING_PROFILE_BASE64', 'APPLE_TEAM_ID'];
const APP_STORE = ['APPSTORE_KEY_ID', 'APPSTORE_ISSUER_ID', 'APPSTORE_PRIVATE_KEY'];
const ANDROID = ['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD'];

function present(names: string[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [`HAS_${name}`, 'true']));
}

function plan(env: Record<string, string>) {
  const directory = scratch();
  const outputFile = file(join(directory, 'output'), '');
  const summaryFile = file(join(directory, 'summary'), '');
  const result = bash('plan.sh', [], { GITHUB_OUTPUT: outputFile, GITHUB_STEP_SUMMARY: summaryFile, ...env });
  const outputs = Object.fromEntries(
    readFileSync(outputFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  return { ...result, outputs, summary: readFileSync(summaryFile, 'utf8') };
}

afterAll(removeScratch);

describe('plan.sh', () => {
  test('a run with the defaults builds both platforms and signs nothing', () => {
    const { status, outputs } = plan({ PLATFORM: 'both', SIGN: 'false', TESTFLIGHT: 'false', ...present([...IOS, ...APP_STORE, ...ANDROID]) });
    expect(status).toBe(0);
    expect(outputs).toMatchObject({
      ios: 'true',
      android: 'true',
      ios_sign: 'false',
      testflight: 'false',
      android_sign: 'false',
      ios_sign_note: 'sign is off',
      testflight_note: 'testflight is off',
      android_sign_note: 'sign is off',
    });
  });

  test('signing asked for without the secrets stays unsigned and names what is missing', () => {
    const { status, output, outputs, summary } = plan({ SIGN: 'true', ...present(IOS.slice(0, 3)) });
    expect(status).toBe(0);
    expect(outputs.ios_sign).toBe('false');
    expect(outputs.ios_sign_note).toBe('missing secrets: APPLE_TEAM_ID');
    expect(outputs.android_sign).toBe('false');
    expect(outputs.android_sign_note).toBe(`missing secrets: ${ANDROID.join(', ')}`);
    expect(output).toContain('::warning title=The iOS build stays unsigned::');
    expect(summary).toContain('signed App Store IPA: no (missing secrets: APPLE_TEAM_ID)');
  });

  test('each platform is signed only with its complete set, and TestFlight needs the API key too', () => {
    const signed = plan({ SIGN: 'true', TESTFLIGHT: 'true', BUILD_NUMBER: '3', ...present([...IOS, ...ANDROID]) });
    expect(signed.outputs).toMatchObject({ ios_sign: 'true', android_sign: 'true', testflight: 'false' });
    expect(signed.outputs.testflight_note).toBe(`missing secrets: ${APP_STORE.join(', ')}`);

    const uploading = plan({ PLATFORM: 'ios', SIGN: 'true', TESTFLIGHT: 'true', BUILD_NUMBER: '3', ...present([...IOS, ...APP_STORE]) });
    expect(uploading.outputs).toMatchObject({ android: 'false', ios_sign: 'true', testflight: 'true', build_number: '3' });
  });

  test.each([
    [{ PLATFORM: 'desktop' }, 'platform must be'],
    [{ SIGN: 'yes' }, 'must be true or false'],
    [{ TESTFLIGHT: 'true', BUILD_NUMBER: '3' }, 'testflight needs sign'],
    [{ TESTFLIGHT: 'true', SIGN: 'true' }, 'testflight needs build_number'],
    [{ TESTFLIGHT: 'true', SIGN: 'true', BUILD_NUMBER: '3', PLATFORM: 'android' }, 'testflight needs the iOS build'],
    [{ BUILD_NUMBER: '2100000001' }, 'build_number must be'],
    [{ BUILD_NUMBER: '3\nios_sign=true' }, 'build_number must be'],
    [{ VERSION: '1.2.3\nios_sign=true' }, 'version must be'],
  ] as Array<[Record<string, string>, string]>)('refuses %j', (env, message) => {
    const { status, output, outputs } = plan(env);
    expect(status).toBe(1);
    expect(output).toContain(message);
    expect(outputs).toEqual({});
  });

  test('accepts the same versions and build numbers as app.config.ts', () => {
    const saved = { version: process.env.COMPANION_APP_VERSION, build: process.env.COMPANION_BUILD_NUMBER };
    const accepted = (name: 'COMPANION_APP_VERSION' | 'COMPANION_BUILD_NUMBER', value: string) => {
      process.env[name] = value;
      try {
        appConfig({ config: {} } as ConfigContext);
        return true;
      } catch {
        return false;
      } finally {
        delete process.env[name];
      }
    };
    try {
      for (const value of ['0.1.0', '2026.12.1', '9999.9999.9999', '10000.0.0', '1.02.3', '1.2', '1.2.3.4']) {
        expect([value, plan({ VERSION: value }).status === 0]).toEqual([value, accepted('COMPANION_APP_VERSION', value)]);
      }
      for (const value of ['1', '481874', '2100000000', '2100000001', '99999999999', '0', '01', '1.5']) {
        expect([value, plan({ BUILD_NUMBER: value }).status === 0]).toEqual([value, accepted('COMPANION_BUILD_NUMBER', value)]);
      }
    } finally {
      if (saved.version !== undefined) process.env.COMPANION_APP_VERSION = saved.version;
      if (saved.build !== undefined) process.env.COMPANION_BUILD_NUMBER = saved.build;
    }
  });
});

describe('summary.sh', () => {
  test('reports each step by what happened to it', () => {
    const summaryFile = file(join(scratch(), 'summary'), '');
    const result = bash(
      'summary.sh',
      ['iOS', 'Build', 'success', '', 'Signed IPA', 'skipped', 'sign is off', 'TestFlight upload', 'skipped', '', 'Archive', 'failure', ''],
      { GITHUB_STEP_SUMMARY: summaryFile },
    );
    expect(result.status).toBe(0);
    expect(readFileSync(summaryFile, 'utf8')).toBe(
      [
        '### iOS',
        '',
        '- Build: done',
        '- Signed IPA: not done (sign is off)',
        '- TestFlight upload: not done (an earlier step did not succeed)',
        '- Archive: **failed** (see the step log)',
        '',
      ].join('\n'),
    );
  });
});

describe('app-info.mjs', () => {
  const script = join(__dirname, 'app-info.mjs');

  test('prints the values the build checks compare against', () => {
    const config = { version: '1.2.3', ios: { buildNumber: '7' }, android: { versionCode: 7, blockedPermissions: ['a.B', 'a.C'] } };
    const result = execute(process.execPath, [script], {}, JSON.stringify(config));
    expect(result.status).toBe(0);
    expect(result.output).toBe('version=1.2.3\nios_build=7\nandroid_version_code=7\nblocked_permissions=a.B a.C\n');
  });

  test('fails when the config lacks a value', () => {
    const result = execute(process.execPath, [script], {}, JSON.stringify({ version: '1.2.3' }));
    expect(result.status).toBe(1);
    expect(result.output).toContain('ios_build');
  });
});
