#!/usr/bin/env python3
"""入库前脱敏闸（AGENTS.md 规则 1）——只扫本次暂存的新增行。

用法：python3 tools/desens-scan.py [--selftest]
命中即 exit 1（lefthook pre-commit 调用）。范围：凭据值、私钥块。
非凭据类机器标识（内网地址 / 本机用户目录 / 个人号码等）不在此闸——本仓测试夹具与
基线文档里这类字面量大量存在，纳入会把真信号淹没在误报里（见 ADR-034）。
豁免：本脚本（规则自身含样本）与 package-lock.json。
"""
import re
import subprocess
import sys

SKIP_FILES = ('tools/desens-scan.py', 'apps/desktop/package-lock.json')

TOKEN = re.compile(
    r'(?i)(?:'
    r'\bsk-ant-[A-Za-z0-9_-]{20,}'
    r'|\bsk-proj-[A-Za-z0-9_-]{20,}'
    r'|\bsk[-_][A-Za-z0-9]{20,}'
    r'|\bgh[pousr]_[A-Za-z0-9]{16,}'
    r'|\bglpat-[A-Za-z0-9_-]{16,}'
    r'|\bxox[bpars]-[A-Za-z0-9-]{16,}'
    r'|github_pat_[A-Za-z0-9_]{16,}'
    r'|AKIA[0-9A-Z]{12,}'
    r'|AIza[0-9A-Za-z_-]{20,}'
    r'|Bearer\s+[A-Za-z0-9._-]{20,}'
    # 键名 = "值" 形态：值以 / ~ 盘符开头的是路径不是凭据
    r'|(?:api[_-]?key|client[_-]?secret|secret|passwd|password|access[_-]?token|refresh[_-]?token)'
    r'\s*[:=＝]\s*["\x27](?!(?:/|~|[A-Za-z]:[\\/]))[A-Za-z0-9+/._-]{12,}["\x27]'
    r')'
)
PRIVATE_KEY = re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----')
# 凭据类命中要压掉误报：环境变量引用与占位符不是值
BENIGN = re.compile(
    r'(?i)(your[-_ ]?key[-_ ]?here|<[^>]+>|\$\{?[A-Z_][A-Z0-9_]*\}?'
    r'|process\.env\.[A-Z_]+|os\.environ|getenv|\bundefined\b|\bnull\b|placeholder|示例|占位'
    r'|should-not-leak|not[-_ ]?a[-_ ]?real'
    r'|(?<![A-Za-z0-9])(?:dummy|fake|example|sample)(?![A-Za-z0-9]))'
)
PATTERNS = [('凭据值', TOKEN), ('私钥块', PRIVATE_KEY)]


def scan_text(text):
    out = []
    for cat, rx in PATTERNS:
        for m in rx.finditer(text):
            if cat == '凭据值' and BENIGN.search(m.group(0)):
                continue
            out.append((cat, m.group(0)))
    return out


def parse_added_lines(diff):
    """从 unified diff（-U0）解析新增行：(路径, 新文件行号, 行文本)。"""
    entries = []
    cur, in_hunk, lineno = None, False, 0
    for line in diff.splitlines():
        if line.startswith('diff --git '):
            cur, in_hunk = None, False
            continue
        if not in_hunk and line.startswith('+++ b/'):
            cur = line[6:].strip()
            if cur in SKIP_FILES:
                cur = None
            continue
        if line.startswith('@@'):
            m = re.search(r'\+(\d+)', line)
            lineno = int(m.group(1)) if m else lineno
            in_hunk = True
            continue
        if in_hunk and cur and line.startswith('+'):
            entries.append((cur, lineno, line[1:]))
            lineno += 1
    return entries


