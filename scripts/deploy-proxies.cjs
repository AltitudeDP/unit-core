'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Interface, ZeroAddress, ZeroHash } = require('ethers');
const {
  archiveBuild, artifact, assertProxyRuntime, assertRuntime, buildRelease, checkRelease, proxyName, proxySources,
  readProxy, root, source
} = require('./proxy-release.cjs');
const {
  confirmNetwork, connect, deployTransaction, evm, feeLimit, journalTransaction, networks,
  same, tronAddress, waitForReceipt, writeJson
} = require('./tron-deployment.cjs');

const mainnetIntegrations = {
  USDT: '0xa614f803B6FD780986A42c78Ec9c7f77e6DeD13C',
  USDD: '0xE91A7411e56Ce79E83570570f49B9FC35B7727c5',
  PSM: '0x1113AE08A16489A7B76f2Ccc52290ab54E2783d8',
  jUSDD: '0x65c9feDE72Ba73CD1B0DCA2A974C070153dC6FCB',
  JUSTLEND_DISTRIBUTOR: '0xcF6CC9591f7B424295294D8138A8b2EDBAFc6Ee8'
};
const dependenciesFile = 'test/NileDependencies.sol';

async function main() {
  const [network, flag, ...rest] = process.argv.slice(2);
  assert(Object.hasOwn(networks, network) && !rest.length && (!flag || flag === '--broadcast'),
    'Usage: node scripts/deploy-proxies.cjs <nile|mainnet> [--broadcast]');

  const build = buildRelease();
  checkRelease(build);
  if (!flag) {
    console.log(`Validated all four ${network} implementations and their Transparent Proxy artifact. No transactions sent.`);
    return;
  }

  require('dotenv').config({ path: path.join(root, '.env'), quiet: true });
  const { ADMIN_ADDRESS, UPGRADE_OWNER_ADDRESS, KEEPER_ADDRESS, ROOT_PUBLISHER_ADDRESS, SIGNER_ADDRESS, USDT_ADDRESS } =
    process.env;
  const admin = tronAddress(ADMIN_ADDRESS);
  const owner = tronAddress(UPGRADE_OWNER_ADDRESS || admin);
  const keeper = tronAddress(KEEPER_ADDRESS || admin);
  const rootPublisher = ROOT_PUBLISHER_ADDRESS ? tronAddress(ROOT_PUBLISHER_ADDRESS) : null;
  const signer = tronAddress(SIGNER_ADDRESS);
  assert([admin, owner, keeper, signer].every(address => evm(address) !== ZeroAddress), 'Role addresses must be nonzero');
  const usdt = tronAddress(network === 'nile' ? USDT_ADDRESS : mainnetIntegrations.USDT);
  const connection = connect(network);
  const { fullNode: tron, fullHost, rpc } = connection;
  const deployer = tron.defaultAddress.base58;
  assert(same(deployer, admin), 'PRIVATE_KEY must belong to ADMIN_ADDRESS for role setup');
  await confirmNetwork(connection);

  const file = path.join(root, 'deployments', `${network}-proxies.json`);
  const config = { network, fullHost, admin, owner, keeper, rootPublisher, signer, usdt };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = fs.openSync(file + '.lock', 'wx');
  try {
    fs.writeFileSync(lock, String(process.pid));
    const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { config, buildHash: build.hash, steps: {} };
    assert.deepEqual(state.config, config, 'Deployment configuration differs from the journal');
    assert.equal(state.buildHash, build.hash, 'Artifacts differ from the journal');
    state.buildInfo = archiveBuild(build);
    writeJson(file, state);
    await deploySystem({ tron, rpc, build, file, state });
  } finally {
    fs.closeSync(lock);
    fs.unlinkSync(file + '.lock');
  }
}

