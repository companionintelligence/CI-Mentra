/// <reference types="node" />
// The Android build checks and signing, run against small made-up artifacts. The Android SDK tools
// and bundletool are stubbed; signing with an upload key uses the real keytool and jarsigner where
// a JDK is installed.
import { copyFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { bash, execute, file, removeScratch, scratch, stub } from './spec-helpers';

const hasJdk = execute('keytool', ['-help']).status === 0 && execute('jarsigner', ['-help']).status === 0;
const withJdk = hasJdk ? describe : describe.skip;

const ELF_MAGIC = 0x7f454c46;
const PT_LOAD = 1;
const PT_NOTE = 4;

/** A 64-bit little-endian ELF header with a note segment and one loadable segment. */
function library(align: bigint, bits = 2): Buffer {
  const elf = Buffer.alloc(64 + 2 * 56);
  elf.writeUInt32BE(ELF_MAGIC, 0);
  elf[4] = bits;
  elf[5] = 1;
  elf.writeBigUInt64LE(64n, 32);
  elf.writeUInt16LE(56, 54);
  elf.writeUInt16LE(2, 56);
  elf.writeUInt32LE(PT_NOTE, 64);
  elf.writeBigUInt64LE(4n, 64 + 48);
  elf.writeUInt32LE(PT_LOAD, 120);
  elf.writeBigUInt64LE(align, 120 + 48);
  return elf;
}

function archive(name: string, entries: Record<string, Buffer | string>): string {
  const directory = scratch();
  const contents = join(directory, 'contents');
  for (const [path, data] of Object.entries(entries)) {
    file(join(contents, path), data);
  }
  const target = join(directory, name);
  const zipped = execute('/bin/sh', ['-c', 'cd "$1" && zip -q -r "$2" .', 'zip', contents, target]);
  expect(zipped.status).toBe(0);
  return target;
}

const alignment = (...archives: string[]) => execute(process.execPath, [join(__dirname, 'elf-alignment.mjs'), ...archives]);

afterAll(removeScratch);

describe('elf-alignment.mjs', () => {
  test('passes 16 KB and larger alignment, and ignores 32-bit ABIs', () => {
    const apk = archive('app.apk', {
      'lib/arm64-v8a/libone.so': library(0x4000n),
      'lib/x86_64/libtwo.so': library(0x10000n),
      'lib/armeabi-v7a/libold.so': library(0x1000n),
    });
    const bundle = archive('app.aab', { 'base/lib/arm64-v8a/libone.so': library(0x4000n) });
    const result = alignment(apk, bundle);
    expect(result.output).toContain('all 2 64-bit native libraries');
    expect(result.status).toBe(0);
  });

  test.each([
    ['a 4 KB library', { 'lib/arm64-v8a/libsmall.so': library(0x1000n) }, 'libsmall.so aligns a loadable segment to 0x1000'],
    ['a 32-bit file in a 64-bit folder', { 'lib/x86_64/libwrong.so': library(0x4000n, 1) }, 'not a 64-bit little-endian ELF file'],
    ['no 64-bit libraries', { 'classes.dex': 'dex' }, 'no 64-bit native libraries found'],
  ] as Array<[string, Record<string, Buffer | string>, string]>)('fails on %s', (_label, entries, message) => {
    const result = alignment(archive('app.apk', entries));
    expect(result.status).toBe(1);
    expect(result.output).toContain(message);
  });
});

describe('android-check.sh', () => {
  const APP = 'com.companionintelligence.mentra';

  interface Options {
    target?: number;
    permissions?: string[];
    alignment?: string;
    library?: bigint;
    zipalign?: number;
    signed?: boolean;
  }

  function check(options: Options = {}) {
    const { target = 36, permissions = ['android.permission.BLUETOOTH_SCAN'], alignment: page = 'PAGE_ALIGNMENT_16K' } = options;
    const align = options.library ?? 0x4000n;
    const directory = scratch();
    const tools = join(directory, 'build-tools');
    const bin = join(directory, 'bin');
    stub(tools, 'apksigner', `exit ${options.signed ? 0 : 1}`);
    stub(tools, 'zipalign', `echo "      49 lib/arm64-v8a/libone.so (BAD - 49)"; exit ${options.zipalign ?? 0}`);
    stub(
      tools,
      'aapt2',
      `printf "package: name='${APP}' versionCode='3' versionName='0.1.0' platformBuildVersionName='16'\\n"
printf "sdkVersion:'28'\\ntargetSdkVersion:'${target}'\\n"
${permissions.map((permission) => `printf "uses-permission: name='${permission}'\\n"`).join('\n')}`,
    );
    stub(
      bin,
      'java',
      `case "$*" in
  *"dump config"*) echo '{"optimizations":{"uncompressNativeLibraries":{"alignment":"${page}"}}}' ;;
  *@package*) echo '${APP}' ;;
  *versionCode*) echo 3 ;;
  *versionName*) echo 0.1.0 ;;
  *targetSdkVersion*) echo ${target} ;;
esac`,
    );
    const apk = archive('app.apk', { 'lib/arm64-v8a/libone.so': library(align) });
    const signature: Record<string, string> = options.signed ? { 'META-INF/UPLOAD.SF': 'signature' } : {};
    const bundle = archive('app.aab', { 'base/lib/arm64-v8a/libone.so': library(align), ...signature });
    const summary = file(join(directory, 'summary'), '');
    const result = bash('android-check.sh', [apk, bundle], {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      BUILD_TOOLS: tools,
      BUNDLETOOL_JAR: join(directory, 'bundletool.jar'),
      RUNNER_TEMP: directory,
      EXPECTED_ID: APP,
      EXPECTED_VERSION: '0.1.0',
      EXPECTED_VERSION_CODE: '3',
      BLOCKED_PERMISSIONS: 'android.permission.SYSTEM_ALERT_WINDOW android.permission.READ_EXTERNAL_STORAGE',
      GITHUB_STEP_SUMMARY: summary,
    });
    return { ...result, summary: readFileSync(summary, 'utf8') };
  }

  test('passes a build that meets Google Play rules and lists its permissions', () => {
    const { status, output, summary } = check();
    expect(output).toContain('Android release checks passed.');
    expect(status).toBe(0);
    expect(summary).toContain(`${APP} 0.1.0 (versionCode 3), target API 36`);
    expect(summary).toContain('  - android.permission.BLUETOOTH_SCAN');
  });

  test.each([
    ['an old target API', { target: 35 }, "targets API '35'"],
    ['a permission app.config.ts removes', { permissions: ['android.permission.SYSTEM_ALERT_WINDOW'] }, 'asks for android.permission.SYSTEM_ALERT_WINDOW'],
    ['a bundle without 16 KB page alignment', { alignment: 'PAGE_ALIGNMENT_4K' }, 'does not set PAGE_ALIGNMENT_16K'],
    ['a library aligned to 4 KB', { library: 0x1000n }, 'not built for 16 KB pages'],
    ['an APK that zipalign rejects', { zipalign: 1 }, 'not aligned for 16 KB pages'],
    ['artifacts that are already signed', { signed: true }, 'the app bundle came out of the build already signed'],
  ] as Array<[string, Options, string]>)('fails on %s', (_label, options, message) => {
    const { status, output } = check(options);
    expect(status).toBe(1);
    expect(output).toContain(message);
  });
});

describe('android-sign.sh throwaway', () => {
  (hasJdk ? test : test.skip)('signs with a key made for the run, and refuses an APK that is already signed', () => {
    const directory = scratch();
    const tools = join(directory, 'build-tools');
    // apksigner: "verify" succeeds only for files its "sign" wrote.
    stub(
      tools,
      'apksigner',
      `if [ "$1" = verify ]; then grep -q signed "\${@: -1}"; exit; fi
out=''
while [ "$#" -gt 0 ]; do if [ "$1" = --out ]; then out="$2"; fi; shift; done
echo signed >"$out"`,
    );
    stub(tools, 'zipalign', 'exit 0');
    const unsigned = file(join(directory, 'unsigned.apk'), 'apk');
    const env = { BUILD_TOOLS: tools, RUNNER_TEMP: directory };

    const first = bash('android-sign.sh', ['throwaway', unsigned, join(directory, 'out', 'signed.apk')], env);
    expect(first.output).toContain('throwaway key');
    expect(first.status).toBe(0);

    const again = bash('android-sign.sh', ['throwaway', join(directory, 'out', 'signed.apk'), join(directory, 'twice.apk')], env);
    expect(again.status).toBe(1);
    expect(again.output).toContain('already signed');
  }, 60000);
});

withJdk('android-sign.sh upload-key', () => {
  const PASSWORD = 'example-store-password';
  let keystore: string;

  beforeAll(() => {
    keystore = join(scratch(), 'upload.p12');
    const made = execute('keytool', [
      '-genkeypair', '-keystore', keystore, '-storetype', 'PKCS12', '-storepass', PASSWORD, '-keypass', PASSWORD,
      '-alias', 'upload', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '30',
      '-dname', 'CN=Example Upload Holder, O=Example Organisation, C=US',
    ]);
    expect(made.status).toBe(0);
  }, 60000);

  function sign(input: string, overrides: Record<string, string> = {}) {
    const directory = scratch();
    const output = join(directory, 'signed.aab');
    const result = bash('android-sign.sh', ['upload-key', input, output], {
      RUNNER_TEMP: directory,
      ANDROID_KEYSTORE_BASE64: readFileSync(keystore).toString('base64'),
      ANDROID_KEYSTORE_PASSWORD: PASSWORD,
      ANDROID_KEY_ALIAS: 'upload',
      ANDROID_KEY_PASSWORD: PASSWORD,
      ...overrides,
    });
    return { ...result, signed: output };
  }

  test('signs an unsigned bundle with the upload key and masks the certificate names', () => {
    const bundle = archive('app.aab', { 'base/manifest/AndroidManifest.xml': 'manifest' });
    const { status, output, signed } = sign(bundle);
    expect(output).toContain('Signed');
    expect(status).toBe(0);
    expect(output).toContain('::add-mask::CN=Example Upload Holder, O=Example Organisation, C=US\n');
    expect(output).toContain('::add-mask::Example Upload Holder\n');
    expect(output).toContain('::add-mask::Example Organisation\n');
    const unmasked = output.split('\n').filter((line) => line.includes('Example') && !line.startsWith('::add-mask::'));
    expect(unmasked).toEqual([]);
    expect(execute('jarsigner', ['-verify', signed]).output).toContain('jar verified');

    const copy = join(scratch(), 'again.aab');
    copyFileSync(signed, copy);
    const again = sign(copy);
    expect(again.status).toBe(1);
    expect(again.output).toContain('already signed');
  }, 60000);

  test('says what to check when the keystore does not open', () => {
    const bundle = archive('app.aab', { 'base/manifest/AndroidManifest.xml': 'manifest' });
    const { status, output } = sign(bundle, { ANDROID_KEYSTORE_PASSWORD: 'another-password' });
    expect(status).toBe(1);
    expect(output).toContain('check ANDROID_KEYSTORE_BASE64, ANDROID_KEYSTORE_PASSWORD and ANDROID_KEY_ALIAS');
  }, 60000);
});
