// set-panda-price.mjs — Owner-signed SetPandaPrice (opcode 8).
//
// MNEMONIC="..." TOKEN=2:N PANDA_PRICE_DIESEL=100000000 node set-panda-price.mjs
// PANDA_PRICE_DIESEL=0 disables buyback.
//
// Add CONFIRM=yes to broadcast.

import { createRequire } from 'module'
import crypto from 'node:crypto'

const require = createRequire(import.meta.url)
const OYL_SDK_PATH = process.env.OYL_SDK_PATH || '/tmp/oyl-sdk'

let sdk
try {
  sdk = require(`${OYL_SDK_PATH}/lib/index.js`)
} catch (e) {
  console.error(`ERROR: oyl-sdk not found at ${OYL_SDK_PATH}`)
  process.exit(1)
}
const alkanes = require(`${OYL_SDK_PATH}/lib/alkanes/alkanes.js`)
const { mnemonicToAccount, Provider, Signer, getWalletPrivateKeys } = sdk
const { encodeProtostone, execute } = alkanes

const bitcoin = require(`${OYL_SDK_PATH}/node_modules/bitcoinjs-lib`)
const ecc = require(`${OYL_SDK_PATH}/node_modules/@bitcoinerlab/secp256k1`)
bitcoin.initEccLib(ecc)
const { schnorr } = require(`${OYL_SDK_PATH}/node_modules/@noble/curves/secp256k1.js`)

const MNEMONIC = process.env.MNEMONIC
if (!MNEMONIC) {
  console.error('ERROR: MNEMONIC required')
  process.exit(1)
}

const TOKEN = process.env.TOKEN || ''
const tm = TOKEN.match(/^(\d+):(\d+)$/)
if (!tm) {
  console.error('ERROR: TOKEN must be "BLOCK:TX"')
  process.exit(1)
}
const TOKEN_BLOCK = BigInt(tm[1])
const TOKEN_TX = BigInt(tm[2])

const PANDA_PRICE = BigInt(process.env.PANDA_PRICE_DIESEL ?? process.env.PANDA_PRICE ?? '0')
const RPC_URL = process.env.SANDSHREW_RPC || process.env.RPC_URL || 'https://mainnet.sandshrew.io/v2/lasereyes'
const FEE_RATE = Number(process.env.FEE_RATE || 5)
const CONFIRM = process.env.CONFIRM === 'yes'
const DOMAIN = 'PSTR_PANDAPRICE'
const OPCODE = 8n

function u64le(n) {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(n))
  return b
}
function u128le(n) {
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
function bufToU128Array(buf) {
  const out = []
  for (let i = 0; i < buf.length; i += 16) {
    const chunk = Buffer.alloc(16)
    buf.copy(chunk, 0, i, Math.min(i + 16, buf.length))
    out.push(bytesToU128LE(chunk))
  }
  return out
}

async function rpc(method, params) {
  const r = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  if (!r.ok) throw new Error(`${method}: HTTP ${r.status}`)
  const j = await r.json()
  if (j.error) throw new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`)
  return j.result
}

async function simulate(opcode, ...extra) {
  const inputs = [String(opcode), ...extra.map(String)]
  const res = await rpc('alkanes_simulate', [{
    alkaneId: { block: TOKEN_BLOCK.toString(), tx: TOKEN_TX.toString() },
    target: { block: TOKEN_BLOCK.toString(), tx: TOKEN_TX.toString() },
    inputs,
    pointer: 0,
    refundPointer: 0,
    vout: 0,
    data: '0x',
  }])
  const hex = (res?.execution?.data || '').replace(/^0x/i, '')
  return Buffer.from(hex, 'hex')
}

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
const PUBKEY_X = account.taproot.pubkey.length === 66
  ? account.taproot.pubkey.slice(2)
  : account.taproot.pubkey
const OWNER_PRIV = Buffer.from(keys.taproot.privateKey.replace(/^0x/, ''), 'hex')
const OWNER_PUB = Buffer.from(PUBKEY_X, 'hex')

console.log('SetPandaPrice')
console.log('Token   :', `${TOKEN_BLOCK}:${TOKEN_TX}`)
console.log('Owner   :', ADDRESS)
console.log('New price (DIESEL base units):', PANDA_PRICE.toString())

const priceNow = await simulate(25)
const curPrice = priceNow.length >= 16
  ? priceNow.readBigUInt64LE(0) | (priceNow.readBigUInt64LE(8) << 64n)
  : 0n
console.log('Current price:', curPrice.toString())

const nonceBuf = await simulate(26)
if (nonceBuf.length < 8) throw new Error('GetAdminNonce failed — is this a PandaStrategy token?')
const adminNonce = nonceBuf.readBigUInt64LE(0)
console.log('Admin nonce:', adminNonce.toString())

const action = u128le(PANDA_PRICE)
const digest = crypto.createHash('sha256')
  .update(Buffer.from(DOMAIN, 'utf8'))
  .update(u128le(TOKEN_BLOCK))
  .update(u128le(TOKEN_TX))
  .update(u64le(adminNonce))
  .update(action)
  .digest()

const sig = Buffer.from(schnorr.sign(digest, OWNER_PRIV))
if (!schnorr.verify(sig, digest, OWNER_PUB)) {
  throw new Error('local signature verify failed')
}

// owner(32) || sig(64) || nonce(8) || price(16)
const payload = Buffer.concat([OWNER_PUB, sig, u64le(adminNonce), action])
const argU128s = bufToU128Array(payload)
const calldata = [TOKEN_BLOCK, TOKEN_TX, OPCODE, ...argU128s]
const protostone = encodeProtostone({
  protocolTag: 1n,
  calldata,
  pointer: 0,
  refundPointer: 0,
})

console.log('\nSignature OK')
console.log('Protostone calldata opcodes:', calldata.slice(0, 4).map(String).join(', '), '+ payload')

if (!CONFIRM) {
  console.log('\nDry run — re-run with CONFIRM=yes to broadcast')
  process.exit(0)
}

async function fetchCarrierKeys(address) {
  try {
    const j = await rpc('alkanes_protorunesbyaddress', [{ address, protocolTag: '1' }])
    const keys = new Set()
    for (const op of (j?.outpoints || [])) {
      if ((op.balance_sheet?.cached?.balances || []).some(b => BigInt(b.amount || 0) !== 0n)) {
        keys.add(`${op.outpoint?.txid}:${op.outpoint?.vout}`)
      }
    }
    return keys
  } catch {
    return new Set()
  }
}

const scriptPk = bitcoin.address.toOutputScript(ADDRESS, NETWORK).toString('hex')
const utxoList = await (await fetch(`https://blockstream.info/api/address/${ADDRESS}/utxo`)).json()
const carrierKeys = await fetchCarrierKeys(ADDRESS)
const utxos = utxoList
  .filter(u => !carrierKeys.has(`${u.txid}:${u.vout}`))
  .map(u => ({
    txId: u.txid,
    outputIndex: u.vout,
    satoshis: u.value,
    value: u.value,
    address: ADDRESS,
    scriptPk,
    indexed: true,
    inscriptions: [],
    runes: {},
    alkanes: {},
    confirmations: 1,
  }))

if (!utxos.length) throw new Error(`no clean UTXOs at ${ADDRESS}`)

const result = await execute({
  protostone,
  utxos,
  account,
  provider,
  feeRate: FEE_RATE,
  signer,
})

console.log('\nBroadcast OK')
console.log('TxID:', result?.txId || result?.txid || JSON.stringify(result))
