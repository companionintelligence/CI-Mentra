import { addUnsignedReleaseSwitch, MARKER } from './withAndroidUnsignedRelease';

const BUILD_GRADLE = `android {
    buildTypes {
        release {
            signingConfig signingConfigs.debug
        }
    }
}
`;

describe('withAndroidUnsignedRelease', () => {
  test('keeps the template build script and adds a switch that only the property turns on', () => {
    const result = addUnsignedReleaseSwitch(BUILD_GRADLE);
    expect(result.startsWith(BUILD_GRADLE)).toBe(true);
    expect(result).toContain("if (findProperty('companionUnsignedRelease')?.toString() == 'true') {");
    expect(result).toContain('android.buildTypes.release.signingConfig = null');
  });

  test('is idempotent', () => {
    const once = addUnsignedReleaseSwitch(BUILD_GRADLE);
    expect(addUnsignedReleaseSwitch(once)).toBe(once);
    expect(once.split(MARKER)).toHaveLength(2);
  });
});
