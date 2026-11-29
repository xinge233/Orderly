#requires -Version 5.1
# 用途：
#   为根目录 ai/ 服务准备 Python 3.14 隔离环境，并在依赖清单变化后同步安装依赖。
#
# 输入：
#   读取 ai/pyproject.toml、ai/requirements.txt；-Offline 只检查现有环境，不安装依赖。
#
# 副作用：
#   可能创建 ai/.venv，联网升级 pip 和安装 editable 开发依赖，并写入依赖指纹文件。
#   成功时只向标准输出返回虚拟环境 python.exe 的路径，供调用方继续使用。
#
# 安全边界：
#   所有环境文件都位于仓库内 ai/.venv。脚本不读取 API Key，不把凭据写入标记文件或日志；
#   安装失败必须抛错，避免调用方误用半成品环境。

param([switch]$Offline)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$aiRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$venvRoot = Join-Path $aiRoot ".venv"
$venvPython = Join-Path $venvRoot "Scripts\python.exe"
$markerPath = Join-Path $venvRoot ".orderly-ai-dependencies"

$sha = [System.Security.Cryptography.SHA256]::Create()
try {
    $lockId = [System.BitConverter]::ToString(
        $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($venvRoot.ToUpperInvariant()))
    ).Replace("-", "")
}
finally {
    $sha.Dispose()
}
$mutex = [System.Threading.Mutex]::new($false, "Local\OrderlyAiEnv-$lockId")
$locked = $false
try {
    try {
        $locked = $mutex.WaitOne([TimeSpan]::FromMinutes(5))
    }
    catch [System.Threading.AbandonedMutexException] {
        $locked = $true
    }
    if (-not $locked) {
        throw "等待 Python AI 环境准备超时：$venvRoot"
    }

    # Windows venv 的基础解释器和 editable 安装可能仍指向复制前的位置。
    foreach ($path in @($aiRoot, $venvRoot)) {
        if ((Test-Path -LiteralPath $path) -and
                ((Get-Item -LiteralPath $path -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
            throw "Python AI 环境目录不能是重解析点：$path"
        }
    }
    $environmentValid = $false
    if (Test-Path -LiteralPath $venvPython -PathType Leaf) {
        $probe = @'
import importlib.util, sys
from pathlib import Path

module = importlib.util.find_spec('orderly_ai')
expected = Path(sys.argv[1]) / 'src' / 'orderly_ai' / '__init__.py'
valid = (sys.version_info[:2] == (3, 14)
         and Path(sys.prefix).resolve() == (Path(sys.argv[1]) / '.venv').resolve()
         and module is not None and module.origin is not None
         and Path(module.origin).resolve() == expected.resolve())
sys.exit(0 if valid else 1)
'@
        $previousErrorActionPreference = $ErrorActionPreference
        try {
            $ErrorActionPreference = "Continue"
            & $venvPython -I -c $probe $aiRoot *> $null
            $environmentValid = $LASTEXITCODE -eq 0
        }
        finally {
            $ErrorActionPreference = $previousErrorActionPreference
        }
    }

    # 依赖文件哈希用于判断环境是否过期；只有内容变化时才重新安装，减少每次启动的网络开销。
    $dependencyFiles = @(
        (Join-Path $aiRoot "pyproject.toml"),
        (Join-Path $aiRoot "requirements.txt")
    )
    $fingerprint = ($dependencyFiles | ForEach-Object {
        (Get-FileHash -Algorithm SHA256 -LiteralPath $_).Hash
    }) -join ":"
    $installedFingerprint = if (Test-Path -LiteralPath $markerPath) {
        (Get-Content -Raw -LiteralPath $markerPath -Encoding ASCII).Trim()
    } else {
        ""
    }

    if ($Offline -and (-not $environmentValid -or $installedFingerprint -ne $fingerprint)) {
        throw "严格离线模式需要当前目录中已就绪的 ai/.venv；请先在允许联网时运行 ai/scripts/ensure-env.ps1。"
    }

    if (-not $environmentValid) {
        # 仅重建当前 ai 下的生成环境。已有目录必须确认为 Python venv。
        $venvArguments = @("-3.14", "-m", "venv")
        if (Test-Path -LiteralPath $venvRoot) {
            $resolvedVenv = (Resolve-Path -LiteralPath $venvRoot).ProviderPath
            if ($resolvedVenv -ne $venvRoot -or
                    -not (Test-Path -LiteralPath (Join-Path $venvRoot "pyvenv.cfg") -PathType Leaf)) {
                throw "无法确认可安全重建的 Python 虚拟环境：$venvRoot"
            }
            Write-Host "本地 Python 虚拟环境不可复用，正在重建：$venvRoot"
            $venvArguments += "--clear"
        }
        & py @venvArguments $venvRoot | Out-Host
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $venvPython -PathType Leaf)) {
            throw "无法创建 Python 3.14 virtualenv：$venvRoot"
        }
        $installedFingerprint = ""
    }

    # pip 升级或依赖安装失败时立即终止。失败后不会更新指纹，下次启动会重试，而不是把坏环境记为就绪。
    if ($installedFingerprint -ne $fingerprint) {
        & $venvPython -m pip install --disable-pip-version-check --upgrade pip |
            Out-Host
        if ($LASTEXITCODE -ne 0) {
            throw "升级 pip 失败。"
        }
        & $venvPython -m pip install --disable-pip-version-check `
            -e "$aiRoot[dev]" |
            Out-Host
        if ($LASTEXITCODE -ne 0) {
            throw "安装 Orderly AI 依赖失败。"
        }
        Set-Content -NoNewline -LiteralPath $markerPath -Value $fingerprint -Encoding ASCII
    }

    Write-Output $venvPython
}
finally {
    if ($locked) {
        $mutex.ReleaseMutex()
    }
    $mutex.Dispose()
}
