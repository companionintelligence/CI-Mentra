/// <reference types="node" />
// ios-check.sh and ios-export.sh use macOS tools (plutil), so these tests run on macOS only. The
// keychain, Xcode and codesign are stubbed; nothing here signs or uploads anything.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { bash, execute, file, removeScratch, scratch, stub } from './spec-helpers';

const macOS = process.platform === 'darwin' ? describe : describe.skip;

const BUNDLE_ID = 'com.companionintelligence.mentra';

function plistValue(value: unknown): string {
  if (typeof value === 'boolean') return value ? '<true/>' : '<false/>';
  if (value instanceof Date) return `<date>${value.toISOString().replace(/\.\d+Z$/, 'Z')}</date>`;
  if (Array.isArray(value)) return `<array>${value.map(plistValue).join('')}</array>`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).map(([key, item]) => `<key>${key}</key>${plistValue(item)}`);
    return `<dict>${entries.join('')}</dict>`;
  }
  return `<string>${String(value)}</string>`;
}

function plist(value: Record<string, unknown>): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">${plistValue(value)}</plist>\n`;
}

function privacy(...categories: string[]): string {
  return plist({
    NSPrivacyTracking: false,
    NSPrivacyAccessedAPITypes: categories.map((category) => ({ NSPrivacyAccessedAPIType: category })),
  });
}

afterAll(removeScratch);

macOS('ios-check.sh', () => {
  const info = {
    CFBundleIdentifier: BUNDLE_ID,
    CFBundleShortVersionString: '0.1.0',
    CFBundleVersion: '3',
    ITSAppUsesNonExemptEncryption: false,
    MentraBluetoothSdkAnalyticsDisabled: true,
    MinimumOSVersion: '15.1',
    DTSDKName: 'iphoneos26.6',
    UILaunchStoryboardName: 'SplashScreen',
    UIApplicationSceneManifest: { UIApplicationSupportsMultipleScenes: false },
  };

  function check(overrides: Record<string, unknown> = {}, kind = 'device', manifest = true) {
    const directory = scratch();
    const app = join(directory, 'Companion.app');
    const values = Object.fromEntries(Object.entries({ ...info, ...overrides }).filter(([, value]) => value !== undefined));
    file(join(app, 'Info.plist'), plist(values));
    file(join(app, 'main.jsbundle'), 'bundle');
    if (manifest) {
      file(join(app, 'PrivacyInfo.xcprivacy'), privacy('NSPrivacyAccessedAPICategoryUserDefaults'));
    }
    file(
      join(app, 'Library.bundle', 'PrivacyInfo.xcprivacy'),
      privacy('NSPrivacyAccessedAPICategoryUserDefaults', 'NSPrivacyAccessedAPICategoryDiskSpace'),
    );
    const summary = file(join(directory, 'summary'), '');
    const result = bash('ios-check.sh', [app, kind], {
      EXPECTED_BUNDLE_ID: BUNDLE_ID,
      EXPECTED_VERSION: '0.1.0',
      EXPECTED_BUILD: '3',
      GITHUB_STEP_SUMMARY: summary,
    });
    return { ...result, summary: readFileSync(summary, 'utf8') };
  }

  test('passes a build that meets the rules, and points out what changes in April 2027', () => {
    const { status, output, summary } = check();
    expect(status).toBe(0);
    expect(output).toContain('From April 2027 App Store uploads need the iOS 27 SDK');
    expect(output).toContain('NSPrivacyAccessedAPICategoryDiskSpace is listed by Library.bundle/PrivacyInfo.xcprivacy');
    expect(output).not.toContain('NSPrivacyAccessedAPICategoryUserDefaults is listed by');
    expect(summary).toContain(`${BUNDLE_ID} 0.1.0 (3), minimum iOS 15.1, SDK iphoneos26.6`);
  });

  test('has nothing to say about the SDK of an iOS 27 Simulator build', () => {
    const { status, output } = check({ DTSDKName: 'iphonesimulator27.1' }, 'simulator');
    expect(status).toBe(0);
    expect(output).not.toContain('April 2027');
  });

  test.each([
    ['an old build number', { CFBundleVersion: '2' }, "CFBundleVersion is '2', expected '3'"],
    ['another bundle id', { CFBundleIdentifier: 'com.example.other' }, 'CFBundleIdentifier'],
    ['no export compliance answer', { ITSAppUsesNonExemptEncryption: undefined }, "ITSAppUsesNonExemptEncryption is 'missing'"],
    ['SDK analytics switched on', { MentraBluetoothSdkAnalyticsDisabled: false }, 'MentraBluetoothSdkAnalyticsDisabled'],
    ['an old deployment target', { MinimumOSVersion: '13.4' }, 'must be iOS 15 or newer'],
    ['an old SDK', { DTSDKName: 'iphoneos18.5' }, 'need the iOS 26 SDK or newer'],
    ['a Simulator build', { DTSDKName: 'iphonesimulator26.6' }, 'expected iphoneos'],
    ['no launch screen', { UILaunchStoryboardName: undefined }, 'no launch screen key'],
    ['no scene manifest', { UIApplicationSceneManifest: undefined }, 'no UIApplicationSceneManifest'],
  ] as Array<[string, Record<string, unknown>, string]>)('fails a device build with %s', (_label, overrides, message) => {
    const { status, output } = check(overrides);
    expect(status).toBe(1);
    expect(output).toContain(message);
  });

  test('fails without a privacy manifest in the app', () => {
    const { status, output } = check({}, 'device', false);
    expect(status).toBe(1);
    expect(output).toContain('no PrivacyInfo.xcprivacy');
  });
});

