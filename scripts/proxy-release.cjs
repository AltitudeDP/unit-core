'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  assertStorageUpgradeSafe, assertUpgradeSafe, getContractVersion, getStorageLayout,
  makeNamespacedInput, solcInputOutputDecoder, toEip1967Hash, validate
} = require('@openzeppelin/upgrades-core');
const { EventFragment, FunctionFragment, Interface, ZeroAddress, zeroPadValue } = require('ethers');
const solc = require('solc');

const root = path.resolve(__dirname, '..');
const proxySources = 'node_modules/@openzeppelin/contracts/proxy/transparent';
const proxyName = 'TransparentUpgradeableProxy';
const buildDirectory = path.join(root, 'deployments', 'proxy-builds');
const contracts = ['Unit', 'StakedUnit', 'CumulativeMerkleDrop', 'Minter2'];
const source = name => `src/${name}.sol`;
const upgradeSelectors = ['0x3659cfe6', '0x4f1ef286']; // upgradeTo and upgradeToAndCall
const adminAbi = new Interface(['function owner() view returns (address)', 'function upgradeAndCall(address,address,bytes)']);

function loadBuild(filename) {
  const contents = fs.readFileSync(filename);
  const info = JSON.parse(contents);
  assert(info.input && info.output, 'Complete Solidity build info is required');
  assert.equal(info.input.settings.evmVersion, 'paris', 'Expected the TRON release target');
  return { contents, info, hash: createHash('sha256').update(contents).digest('hex') };
}

function buildRelease() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-proxy-release-'));
  const out = path.join(workspace, 'out');
  try {
    execFileSync('forge', [
      'build', 'src', 'test/NileDependencies.sol', `${proxySources}/TransparentUpgradeableProxy.sol`,
      '--out', out, '--cache-path', path.join(workspace, 'cache'), '--no-lint'
    ], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] });
    const dir = path.join(out, 'build-info');
    const files = fs.readdirSync(dir).filter(name => name.endsWith('.json'));
    assert.equal(files.length, 1, 'Expected one compiler build info file');
    return loadBuild(path.join(dir, files[0]));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

function artifact(build, file, name) {
  const result = build.info.output.contracts[file]?.[name];
  assert(result?.evm.bytecode.object, `Missing deployable artifact ${file}:${name}`);
  return result;
}

function compile(input, solcVersion) {
  assert.equal(solc.version().split('+')[0], solcVersion, 'Install the solc version used by this release');
  const { language, sources, settings } = input;
  const output = JSON.parse(solc.compile(JSON.stringify({ language, sources, settings })));
  const errors = output.errors?.filter(error => error.severity === 'error') ?? [];
  assert.equal(errors.length, 0, errors.map(error => error.formattedMessage).join('\n'));
  return output;
}

function rebuild(build) {
  const { input, solcVersion } = build.info;
  return { ...build, info: { ...build.info, output: compile(input, solcVersion) } };
}

function layouts(build) {
  const { input, output, solcVersion } = build.info;
  const namespaced = compile(makeNamespacedInput(input, output), solcVersion);
  return validate(output, solcInputOutputDecoder(input, output), solcVersion, input, namespaced);
}

function checkRelease(build, names = contracts, reference) {
  const current = layouts(build);
  const previous = reference && layouts(reference);
  const options = { kind: 'transparent' };

  for (const name of names) {
    const qualified = `${source(name)}:${name}`;
    const version = getContractVersion(current, qualified);
    assertUpgradeSafe(current, version, options);

    const abi = new Interface(artifact(build, source(name), name).abi);
    for (const selector of upgradeSelectors) {
      assert(!abi.hasFunction(selector), `${name} exposes reserved upgrade selector ${selector}`);
    }

    if (previous) {
      const previousVersion = getContractVersion(previous, qualified);
      assertStorageUpgradeSafe(getStorageLayout(previous, previousVersion), getStorageLayout(current, version), options);
      const oldAbi = artifact(reference, source(name), name).abi;
      // The old draft initialized raw AccessControl roles without registering a default admin.
      assert(!abi.hasFunction('defaultAdmin') || new Interface(oldAbi).hasFunction('defaultAdmin'),
        `${name} requires an explicit migration of the old administrator model`);
      for (const item of oldAbi) {
        if (item.type === 'function') {
          const old = FunctionFragment.from(item);
          const next = abi.getFunction(old.selector);
          assert(next && next.format('minimal') === old.format('minimal'), `${name} changed ABI for ${old.format()}`);
        } else if (item.type === 'event') {
          const old = EventFragment.from(item);
          const next = abi.getEvent(old.topicHash);
          assert(next && next.anonymous === old.anonymous && next.format('minimal') === old.format('minimal'),
            `${name} changed event ABI for ${old.format()}`);
        }
      }
    }
  }
}

