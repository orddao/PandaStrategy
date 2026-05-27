// deploy-token.mjs — Deploy + Initialize PandaStrategy TOKEN (ledger + AMM).
//
// MNEMONIC="..." \
//   FEE_BPS=1500 POOL_PANDA=... FOUNDER=... \
//   TOKEN_NAME="Panda Strategy" TOKEN_SYMBOL=PANDASTR \
//   CONFIRM=yes node deploy-token.mjs
//
// Attach seed DIESEL (2:0) in the Initialize reveal tx — see README.

import { createRequire } from 'module'
import { readFileSync } from 'fs'

const require = createRequire(import.meta.url)
const OYL_SDK_PATH = process.env.OYL_SDK_PATH || '/tmp/oyl-sdk'
const sdk = require(`${OYL_SDK_PATH}/lib/index.js`)
const alkanes = require(`${OYL_SDK_PATH}/lib/alkanes/alkanes.js`)
const { mnemonicToAccount, Provider, Signer, getWalletPrivateKeys, tweakSigner } = sdk
const { encodeProtostone, deployCommit, deployReveal, p2tr_ord_reveal } = alkanes
const bitcoin = require(`${OYL_SDK_PATH}/node_modules/bitcoinjs-lib`)
const ecc = require(`${OYL_SDK_PATH}/node_modules/@bitcoinerlab/secp256k1`)
bitcoin.initEccLib(ecc)
const { promisify } = require('util')
const gzip = promisify(require('zlib').gzip)

const MNEMONIC = process.env.MNEMONIC
if (!MNEMONIC) { console.error('MNEMONIC required'); process.exit(1) }

const FEE_BPS = Number(process.env.FEE_BPS || 1500)
const POOL_PANDA = BigInt(process.env.POOL_PANDA || '100000000000000')
const FOUNDER = BigInt(process.env.FOUNDER || '10000000000000')
const TOKEN_NAME = process.env.TOKEN_NAME || 'Panda Strategy'
const TOKEN_SYMBOL = process.env.TOKEN_SYMBOL || 'PANDASTR'
const WASM_PATH = process.env.WASM_PATH || './panda_strategy_token_opt.wasm'
const RPC_URL = process.env.RPC_URL || 'https://mainnet.sandshrew.io/v2/lasereyes'
const FEE_RATE = Number(process.env.FEE_RATE || 5)

const nameBytes = Buffer.from(TOKEN_NAME, 'utf8')
const symbolBytes = Buffer.from(TOKEN_SYMBOL, 'utf8')
const NETWORK = bitcoin.networks.bitcoin
const provider = new Provider({ url: RPC_URL, projectId: '', network: NETWORK, networkType: 'mainnet', version: '' })
const account = mnemonicToAccount({ mnemonic: MNEMONIC, provider, opts: { network: NETWORK } })
const keys = getWalletPrivateKeys({ mnemonic: MNEMONIC, opts: { network: NETWORK } })
const signer = new Signer(NETWORK, {
  taprootPrivateKey: keys.taproot.privateKey,
  segwitPrivateKey: keys.nativeSegwit.privateKey,
  nestedSegwitPrivateKey: keys.nestedSegwit.privateKey,
  legacyPrivateKey: keys.legacy.privateKey,
})
const ADDRESS = account.taproot.address
const ownerPubkey = Buffer.from(ecc.pointFromScalar(Buffer.from(keys.taproot.privateKey.replace(/^0x/, ''), 'hex')).slice(1))

function writeU32LE(n) { const b = Buffer.alloc(4); b.writeUInt32LE(Number(n)); return b }
function writeU128LE(n) {
  const b = Buffer.alloc(16)
  b.writeBigUInt64LE(BigInt(n) & 0xFFFFFFFFFFFFFFFFn, 0)
  b.writeBigUInt64LE(BigInt(n) >> 64n, 8)
  return b
}
function bytesToU128LE(chunk) {
  let v = 0n
  for (let i = 15; i >= 0; i--) v = (v << 8n) | BigInt(chunk[i])
  return v
}

