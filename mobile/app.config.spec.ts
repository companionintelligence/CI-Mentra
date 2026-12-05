import type { ConfigContext, ExpoConfig } from 'expo/config';

import appConfig, { ANDROID_BLOCKED_PERMISSIONS, ANDROID_PERMISSIONS, APP_ID } from './app.config';

function resolve(): ExpoConfig {
  return appConfig({ config: {} } as ConfigContext);
}

function pluginOptions(config: ExpoConfig, name: string): Record<string, unknown> | undefined {
  const entry = config.plugins?.find((plugin) => (Array.isArray(plugin) ? plugin[0] : plugin) === name);
  return Array.isArray(entry) ? (entry[1] as Record<string, unknown>) : undefined;
}

const OVERRIDES = ['COMPANION_IOS_BUNDLE_ID', 'COMPANION_APP_VERSION', 'COMPANION_BUILD_NUMBER'] as const;

describe('app config', () => {
  const original = OVERRIDES.map((name) => [name, process.env[name]] as const);
  beforeEach(() => {
    for (const name of OVERRIDES) {
      delete process.env[name];
    }
  });
  afterAll(() => {
    for (const [name, value] of original) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  test('identity follows the com.companionintelligence.<product> convention', () => {
    const config = resolve();
    expect(config.name).toBe('Companion for Mentra');
    expect(APP_ID).toBe('com.companionintelligence.mentra');
    expect(config.ios?.bundleIdentifier).toBe(APP_ID);
    expect(config.android?.package).toBe(APP_ID);
  });

  test('a different Apple team can override only the iOS bundle id', () => {
    process.env.COMPANION_IOS_BUNDLE_ID = ' com.example.companion ';
    const config = resolve();
    expect(config.ios?.bundleIdentifier).toBe('com.example.companion');
    expect(config.android?.package).toBe(APP_ID);
  });

  test('meets the SDK platform floors and the ONNX Runtime packaging rule', () => {
    const buildProperties = pluginOptions(resolve(), 'expo-build-properties') as {
      ios: { deploymentTarget: string };
      android: { minSdkVersion: number; packagingOptions: { pickFirst: string[] } };
    };
    expect(Number.parseFloat(buildProperties.ios.deploymentTarget)).toBeGreaterThanOrEqual(15.1);
    expect(buildProperties.android.minSdkVersion).toBeGreaterThanOrEqual(28);
    expect(buildProperties.android.packagingOptions.pickFirst).toEqual(
      expect.arrayContaining(['**/libc++_shared.so', '**/libonnxruntime.so', '**/libonnxruntime4j_jni.so']),
    );
  });

  test('SDK plugin is configured with analytics off', () => {
    expect(pluginOptions(resolve(), '@mentra/bluetooth-sdk')).toEqual({ node: true, analytics: false });
  });

  test('iOS declares only the purpose strings and background mode the app needs', () => {
    const infoPlist = resolve().ios?.infoPlist ?? {};
    expect(infoPlist.NSBluetoothAlwaysUsageDescription).toMatch(/Bluetooth.*glasses/);
    expect(infoPlist.UIBackgroundModes).toEqual(['bluetooth-central']);
    const purposeStrings = Object.keys(infoPlist).filter((key) => key.endsWith('UsageDescription')).sort();
    expect(purposeStrings).toEqual(['NSBluetoothAlwaysUsageDescription', 'NSMicrophoneUsageDescription']);
  });

  test('Android requests Bluetooth and location only, and blocks unused foreground-service types', () => {
    const android = resolve().android;
    expect(android?.permissions).toEqual(ANDROID_PERMISSIONS);
    expect(ANDROID_PERMISSIONS.join(' ')).not.toMatch(/CAMERA|RECORD_AUDIO|POST_NOTIFICATIONS|BACKGROUND_LOCATION/);
    expect(android?.blockedPermissions).toEqual(ANDROID_BLOCKED_PERMISSIONS);
    expect(ANDROID_BLOCKED_PERMISSIONS).not.toContain('android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE');
    expect(resolve().plugins).toContain('./plugins/withConnectedDeviceForegroundService');
  });

  test('the environment can set the version and both store build numbers', () => {
    process.env.COMPANION_APP_VERSION = ' 1.4.0 ';
    process.env.COMPANION_BUILD_NUMBER = '2100000000';
    const config = resolve();
    expect(config.version).toBe('1.4.0');
    expect(config.ios?.buildNumber).toBe('2100000000');
    expect(config.android?.versionCode).toBe(2100000000);
  });

  test('empty version variables keep the committed values', () => {
    const committed = resolve();
    process.env.COMPANION_APP_VERSION = '';
    process.env.COMPANION_BUILD_NUMBER = '';
    expect(resolve()).toEqual(committed);
    expect(committed.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(committed.ios?.buildNumber).toMatch(/^[1-9]\d*$/);
    expect(committed.android?.versionCode).toBeGreaterThanOrEqual(1);
  });

  test.each(['1.4', '1.4.0-beta', '01.4.0', 'v1.4.0', '10000.0.0'])('rejects the version %p', (value) => {
    process.env.COMPANION_APP_VERSION = value;
    expect(resolve).toThrow('COMPANION_APP_VERSION');
  });

  test.each(['0', '007', '-1', '1.5', '2100000001', 'two'])('rejects the build number %p', (value) => {
    process.env.COMPANION_BUILD_NUMBER = value;
    expect(resolve).toThrow('COMPANION_BUILD_NUMBER');
  });

  test('release builds can be left unsigned for a separate signing step', () => {
    expect(resolve().plugins).toContain('./plugins/withAndroidUnsignedRelease');
  });

  test('keeps the Xcode 27 / iOS 27 fixes', () => {
    expect(resolve().plugins).toEqual(
      expect.arrayContaining(['./plugins/withPodsDeploymentTarget', './plugins/withSceneLifecycle']),
    );
  });

  test('icon, adaptive icon and splash point at the brand mark assets', () => {
    const config = resolve();
    expect(config.icon).toBe('./assets/icon.png');
    expect(config.android?.adaptiveIcon).toEqual({
      foregroundImage: './assets/adaptive-icon.png',
      monochromeImage: './assets/adaptive-icon-monochrome.png',
      backgroundColor: '#041620',
    });
    expect(config.splash).toEqual({
      image: './assets/splash-icon.png',
      resizeMode: 'contain',
      backgroundColor: '#f3faf7',
      dark: { image: './assets/splash-icon-dark.png', backgroundColor: '#041620' },
    });
  });
});
