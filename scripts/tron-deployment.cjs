'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const { getAddress } = require('ethers');
const { TronWeb } = require('tronweb');

const networks = {
  nile: { rpc: 'https://nile.trongrid.io', chainId: 3448148188 },
  mainnet: { rpc: 'https://api.trongrid.io', chainId: 728126428 }
};

const feeLimit = 1_000_000_000;

function evm(address) {
  if (/^(0x)?[0-9a-f]{40}$/i.test(address)) return getAddress(`0x${address.slice(-40)}`);
  assert(TronWeb.isAddress(address), 'Invalid or missing TRON address');
  return getAddress(`0x${TronWeb.address.toHex(address).slice(2)}`);
}

const tronAddress = address => TronWeb.address.fromHex(`41${evm(address).slice(2)}`);
const same = (left, right) => evm(left) === evm(right);

function connect(network, { readOnly = false } = {}) {
  assert(Object.hasOwn(networks, network), 'Network must be nile or mainnet');
  const config = networks[network];
  const rpcUrl = new URL(process.env.TRON_RPC || config.rpc);
  assert.equal(rpcUrl.protocol, 'https:', 'TRON_RPC must use HTTPS');
  const fullHost = rpcUrl.origin;
  const jsonRpc = new URL(process.env.TRON_JSON_RPC || '/jsonrpc', fullHost);
  assert.equal(jsonRpc.protocol, 'https:', 'TRON_JSON_RPC must use HTTPS');
  const fullNode = new TronWeb({ fullHost, privateKey: readOnly ? undefined : process.env.PRIVATE_KEY?.replace(/^0x/, '') });
  const headers = { 'content-type': 'application/json' };
  const apiKey = process.env.TRON_PRO_API_KEY;
  if (apiKey) {
    if (jsonRpc.origin === fullHost) headers['TRON-PRO-API-KEY'] = apiKey;
    fullNode.setHeader({ 'TRON-PRO-API-KEY': apiKey });
  }

  async function rpc(method, params = []) {
    const response = await fetch(jsonRpc, {
      method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(15_000)
    });
    assert(response.ok, `${method} failed with HTTP ${response.status}`);
    const payload = await response.json();
    assert(!payload.error && payload.result !== undefined, `${method} failed: ${payload.error?.message}`);
    return payload.result;
  }

  return { fullNode, fullHost, rpc, chainId: config.chainId, verifyNative: !readOnly && jsonRpc.origin !== fullHost };
}

async function confirmNetwork(connection) {
  assert.equal(Number(await connection.rpc('eth_chainId')), connection.chainId, 'Unexpected TRON chain ID');
  if (connection.verifyNative) {
    const genesis = await connection.fullNode.trx.getBlock(0);
    assert(/^[0-9a-f]{64}$/i.test(genesis.blockID), 'Missing genesis block ID from the TRON transaction endpoint');
    assert.equal(parseInt(genesis.blockID.slice(-8), 16), connection.chainId, 'TRON transaction endpoint uses a different chain');
  }
}

function deployTransaction(tron, deployer, name, artifact, parameters = []) {
  return tron.transactionBuilder.createSmartContract({
    name, abi: artifact.abi, bytecode: artifact.evm.bytecode.object, parameters,
    feeLimit, callValue: 0, userFeePercentage: 100, originEnergyLimit: 10_000_000
  }, deployer);
}

async function waitForReceipt(tron, txID, confirmed = false) {
  for (let attempt = 0; attempt < 90; attempt++) {
    const info = await (confirmed ? tron.trx.getTransactionInfo(txID) : tron.trx.getUnconfirmedTransactionInfo(txID));
    if (info.id) {
      assert.equal(info.receipt?.result, 'SUCCESS', `Transaction failed: ${txID}`);
      return info;
    }
    await delay(2000);
  }
  throw Error(`Pending transaction ${txID}. Check its status before retrying.`);
}

function writeJson(file, data) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(data, (_, value) => typeof value === 'bigint' ? String(value) : value, 2) + '\n', {
    mode: 0o600
  });
  fs.renameSync(file + '.tmp', file);
}

async function journalTransaction(tron, file, state, name, build) {
  let step = state.steps[name];
  if (!step) {
    const tx = await build();
    const signed = await tron.trx.sign(tx);
    step = state.steps[name] = { txID: signed.txID, address: tx.contract_address, signed };
    writeJson(file, state);
  }
  if (!step.done) {
    const existing = await tron.trx.getUnconfirmedTransactionInfo(step.txID);
    if (!existing.id && step.signed) {
      const result = await tron.trx.sendRawTransaction(step.signed);
      assert(result.result || result.code === 'DUP_TRANSACTION_ERROR', `Broadcast rejected: ${result.code}. Inspect ${step.txID}`);
    }
    const receipt = await waitForReceipt(tron, step.txID);
    step.address ||= receipt.contract_address;
    step.done = true;
    delete step.signed;
    writeJson(file, state);
  }
  console.log(`${name}: ${step.txID}`);
  return step;
}

module.exports = {
  confirmNetwork, connect, deployTransaction, evm, feeLimit, journalTransaction, networks,
  same, tronAddress, waitForReceipt, writeJson
};
