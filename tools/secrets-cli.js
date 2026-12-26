#!/usr/bin/env node
'use strict';

/**
 * 运维工具：查看/轮换加密凭据库主密钥。
 *
 * 用法（在插件目录或服务器宿主机上运行）：
 *   node tools/secrets-cli.js status [--base <插件目录>]
 *   node tools/secrets-cli.js rotate --base <插件目录> --new-key-file <新密钥文件>
 *   HUHOBOT_NEW_MASTER_KEY=<base64 32字节> node tools/secrets-cli.js rotate --base <插件目录>
 *
 * 旧密钥来源与插件运行时一致：HUHOBOT_MASTER_KEY / HUHOBOT_MASTER_KEY_FILE / 用户级密钥文件。
 * rotate 只重写 data/secrets.v1.json（原子替换）；之后请把运行时指向新密钥并妥善备份，
 * 否则插件会因主密钥不匹配而进入锁定状态（不会丢失密文，也不会回退明文）。
 */

const fs = require('fs');
const path = require('path');
const {
    loadOrCreateMasterKey, SecretBox, SecretVault, defaultMasterKeyPath, KEY_ENV
} = require('../lib/secure-store');

function parseArgs(argv) {
    const out = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--base') out.base = argv[++i];
        else if (a === '--new-key-file') out.newKeyFile = argv[++i];
        else out._.push(a);
    }
    return out;
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    const cmd = args._[0] || 'status';
    const base = path.resolve(args.base || process.cwd());
    const vaultFile = path.join(base, 'data', 'secrets.v1.json');
    if (!fs.existsSync(vaultFile)) {
        console.error('未找到凭据库：' + vaultFile + '（--base 应指向插件根目录）');
        process.exit(1);
    }
    const oldInfo = loadOrCreateMasterKey({ allowCreate: false });
    const oldBox = new SecretBox(oldInfo.key);
    const vault = new SecretVault({ file: vaultFile, box: oldBox });

    if (cmd === 'status') {
        const namespaces = {};
        for (const id of Object.keys(vault._entries)) {
            const ns = id.slice(0, id.indexOf('/'));
            namespaces[ns] = (namespaces[ns] || 0) + 1;
        }
        console.log(JSON.stringify({
            vault: vaultFile,
            keySource: oldInfo.source,
            keyFile: oldInfo.path,
            keyFingerprint: oldBox.fingerprint,
            encryptedEntries: Object.keys(vault._entries).length,
            namespaces
        }, null, 2));
        return;
    }

    if (cmd === 'rotate') {
        let newInfo;
        if (process.env.HUHOBOT_NEW_MASTER_KEY) {
            newInfo = loadOrCreateMasterKey({ env: { [KEY_ENV]: process.env.HUHOBOT_NEW_MASTER_KEY }, allowCreate: false });
        } else if (args.newKeyFile) {
            const target = path.resolve(args.newKeyFile);
            if (oldInfo.path && path.resolve(oldInfo.path) === target) {
                console.error('新密钥文件不能与当前主密钥文件相同；请先生成/指定一个新的密钥文件。');
                process.exit(1);
            }
            newInfo = loadOrCreateMasterKey({ env: {}, keyFile: target });
        } else {
            console.error('rotate 需要 --new-key-file <新密钥文件> 或环境变量 HUHOBOT_NEW_MASTER_KEY');
            process.exit(1);
        }
        const newBox = new SecretBox(newInfo.key);
        if (newBox.fingerprint === oldBox.fingerprint) {
            console.error('新旧主密钥相同，无需轮换。');
            process.exit(1);
        }
        vault.rotate(newBox);
        console.log('已使用新主密钥重新加密 ' + Object.keys(vault._entries).length + ' 条凭据。');
        console.log('新密钥来源：' + newInfo.source + (newInfo.path ? '（' + newInfo.path + '）' : ''));
        console.log('请立即更新服务器运行环境的 HUHOBOT_MASTER_KEY / HUHOBOT_MASTER_KEY_FILE，并备份新密钥。');
        console.log('若丢失新密钥，QQ Secret / API Key 只能重新扫码或重新填写，加密的 AI 上下文与状态也只能重建。');
        return;
    }

    console.error('未知命令：' + cmd + '（可选 status、rotate）');
    process.exit(1);
}

try { main(); } catch (e) {
    console.error('失败：' + (e && e.message || e));
    process.exit(1);
}
