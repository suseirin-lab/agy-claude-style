import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Like Closure's cross-build, stage a checksum-verified upstream Windows runtime
// before packaging it with the application. NSIS produces the installer on the build host.
const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
const nodeVersion = '22.23.5';
const nodeFiles = [
  [`https://nodejs.org/dist/v${nodeVersion}/win-x64/node.exe`, 'node.exe', '247e9693d316da9857e44990e5e11709f596f18112251b8026ec6eed80bdf38a'],
  [`https://raw.githubusercontent.com/nodejs/node/v${nodeVersion}/LICENSE`, 'node-LICENSE.txt', 'c738ae413cf561f174e34f6961f8ca458aae2369a73640dda6234c629b98bcc4'],
];
const installer = 'AGY-Claude-Codex-Studio-Windows-x64.exe';
const nsis = process.env.MAKENSIS || 'makensis';

function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: 'inherit', windowsHide: true });
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

await mkdir(dist, { recursive: true });
const scratch = await mkdtemp(join(dist, '.windows-build-'));
try {
  const payload = join(scratch, 'payload');
  await mkdir(payload);
  const allowed = (path) => !/^(?:\.git|outputs?|\.DS_Store)$|\.(?:ttf|mp4)$/i.test(basename(path));
  for (const directory of ['src', 'vendor']) {
    await cp(join(root, directory), join(payload, directory), {
      recursive: true,
      filter: allowed,
    });
  }
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    await copyFile(join(root, name), join(payload, name));
  }

  const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';
  for (const [remote, name, expected] of nodeFiles) {
    const path = join(payload, name);
    run(curl, ['-fsSL', '--retry', '3', '-o', path, remote], scratch);
    if (await sha256(path) !== expected) {
      throw new Error(`SHA256 mismatch for Node.js ${nodeVersion} ${name}`);
    }
  }

  for (const name of ['launcher.nsi', 'installer.nsi']) {
    await copyFile(join(root, 'scripts', 'windows', name), join(scratch, name));
  }
  run(nsis, ['launcher.nsi'], scratch);
  await rename(join(scratch, 'Studio.exe'), join(payload, 'Studio.exe'));
  run(nsis, ['installer.nsi'], scratch);

  const setup = join(scratch, installer);
  await writeFile(join(scratch, 'SHA256SUMS.txt'), `${await sha256(setup)}  ${installer}\n`);
  await rename(setup, join(dist, installer));
  await rename(join(scratch, 'SHA256SUMS.txt'), join(dist, 'SHA256SUMS.txt'));
  console.log(join(dist, installer));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
