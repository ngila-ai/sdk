#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)));
console.log(process.argv.includes('--version') ? version : `ngila ${version}\nhttps://ngila.ai`);
