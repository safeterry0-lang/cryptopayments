// Bundles qrcode-generator into a classic browser script (no external requests).
import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';

mkdirSync('public/vendor', { recursive: true });
await build({
  entryPoints: ['node_modules/qrcode-generator/dist/qrcode.js'],
  bundle: true,
  format: 'iife',
  globalName: 'QRCodeLib',
  minify: true,
  outfile: 'public/vendor/qr.js',
});
console.log('Built public/vendor/qr.js');
