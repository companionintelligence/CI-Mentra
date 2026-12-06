// Fails unless every 64-bit native library in the given APKs or app bundles has loadable segments
// aligned to at least 16 KB (ELF PT_LOAD p_align >= 0x4000), as Android devices with 16 KB memory
// pages need. Uses unzip.
// Usage: node elf-alignment.mjs <file.apk|file.aab>...
import { execFileSync } from 'node:child_process';

const PAGE = 0x4000n;
const LIBRARY = /(^|\/)lib\/(arm64-v8a|x86_64)\/[^/]+\.so$/;
const PT_LOAD = 1;

/** The smallest alignment of the file's loadable segments. */
function loadAlignment(elf) {
  if (elf.length < 64 || elf.readUInt32BE(0) !== 0x7f454c46 || elf[4] !== 2 || elf[5] !== 1) {
    throw new Error('not a 64-bit little-endian ELF file');
  }
  const offset = Number(elf.readBigUInt64LE(32));
  const entrySize = elf.readUInt16LE(54);
  const count = elf.readUInt16LE(56);
  let smallest;
  for (let index = 0; index < count; index += 1) {
    const header = offset + index * entrySize;
    if (elf.readUInt32LE(header) === PT_LOAD) {
      const align = elf.readBigUInt64LE(header + 48);
      if (smallest === undefined || align < smallest) {
        smallest = align;
      }
    }
  }
  if (smallest === undefined) {
    throw new Error('no loadable segment');
  }
  return smallest;
}

const archives = process.argv.slice(2);
if (archives.length === 0) {
  console.error('usage: node elf-alignment.mjs <file.apk|file.aab>...');
  process.exit(2);
}

let failed = false;
for (const archive of archives) {
  const entries = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8', maxBuffer: 1 << 26 })
    .split('\n')
    .filter((entry) => LIBRARY.test(entry));
  if (entries.length === 0) {
    console.error(`${archive}: no 64-bit native libraries found, so there is nothing to check`);
    failed = true;
    continue;
  }
  let bad = 0;
  for (const entry of entries) {
    const elf = execFileSync('unzip', ['-p', archive, entry], { maxBuffer: 1 << 30 });
    try {
      const align = loadAlignment(elf);
      if (align < PAGE) {
        console.error(`${archive}: ${entry} aligns a loadable segment to 0x${align.toString(16)}, below 0x4000`);
        bad += 1;
      }
    } catch (error) {
      console.error(`${archive}: ${entry}: ${error.message}`);
      bad += 1;
    }
  }
  if (bad > 0) {
    failed = true;
  } else {
    console.log(`${archive}: all ${entries.length} 64-bit native libraries are aligned for 16 KB pages`);
  }
}
process.exit(failed ? 1 : 0);