def staged_added_lines():
    proc = subprocess.run(
        ['git', 'diff', '--cached', '-U0', '--diff-filter=ACMR'],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        print(f'脱敏闸无法读取暂存差异：{proc.stderr.strip()}', file=sys.stderr)
        return None
    hits = []
    for path, lineno, text in parse_added_lines(proc.stdout):
        for cat, s in scan_text(text):
            hits.append((path, lineno, cat, s))
    return hits


def mask(s):
    s = s.replace('\n', ' ')
    return f'【已掩码，{len(s)} 字符】'


def selftest():
    assert PATTERNS, '模式表为空'
    bad = [
        '-----BEGIN RSA PRIVATE KEY-----',
        'sk-' + 'A' * 24,
        'sk-ant-' + 'A' * 24,
        'ghp_' + 'A' * 24,
        'github_pat_' + 'A' * 24,
        'AKIA' + 'A' * 16,
        'Bearer ' + 'A' * 24,
        'api_key = "' + 'AbCdEf123456' + '"',
        'password＝"' + 'AbCdEf123456' + '"',
    ]
    good = [
        'api_key = process.env.API_KEY',
        'api_key = os.environ["API_KEY"]',
        'api_key = "${API_KEY}"',
        'your-key-here',
        'api_key = "<your-key>"',
        'sk-invalid-key-for-test',
        "const secret = '/tmp/nf-unit-tools-read-escape-secret.txt'",
        "NEONFORGE_API_KEY: 'dummy-key-for-tests'",
        "api_key = 'app-key-should-not-leak'",
        "api_key = 'not-a-real-credential'",
        "api_key = 'placeholder-value-123'",
        "api_key = 'your-key-here'",
        '-----BEGIN PUBLIC KEY-----',
        'const secret = undefined',
    ]
    for s in bad:
        assert scan_text(s), f'漏检：{s}'
    for s in good:
        assert not scan_text(s), f'误报：{s}'

    sample_diff = (
        'diff --git a/src/a.ts b/src/a.ts\n'
        '--- a/src/a.ts\n'
        '+++ b/src/a.ts\n'
        '@@ -1,1 +1,2 @@\n'
        "-const old = 'sk-" + 'A' * 24 + "'\n"
        '+const ok = process.env.KEY\n'
        '+const leaked = \'api_key = "AbCdEf123456"\'\n'
        '@@ -10,0 +12,1 @@\n'
        '+const x = "hello"\n'
        'diff --git a/tools/desens-scan.py b/tools/desens-scan.py\n'
        '--- a/tools/desens-scan.py\n'
        '+++ b/tools/desens-scan.py\n'
        '@@ -0,0 +1,1 @@\n'
        '+# sk-' + 'A' * 24 + '\n'
    )
    entries = parse_added_lines(sample_diff)
    assert [(p, n) for p, n, _ in entries] == [
        ('src/a.ts', 1),
        ('src/a.ts', 2),
        ('src/a.ts', 12),
    ], entries
    assert entries[0][2] == 'const ok = process.env.KEY', entries
    hits = [(p, n, cat) for p, n, t in entries for cat, _ in scan_text(t)]
    assert hits == [('src/a.ts', 2, '凭据值')], hits
    assert mask('sk-' + 'A' * 24) == '【已掩码，27 字符】'
    print(f'selftest ok：正例 {len(bad)} 全中，负例 {len(good)} 全不误报，diff 解析 ok')
    return 0


def main():
    if '--selftest' in sys.argv:
        return selftest()
    hits = staged_added_lines()
    if hits is None:
        return 2
    if not hits:
        return 0
    print(f'脱敏闸拦下 {len(hits)} 处（AGENTS.md 规则 1：凭据只引用环境变量或本机凭据文件路径，不写值）：\n')
    for f, ln, cat, s in hits[:20]:
        print(f'  {f}:{ln}  [{cat}]  {mask(s)}')
    if len(hits) > 20:
        print(f'  …另 {len(hits) - 20} 处')
    print('\n改法：凭据改为环境变量或本机凭据文件引用（如 process.env.X / 占位符）；'
          '误报可在 tools/desens-scan.py 的 BENIGN 里补白名单（理由记入 ADR-034）。')
    return 1


if __name__ == '__main__':
    sys.exit(main())
