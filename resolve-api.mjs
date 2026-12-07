// Try to find the default API base
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const sdkPath = require.resolve('@selfxyz/agent-sdk');
const fs = require('fs');
const distDir = sdkPath.replace('/dist/index.js', '/dist');
const files = fs.readdirSync(distDir);
console.log('Dist files:', files.filter(f => f.includes('registration') || f.includes('api') || f.includes('config')));
