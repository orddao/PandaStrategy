// get-panda-price.mjs — Read Panda NFT buyback price (DIESEL base units) from token contract.
//
// TOKEN=2:N node get-panda-price.mjs
//
// Opcodes: 25 GetPandaPrice, 26 GetAdminNonce, 24 GetBuybackState (full snapshot)

import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const OYL_SDK_PATH = process.env.OYL_SDK_PATH || '/tmp/oyl-sdk'

const TOKEN = process.env.TOKEN || ''
const m = TOKEN.match(/^(\d+):(\d+)$/)
if (!m) {
  console.error('ERROR: TOKEN must be "BLOCK:TX" (e.g. TOKEN=2:12345)')
  process.exit(1)
}
const TOKEN_BLOCK = BigInt(m[1])
const TOKEN_TX = BigInt(m[2])
const RPC_URL = process.env.SANDSHREW_RPC || process.env.RPC_URL || 'https://mainnet.sandshrew.io/v2/lasereyes'

function u128FromBuf(buf, off = 0) {
  if (buf.length < off + 16) return 0n
  return buf.readBigUInt64LE(off) | (buf.readBigUInt64LE(off + 8) << 64n)
}

async function simulate(opcode) {
  const r = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'alkanes_simulate',
      params: [{
        alkaneId: { block: TOKEN_BLOCK.toString(), tx: TOKEN_TX.toString() },
        target: { block: TOKEN_BLOCK.toString(), tx: TOKEN_TX.toString() },
        inputs: [String(opcode)],
        pointer: 0,
        refundPointer: 0,
        vout: 0,
        data: '0x',
      }],
    }),
  })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const j = await r.json()
  if (j.error) throw new Error(j.error.message || JSON.stringify(j.error))
  const hex = (j.result?.execution?.data || '').replace(/^0x/i, '')
  return Buffer.from(hex, 'hex')
}

const priceBuf = await simulate(25)
const price = u128FromBuf(priceBuf, 0)

console.log('PandaStrategy token:', `${TOKEN_BLOCK}:${TOKEN_TX}`)
console.log('Panda buyback price (base units DIESEL):', price.toString())
if (price === 0n) {
  console.log('Status: buyback DISABLED (owner must SetPandaPrice)')
} else {
  console.log('Status: buyback ENABLED — 1 Panda pays', price.toString(), 'DIESEL base units')
}

if (process.env.FULL === '1') {
  const full = await simulate(24)
  console.log('\nFull buyback state (opcode 24):')
  console.log('  panda_price   :', u128FromBuf(full, 0).toString())
  console.log('  fee_pandrastr :', u128FromBuf(full, 16).toString())
  console.log('  pandas_bought :', u128FromBuf(full, 32).toString())
  console.log('  pool_diesel   :', u128FromBuf(full, 48).toString())
  console.log('  pool_panda    :', u128FromBuf(full, 64).toString())
  const nonceBuf = await simulate(26)
  if (nonceBuf.length >= 8) {
    console.log('  admin_nonce   :', nonceBuf.readBigUInt64LE(0).toString())
  }
}