macOS('ios-export.sh', () => {
  const TEAM = 'TEAMID1234';
  const IDENTITY = `Apple Distribution: Example Holder (${TEAM})`;
  const HASH = '0123456789ABCDEF0123456789ABCDEF01234567';
  const UUID = '12345678-1234-1234-1234-123456789ABC';
  const SECRETS = ['IOS_DIST_CERT_P12_BASE64', 'IOS_DIST_CERT_PASSWORD', 'IOS_PROVISIONING_PROFILE_BASE64', 'APPSTORE_PRIVATE_KEY'];

  let certificate: string;
  beforeAll(() => {
    certificate = join(scratch(), 'certificate.pem');
    const made = execute('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', `${certificate}.key`, '-out', certificate,
      '-subj', `/UID=${TEAM}/CN=${IDENTITY}/OU=${TEAM}/O=Example Holder`,
    ]);
    expect(made.status).toBe(0);
  });

  const profile = {
    Name: 'Example Profile Name',
    TeamName: 'Example Holder',
    AppIDName: 'Example App Identifier',
    UUID,
    TeamIdentifier: [TEAM],
    ExpirationDate: new Date('2099-01-01T00:00:00Z'),
    Entitlements: { 'application-identifier': `${TEAM}.${BUNDLE_ID}`, 'get-task-allow': false },
  };

  function setUp(profileOverrides: Record<string, unknown> = {}) {
    const directory = scratch();
    const bin = join(directory, 'bin');
    const state = join(directory, 'state');
    const home = join(directory, 'home');
    const runner = join(directory, 'runner');
    file(join(state, 'log'), '');
    file(join(home, '.keep'), '');
    file(join(runner, '.keep'), '');
    file(join(directory, 'App.xcarchive', 'Info.plist'), plist({}));
    stub(
      bin,
      'security',
      `echo "security $1" >>"${state}/log"
env >"${state}/env-security-$1"
case "$1" in
  create-keychain) touch "\${@: -1}" ;;
  delete-keychain) rm -f "$2" ;;
  list-keychains)
    if [ "$#" -gt 3 ]; then shift 4; printf '%s\\n' "$@" >"${state}/keychain-list"
    else printf '    "/Users/runner/Library/Keychains/login.keychain-db"\\n'; fi ;;
  find-identity) printf '  1) ${HASH} "${IDENTITY}"\\n     1 valid identities found\\n' ;;
  find-certificate) cat "${certificate}" ;;
  cms) cat "\${@: -1}" ;;
esac`,
    );
    stub(
      bin,
      'xcodebuild',
      `echo "xcodebuild" >>"${state}/log"
env >"${state}/env-xcodebuild"
printf '%s\\n' "$@" >"${state}/arguments"
options='' out='' key=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -exportOptionsPlist) options="$2" ;;
    -exportPath) out="$2" ;;
    -authenticationKeyPath) key="$2" ;;
  esac
  shift
done
cp "$options" "${state}/options.plist"
if [ -n "$key" ]; then cp "$key" "${state}/key-seen"; fi
ls "$HOME/Library/MobileDevice/Provisioning Profiles" >"${state}/profiles-during"
if [ -e "${state}/fail" ]; then echo "error: exportArchive failed" >&2; exit 70; fi
if grep -q '<string>export</string>' "$options"; then
  mkdir -p "$out" "${state}/payload/Payload/App.app"
  echo app >"${state}/payload/Payload/App.app/Info.plist"
  (cd "${state}/payload" && zip -qr "$out/App.ipa" Payload)
fi`,
    );
    stub(bin, 'codesign', `echo "codesign" >>"${state}/log"`);

    const env: Record<string, string> = {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOME: home,
      RUNNER_TEMP: runner,
      ARCHIVE_PATH: join(directory, 'App.xcarchive'),
      EXPORT_DIR: join(directory, 'export'),
      BUNDLE_ID,
      APPLE_TEAM_ID: TEAM,
      IOS_DIST_CERT_P12_BASE64: Buffer.from('certificate').toString('base64'),
      IOS_DIST_CERT_PASSWORD: 'certificate-password',
      IOS_PROVISIONING_PROFILE_BASE64: Buffer.from(plist({ ...profile, ...profileOverrides })).toString('base64'),
    };
    const upload = {
      APPSTORE_KEY_ID: 'KEY1234567',
      APPSTORE_ISSUER_ID: '11111111-2222-3333-4444-555555555555',
      APPSTORE_PRIVATE_KEY: 'example private key text',
    };
    const log = () => readFileSync(join(state, 'log'), 'utf8');
    const leftovers = () => ({
      runner: readdirSync(runner).filter((name) => name !== '.keep'),
      profiles: existsSync(join(home, 'Library/MobileDevice/Provisioning Profiles'))
        ? readdirSync(join(home, 'Library/MobileDevice/Provisioning Profiles'))
        : [],
    });
    return { directory, state, env, upload, log, leftovers };
  }

  function expectNoKeyMaterial(state: string, tool: string) {
    const environment = readFileSync(join(state, `env-${tool}`), 'utf8');
    for (const name of SECRETS) {
      expect(environment).not.toContain(`${name}=`);
    }
  }

  test('exports a signed IPA with a checksum, masks the names and cleans up', () => {
    const { directory, state, env, log, leftovers } = setUp();
    const result = bash('ios-export.sh', ['export'], env);
    expect(result.output).toContain('Signed App.ipa for the App Store.');
    expect(result.status).toBe(0);
    expect(readdirSync(join(directory, 'export')).sort()).toEqual(['App.ipa', 'SHA256SUMS']);
    expect(readFileSync(join(directory, 'export', 'SHA256SUMS'), 'utf8')).toMatch(/^[0-9a-f]{64}  App\.ipa\n$/);

    const options = readFileSync(join(state, 'options.plist'), 'utf8');
    expect(options).toContain('<key>method</key><string>app-store-connect</string>');
    expect(options).toContain('<key>destination</key><string>export</string>');
    expect(options).toContain(`<key>signingCertificate</key><string>${HASH}</string>`);
    expect(options).toContain(`<key>${BUNDLE_ID}</key><string>${UUID}</string>`);

    for (const name of [IDENTITY, 'Example Holder', 'Example Profile Name', 'Example App Identifier', HASH, UUID]) {
      expect(result.output).toContain(`::add-mask::${name}\n`);
    }
    const unmasked = result.output.split('\n').filter((line) => line.includes('Example') && !line.startsWith('::add-mask::'));
    expect(unmasked).toEqual([]);

    for (const tool of ['security-create-keychain', 'security-import', 'security-find-identity', 'security-cms', 'xcodebuild']) {
      expectNoKeyMaterial(state, tool);
    }
    expect(readFileSync(join(state, 'profiles-during'), 'utf8')).toBe(`${UUID}.mobileprovision\n`);
    expect(log()).toContain('security delete-keychain');
    expect(readFileSync(join(state, 'keychain-list'), 'utf8')).toBe('/Users/runner/Library/Keychains/login.keychain-db\n');
    expect(leftovers()).toEqual({ runner: [], profiles: [] });
  });

  test('uploads with the App Store Connect API key from a file that is removed afterwards', () => {
    const { state, env, upload, leftovers } = setUp();
    const result = bash('ios-export.sh', ['upload'], { ...env, ...upload });
    expect(result.status).toBe(0);
    expect(readFileSync(join(state, 'options.plist'), 'utf8')).toContain('<key>destination</key><string>upload</string>');
    const args = readFileSync(join(state, 'arguments'), 'utf8').split('\n');
    expect(args).toEqual(expect.arrayContaining(['-exportArchive', '-authenticationKeyID', 'KEY1234567', '-authenticationKeyIssuerID']));
    expect(readFileSync(join(state, 'key-seen'), 'utf8')).toBe('example private key text\n');
    expectNoKeyMaterial(state, 'xcodebuild');
    expect(leftovers()).toEqual({ runner: [], profiles: [] });
  });

  test.each([
    ['for registered devices', { ProvisionedDevices: ['device'] }, 'not an App Store distribution profile'],
    ['for another app', { Entitlements: { 'application-identifier': `${TEAM}.com.example.other`, 'get-task-allow': false } }, 'is not for'],
    ['of another team', { TeamIdentifier: ['OTHERTEAM1'] }, 'belongs to another team'],
    ['past its date', { ExpirationDate: new Date('2020-01-01T00:00:00Z') }, 'has expired'],
  ] as Array<[string, Record<string, unknown>, string]>)('refuses a profile %s before exporting', (_label, overrides, message) => {
    const { env, log, leftovers } = setUp(overrides);
    const result = bash('ios-export.sh', ['export'], env);
    expect(result.status).toBe(1);
    expect(result.output).toContain(message);
    expect(log()).not.toContain('xcodebuild');
    expect(log()).toContain('security delete-keychain');
    expect(leftovers()).toEqual({ runner: [], profiles: [] });
  });

  test('a failed export fails the step and still cleans up', () => {
    const { directory, state, env, leftovers } = setUp();
    file(join(state, 'fail'), '');
    const result = bash('ios-export.sh', ['export'], env);
    expect(result.status).toBe(70);
    expect(existsSync(join(directory, 'export'))).toBe(false);
    expect(leftovers()).toEqual({ runner: [], profiles: [] });
  });

  test('stops before touching the keychain when a secret or the upload key is missing', () => {
    const { env, log } = setUp();
    const result = bash('ios-export.sh', ['upload'], env);
    expect(result.status).toBe(1);
    expect(result.output).toContain('APPSTORE_KEY_ID is not set');
    expect(log()).toBe('');
  });
});
