#requires -Version 5.1
# 只读盘点当前检出的构建目录。旧目录缺少可靠的完成标记，保留为待核实。
[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$targetRoot = Join-Path (Split-Path -Parent $PSScriptRoot) "target"
if (-not (Test-Path -LiteralPath $targetRoot -PathType Container)) { return }
if ((Get-Item -LiteralPath $targetRoot -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "target 是重解析点。"
}
foreach ($run in Get-ChildItem -LiteralPath $targetRoot -Directory -Filter "build-parallel-*") {
    if ($run.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
    $directories = [Collections.Generic.Stack[string]]::new()
    $directories.Push($run.FullName)
    $bytes = 0L
    while ($directories.Count) {
        foreach ($item in Get-ChildItem -LiteralPath $directories.Pop() -Force) {
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
            if ($item.PSIsContainer) { $directories.Push($item.FullName) }
            else { $bytes += $item.Length }
        }
    }
    $completed = Test-Path -LiteralPath (Join-Path $run.FullName "completed") -PathType Leaf
    [pscustomobject]@{
        Directory = $run.FullName
        Bytes = $bytes
        Status = if ($completed) { "Completed" } else { "Unconfirmed" }
        BytesIfArchivedLogsDiscarded = if ($completed) { $bytes } else { $null }
    }
}
