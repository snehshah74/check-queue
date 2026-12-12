'use strict';
// Builds docs/ for GitHub Pages or any static host. All the rules run in the browser; the agent card talks to a backend if one is set.
const fs = require('fs'), path = require('path');
const rd = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
const wrap = (name, src, req) => 'const ' + name + '=(function(){const module={exports:{}};const exports=module.exports;' + (req || '') + src + '\n;return module.exports})();\n';
const bundle = wrap('DOMAIN', rd('lib/domain.js')) + wrap('AGENT', rd('lib/agent.js'), 'const require=function(n){return /domain/.test(n)?DOMAIN:{makeClient:function(){throw new Error("no model in the browser")}}};');
let html = rd('public/index.html'); if (!html.includes('/*BUNDLE*/')) throw new Error('marker missing');
html = html.replace('/*BUNDLE*/', () => bundle);
fs.mkdirSync(path.join(__dirname, 'docs'), { recursive: true });
fs.writeFileSync(path.join(__dirname, 'docs/index.html'), html); fs.writeFileSync(path.join(__dirname, 'docs/.nojekyll'), '');
const cf = path.join(__dirname, 'docs/config.js');
if (!fs.existsSync(cf)) fs.writeFileSync(cf, '// Set apiBase to your deployed backend (Cloudflare Worker, Render, etc.) so this page can run the agent and load live data.\nwindow.APP_CONFIG = { apiBase: "" };\n');
console.log('built docs/ (' + Math.round(html.length / 1024) + ' KB)');
