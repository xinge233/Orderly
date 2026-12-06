#requires -Version 5.1
# 用途：
#   为根目录 ai/ 服务准备 Python 3.14 隔离环境，并在依赖清单变化后同步安装依赖。
#
# 输入：
#   读取 ai/pyproject.toml、ai/requirements.txt。
#   -Wheelhouse 指定离线 wheel 目录，只从该目录安装且不访问包索引；
#   省略时沿用普通联网开发安装。
#   -VenvRoot 指定仓库内虚拟环境目录；离线验证使用临时目录，默认 ai/.venv。
#   -CheckOnly 检查解释器及源码绑定，不安装依赖或修改文件。
#
# 副作用：
#   可能创建 ai/.venv，重新绑定迁移后的 editable 源码，并写入依赖指纹文件。
#   解释器损坏时先保留旧环境的同级备份，再创建新环境。
#   普通模式可能联网升级 pip；Wheelhouse 模式不升级 pip 且禁止联网解析。
#   成功时只向标准输出返回虚拟环境 python.exe 的路径，供调用方继续使用。
#
# 安全边界：
#   所有环境文件都位于仓库内，默认 ai/.venv。Wheelhouse 必须位于仓库内且包含平台 wheel；
#   脚本不读取 API Key，不把凭据写入标记文件或日志；安装失败必须抛错，避免调用方误用半成品环境。

