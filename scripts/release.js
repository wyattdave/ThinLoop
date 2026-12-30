import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { setTimeout as pause } from 'node:timers/promises';
import semver from 'semver';

const packageName = '@wyattdave/thinloop';
const registry = '--registry=https://registry.npmjs.org/';
const registryRead = [registry, '--prefer-online', '--fetch-retries=0', '--fetch-timeout=10000'];
const root = fileURLToPath(new URL('../', import.meta.url));
const usage = 'Usage: npm run release:test -- <version>\n       npm run release:stable -- <tested-version>';

function run(command, args, { capture = false, label = command } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, windowsHide: true,
      stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit' });
    let output = '';
    if (capture) child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve(output.trim());
      else reject(new Error(`${label} exited with ${signal ?? code}.`));
    });
  });
}

// Invoke the same npm CLI that launched this script, without a cmd.exe shim or
// shell quoting. Inherited terminal streams let npm handle login/MFA itself.
function npm(args, options) {
  if (!process.env.npm_execpath) throw new Error('Run this command through npm.');
  return run(process.execPath, [process.env.npm_execpath, ...args], { ...options, label: `npm ${args[0]}` });
}

async function confirm(message) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run this release command in an interactive terminal.');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(es)?$/i.test((await terminal.question(`${message} [y/N] `)).trim()); }
  finally { terminal.close(); }
}

function isReleaseVersion(version) {
  return typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) && semver.valid(version) === version;
}

async function readTags(runNpm) {
  const output = await runNpm(['dist-tag', 'ls', packageName, ...registryRead], { capture: true });
  const tags = Object.fromEntries(output.split(/\r?\n/).filter(Boolean).map(line => line.split(/:\s+/, 2)));
  if (!semver.valid(tags.latest) || (tags.test !== undefined && !semver.valid(tags.test))) {
    throw new Error('Could not verify the current npm release tags.');
  }
  return tags;
}

async function verifyTags(runNpm, expected, sleep) {
  try {
    for (const delay of [0, 1000, 2000, 4000]) {
      if (delay) await sleep(delay);
      const tags = await readTags(runNpm);
      if (Object.entries(expected).every(([tag, version]) => tags[tag] === version)) {
        return `Verified npm tags: latest=${tags.latest}, test=${tags.test ?? '(none)'}.`;
      }
    }
  } catch (error) {
    throw new Error('The npm write succeeded, but verification failed. Check npm dist-tag ls before retrying.', { cause: error });
  }
  throw new Error('The npm write succeeded, but tags did not match expectations. Check npm dist-tag ls before retrying.');
}

async function assertMainIsClean(runGit) {
  if (await runGit(['branch', '--show-current'], { capture: true }) !== 'main') {
    throw new Error('Publish from the main branch.');
  }
  if (await runGit(['status', '--porcelain=v1', '--untracked-files=all'], { capture: true })) {
    throw new Error('The working tree is not clean. Commit or stash changes before publishing.');
  }
}

async function assertSameTags(runNpm, previous) {
  const current = await readTags(runNpm);
  if (current.latest !== previous.latest || current.test !== previous.test) {
    throw new Error('The npm tags changed during review. Run the release command again.');
  }
}

async function publishTest(version, { runNpm, runGit, ask, log, sleep }) {
  await assertMainIsClean(runGit);
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  if (manifest.name !== packageName || !semver.valid(manifest.version)) throw new Error('Unexpected local package manifest.');
  const tags = await readTags(runNpm);
  const versions = JSON.parse(await runNpm(['view', packageName, 'versions', '--json', ...registryRead], { capture: true }));
  if (!Array.isArray(versions)) throw new Error('Could not verify published npm versions.');
  if (versions.includes(version)) throw new Error(`${packageName}@${version} is already published. Choose a new version.`);
  if (semver.lt(version, manifest.version) || [tags.latest, tags.test].filter(Boolean).some(tag => !semver.gt(version, tag))) {
    throw new Error('Choose a version newer than both npm tags and not older than package.json.');
  }

  const directory = await mkdtemp(path.join(tmpdir(), 'thinloop-release-'));
  try {
    if (version !== manifest.version) await runNpm(['version', version, '--no-git-tag-version', '--ignore-scripts']);
    await runNpm(['test']);
    // Pack once for review, then publish that exact tarball rather than repacking.
    await runNpm(['pack', '--pack-destination', directory, '--ignore-scripts']);
    const tarball = path.join(directory, `wyattdave-thinloop-${version}.tgz`);
    if (!await ask(`Publish ${packageName}@${version} to test (latest stays ${tags.latest})?`)) return 'Canceled. Nothing published.';
    await assertSameTags(runNpm, tags);
    await runNpm(['publish', tarball, '--tag', 'test', registry, '--ignore-scripts']);
    return await verifyTags(runNpm, { latest: tags.latest, test: version }, sleep);
  } finally {
    if (version !== manifest.version) log('If the local version bump was applied, review and commit package.json and package-lock.json, or revert just that bump if you canceled.');
    await rm(directory, { recursive: true, force: true });
  }
}

async function promoteStable(version, { runNpm, ask, sleep }) {
  const tags = await readTags(runNpm);
  if (tags.test !== version) throw new Error(`npm test points to ${tags.test ?? '(none)'}, not ${version}. Refusing to promote.`);
  if (tags.latest === version) return `${version} is already on latest.`;
  if (!semver.gt(version, tags.latest)) throw new Error(`Refusing to move latest backward from ${tags.latest} to ${version}.`);
  if (!await ask(`Promote ${packageName}@${version} to latest (${tags.latest} → ${version})?`)) return 'Canceled. No tags changed.';
  await assertSameTags(runNpm, tags);
  await runNpm(['dist-tag', 'add', `${packageName}@${version}`, 'latest', registry]);
  return await verifyTags(runNpm, { latest: version, test: version }, sleep);
}

export async function release(args, { runNpm = npm, runGit = (args, options) => run('git', args, options),
  ask = confirm, log = console.log, sleep = pause } = {}) {
  const [channel, version] = args;
  if (args.includes('--help')) return usage;
  if (args.length !== 2 || !['test', 'stable'].includes(channel) || !isReleaseVersion(version)) {
    throw new Error(`Specify an exact version like 0.12.7 (no prerelease suffix).\n${usage}`);
  }
  const dependencies = { runNpm, runGit, ask, log, sleep };
  return channel === 'test' ? publishTest(version, dependencies) : promoteStable(version, dependencies);
}

async function main() {
  try {
    const args = process.argv.slice(2);
    if (!args.includes('--help') && (!process.stdin.isTTY || !process.stdout.isTTY)) {
      throw new Error('Run this release command in an interactive terminal so npm can handle authentication.');
    }
    console.log(await release(args));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
