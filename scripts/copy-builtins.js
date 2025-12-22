#!/usr/bin/env node
/* Copy wake builtin Python assets into dist for packaging. */
const fs = require('fs');
const path = require('path');

const srcDir = path.resolve(__dirname, '../src/templates/wake/builtins');
const dstDir = path.resolve(__dirname, '../dist/templates/wake/builtins');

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

copyRecursive(srcDir, dstDir);
