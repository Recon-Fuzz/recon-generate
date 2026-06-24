#!/usr/bin/env node
/* Copy builtin assets (wake Python helpers + operator Solidity framework) into dist for packaging. */
const fs = require('fs');
const path = require('path');

function copyRecursive(src, dst) {
    if (!fs.existsSync(src)) return;
    const stat = fs.statSync(src);
    if (stat.isDirectory()) {
        fs.mkdirSync(dst, { recursive: true });
        for (const entry of fs.readdirSync(src)) {
            copyRecursive(path.join(src, entry), path.join(dst, entry));
        }
    } else {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
    }
}

const builtinDirs = ['templates/wake/builtins', 'templates/operator/builtins'];
for (const rel of builtinDirs) {
    copyRecursive(
        path.resolve(__dirname, '../src', rel),
        path.resolve(__dirname, '../dist', rel),
    );
}
