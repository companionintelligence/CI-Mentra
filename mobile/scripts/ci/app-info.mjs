// Reads `npx expo config --json` on stdin and prints the values that the build checks compare the
// built apps against, as name=value lines for $GITHUB_OUTPUT.
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(0, 'utf8'));
const values = {
  version: config.version,
  ios_build: config.ios?.buildNumber,
  android_version_code: config.android?.versionCode,
  blocked_permissions: (config.android?.blockedPermissions ?? []).join(' '),
};

for (const [name, value] of Object.entries(values)) {
  const text = String(value ?? '');
  if (text === '' || /[\r\n]/.test(text)) {
    console.error(`app-info: the app config has no usable ${name}`);
    process.exit(1);
  }
  console.log(`${name}=${text}`);
}
