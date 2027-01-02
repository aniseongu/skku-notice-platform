import os
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "infra/oracle/skku-notice-sampler.sh"


def run(tmp_path, env_extra):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    log = tmp_path / "curl.log"
    stub = bin_dir / "curl"
    stub.write_text(f'#!/usr/bin/env bash\nprintf "%s\\n" "$@" > {log}\ncat > {log}.stdin\n')
    stub.chmod(0o755)
    meminfo = tmp_path / "meminfo"
    meminfo.write_text("MemTotal: 1000 kB\nMemAvailable: 250 kB\nSwapTotal: 200 kB\nSwapFree: 150 kB\n")
    loadavg = tmp_path / "loadavg"
    loadavg.write_text("0.37 0.19 0.11 1/200 1234\n")
    env = {
        "PATH": f"{bin_dir}:{os.environ['PATH']}", "SAMPLER_ONCE": "1",
        "SAMPLER_MEMINFO": str(meminfo), "SAMPLER_LOADAVG": str(loadavg),
        "SUPABASE_URL": "https://abc.supabase.co", "SUPABASE_SECRET_KEY": "sb_secret_test",
        **env_extra,
    }
    result = subprocess.run(["bash", str(SCRIPT)], env=env, capture_output=True, text=True, timeout=10)
    return result, log


def test_sends_one_sample_without_key_on_command_line(tmp_path):
    result, log = run(tmp_path, {})
    assert result.returncode == 0, result.stderr
    args = log.read_text()
    assert '{"p_mem_used_pct":75.0,"p_swap_used_pct":25.0,"p_load1":0.37}' in args
    assert "https://abc.supabase.co/rest/v1/rpc/admin_record_server_sample" in args
    assert "sb_secret_test" not in args
    assert (tmp_path / "curl.log.stdin").read_text() == 'header = "apikey: sb_secret_test"\n'


def test_refuses_bad_url(tmp_path):
    result, log = run(tmp_path, {"SUPABASE_URL": "https://evil.example.com"})
    assert result.returncode == 1 and not log.exists()


def test_accepts_local_postgrest(tmp_path):
    result, log = run(tmp_path, {"SUPABASE_URL": "http://127.0.0.1:8000"})
    assert result.returncode == 0
    args = log.read_text().splitlines()
    assert "http://127.0.0.1:8000/rest/v1/rpc/admin_record_server_sample" in args
    assert args[args.index("--noproxy") + 1] == "127.0.0.1"


@pytest.mark.parametrize("url", [
    "http://localhost:8000", "http://127.0.0.2:8000", "http://127.0.0.1:8001",
    "http://127.0.0.1:8000/", "http://127.0.0.1:8000?x=1", "http://example.supabase.co",
    "http://user@127.0.0.1:8000", "http://127.0.0.1:8000/rest/v1",
])
def test_refuses_other_http_urls(tmp_path, url):
    result, log = run(tmp_path, {"SUPABASE_URL": url})
    assert result.returncode == 1 and not log.exists()


def test_refuses_non_secret_key(tmp_path):
    result, log = run(tmp_path, {"SUPABASE_SECRET_KEY": "sb_publishable_x"})
    assert result.returncode == 1 and not log.exists()


def test_refuses_url_with_suffix_tricks(tmp_path):
    result, log = run(tmp_path, {"SUPABASE_URL": "https://example.invalid/?x=.supabase.co"})
    assert result.returncode == 1 and not log.exists()


def test_refuses_key_that_could_add_curl_options(tmp_path):
    result, log = run(tmp_path, {"SUPABASE_SECRET_KEY": 'sb_secret_x"\nurl = "https://evil'})
    assert result.returncode == 1 and not log.exists()


def test_skips_and_reports_unreadable_sample(tmp_path):
    result, log = run(tmp_path, {"SAMPLER_MEMINFO": str(tmp_path / "missing")})
    assert result.returncode == 0 and not log.exists()
    assert "sample failed" in result.stderr
