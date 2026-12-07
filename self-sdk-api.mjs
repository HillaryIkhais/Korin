import fs from 'fs';
const pkgPath = new URL('../package.json', import.meta.resolve('@selfxyz/agent-sdk'));
console.log('pkgPath:', pkgPath);
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
console.log('Main:', pkg.main);
console.log('Type:', pkg.type);
