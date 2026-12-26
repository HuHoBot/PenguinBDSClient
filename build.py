#!/usr/bin/env python3
"""
HuHoBotPenguin v2 构建脚本：单核心插件 + 可选官方附属插件，分别产出独立 zip。

用法：
    python build.py                构建全部
    python build.py core           仅核心插件
    python build.py ai             仅 AI 插件
    python build.py webui          仅 WebUI 插件

输出：
    dist/HuHoBotPenguin-LLSE-<version>.zip
        核心包顶层目录 = manifest.json 的 name（HuHoBotPenguin-LLSE/），解压到 plugins/ 即得到同名插件目录
    dist/addons/HuHoBotAI-<version>.zip
        附属插件包保留自身顶层目录：huhobot-ai/...
    dist/addons/HuHoBotWebUI-<version>.zip
        附属插件包保留自身顶层目录：huhobot-webui/...

强调：采用显式白名单复制，绝不把 config.json、data/、密钥、日志或测试夹具打进发行包。
"""

import json
import os
import shutil
import sys
import tempfile
import zipfile

REPO_ROOT = os.path.dirname(os.path.abspath(__file__))
DIST_DIR = os.path.join(REPO_ROOT, "dist")


def read_json(rel):
    with open(os.path.join(REPO_ROOT, rel), "r", encoding="utf-8") as f:
        return json.load(f)


def write_zip(zip_path, src_dir):
    os.makedirs(os.path.dirname(zip_path), exist_ok=True)
    count = 0
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as z:
        for root, dirs, files in os.walk(src_dir):
            dirs.sort()
            for fn in sorted(files):
                full = os.path.join(root, fn)
                arc = os.path.relpath(full, src_dir).replace("\\", "/")
                z.write(full, arc)
                count += 1
    print("  {0}: {1} files, {2:,} bytes".format(os.path.basename(zip_path), count, os.path.getsize(zip_path)))


def build_core():
    manifest = read_json("manifest.json")
    version = manifest["version"]
    archive_root = manifest["name"]
    if not archive_root or "/" in archive_root or "\\" in archive_root or archive_root in (".", ".."):
        raise ValueError("manifest.json 的 name 不能用作目录名")
    name = "HuHoBotPenguin-LLSE-{0}.zip".format(version)
    with tempfile.TemporaryDirectory(prefix="huhobot-core-") as tmp:
        stage = os.path.join(tmp, "stage")
        core = os.path.join(stage, archive_root)
        os.makedirs(core)
        # 显式白名单
        for f in ["main.js", "config.js", "manifest.json", "LICENSE"]:
            shutil.copy2(os.path.join(REPO_ROOT, f), os.path.join(core, f))
        shutil.copytree(os.path.join(REPO_ROOT, "lib"), os.path.join(core, "lib"))
        if os.path.isfile(os.path.join(REPO_ROOT, "README.md")):
            shutil.copy2(os.path.join(REPO_ROOT, "README.md"), os.path.join(core, "README.md"))
        md = os.path.join(REPO_ROOT, "Markdown")
        if os.path.isdir(md):
            shutil.copytree(md, os.path.join(core, "Markdown"))
        tools = os.path.join(REPO_ROOT, "tools")
        if os.path.isdir(tools):
            shutil.copytree(tools, os.path.join(core, "tools"))
        docs = os.path.join(REPO_ROOT, "docs")
        if os.path.isdir(docs):
            shutil.copytree(docs, os.path.join(core, "docs"))
        # 运行时自动创建的目录不预置任何插件
        write_zip(os.path.join(DIST_DIR, name), stage)
    return name


def build_addon(kind):
    if kind == "ai":
        src = os.path.join(REPO_ROOT, "addons", "huhobot-ai")
        manifest = read_json("addons/huhobot-ai/addon.json")
        zip_name = "HuHoBotAI-{0}.zip".format(manifest["version"])
    elif kind == "webui":
        src = os.path.join(REPO_ROOT, "addons", "huhobot-webui")
        manifest = read_json("addons/huhobot-webui/addon.json")
        zip_name = "HuHoBotWebUI-{0}.zip".format(manifest["version"])
    else:
        raise ValueError(kind)
    with tempfile.TemporaryDirectory(prefix="huhobot-addon-") as tmp:
        folder = os.path.join(tmp, manifest["id"])
        shutil.copytree(src, folder)
        write_zip(os.path.join(DIST_DIR, "addons", zip_name), tmp)
    return zip_name


def main():
    os.makedirs(DIST_DIR, exist_ok=True)
    target = sys.argv[1].lower() if len(sys.argv) > 1 else "all"
    if target not in ("all", "core", "ai", "webui"):
        print("未知目标: {0}（可选: all, core, ai, webui）".format(target))
        sys.exit(1)
    print("Building HuHoBotPenguin v2 (core + official addons)...")
    if target in ("all", "core"):
        core_manifest = read_json("manifest.json")
        print("Core v{0}".format(core_manifest["version"]))
        build_core()
    for kind in ("ai", "webui"):
        if target in ("all", kind):
            m = read_json("addons/huhobot-{0}/addon.json".format(kind))
            print("{0} v{1}".format(m["name"], m["version"]))
            build_addon(kind)
    print("Done.")


if __name__ == "__main__":
    main()