const initData = Buffer.concat([
  ownerPubkey,
  writeU32LE(FEE_BPS),
  writeU128LE(POOL_PANDA),
  writeU128LE(FOUNDER),
  Buffer.from([nameBytes.length]), nameBytes,
  Buffer.from([symbolBytes.length]), symbolBytes,
])
const padded = Buffer.alloc(Math.ceil(initData.length / 16) * 16)
initData.copy(padded)
const initU128s = []
for (let i = 0; i < padded.length; i += 16) initU128s.push(bytesToU128LE(padded.slice(i, i + 16)))
const CELLPACK = [1n, 0n, 0n, ...initU128s]

console.log('PandaStrategy TOKEN deploy (ledger + AMM)')
console.log('Deployer:', ADDRESS)
console.log('Fee bps:', FEE_BPS, 'Pool PANDA:', POOL_PANDA.toString())
console.log('Attach seed DIESEL (2:0) in Initialize reveal tx for pool_diesel')

if (process.env.DRY_RUN === '1') {
  console.log('Protostone:', encodeProtostone({ calldata: CELLPACK, protocolTag: 1n, pointer: 0, refundPointer: 0 }).toString('hex'))
  process.exit(0)
}

const wasmGz = await gzip(readFileSync(WASM_PATH), { level: 9 })
const payload = { body: wasmGz, cursed: false, tags: { contentType: '' } }
const protostone = encodeProtostone({ calldata: CELLPACK, protocolTag: 1n, pointer: 0, refundPointer: 0 })

async function fetchCarrierKeys(address) {
  try {
    const r = await fetch(RPC_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'alkanes_protorunesbyaddress', params: [{ address, protocolTag: '1' }] }) })
    if (!r.ok) return new Set()
    const j = await r.json()
    const keys = new Set()
    for (const op of (j.result?.outpoints || [])) {
      if ((op.balance_sheet?.cached?.balances || []).some(b => BigInt(b.amount || 0) !== 0n))
        keys.add(`${op.outpoint?.txid}:${op.outpoint?.vout}`)
    }
    return keys
  } catch { return new Set() }
}

const scriptPk = bitcoin.address.toOutputScript(ADDRESS, NETWORK).toString('hex')

if (process.env.CONFIRM !== 'yes') { console.log('Re-run with CONFIRM=yes'); process.exit(0) }

const utxoList = await (await fetch(`https://blockstream.info/api/address/${ADDRESS}/utxo`)).json()
const carrierKeys = await fetchCarrierKeys(ADDRESS)
const clean = utxoList.filter(u => !carrierKeys.has(`${u.txid}:${u.vout}`))
const mapped = clean.map(u => ({
  txId: u.txid, outputIndex: u.vout, satoshis: u.value, value: u.value,
  address: ADDRESS, scriptPk, indexed: true, inscriptions: [], runes: {}, alkanes: {}, confirmations: 1,
}))

const tweaked = tweakSigner(signer.taprootKeyPair, { network: NETWORK })
const toXOnly = p => (p.length === 32 ? p : p.slice(1, 33))
const revealScript = Buffer.from(p2tr_ord_reveal(toXOnly(Buffer.from(tweaked.publicKey.toString('hex'), 'hex')), [payload]).script)

const commitResult = await deployCommit({ payload, utxos: mapped, account, provider, feeRate: FEE_RATE, signer, protostone })
console.log('Commit:', commitResult.txId)
const refUtxos = (await (await fetch(`https://blockstream.info/api/address/${ADDRESS}/utxo`)).json())
  .filter(u => !(await fetchCarrierKeys(ADDRESS)).has(`${u.txid}:${u.vout}`))
  .map(u => ({ txId: u.txid, outputIndex: u.vout, satoshis: u.value, value: u.value, address: ADDRESS, scriptPk, indexed: true, inscriptions: [], runes: {}, alkanes: {}, confirmations: 1 }))
const revealResult = await deployReveal({
  payload, utxos: refUtxos, protostone, commitTxId: commitResult.txId, script: commitResult.script,
  account, provider, feeRate: FEE_RATE, signer,
  commitPsbt: bitcoin.Psbt.fromBase64(commitResult.commitPsbt, { network: NETWORK }),
})
console.log('Reveal:', revealResult.txId)