async function deploySystem({ tron, rpc, build, file, state }) {
  const { network, admin, owner, keeper, rootPublisher, signer, usdt } = state.config;
  const step = (name, makeTransaction) => journalTransaction(tron, file, state, name, makeTransaction);
  const proxyArtifact = artifact(build, `${proxySources}/${proxyName}.sol`, proxyName);
  const adminArtifact = artifact(build, `${proxySources}/ProxyAdmin.sol`, 'ProxyAdmin');

  async function deploy(label, name, compiled, parameters = []) {
    const { address } = await step(label, () => deployTransaction(tron, admin, name, compiled, parameters));
    assert(address, `Missing deployed address for ${label}`);
    return tronAddress(address);
  }

  async function deployProxy(name, initArgs) {
    const compiled = artifact(build, source(name), name);
    const data = new Interface(compiled.abi).encodeFunctionData('initialize', initArgs);
    const implementation = await deploy(`${name}.implementation`, name, compiled);
    const proxy = await deploy(`${name}.proxy`, proxyName, proxyArtifact, [implementation, owner, data]);
    const live = await readProxy(rpc, evm(proxy));
    assert(same(live.implementation, implementation), `Unexpected ${name} implementation`);
    assert(same(live.owner, owner), `Unexpected ${name} upgrade owner`);
    await Promise.all([
      assertProxyRuntime(rpc, evm(proxy), build, live.proxyAdmin),
      assertRuntime(rpc, live.implementation, compiled.evm.deployedBytecode.object),
      assertRuntime(rpc, live.proxyAdmin, adminArtifact.evm.deployedBytecode.object)
    ]);
    state.proxies ??= {};
    state.proxies[name] = { proxy, implementation, proxyAdmin: tronAddress(live.proxyAdmin), upgradeOwner: owner };
    writeJson(file, state);
    return tron.contract(compiled.abi, proxy);
  }

  async function send(name, address, signature, parameters) {
    await step(name, async () => {
      const result = await tron.transactionBuilder.triggerSmartContract(address, signature, { feeLimit }, parameters, admin);
      assert(result.result?.result, `Cannot build ${name}`);
      return result.transaction;
    });
  }

  let integrations = mainnetIntegrations;
  let nileUsdd;
  if (network === 'nile') {
    const deployMock = (name, args) => deploy(name, name, artifact(build, dependenciesFile, name), args);
    nileUsdd = await deployMock('NileUSDD');
    const psm = await deployMock('NilePSM', [usdt, nileUsdd]);
    const jUsdd = await deployMock('NileJUSDD', [nileUsdd]);
    const rewards = await deployMock('NileRewards');
    integrations = { USDT: usdt, USDD: nileUsdd, PSM: psm, jUSDD: jUsdd, JUSTLEND_DISTRIBUTOR: rewards };
  }

  const unit = await deployProxy('Unit', [evm(admin)]);
  const staked = await deployProxy('StakedUnit', [evm(unit.address)]);
  const drop = await deployProxy('CumulativeMerkleDrop', [evm(admin), evm(unit.address), ZeroHash]);
  const minter = await deployProxy('Minter2', [
    evm(admin), evm(unit.address), evm(staked.address),
    [integrations.USDT, integrations.USDD, integrations.PSM, integrations.jUSDD, integrations.JUSTLEND_DISTRIBUTOR].map(evm)
  ]);

  async function grant(contract, roleName, account) {
    const role = await contract[roleName]().call();
    await send(`${roleName}:${account}`, contract.address, 'grantRole(bytes32,address)', [
      { type: 'bytes32', value: role }, { type: 'address', value: account }
    ]);
    assert(await contract.hasRole(role, account).call(), `Missing ${roleName} for ${account}`);
  }

  await grant(unit, 'MINTER_ROLE', minter.address);
  await grant(minter, 'SIGNER_ROLE', signer);
  await grant(minter, 'DISTRIBUTOR_ROLE', drop.address);
  await grant(minter, 'KEEPER_ROLE', keeper);
  if (rootPublisher) {
    await send('CumulativeMerkleDrop.rootPublisher', drop.address, 'setRootPublisher(address)', [
      { type: 'address', value: rootPublisher }
    ]);
    assert(same(await drop.rootPublisher().call(), rootPublisher), 'Unexpected root publisher');
  }
  if (nileUsdd) {
    await send('NileUSDD.buffer', nileUsdd, 'mint(address,uint256)', [
      { type: 'address', value: minter.address }, { type: 'uint256', value: '5000000000000000000' }
    ]);
  }

  for (const transaction of Object.values(state.steps)) await waitForReceipt(tron, transaction.txID, true);
  assert(same(await staked.asset().call(), unit.address) && same(await drop.token().call(), unit.address));
  assert(same(await drop.owner().call(), admin));
  for (const contract of [unit, minter]) assert(same(await contract.defaultAdmin().call(), admin));
  for (const [getter, value] of Object.entries({ UNIT: unit.address, stakedUnit: staked.address, ...integrations })) {
    assert(same(await minter[getter]().call(), value), `Unexpected ${getter} binding`);
  }

  const domain = await minter.eip712Domain().call();
  assert(Number(domain[3]) === networks[network].chainId && same(domain[4], minter.address), 'Unexpected signing domain');
  state.eip712Domain = { name: domain[1], version: domain[2], chainId: Number(domain[3]), verifyingContract: evm(domain[4]) };
  writeJson(file, state);
  console.log(JSON.stringify({ proxies: state.proxies, eip712Domain: state.eip712Domain, manifest: file }, null, 2));
}

main().catch(error => {
  console.error(error.message?.replaceAll(process.env.PRIVATE_KEY || '__no_key__', '<redacted>'));
  process.exitCode = 1;
});
