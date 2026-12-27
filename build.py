#!/usr/bin/env python3
"""
HuHoBotPenguin v2 构建脚本：单核心插件 + 可选官方附属插件，分别产出独立 zip。

用法：
    python build.py                构建全部
    python build.py core           仅核心插件
    python build.py ai             仅 AI 插件
    python build.py webui          仅 WebUI 插件
    python build.py all --check-tag v2.0.1   发布前校验版本/tag 一致性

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
import re
import shutil
import sys
import tempfile
import tomllib
import zipfile

REPO_ROOT = os.path.dirname(os.path.abspath(__file__))
DIST_DIR = os.path.join(REPO_ROOT, "dist")
EXPECTED_LIP_ID = "github.com/HuHoBot/PenguinBDSClient"


def read_json(rel):
    with open(os.path.join(REPO_ROOT, rel), "r", encoding="utf-8") as f:
        return json.load(f)


def validate_release_versions(check_tag=None):
    """校验核心各版本来源、lip.toml 与 CHANGELOG；发布时可额外校验 Git tag。"""
    errors = []
    manifest = read_json("manifest.json")
    version = str(manifest.get("version", ""))
    package = read_json("package.json")
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?", version):
        errors.append("manifest.json version 不是合法 SemVer: " + repr(version))
    if str(package.get("version", "")) != version:
        errors.append("package.json version ({0}) != manifest.json version ({1})".format(package.get("version"), version))
    try:
        with open(os.path.join(REPO_ROOT, "lip.toml"), "rb") as f:
            lip = tomllib.load(f)
        if lip.get("format") != 4:
            errors.append("lip.toml format 必须为 4")
        if lip.get("id") != EXPECTED_LIP_ID:
            errors.append("lip.toml id ({0}) != {1}".format(lip.get("id"), EXPECTED_LIP_ID))
        if str(lip.get("version", "")) != version:
            errors.append("lip.toml version ({0}) != manifest.json version ({1})".format(lip.get("version"), version))
        logo = str(lip.get("info", {}).get("logo", ""))
        if not logo.startswith("https://"):
            errors.append("lip.toml info.logo 必须是 https:// 图片地址")
        entries = lip.get("variants", {}).get("", [])
        urls = []
        for entry in entries if isinstance(entries, list) else []:
            for asset in entry.get("assets", []):
                urls.extend(asset.get("urls", []))
        expected_asset = "HuHoBotPenguin-LLSE-{{version}}.zip"
        if not any(expected_asset in u and "releases/download/v{{version}}/" in u for u in urls):
            errors.append("lip.toml 核心资源 URL 应指向 releases/download/v{{version}}/" + expected_asset)
    except FileNotFoundError:
        errors.append("缺少 lip.toml")
    except tomllib.TOMLDecodeError as e:
        errors.append("lip.toml 解析失败: " + str(e))
    try:
        with open(os.path.join(REPO_ROOT, "CHANGELOG.md"), "r", encoding="utf-8") as f:
            changelog = f.read()
        m = re.search(r"^## \[([^\]]+)\] - \d{4}-\d{2}-\d{2}\s*$", changelog, re.M)
        if not m or m.group(1) != version:
            errors.append("CHANGELOG.md 最新版本条目 ({0}) 与核心版本 ({1}) 不一致".format(m.group(1) if m else "缺失", version))
    except FileNotFoundError:
        errors.append("缺少 CHANGELOG.md")
    if check_tag is not None and check_tag != "v" + version:
        errors.append("Git tag ({0}) 必须等于 v{1}".format(check_tag, version))
    if errors:
        for e in errors:
            print("版本校验失败: " + e, file=sys.stderr)
        raise SystemExit(1)
    print("版本一致性校验通过: core=v{0}, lip=github.com/HuHoBot/PenguinBDSClient, tag={1}".format(
        version, check_tag if check_tag is not None else "(未指定)"))
    return version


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
    args = sys.argv[1:]
    target = "all"
    check_tag = None
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--check-tag":
            if i + 1 >= len(args):
                print("--check-tag 需要 tag 值，例如 --check-tag v2.0.1", file=sys.stderr)
                sys.exit(1)
            check_tag = args[i + 1]
            i += 2
            continue
        if target != "all" or a.lower() not in ("all", "core", "ai", "webui"):
            print("未知参数: {0}（目标可选: all, core, ai, webui；发布校验用 --check-tag <tag>）".format(a))
            sys.exit(1)
        target = a.lower()
        i += 1
    if target not in ("all", "core", "ai", "webui"):
        print("未知目标: {0}（可选: all, core, ai, webui）".format(target))
        sys.exit(1)
    validate_release_versions(check_tag)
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
