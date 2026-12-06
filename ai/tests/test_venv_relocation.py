"""Windows launch probes must detect relocated editable Python environments."""

import os
from pathlib import Path
import shutil
import subprocess
import sys
import venv

import pytest

pytestmark = pytest.mark.skipif(
    sys.platform != "win32" or sys.version_info[:2] != (3, 14),
    reason="Orderly's PowerShell launcher uses the Windows Python 3.14 venv layout",
)

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "ensure-env.ps1"


def make_checkout(root):
    script = root / "ai" / "scripts" / SCRIPT.name
    script.parent.mkdir(parents=True)
    shutil.copyfile(SCRIPT, script)
    source = root / "ai" / "src"
    package = source / "orderly_ai"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text("", encoding="utf-8")
    return script, source


def execute(script, *args, pythonpath=None):
    env = os.environ.copy()
    env.pop("PYTHONHOME", None)
    if pythonpath is not None:
        env["PYTHONPATH"] = str(pythonpath)
    return subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy",
         "Bypass", "-File", str(script), *args],
        cwd=script.parent,
        env=env,
        capture_output=True,
        timeout=35,
    )


def test_check_only_rejects_source_from_old_checkout_even_if_it_exists(tmp_path):
    original = tmp_path / "before move"
    copied = tmp_path / "after move"
    original_script, original_source = make_checkout(original)
    copied_script, copied_source = make_checkout(copied)
    env = original / "ai" / ".venv"
    venv.EnvBuilder(with_pip=False, symlinks=False).create(env)
    binding = env / "Lib" / "site-packages" / "orderly-test.pth"
    binding.write_text(str(original_source) + "\n", encoding="utf-8")
    stamp = env / ".orderly-ai-dependencies"
    stamp.write_bytes(b"unchanged dependency fingerprint")

    assert execute(original_script, "-CheckOnly").returncode == 0
    clone = copied / "ai" / ".venv"
    shutil.copytree(env, clone)
    wrong = execute(copied_script, "-CheckOnly", pythonpath=copied_source)
    assert wrong.returncode != 0
    assert (clone / stamp.name).read_bytes() == stamp.read_bytes()
    assert not list(clone.parent.glob(".venv.backup-*"))

    (clone / binding.relative_to(env)).write_text(str(copied_source) + "\n", encoding="utf-8")
    assert execute(copied_script, "-CheckOnly").returncode == 0


def test_recovery_does_not_rename_an_unrelated_existing_directory(tmp_path):
    script, _ = make_checkout(tmp_path)
    environment = tmp_path / "ai" / ".venv"
    environment.mkdir()
    sentinel = environment / "not-owned.txt"
    sentinel.write_bytes(b"keep")
    assert execute(script).returncode != 0
    assert sentinel.read_bytes() == b"keep"
    assert not list(environment.parent.glob(".venv.backup-*"))


def test_check_only_does_not_create_a_missing_environment(tmp_path):
    script, _ = make_checkout(tmp_path)
    assert execute(script, "-CheckOnly").returncode != 0
    assert not (tmp_path / "ai" / ".venv").exists()
