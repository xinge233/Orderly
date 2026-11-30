#requires -Version 5.1
# 用途：
#   为根目录 ai/ 服务准备 Python 3.14 隔离环境，并在依赖清单变化后同步安装依赖。
#
# 输入：
#   读取 ai/pyproject.toml、ai/requirements.txt。
#   -Wheelhouse 指定离线 wheel 目录，只从该目录安装且不访问包索引；
#   省略时沿用普通联网开发安装。
#   -VenvRoot 指定仓库内虚拟环境目录；离线验证使用临时目录，默认 ai/.venv。
#
# 副作用：
#   可能创建 ai/.venv，安装 editable 开发依赖，并写入依赖指纹文件。
#   普通模式可能联网升级 pip；Wheelhouse 模式不升级 pip 且禁止联网解析。
#   成功时只向标准输出返回虚拟环境 python.exe 的路径，供调用方继续使用。
#
# 安全边界：
#   所有环境文件都位于仓库内，默认 ai/.venv。Wheelhouse 必须位于仓库内且包含平台 wheel；
#   脚本不读取 API Key，不把凭据写入标记文件或日志；安装失败必须抛错，避免调用方误用半成品环境。

[CmdletBinding()]
param(
    [string]$Wheelhouse,
    [string]$VenvRoot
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

# 固定请求 Python 3.14，避免 PATH 中其他解释器造成不可复现的运行环境。
if (-not (Test-Path -LiteralPath $venvPython)) {
    py -3.14 -m venv $venvRoot
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $venvPython)) {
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
$installedFingerprint = if (Test-Path -LiteralPath $markerPath) {
    (Get-Content -Raw -LiteralPath $markerPath -Encoding ASCII).Trim()
} else {
    ""
}

# pip 升级或依赖安装失败时立即终止。失败后不会更新指纹，下次启动会重试，而不是把坏环境记为就绪。
if ($installedFingerprint -ne $fingerprint) {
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
    Set-Content -NoNewline -LiteralPath $markerPath -Value $fingerprint -Encoding ASCII
}

Write-Output $venvPython
