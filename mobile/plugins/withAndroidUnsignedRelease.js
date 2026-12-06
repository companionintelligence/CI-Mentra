const { withAppBuildGradle } = require('expo/config-plugins');

const MARKER = '// [companion] unsigned release builds';

// The Expo template signs release builds with the debug key, which no store accepts. With
// -PcompanionUnsignedRelease=true Gradle leaves the release APK and app bundle unsigned, so a
// separate step can sign them with the store upload key. Without the property, release builds are
// signed as the template sets them up.
const SNIPPET = `
${MARKER}
// ./gradlew :app:bundleRelease :app:assembleRelease -PcompanionUnsignedRelease=true
if (findProperty('companionUnsignedRelease')?.toString() == 'true') {
    android.buildTypes.release.signingConfig = null
}
`;

function addUnsignedReleaseSwitch(contents) {
  return contents.includes(MARKER) ? contents : contents + SNIPPET;
}

module.exports = function withAndroidUnsignedRelease(config) {
  return withAppBuildGradle(config, (gradleConfig) => {
    if (gradleConfig.modResults.language !== 'groovy') {
      throw new Error('withAndroidUnsignedRelease: android/app/build.gradle is not a Groovy file.');
    }
    gradleConfig.modResults.contents = addUnsignedReleaseSwitch(gradleConfig.modResults.contents);
    return gradleConfig;
  });
};

module.exports.addUnsignedReleaseSwitch = addUnsignedReleaseSwitch;
module.exports.MARKER = MARKER;
