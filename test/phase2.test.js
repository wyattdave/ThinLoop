import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { changeTrust, readConfig } from '../core/trust.js';
import { discover, loadSkill, slashSkillIndex } from '../core/discovery.js';

test('discovery respects trust, precedence, repository boundaries and on-demand bodies', async oTest => {
  const sTemp = await mkdtemp(path.join(tmpdir(), 'thinloop-discovery-'));
  oTest.after(() => rm(sTemp, { recursive: true, force: true }));
  const sHome = path.join(sTemp, 'home');
  const sRepo = path.join(sTemp, 'project');
  const sCwd = path.join(sRepo, 'src', 'app');
  async function put(sFile, sText) {
    await mkdir(path.dirname(sFile), { recursive: true });
    await writeFile(sFile, sText);
  }
  async function skill(sFolder, sName, sDescription) {
    await put(path.join(sFolder, sName, 'SKILL.md'),
      `---\nname: ${sName}\ndescription: >-\n  ${sDescription}\n  example\n---\nBODY:${sName}`);
  }
  await put(path.join(sRepo, '.git'), 'gitdir: fixture');
  await put(path.join(sHome, 'CLAUDE.md'), 'user guidance');
  await put(path.join(sRepo, 'AGENTS.md'), 'repo guidance');
  await put(path.join(sRepo, 'CLAUDE.md'), 'ignored fallback');
  await put(path.join(sRepo, 'src', 'CLAUDE.md'), 'intermediate guidance');
  await put(path.join(sCwd, 'AGENTS.md'), 'app guidance');
  await put(path.join(sHome, 'tools.json'), JSON.stringify([{ name: 'gh', auth: 'unknown', help: 'gh --help' }]));
  await skill(path.join(sHome, 'skills'), 'demo', 'global');
  await skill(path.join(sRepo, '.agents/skills'), 'demo', 'root');
  await skill(path.join(sCwd, '.myharness/skills'), 'demo', 'local');
  await skill(path.join(sRepo, '.myharness/skills'), 'root-only', 'root');
  await skill(path.join(sTemp, 'outside'), 'escape', 'external');
  await symlink(path.join(sTemp, 'outside/escape'), path.join(sRepo, '.agents/skills/escape'), 'junction');
  const inspect = () => discover(sCwd, sHome);
  const oUntrusted = await inspect();
  assert.deepEqual([...oUntrusted.skills.keys()], ['demo']);
  assert.match(oUntrusted.context, /demo \| global example/);
  assert.match(oUntrusted.context, /gh \| unknown \| gh --help/);
  assert.doesNotMatch(oUntrusted.context, /guidance|BODY:/);
  await changeTrust(sRepo, true, sHome);
  assert.doesNotMatch((await inspect()).context, /user guidance/);
  await changeTrust(sHome, true, sHome);
  const oTrusted = await inspect();
  assert.match(oTrusted.context, /user guidance[\s\S]*repo guidance[\s\S]*intermediate guidance[\s\S]*app guidance/);
  assert.match(oTrusted.context, /demo \| local example/);
  assert.ok(oTrusted.skills.has('root-only'));
  assert.doesNotMatch(oTrusted.context, /ignored fallback|BODY:|external/);
  assert.match(await loadSkill(oTrusted.skills.get('demo')), /BODY:demo/);
  await put(path.join(sCwd, '.git'), 'gitdir: nested');
  assert.doesNotMatch((await inspect()).context, /repo guidance|app guidance|root-only/);
  await changeTrust(sRepo, false, sHome);
  assert.equal((await readConfig(sHome)).trustedFolders.length, 1);
});

test('one-shot skills carry mode: once and invalid modes are rejected', async oTest => {
  const sTemp = await mkdtemp(path.join(tmpdir(), 'thinloop-once-'));
  oTest.after(() => rm(sTemp, { recursive: true, force: true }));
  const sHome = path.join(sTemp, 'home');
  const sWorkspace = path.join(sTemp, 'project');
  await mkdir(path.join(sWorkspace), { recursive: true });
  async function put(sName, sFrontmatter) {
    await mkdir(path.join(sHome, 'skills', sName), { recursive: true });
    await writeFile(path.join(sHome, 'skills', sName, 'SKILL.md'),
      `---\nname: ${sName}\ndescription: ${sName} skill.\n${sFrontmatter}\n---\nBody of ${sName}.`);
  }
  await put('once-demo', 'mode: once');
  await put('manual-demo', 'mode: manual');
  await put('bad-mode', 'mode: sometimes');
  const oDiscovery = await discover(sWorkspace, sHome);
  assert.equal(oDiscovery.skills.get('once-demo').mode, 'once');
  assert.match(oDiscovery.context, /once-demo \| once-demo skill\./); // Still listed one-line.
  assert.ok(!oDiscovery.skills.has('bad-mode'), 'an invalid mode must exclude the skill');
  assert.ok(oDiscovery.warnings.some(sWarning => /mode must be 'once' or 'manual'/.test(sWarning)), oDiscovery.warnings.join('\n'));
  // Manual skills stay out of the model's context until the user sends /manual-demo.
  const oManual = oDiscovery.skills.get('manual-demo');
  assert.equal(oManual.mode, 'manual');
  assert.doesNotMatch(oDiscovery.context, /manual-demo/);
  assert.match(await loadSkill(oManual), /Body of manual-demo/);
  const aIndex = slashSkillIndex(oDiscovery.skills);
  assert.match(aIndex.find(oSkill => oSkill.name === 'manual-demo').description, /manual \| attach via \/manual-demo/);
  assert.match(aIndex.find(oSkill => oSkill.name === 'once-demo').description, /^once-demo skill\.$/);
});