[CmdletBinding()]
param(
    [string]$Wheelhouse,
    [string]$VenvRoot,
    [switch]$CheckOnly
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$aiRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$repoRoot = (Resolve-Path (Join-Path $aiRoot "..")).Path
$venvRoot = if ([string]::IsNullOrWhiteSpace($VenvRoot)) {
    Join-Path $aiRoot ".venv"
}
else {
    [System.IO.Path]::GetFullPath(
        $(if ([System.IO.Path]::IsPathRooted($VenvRoot)) {
            $VenvRoot
        }
        else {
            Join-Path $repoRoot $VenvRoot
        })
    )
}
$repoPrefix = [System.IO.Path]::GetFullPath($repoRoot).TrimEnd(
    [System.IO.Path]::DirectorySeparatorChar,
    [System.IO.Path]::AltDirectorySeparatorChar
) + [System.IO.Path]::DirectorySeparatorChar
if (-not $venvRoot.StartsWith(
        $repoPrefix,
        [System.StringComparison]::OrdinalIgnoreCase
    )) {
    throw "Python virtualenv 必须位于仓库内：$venvRoot"
}
$venvPython = Join-Path $venvRoot "Scripts\python.exe"
$markerPath = Join-Path $venvRoot ".orderly-ai-dependencies"
$wheelhouseRoot = $null

if ($CheckOnly -and -not [string]::IsNullOrWhiteSpace($Wheelhouse)) {
    throw "-CheckOnly 不接受 -Wheelhouse。"
}

# 不在链接路径上执行恢复，避免意外改写另一个项目的环境。
for ($path = $venvRoot; ; $path = Split-Path -Parent $path) {
    if (Test-Path -LiteralPath $path) {
        $item = Get-Item -LiteralPath $path -Force
        if (-not $item.PSIsContainer -or
                ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Python 环境路径必须是真实目录，不能是链接：$path"
        }
    }
    if ($path.Equals($repoRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        break
    }
}

function Get-EnvironmentState {
    if (-not (Test-Path -LiteralPath $venvPython -PathType Leaf)) {
        return "InterpreterInvalid"
    }

    # -I 忽略当前目录、用户 site 和 PYTHONPATH，只接受当前环境自己的 editable 绑定。
    $probe = @"
import importlib.util
import sys
from pathlib import Path

venv, source = map(Path, sys.argv[1:])
if sys.version_info[:2] != (3, 14) or Path(sys.prefix).resolve() != venv.resolve():
    sys.exit(1)
try:
    package = importlib.util.find_spec('orderly_ai')
except (ImportError, OSError, ValueError):
    package = None
expected = source / 'src' / 'orderly_ai' / '__init__.py'
if not expected.is_file() or not package or not package.origin or Path(package.origin).resolve() != expected.resolve():
    sys.exit(42)
"@
    $previousPreference = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $venvPython -I -c $probe $venvRoot $aiRoot *> $null
        switch ($LASTEXITCODE) {
            0 { return "Ready" }
            42 { return "SourceMismatch" }
            default { return "InterpreterInvalid" }
        }
    }
    catch {
        return "InterpreterInvalid"
    }
    finally {
        $ErrorActionPreference = $previousPreference
    }
}

if (-not [string]::IsNullOrWhiteSpace($Wheelhouse)) {
    $wheelhouseRoot = [System.IO.Path]::GetFullPath(
        $(if ([System.IO.Path]::IsPathRooted($Wheelhouse)) {
            $Wheelhouse
        }
        else {
            Join-Path $repoRoot $Wheelhouse
        })
    )
    $repoPrefix = [System.IO.Path]::GetFullPath($repoRoot).TrimEnd(
        [System.IO.Path]::DirectorySeparatorChar,
        [System.IO.Path]::AltDirectorySeparatorChar
    ) + [System.IO.Path]::DirectorySeparatorChar
    if (-not $wheelhouseRoot.StartsWith(
            $repoPrefix,
            [System.StringComparison]::OrdinalIgnoreCase
        )) {
        throw "Python wheelhouse 必须位于仓库内：$wheelhouseRoot"
    }
    if (-not (Test-Path -LiteralPath $wheelhouseRoot -PathType Container)) {
        throw "Python wheelhouse 不存在：$wheelhouseRoot"
    }
    $wheelhouseItem = Get-Item -LiteralPath $wheelhouseRoot -Force
    if (($wheelhouseItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Python wheelhouse 不得是重解析点：$wheelhouseRoot"
    }
    if (@(Get-ChildItem -LiteralPath $wheelhouseRoot -Filter "*.whl" -File).Count -eq 0) {
        throw "Python wheelhouse 不包含任何 wheel：$wheelhouseRoot"
    }
}

$environmentState = Get-EnvironmentState
if ($CheckOnly) {
    if ($environmentState -ne "Ready") {
        throw "现有 Python AI 环境不可用或仍指向旧目录；检查未修改文件。请使用包含 python-wheelhouse 的离线源码包重新准备环境，或先运行 ai/scripts/ensure-env.ps1。"
    }
    Write-Output $venvPython
    return
}

# 解释器损坏时保留旧环境，不清空有可能包含其他文件的目录。
if ($environmentState -eq "InterpreterInvalid") {
    if ((Test-Path -LiteralPath $venvRoot) -and
            @(Get-ChildItem -LiteralPath $venvRoot -Force | Select-Object -First 1).Count -gt 0) {
        $cfg = Join-Path $venvRoot "pyvenv.cfg"
        if (-not (Test-Path -LiteralPath $cfg -PathType Leaf) -or
                ((Get-Item -LiteralPath $cfg -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0 -or
                -not (Select-String -LiteralPath $cfg -Pattern '^home\s*=\s*\S' -Quiet)) {
            throw "无法确认该目录是 Python virtualenv，已保留原目录：$venvRoot"
        }
        $backupName = (Split-Path -Leaf $venvRoot) + ".backup-" + [guid]::NewGuid().ToString("N")
        Rename-Item -LiteralPath $venvRoot -NewName $backupName
        Write-Host "旧 Python 环境已保留为：$backupName"
    }
    py -3.14 -m venv $venvRoot
    if ($LASTEXITCODE -ne 0 -or (Get-EnvironmentState) -eq "InterpreterInvalid") {
        throw "无法创建 Python 3.14 virtualenv：$venvRoot"
    }
}

# 依赖文件哈希用于判断环境是否过期；只有内容变化时才重新安装，减少每次启动的网络开销。
$dependencyFiles = @(
    (Join-Path $aiRoot "pyproject.toml"),
    (Join-Path $aiRoot "requirements.txt")
)
$fingerprintParts = @($dependencyFiles | ForEach-Object {
    (Get-FileHash -Algorithm SHA256 -LiteralPath $_).Hash
})
if ($null -ne $wheelhouseRoot) {
    $wheelIdentification = @(Get-ChildItem -LiteralPath $wheelhouseRoot -Filter "*.whl" -File |
        Sort-Object Name |
        ForEach-Object {
            "$($_.Name):$((Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash)"
        })
    $fingerprintParts += ("wheelhouse:" + (($wheelIdentification -join "|")))
}
$fingerprint = $fingerprintParts -join ":"
$markerExists = Test-Path -LiteralPath $markerPath
if ($markerExists) {
    $marker = Get-Item -LiteralPath $markerPath -Force
    if ($marker.PSIsContainer -or ($marker.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Python 依赖指纹必须是普通文件：$markerPath"
    }
}
$installedFingerprint = if ($markerExists) {
    ([string](Get-Content -Raw -LiteralPath $markerPath -Encoding ASCII)).Trim()
} else {
    ""
}

# pip 升级或依赖安装失败时立即终止。失败后不会更新指纹，下次启动会重试，而不是把坏环境记为就绪。
if ($environmentState -ne "Ready" -or $installedFingerprint -ne $fingerprint) {
    if ($environmentState -eq "SourceMismatch" -and $markerExists) {
        Write-Host "Python 环境仍指向旧源码或缺少绑定，正在重新绑定当前目录。"
    }
    if ($markerExists) {
        Remove-Item -LiteralPath $markerPath
    }
    $previousPipNoIndex = $env:PIP_NO_INDEX
    if ($null -ne $wheelhouseRoot) {
        # 同时封住 pip 的环境级索引回退，确保验证不依赖调用方是否先设置 PIP_NO_INDEX。
        $env:PIP_NO_INDEX = "1"
    }
    try {
        if ($null -eq $wheelhouseRoot) {
            & $venvPython -m pip install --disable-pip-version-check --upgrade pip |
                Out-Host
            if ($LASTEXITCODE -ne 0) {
                throw "升级 pip 失败。"
            }
            & $venvPython -m pip install --disable-pip-version-check `
                -e "$aiRoot[dev]" |
                Out-Host
        }
        else {
            & $venvPython -m pip install --disable-pip-version-check `
                --no-index `
                --find-links $wheelhouseRoot `
                -e "$aiRoot[dev]" |
                Out-Host
        }
        if ($LASTEXITCODE -ne 0) {
            throw "安装 Orderly AI 依赖失败。"
        }
    }
    finally {
        $env:PIP_NO_INDEX = $previousPipNoIndex
    }
    if ((Get-EnvironmentState) -ne "Ready") {
        throw "安装后 Python AI 仍未绑定当前目录：$aiRoot"
    }
    Set-Content -NoNewline -LiteralPath $markerPath -Value $fingerprint -Encoding ASCII
}

Write-Output $venvPython
