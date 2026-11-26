'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { sealBuild, verifiedBuild } = require('../lib/reporterRuntimeBuild');
const { createReporterRuntimeContract, prepareReporterRuntimeResponse } = require('../middleware/reporterRuntimeContract');

const prefix = '/api/reporter-runtime/v1', expected = 'X-NP-Reporter-Build';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'np-reporter-build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const nested = path.join(root, 'newspulse-backend-real-main');
  for (const [dir, folders] of [[root, 'controllers lib middleware models routes schemas services src utils'],
    [nested, 'controllers lib models routes']]) {
    for (const folder of folders.split(' ')) fs.mkdirSync(path.join(dir, folder), { recursive: true });
    for (const file of ['server.js', 'package.json', 'package-lock.json']) fs.writeFileSync(path.join(dir, file), '{}');
  }
  return root;
}
function instance(root) {
  const app = express(), calls = [];
  app.use((req, res, next) => { prepareReporterRuntimeResponse(req, res); next(); });
  app.use(createReporterRuntimeContract(root), express.json());
  app.use((req, res) => {
    calls.push([req.method, req.originalUrl, req.body]);
    res.status(200).json({ dispatched: true });
  });
  return { http: request(app), calls };
}

test('a receipt must match the running nested code, entry points and dependency lock', t => {
  const root = fixture(t);
  assert.equal(verifiedBuild(root), null);
  const a = sealBuild(root);
  assert.equal(sealBuild(root), a);
  const nestedFile = path.join(root, 'newspulse-backend-real-main', 'routes', 'portal.js');
  fs.writeFileSync(nestedFile, '// fixture');
  assert.equal(verifiedBuild(root), null);
  const b = sealBuild(root);
  assert.notEqual(a, b);
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"fixture":1}');
  assert.equal(verifiedBuild(root), null);
  assert.notEqual(sealBuild(root), b);
});

test('anonymous probe is non-cacheable, complete even for a conditional GET, and independent of login', async t => {
  const root = fixture(t), id = sealBuild(root);
  const { http, calls } = instance(root);
  const r = await http.get(prefix + '/contract').set('If-None-Match', '*').expect(200);
  assert.deepEqual(Object.keys(r.body).sort(), ['buildId', 'capabilities', 'contract', 'ok']);
  assert.equal(r.body.buildId, id);
  assert.equal(r.headers[expected.toLowerCase()], id);
  assert.equal(r.body.contract, r.headers['x-np-reporter-contract']);
  assert.match(r.headers['cache-control'], /no-store/);
  assert.equal(r.headers['cdn-cache-control'], 'no-store');
  assert.equal(r.headers.etag, undefined);
  assert.equal(calls.length, 0);
});

test('wrong and stale evidence never reaches a private read or writer, including body parsing', async t => {
  const root = fixture(t), a = sealBuild(root);
  fs.writeFileSync(path.join(root, 'server.js'), '// other build');
  const unverified = instance(root);
  await unverified.http.get(prefix + '/contract').expect(503);
  await unverified.http.post(prefix + '/community/submissions').set(expected, a).expect(503);
  assert.equal(unverified.calls.length, 0);
  const b = sealBuild(root), { http, calls } = instance(root);
  await http.get(prefix + '/reporter-portal/submissions').set(expected, a).expect(412);
  await http.post(prefix + '/community/submissions').type('json').send('{').expect(428);
  await http.post(prefix + '/community/submissions').set(expected, a).type('json').send('{').expect(412);
  await http.get(prefix + '/reporter-portal/profile').set(expected, `${b}, ${b}`).expect(412);
  await http.post(prefix + '/contract').set(expected, b).expect(404);
  await http.post(prefix + '/unlisted').set(expected, b).expect(404);
  assert.equal(calls.length, 0);
  await http.get(prefix + '/reporter-portal/submissions?limit=1').set(expected, b).expect(200);
  await http.post(prefix + '/community/submissions').set(expected, b).send({ fixture: true }).expect(200);
  assert.deepEqual(calls.map(c => c.slice(0, 2)), [['GET', '/api/reporter-portal/submissions?limit=1'], ['POST', '/api/community/submissions']]);
  assert.deepEqual(calls[1][2], { fixture: true });
});

test('preflight and denied origins get no deployment labels, cacheable response or compatibility proof', async () => {
  const http = request(require('../server'));
  const url = prefix + '/contract';
  const replies = [await http.options(url).set('Origin', 'https://newspulse.co.in').expect(204),
    await http.get(url).set('Origin', 'https://invalid.test').expect(403)];
  for (const r of replies) {
    assert.match(r.headers['cache-control'], /no-store/);
    assert.equal(r.headers['x-newspulse-db'], undefined);
    assert.equal(r.headers['x-newspulse-env'], undefined);
    assert.equal(r.headers['x-np-reporter-contract'], undefined);
    assert.equal(r.headers[expected.toLowerCase()], undefined);
  }
});
