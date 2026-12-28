'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const { AbiCoder, ZeroAddress, getAddress, zeroPadValue } = require('ethers');
const { toEip1967Hash } = require('@openzeppelin/upgrades-core');
const solc = require('solc');
const { confirmNetwork } = require('../scripts/tron-deployment.cjs');
const {
  artifact, assertProxyRuntime, buildRelease, checkRelease, findReference, proxyName, proxySources, readProxy, source
} = require('../scripts/proxy-release.cjs');

const release = buildRelease();
const admin = '0x000000000000000000000000000000000000002a';
const proxy = '0x000000000000000000000000000000000000002b';
const implementation = '0x000000000000000000000000000000000000002c';
const owner = getAddress('0x000000000000000000000000000000000000002d');

function storedAddress(address) {
  return AbiCoder.defaultAbiCoder().encode(['address'], [address]);
}

function archive(directory, contents) {
  const hash = createHash('sha256').update(contents).digest('hex');
  fs.mkdirSync(path.join(directory, hash));
  fs.writeFileSync(path.join(directory, hash, 'build-info.json'), contents);
  return hash;
}

test('rebuilds the archived reference for the active implementation', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-archive-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const hash = archive(directory, release.contents);
  const runtime = '0x' + artifact(release, source('Unit'), 'Unit').evm.deployedBytecode.object;
  const reference = findReference('Unit', runtime, directory);
  assert.equal(reference.hash, hash);
  checkRelease(release, undefined, reference);
  assert.throws(() => findReference('Unit', '0x1234', directory), /No archived build matches/);
});

test('rejects archived inputs that do not reproduce the cached active bytecode', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-archive-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cached = JSON.parse(release.contents);
  const runtime = '0x' + cached.output.contracts[source('Unit')].Unit.evm.deployedBytecode.object;
  cached.input.sources[source('Unit')].content = cached.input.sources[source('Unit')].content.replace('"Unit USD"', '"Different token"');
  archive(directory, JSON.stringify(cached));
  assert.throws(() => findReference('Unit', runtime, directory), /Archived source does not reproduce active bytecode/);
});

test('rejects incompatible storage and indexed event changes', () => {
  function withSource(name, update) {
    const build = { info: JSON.parse(release.contents) };
    const { language, sources, settings } = build.info.input;
    sources[source(name)].content = update(sources[source(name)].content);
    build.info.output = JSON.parse(solc.compile(JSON.stringify({ language, sources, settings })));
    return build;
  }

  const reordered = withSource('CumulativeMerkleDrop', text => text.replace(
    'IERC20 token;\n        bytes32 merkleRoot;',
    'bytes32 merkleRoot;\n        IERC20 token;'
  ));
  assert.throws(() => checkRelease(reordered, ['CumulativeMerkleDrop'], release), /incompatible|layout/i);

  const changedEvent = withSource('CumulativeMerkleDrop', text => text.replace(
    'event Claimed(address indexed account, uint256 amount);',
    'event Claimed(address account, uint256 amount);'
  ));
  assert.throws(() => checkRelease(changedEvent, ['CumulativeMerkleDrop'], release), /changed event ABI/);
});

test('confirms the ERC-1967 admin matches the admin embedded in the proxy runtime', async () => {
  const { object, immutableReferences } =
    artifact(release, `${proxySources}/${proxyName}.sol`, proxyName).evm.deployedBytecode;
  const deployed = Buffer.from(object, 'hex');
  for (const { start } of Object.values(immutableReferences).flat()) {
    Buffer.from(zeroPadValue(admin, 32).slice(2), 'hex').copy(deployed, start);
  }
  const rpc = async (method, params) => {
    assert.equal(method, 'eth_getCode');
    assert.deepEqual(params, [proxy, 'latest']);
    return '0x' + deployed.toString('hex');
  };
  await assertProxyRuntime(rpc, proxy, release, admin);
  await assert.rejects(assertProxyRuntime(rpc, proxy, release, owner), /Runtime bytecode mismatch/);
});

test('rejects a ProxyAdmin whose owner renounced', async () => {
  const rpc = currentOwner => async (method, [address, slot]) => {
    if (method === 'eth_call') {
      assert.equal(address.to, admin);
      return storedAddress(currentOwner);
    }
    assert.equal(method, 'eth_getStorageAt');
    assert.equal(address, proxy);
    return storedAddress(slot === toEip1967Hash('eip1967.proxy.admin') ? admin : implementation);
  };
  assert.deepEqual(await readProxy(rpc(owner), proxy), { proxyAdmin: admin, implementation, owner });
  await assert.rejects(readProxy(rpc(ZeroAddress), proxy), /ownership was renounced/);
});

test('rejects a transaction endpoint on a different network from the JSON-RPC endpoint', async () => {
  const connection = {
    rpc: async () => '0x2b6653dc',
    chainId: 728126428,
    verifyNative: true,
    fullNode: { trx: { getBlock: async () => ({ blockID: '0'.repeat(56) + '2b6653dc' }) } }
  };
  await confirmNetwork(connection);
  connection.fullNode.trx.getBlock = async () => ({ blockID: '0'.repeat(56) + 'cd8690dc' });
  await assert.rejects(confirmNetwork(connection), /transaction endpoint uses a different chain/);
});
