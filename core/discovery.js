import { cp, mkdir, readFile, readdir, realpath, stat, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { containsPath, harnessHome, readConfig, trustedChain } from './trust.js';

export async function installStarterSkill(sHome = harnessHome) {
  for (const sName of ['windows-shell', 'deploy-setup']) {
    const sFolder = path.join(sHome, 'skills', sName);
    await mkdir(sFolder, { recursive: true });
    try {
      await copyFile(new URL(`../skills/${sName}/SKILL.md`, import.meta.url), path.join(sFolder, 'SKILL.md'), constants.COPYFILE_EXCL);
    } catch (oError) { if (oError.code !== 'EEXIST') throw oError; }
  }
}

async function existingPath(sRoot, sCandidate, bDirectory = false) {
  try {
    const sReal = await realpath(sCandidate);
    if (!containsPath(sRoot, sReal)) return null;
    const oStat = await stat(sReal);
    return (bDirectory ? oStat.isDirectory() : oStat.isFile()) ? sReal : null;
  } catch (oError) {
    if (['ENOENT', 'ENOTDIR'].includes(oError.code)) return null;
    throw oError;
  }
}

async function scanSkills(sRoot, sFolder, oSkills, aWarnings) {
  const sDirectory = await existingPath(sRoot, sFolder, true);
  if (!sDirectory) return;
  for (const sEntry of (await readdir(sDirectory)).sort()) {
    const sFile = await existingPath(sRoot, path.join(sDirectory, sEntry, 'SKILL.md'));
    if (!sFile) continue;
    const sText = await readFile(sFile, 'utf8');
    try {
      const { name, description, mode } = parseSkillText(sText);
      if (aReservedSkills.includes(name)) throw new Error('Reserved command name');
      oSkills.set(name, { name, description, file: sFile, root: sRoot, ...(mode && { mode }) });
    } catch (oError) {
      aWarnings.push(`${sFile}: ${oError.message.split('\n')[0]}`);
    }
  }
}

const sSkillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const aReservedSkills = ['skills', 'help', 'model', 'theme', 'context', 'undo', 'quit', 'effort', 'clear', 'mcp'];

export function parseSkillText(sText) {
  const aMatch = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(sText);
  if (!aMatch) throw new Error('Missing YAML frontmatter with name and description');
  const oMeta = parse(aMatch[1]);
  const name = typeof oMeta?.name === 'string' ? oMeta.name.trim() : '';
  const description = typeof oMeta?.description === 'string' ? oMeta.description.trim() : '';
  if (!sSkillName.test(name)) throw new Error('Skill name must use lowercase letters, digits and single hyphens');
  if (!description) throw new Error('Skill description is required');
  const sMode = oMeta?.mode;
  if (sMode != null && sMode !== 'once') throw new Error("Skill mode must be 'once' when set");
  return { name, description, body: sText.slice(aMatch[0].length), ...(sMode === 'once' && { mode: 'once' }) };
}

export async function managedSkillFolders(sHome, sWorkspace) {
  const { trustedFolders: aTrusted } = await readConfig(sHome);
  const aChain = await trustedChain(await realpath(sWorkspace), aTrusted);
  const aFolders = [path.join(sHome, 'skills')];
  if (aChain.length) {
    for (const sDir of new Set([aChain[0], aChain.at(-1)])) {
      for (const sPrefix of ['.agents', '.myharness']) aFolders.push(path.join(sDir, sPrefix, 'skills'));
    }
  }
  return { aFolders, bTrusted: aChain.length > 0 };
}

async function realFolders(aFolders) {
  return Promise.all(aFolders.map(sFolder => realpath(sFolder).catch(() => null)));
}

async function managedFile(sHome, sWorkspace, sFile) {
  if (typeof sFile !== 'string' || path.basename(sFile) !== 'SKILL.md') throw new Error('Invalid skill file.');
  const sReal = await realpath(sFile);
  if (!(await realFolders((await managedSkillFolders(sHome, sWorkspace)).aFolders)).some(sRoot => sRoot && containsPath(sRoot, sReal))) {
    throw new Error('This skill is outside the folders Thinloop manages.');
  }
  return sReal;
}

async function newSkillFolder(sHome, sWorkspace, sScope, sName) {
  if (!sSkillName.test(sName ?? '')) throw new Error('Skill name must use lowercase letters, digits and single hyphens');
  if (aReservedSkills.includes(sName)) throw new Error('That name is reserved for a built-in command.');
  const { aFolders, bTrusted } = await managedSkillFolders(sHome, sWorkspace);
  const sRoot = aFolders[sScope === 'project' ? 1 : 0];
  if (!sRoot) throw new Error('Trust this project before adding project skills.');
  const sFolder = path.join(sRoot, sName);
  if (await stat(path.join(sFolder, 'SKILL.md')).then(() => true, oError => { if (oError.code === 'ENOENT') return false; throw oError; })) {
    throw new Error(`A skill named "${sName}" already exists in this scope.`);
  }
  return sFolder;
}

async function writeSkill(sFolder, { name, description, body, mode }) {
  if (typeof description !== 'string' || !description.trim()) throw new Error('Enter a description.');
  if (typeof body !== 'string' || !body.trim()) throw new Error('Enter the skill instructions.');
  await mkdir(sFolder, { recursive: true });
  const sFile = path.join(sFolder, 'SKILL.md');
  await writeFile(sFile, `---\nname: ${name}\ndescription: ${JSON.stringify(description.trim())}${mode ? `\nmode: ${mode}` : ''}\n---\n\n${body.trim()}\n`, 'utf8');
  return sFile;
}

export async function listSkills(sWorkspace, sHome = harnessHome) {
  const { skills: oSkills, warnings } = await discover(sWorkspace, sHome);
  const aReal = await realFolders((await managedSkillFolders(sHome, sWorkspace)).aFolders);
  const aSkills = [];
  for (const { name, description, file } of oSkills.values()) {
    aSkills.push({ name, description, file, content: await readFile(file, 'utf8'),
      scope: aReal[0] && containsPath(aReal[0], file) ? 'global' : 'project',
      editable: aReal.some(sRoot => sRoot && containsPath(sRoot, file)) });
  }
  return { skills: aSkills, warnings, projectTrusted: (await managedSkillFolders(sHome, sWorkspace)).bTrusted };
}

export async function saveSkill(sHome, sWorkspace, { file, scope, name, description, body }) {
  if (file) {
    const sReal = await managedFile(sHome, sWorkspace, file);
    // Keep the existing name and one-shot mode; the editor edits content only.
    const oExisting = parseSkillText(await readFile(sReal, 'utf8'));
    return writeSkill(path.dirname(sReal), { name: oExisting.name, description, body, mode: oExisting.mode });
  }
  return writeSkill(await newSkillFolder(sHome, sWorkspace, scope, name), { name, description, body });
}

export async function importSkill(sHome, sWorkspace, { scope, source }) {
  const sReal = await realpath(source);
  const oSkill = parseSkillText(await readFile(path.join(sReal, 'SKILL.md'), 'utf8'));
  const sFolder = await newSkillFolder(sHome, sWorkspace, scope, oSkill.name);
  await cp(sReal, sFolder, { recursive: true });
  return path.join(sFolder, 'SKILL.md');
}

export async function deleteSkill(sHome, sWorkspace, sFile) {
  const sReal = await managedFile(sHome, sWorkspace, sFile);
  await rm(path.dirname(sReal), { recursive: true });
}

export function skillLine(oSkill) {
  return `${oSkill.name} | ${oSkill.description.replace(/\s+/g, ' ')} | ${oSkill.file}`;
}

export async function discover(sWorkspace, sHome = harnessHome) {
  const { trustedFolders: aTrusted } = await readConfig(sHome);
  const aChain = await trustedChain(await realpath(sWorkspace), aTrusted);
  const aInstructions = [];
  const aWarnings = [];
  const oSkills = new Map();
  const aFolders = [...aChain];
  if (aTrusted.some(sPath => !path.relative(sHome, sPath))) aFolders.unshift(sHome);
  for (const sFolder of new Set(aFolders)) {
    for (const sName of ['AGENTS.md', 'CLAUDE.md']) {
      const sFile = await existingPath(sFolder, path.join(sFolder, sName));
      if (!sFile) continue;
      aInstructions.push(`${sFile}\n${await readFile(sFile, 'utf8')}`);
      break;
    }
  }
  await scanSkills(sHome, path.join(sHome, 'skills'), oSkills, aWarnings);
  if (aChain.length) {
    for (const sDir of new Set([aChain[0], aChain.at(-1)])) {
      for (const sPrefix of ['.agents', '.myharness']) {
        await scanSkills(sDir, path.join(sDir, sPrefix, 'skills'), oSkills, aWarnings);
      }
    }
  }
  const sTools = await existingPath(sHome, path.join(sHome, 'tools.json'));
  let aTools = [];
  if (sTools) {
    const aEntries = JSON.parse((await readFile(sTools, 'utf8')).replace(/^\uFEFF/, ''));
    if (!Array.isArray(aEntries)) throw new Error('tools.json must contain an array.');
    aTools = aEntries.map(oEntry => {
      const aFields = [oEntry?.name, oEntry?.auth, oEntry?.help];
      if (!aFields.every(s => typeof s === 'string' && s.trim() && !/[\r\n]/.test(s))) {
        throw new Error('Each tools.json entry needs one-line name, auth and help strings.');
      }
      return aFields.join(' | ');
    });
  }
  const aSections = [...aInstructions];
  if (oSkills.size) aSections.push(`Skills:\n${[...oSkills.values()].map(skillLine).join('\n')}`);
  if (aTools.length) aSections.push(`Installed CLI notes:\n${aTools.join('\n')}`);
  return { skills: oSkills, context: aSections.join('\n\n'), warnings: aWarnings };
}

export async function loadSkill(oSkill) {
  const sFile = await existingPath(oSkill.root, oSkill.file);
  if (!sFile) throw new Error(`Skill no longer available: ${oSkill.name}`);
  return readFile(sFile, 'utf8');
}