function archiveBuild(build) {
  const dir = path.join(buildDirectory, build.hash);
  fs.mkdirSync(dir, { recursive: true });
  const destination = path.join(dir, 'build-info.json');
  const pending = path.join(dir, `${randomUUID()}.tmp`);
  fs.writeFileSync(pending, build.contents, { flag: 'wx' });
  fs.renameSync(pending, destination);
  return path.relative(root, destination);
}

function findReference(name, runtime, directory = buildDirectory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
    const file = path.join(directory, entry.name, 'build-info.json');
    if (!fs.existsSync(file)) continue;
    const build = loadBuild(file);
    assert.equal(build.hash, entry.name, `Invalid archive fingerprint: ${file}`);
    const cached = artifact(build, source(name), name).evm.deployedBytecode.object;
    if (`0x${cached}`.toLowerCase() !== runtime.toLowerCase()) continue;

    // Rebuild the layout from compiler input instead of trusting layout data in the archive.
    const compiledBuild = rebuild(build);
    const compiled = artifact(compiledBuild, source(name), name).evm.deployedBytecode.object;
    assert.equal(`0x${compiled}`.toLowerCase(), runtime.toLowerCase(), 'Archived source does not reproduce active bytecode');
    return compiledBuild;
  }
  throw Error(`No archived build matches active ${name} runtime. Restore its build-info.json under its original hash.`);
}

async function readProxy(rpc, proxy) {
  const [adminWord, implementationWord] = await Promise.all(['admin', 'implementation'].map(slot =>
    rpc('eth_getStorageAt', [proxy, toEip1967Hash(`eip1967.proxy.${slot}`), 'latest'])
  ));
  const decodeAddress = word => {
    assert(/^0x0{24}[0-9a-f]{40}$/i.test(word) && BigInt(word) !== 0n, 'Missing ERC-1967 address');
    return `0x${word.slice(-40)}`;
  };
  const proxyAdmin = decodeAddress(adminWord);
  const implementation = decodeAddress(implementationWord);
  const result = await rpc('eth_call', [{ to: proxyAdmin, data: adminAbi.encodeFunctionData('owner') }, 'latest']);
  const [owner] = adminAbi.decodeFunctionResult('owner', result);
  assert.notEqual(owner, ZeroAddress, 'ProxyAdmin ownership was renounced');
  return { proxyAdmin, implementation, owner };
}

async function assertProxyRuntime(rpc, address, build, admin) {
  const { object, immutableReferences } =
    artifact(build, `${proxySources}/${proxyName}.sol`, proxyName).evm.deployedBytecode;
  const values = Object.values(immutableReferences ?? {});
  assert.equal(values.length, 1, 'Expected one immutable ProxyAdmin value');
  const runtime = Buffer.from(object, 'hex');
  const padded = Buffer.from(zeroPadValue(admin, 32).slice(2), 'hex');
  for (const { start, length } of values[0]) {
    assert(length === padded.length && start + length <= runtime.length, 'Invalid proxy immutable reference');
    padded.copy(runtime, start);
  }
  await assertRuntime(rpc, address, runtime.toString('hex'));
}

async function assertRuntime(rpc, address, expected) {
  const code = await rpc('eth_getCode', [address, 'latest']);
  assert(code.toLowerCase() === `0x${expected.toLowerCase()}`, `Runtime bytecode mismatch at ${address}`);
}

module.exports = {
  adminAbi, archiveBuild, artifact, assertProxyRuntime, assertRuntime, buildRelease, checkRelease, contracts,
  findReference, loadBuild, proxyName, proxySources, readProxy, root, source
};

if (require.main === module) {
  try {
    const reference = process.argv[2] && rebuild(loadBuild(process.argv[2]));
    assert(process.argv.length <= 3, 'Usage: npm run proxy:check -- [reference-build-info.json]');
    checkRelease(buildRelease(), contracts, reference);
    console.log(`Upgrade safety verified for all four implementations${reference ? ' against the reference build' : ''}.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
