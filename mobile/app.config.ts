// Adapted from the Mentra Bluetooth SDK Starter Kit (Apache-2.0, Copyright 2026 Mentra Labs, Inc.):
// examples/react-native/app.json and app.config.js. Modified for Companion; see mobile/README.md#attribution.
import type { ConfigContext, ExpoConfig } from 'expo/config';

/**
 * Companion: phone app for Mentra Live smart glasses on the Mentra Bluetooth SDK 3.3.0.
 * The native ios/ and android/ projects are generated from this file by `npx expo prebuild`
 * and are not committed.
 */

/** Same `com.companionintelligence.<product>` scheme as the Spellbook, Atlas and Planning apps. */
export const APP_ID = 'com.companionintelligence.mentra';

/**
 * Apple App IDs are globally unique. To sign a device build under a different Apple team, set
 * COMPANION_IOS_BUNDLE_ID before prebuild. Simulator builds are unsigned and need nothing.
 */
function iosBundleIdentifier(): string {
  return process.env.COMPANION_IOS_BUNDLE_ID?.trim() || APP_ID;
}

/**
 * Release builds can take their numbers from the environment at prebuild time:
 * COMPANION_APP_VERSION (like 1.2.3) sets the version, and COMPANION_BUILD_NUMBER sets both the
 * iOS build number and the Android versionCode. Unset or empty keeps the committed values below.
 */
function versionOverride(): string | undefined {
  const value = process.env.COMPANION_APP_VERSION?.trim();
  if (!value) {
    return undefined;
  }
  if (!/^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/.test(value)) {
    throw new Error('COMPANION_APP_VERSION must be three numbers up to 9999 with no leading zeros, like 1.2.3.');
  }
  return value;
}

/** Google Play's largest versionCode. */
const MAX_BUILD_NUMBER = 2100000000;

function buildNumberOverride(): number | undefined {
  const value = process.env.COMPANION_BUILD_NUMBER?.trim();
  if (!value) {
    return undefined;
  }
  if (!/^[1-9]\d*$/.test(value) || Number(value) > MAX_BUILD_NUMBER) {
    throw new Error(`COMPANION_BUILD_NUMBER must be a whole number from 1 to ${MAX_BUILD_NUMBER}.`);
  }
  return Number(value);
}

export const BLUETOOTH_USAGE =
  'Companion uses Bluetooth to find your smart glasses, connect to them, and show their status.';

/**
 * Never prompted for in this version. The SDK compiled into the app contains a phone-microphone
 * path (ios/Source/services/PhoneMic.swift), so the purpose string is declared up front: iOS
 * terminates an app that opens the microphone without one, and App Store Connect can flag a
 * binary that references microphone APIs without it (ITMS-90683).
 */
export const MICROPHONE_USAGE =
  'Companion uses the microphone only when you turn on a voice feature for your glasses.';

/** Runtime permissions the app requests, and only when the user scans or connects. */
export const ANDROID_PERMISSIONS = [
  'android.permission.BLUETOOTH_SCAN',
  'android.permission.BLUETOOTH_CONNECT',
  'android.permission.ACCESS_FINE_LOCATION',
  'android.permission.ACCESS_COARSE_LOCATION',
];

/**
 * Permissions removed from the merged manifest: the foreground-service types the SDK manifest
 * declares but this Bluetooth-only app never starts (see plugins/withConnectedDeviceForegroundService),
 * and Expo template defaults the app has no use for (it stores its one file in app-private storage
 * and draws no overlays; debug builds keep SYSTEM_ALERT_WINDOW through the debug manifest).
 */
export const ANDROID_BLOCKED_PERMISSIONS = [
  'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
  'android.permission.FOREGROUND_SERVICE_LOCATION',
  'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
  'android.permission.FOREGROUND_SERVICE_MICROPHONE',
  'android.permission.READ_EXTERNAL_STORAGE',
  'android.permission.WRITE_EXTERNAL_STORAGE',
  'android.permission.SYSTEM_ALERT_WINDOW',
];

/**
 * The launch screen, shared by the top level (Android) and `ios.splash`. The colour mark is drawn
 * for dark grounds only, so the light splash uses the black ink.
 */
const SPLASH = {
  image: './assets/splash-icon.png',
  resizeMode: 'contain',
  backgroundColor: '#f3faf7',
  dark: {
    image: './assets/splash-icon-dark.png',
    backgroundColor: '#041620',
  },
} satisfies ExpoConfig['splash'];

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: 'Companion for Mentra',
  slug: 'companion-mentra',
  // Redirect scheme for the CI-Portal sign-in (companion://oidc/callback). Same scheme as Companion Memory.
  scheme: 'companion',
  version: versionOverride() ?? '0.1.0',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  icon: './assets/icon.png',
  splash: SPLASH,
  ios: {
    bundleIdentifier: iosBundleIdentifier(),
    buildNumber: String(buildNumberOverride() ?? 2),
    supportsTablet: false,
    // iOS reads its splash from here: the top-level splash has no dark variant on iOS.
    splash: SPLASH,
    infoPlist: {
      NSBluetoothAlwaysUsageDescription: BLUETOOTH_USAGE,
      NSMicrophoneUsageDescription: MICROPHONE_USAGE,
      // Keeps the glasses link and its events alive while the phone is locked.
      UIBackgroundModes: ['bluetooth-central'],
      // The app uses only standard HTTPS encryption, which is exempt from export documentation.
      ITSAppUsesNonExemptEncryption: false,
    },
  },
  android: {
    package: APP_ID,
    versionCode: buildNumberOverride() ?? 1,
    adaptiveIcon: {
      foregroundImage: './assets/adaptive-icon.png',
      monochromeImage: './assets/adaptive-icon-monochrome.png',
      backgroundColor: '#041620',
    },
    permissions: ANDROID_PERMISSIONS,
    blockedPermissions: ANDROID_BLOCKED_PERMISSIONS,
  },
  plugins: [
    [
      '@mentra/bluetooth-sdk',
      {
        // Lets Gradle and Xcode find Node when launched outside a shell (Android Studio, Xcode).
        node: true,
        // Unless the host app opts out, the SDK sends usage events to Mentra's PostHog project,
        // tagged with an install ID and the glasses model, serial number and build number.
        // Companion is local-first, so this is off.
        analytics: false,
      },
    ],
    [
      'expo-build-properties',
      {
        ios: {
          deploymentTarget: '15.1',
        },
        android: {
          minSdkVersion: 28,
          packagingOptions: {
            // Required by the SDK: avoids duplicate native libraries from its audio and
            // transcription stack (ONNX Runtime).
            pickFirst: ['**/libc++_shared.so', '**/libonnxruntime.so', '**/libonnxruntime4j_jni.so'],
          },
        },
      },
    ],
    'expo-secure-store',
    'expo-web-browser',
    './plugins/withAndroid16KbPageSize',
    './plugins/withAndroidUnsignedRelease',
    './plugins/withConnectedDeviceForegroundService',
    './plugins/withPodsDeploymentTarget',
    './plugins/withSceneLifecycle',
    './plugins/withIosSplashBackgroundFromAssets',
  ],
});
