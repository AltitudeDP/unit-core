'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  adminAbi, archiveBuild, artifact, assertProxyRuntime, assertRuntime, buildRelease, checkRelease, contracts,
  findReference, loadBuild, proxySources, readProxy, root, source
} = require('./proxy-release.cjs');
const {
  confirmNetwork, connect, deployTransaction, evm, networks, same, tronAddress, waitForReceipt
} = require('./tron-deployment.cjs');

async function main() {
  const [network, name, candidate, migration = '0x', ...rest] = process.argv.slice(2);
  assert(Object.hasOwn(networks, network) && contracts.includes(name) && candidate && !rest.length,
    'Usage: npm run proxy:prepare -- <nile|mainnet> <contract> <candidate-address|--deploy-implementation> [migration-calldata]');
  assert(/^0x(?:[0-9a-f]{2})*$/i.test(migration) && (migration === '0x' || migration.length >= 10), 'Invalid migration calldata');

  const file = path.join(root, 'deployments', `${network}-proxies.json`);
  const manifest = JSON.parse(fs.readFileSync(file));
  assert(manifest.proxies?.[name] && manifest.config.network === network, 'Contract is missing from this deployment');
  const proxy = evm(manifest.proxies[name].proxy);
  const original = loadBuild(path.join(root, manifest.buildInfo));
  assert.equal(original.hash, manifest.buildHash, 'Initial build archive fingerprint does not match the deployment');

  require('dotenv').config({ path: path.join(root, '.env'), quiet: true });
  const deploy = candidate === '--deploy-implementation';
  const connection = connect(network, { readOnly: !deploy });
  const { fullNode: tron, rpc } = connection;
  await confirmNetwork(connection);
  const live = await readProxy(rpc, proxy);
  assert(same(live.proxyAdmin, manifest.proxies[name].proxyAdmin), 'ProxyAdmin differs from the deployment manifest');
  const adminArtifact = artifact(original, `${proxySources}/ProxyAdmin.sol`, 'ProxyAdmin');
  const [runtime] = await Promise.all([
    rpc('eth_getCode', [live.implementation, 'latest']),
    assertRuntime(rpc, live.proxyAdmin, adminArtifact.evm.deployedBytecode.object),
    assertProxyRuntime(rpc, proxy, original, live.proxyAdmin)
  ]);

  const reference = findReference(name, runtime);
  const release = buildRelease();
  checkRelease(release, [name], reference);
  const compiled = artifact(release, source(name), name);

  const buildInfo = archiveBuild(release);
  let next;
  if (deploy) {
    const deployer = tron.defaultAddress.base58;
    assert(deployer, 'PRIVATE_KEY is required to deploy the candidate implementation');
    const tx = await deployTransaction(tron, deployer, name, compiled);
    const signed = await tron.trx.sign(tx);
    console.log(`Candidate address ${tronAddress(tx.contract_address)}, deployment transaction ${signed.txID}`);
    const result = await tron.trx.sendRawTransaction(signed);
    assert(result.result, `Implementation deployment rejected: ${result.code}`);
    const confirmed = await waitForReceipt(tron, signed.txID, true);
    next = evm(confirmed.contract_address || tx.contract_address);
  } else {
    next = evm(candidate);
  }
  assert(!same(next, live.implementation), 'Candidate is already active');
  await assertRuntime(rpc, next, compiled.evm.deployedBytecode.object);

  // The confirmation wait above can span many blocks.
  const current = await readProxy(rpc, proxy);
  assert(same(current.implementation, live.implementation) && same(current.owner, live.owner)
    && same(current.proxyAdmin, live.proxyAdmin), 'Proxy state changed during preparation');
  const calldata = adminAbi.encodeFunctionData('upgradeAndCall', [proxy, next, migration]);
  const [, ownerCode] = await Promise.all([
    rpc('eth_call', [{ from: live.owner, to: live.proxyAdmin, data: calldata }, 'latest']),
    rpc('eth_getCode', [live.owner, 'latest'])
  ]);
  console.log(JSON.stringify({
    network,
    contract: name,
    owner: tronAddress(live.owner),
    execution: ownerCode === '0x' ? 'owner-account' : 'governance-contract',
    target: tronAddress(live.proxyAdmin),
    method: 'upgradeAndCall(address,address,bytes)',
    arguments: [tronAddress(proxy), tronAddress(next), migration],
    currentImplementation: tronAddress(live.implementation),
    referenceBuildHash: reference.hash,
    calldata,
    buildInfo
  }, null, 2));
}

main().catch(error => {
  console.error(error.message?.replaceAll(process.env.PRIVATE_KEY || '__no_key__', '<redacted>'));
  process.exitCode = 1;
});
