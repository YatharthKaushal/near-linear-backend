"""Run as root on the single EC2 host via SSM before starting the backend.

Only the verifier goes into the backend environment. The generated secret stays
in the root-only deployment directory and is never sent through command output.
"""
import hashlib
import json
import http.client
import sys
import os
from pathlib import Path
import re
import secrets
import tempfile


def install(env_path: Path, vault: Path, legacy_verifier=""):
    if legacy_verifier and not re.fullmatch(r"[a-f0-9]{64}", legacy_verifier):
        raise ValueError("Invalid legacy verifier")
    text = env_path.read_text()
    stat = env_path.stat()
    vault.mkdir(mode=0o700, exist_ok=True)
    if vault.is_symlink() or vault.stat().st_uid != os.geteuid() or vault.stat().st_mode & 0o077:
        raise PermissionError("Expected a private directory owned by the provisioner")
    key_path = vault / "mcp-service"
    if not key_path.exists():
        with tempfile.NamedTemporaryFile(mode="w", dir=vault, delete=False) as new_file:
            new_file.write("pms_service_" + secrets.token_hex(32))
            new_file.flush()
            os.fsync(new_file.fileno())
        os.replace(new_file.name, key_path)
    if key_path.is_symlink() or key_path.stat().st_uid != os.geteuid() or key_path.stat().st_mode & 0o077:
        raise PermissionError("Expected a private service key")
    token = key_path.read_text().strip()
    if not re.fullmatch(r"pms_service_[0-9a-f]{64}", token):
        raise ValueError("Invalid service key")
    digest = hashlib.sha256(token.encode()).hexdigest()
    cleaned = re.sub(r"(?m)^[ \t]*(?:export[ \t]+)?MCP_(?:TOKEN|ACTOR|SERVICE_SHA256|LEGACY_SERVICE_SHA256)[ \t]*=.*(?:\n|$)", "", text)
    updated = cleaned.rstrip("\n") + "\nMCP_SERVICE_SHA256=" + digest + "\n"
    if legacy_verifier:
        updated += "MCP_LEGACY_SERVICE_SHA256=" + legacy_verifier + "\n"
    if text == updated:
        return
    with tempfile.NamedTemporaryFile(mode="w", dir=env_path.parent, delete=False) as tmp:
        tmp.write(updated)
        tmp.flush()
        os.fchown(tmp.fileno(), stat.st_uid, stat.st_gid)
        os.fchmod(tmp.fileno(), stat.st_mode & 0o660)
        os.fsync(tmp.fileno())
    os.replace(tmp.name, env_path)


def verify(key_path: Path):
    # Use only the local backend. Never follow redirects or expose returned workspace data.
    conn = http.client.HTTPConnection("127.0.0.1", 4000, timeout=10)
    try:
        conn.request("POST", "/api/mcp", json.dumps({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": "list_workspaces"},
        }), {"Content-Type": "application/json", "Authorization": "Bearer " + key_path.read_text().strip()})
        response = conn.getresponse()
        if response.status != 200 or json.load(response).get("result", {}).get("isError") is not False:
            raise RuntimeError("MCP service verification failed")
    finally:
        conn.close()


if __name__ == "__main__":
    os.umask(0o077)
    directory = Path("/root/.ninehawk")
    if sys.argv[1:] == ["verify"]:
        verify(directory / "mcp-service")
    else:
        install(Path("/opt/near-linear/backend/shared/.env"), directory, sys.argv[1] if len(sys.argv) > 1 else "")
