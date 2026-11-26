'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const RECEIPT = 'reporter-runtime.json';
const nested = 'newspulse-backend-real-main';
const codeDirs = ['controllers', 'lib', 'middleware', 'models', 'routes', 'schemas', 'services', 'src', 'utils',
  ...['controllers', 'lib', 'models', 'routes'].map(d => `${nested}/${d}`)];
const entryFiles = ['server.js', 'package.json', 'package-lock.json'];

function sourceBuildId(root = ROOT) {
  const files = [...entryFiles, ...entryFiles.map(f => `${nested}/${f}`)];
  function walk(rel) {
    const dir = path.join(root, rel);
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('Expected a regular runtime directory');
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const name = `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) throw new Error('Linked runtime inputs are not supported');
      if (entry.isDirectory()) walk(name);
      else if (/\.(?:[cm]?js|ts|json)$/.test(name)) files.push(name);
    }
  }
  if (!fs.lstatSync(path.join(root, nested)).isDirectory()) throw new Error('Expected the nested application');
  codeDirs.forEach(walk);
  const hash = createHash('sha256').update(`newspulse-reporter-source/1\0${process.version}\0`);
  for (const name of files.sort()) {
    const file = path.join(root, name);
    if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular runtime input');
    hash.update(name).update('\0').update(createHash('sha256').update(fs.readFileSync(file)).digest());
  }
  return `sha256:${hash.digest('hex')}`;
}

function sealBuild(root = ROOT) {
  const buildId = sourceBuildId(root);
  const dir = path.join(root, 'build');
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('Expected a regular build directory');
  const dest = path.join(dir, RECEIPT), tmp = `${dest}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ schema: 1, buildId }) + '\n', { flag: 'wx' });
  try { fs.renameSync(tmp, dest); } finally { fs.rmSync(tmp, { force: true }); }
  return buildId;
}

function verifiedBuild(root = ROOT) {
  const dir = path.join(root, 'build'), file = path.join(dir, RECEIPT);
  try {
    if (!fs.lstatSync(dir).isDirectory()) return null;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 256) return null;
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (receipt?.schema !== 1 || !/^sha256:[a-f0-9]{64}$/.test(receipt.buildId)) return null;
    const actual = sourceBuildId(root);
    return actual === receipt.buildId ? actual : null;
  } catch (err) {
    // Paths, OS diagnostics and file contents do not belong in the compatibility protocol.
    if (err.code !== 'ENOENT') console.warn('[reporter-runtime] build receipt could not be verified');
    return null;
  }
}

if (require.main === module) {
  if (process.argv.length !== 3 || process.argv[2] !== '--seal') throw new Error('Expected --seal');
  console.log(sealBuild());
}

module.exports = { sourceBuildId, sealBuild, verifiedBuild };
