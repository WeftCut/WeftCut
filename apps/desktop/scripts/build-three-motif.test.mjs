import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { buildThreeMotifFiles } from './build-three-motif.mjs';

// The installed three package, found the way the builder finds it.
const threeRoot = path.resolve(path.dirname(createRequire(import.meta.url).resolve('three')), '..');

test('portable template carries pinned offline decoders and a self-contained demo model', () => {
  const files = buildThreeMotifFiles();
  const json = name => JSON.parse(Buffer.from(files[name]).toString());
  const installed = JSON.parse(fs.readFileSync(path.join(threeRoot, 'package.json'), 'utf8')).version;
  assert.equal(json('DEPENDENCIES.json').three, installed);
  assert.equal(json('manifest.json').props_schema.model.default, './assets/demo.gltf');
  const draco = path.join(threeRoot, 'examples/jsm/libs/draco/gltf');
  for (const name of ['draco_decoder.wasm', 'draco_wasm_wrapper.js']) {
    assert.deepEqual(Buffer.from(files['vendor/draco/' + name]), fs.readFileSync(path.join(draco, name)), name);
  }
  const build = json('vendor/basis/BUILD.json');
  assert.ok(build.flags.includes('-sDYNAMIC_EXECUTION=0'));
  for (const [name, hash] of Object.entries(build.sha256)) {
    assert.equal(createHash('sha256').update(files['vendor/basis/' + name]).digest('hex'), hash);
  }
  const loader = Buffer.from(files['vendor/model-loader.js']).toString();
  assert.doesNotMatch(loader, /from ["']three\/addons\//);
  assert.match(loader, /setDRACOLoader/);
  assert.match(loader, /setKTX2Loader/);
  assert.match(loader, /setMeshoptDecoder/);
});

test('copies all model companions, encodes URL characters, and refuses escaping model paths', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'three-template-'));
  try {
    fs.writeFileSync(path.join(root, 'a # model.glb'), Buffer.from([0, 1, 255]));
    fs.writeFileSync(path.join(root, 'map.png'), Buffer.from([1, 2, 3]));
    const files = buildThreeMotifFiles({ assetsDir: root, model: 'a # model.glb' });
    assert.deepEqual(files['assets/a # model.glb'], Buffer.from([0, 1, 255]));
    assert.deepEqual(files['assets/map.png'], Buffer.from([1, 2, 3]));
    assert.equal(JSON.parse(Buffer.from(files['manifest.json']).toString()).props_schema.model.default, './assets/a%20%23%20model.glb');
    assert.throws(() => buildThreeMotifFiles({ assetsDir: root, model: '../secret.glb' }), /relative path/);
    assert.throws(() => buildThreeMotifFiles({ assetsDir: root, model: 'absent.glb' }), /not found/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
