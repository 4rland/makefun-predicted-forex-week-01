// Sandbox entrypoint for the Kestrel Carry Ladder entry (make.fun program/v1, Node 22, stdlib only).
// The grader stages the bind file at /bot/PREDICTED.json and runs this offline, twice: both runs must
// leave byte-identical /output/PREDICTED.json. Live trading happens in node/trader.mjs on our own host,
// never here.

import { copyFileSync, readFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const source = join(botDir, 'PREDICTED.json');
const target = join(outDir, 'PREDICTED.json');

mkdirSync(outDir, { recursive: true });

// Only a bind file that could be the one we signed may be handed on: it has to parse, name the agent
// handle, carry the resting bind order and its signed receipt, and use the mf1 nonce format.
const text = readFileSync(source, 'utf8');
const bind = JSON.parse(text);
if (typeof bind.handle !== 'string' || bind.handle.length === 0) {
  throw new Error('PREDICTED.json carries no agent handle');
}
const order = bind.order;
if (!order || typeof order !== 'object' || typeof order.client_order_id !== 'string') {
  throw new Error('PREDICTED.json carries no resting bind order');
}
if (!/^mf1:[a-z2-7]{40}$/.test(order.client_order_id)) {
  throw new Error('bind order id is not an mf1:<40 base32> nonce');
}
const receipt = bind.receipt;
if (!receipt || typeof receipt !== 'object' || typeof receipt.signature !== 'string' || receipt.signature.length === 0) {
  throw new Error('PREDICTED.json carries no signed receipt');
}

copyFileSync(source, target);
const bytes = statSync(target).size;
if (bytes !== Buffer.byteLength(text, 'utf8')) {
  throw new Error('PREDICTED.json did not copy whole');
}
console.log(`staged PREDICTED.json for @${bind.handle} (${bytes} bytes)`);
