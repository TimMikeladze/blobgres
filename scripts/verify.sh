#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

for tool in bun node python3 openssl docker; do
  command -v "$tool" >/dev/null || { echo "Install $tool first (docs/ci.md)." >&2; exit 1; }
done
# prepare normally writes dist, hiding drift before the comparison.
docker image inspect rustfs/rustfs:1.0.4 >/dev/null 2>&1 || docker pull rustfs/rustfs:1.0.4
bun install --frozen-lockfile --ignore-scripts
unset BLOBGRES_EXTENSIONS
bun run build:wasm
bun run typecheck
bun run build:site

# Python's process groups work on macOS as well as Linux. Each server and its
# descendants get a private group, including workerd behind the Wrangler CLI.
exec python3 -u - <<'PY'
import os
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

root = Path.cwd()
children = []

def start(command, env, log=None, cwd=root):
    child = subprocess.Popen(command, env=env, cwd=cwd, start_new_session=True,
                             stdin=subprocess.DEVNULL, stdout=log, stderr=log)
    children.append(child)
    return child

def stop():
    for sig in [signal.SIGTERM, signal.SIGKILL]:
        for child in children:
            # macOS reports EPERM for a group containing only an unreaped child.
            child.poll()
            try:
                os.killpg(child.pid, sig)
            except ProcessLookupError:
                pass
            except PermissionError:
                if child.poll() is None:
                    raise
        if sig == signal.SIGTERM:
            time.sleep(0.5)
    for child in children:
        child.wait()

def interrupted(sig, frame):
    raise SystemExit(128 + sig)

def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]

def ready(child, url):
    for _ in range(240):
        if child.poll() is not None:
            break
        try:
            with urllib.request.urlopen(url, timeout=1) as response:
                if response.status == 200:
                    return
        except (OSError, urllib.error.URLError):
            pass
        time.sleep(0.25)
    raise SystemExit(f"Service unavailable at {url}")

def check_report(path):
    report = ET.parse(path).getroot()
    for field in ["failure", "error", "skipped"]:
        count = "skipped" if field == "skipped" else field + "s"
        if int(report.get(count, "0")) or report.findall(".//" + field):
            raise SystemExit(f"Test report contains {field}")
    files = {Path(case.attrib["file"]) for case in report.iter("testcase")}
    missing = set(Path("test").rglob("*.test.ts")) - files
    if missing or not files:
        raise SystemExit(f"Missing test results for {sorted(map(str, missing))}")
    print(f"Verified {report.attrib['tests']} tests across {len(files)} files, no skips.")

def check_package(tmp, env, wrangler):
    # Pack from a copy without ignored files, as in a clean checkout, so files left over from an
    # earlier build cannot hide a missing build step. Then bundle a Worker from the packed package.
    checkout = tmp / "checkout"
    listed = subprocess.run(["git", "ls-files", "-coz", "--exclude-standard"],
                            check=True, capture_output=True, text=True).stdout
    for name in filter(None, listed.split("\0")):
        if (root / name).is_file():
            (checkout / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(root / name, checkout / name)
    (checkout / "node_modules").symlink_to(root / "node_modules")
    subprocess.run(["npm", "pack", "--silent", "--pack-destination", tmp], cwd=checkout, env=env, check=True)
    package = tmp / "consumer/node_modules/blobgres"
    package.mkdir(parents=True)
    [tarball] = tmp.glob("blobgres-*.tgz")
    subprocess.run(["tar", "-xzf", tarball, "-C", package, "--strip-components=1"], check=True)
    (package / "node_modules").symlink_to(root / "node_modules")
    consumer = tmp / "consumer"
    shutil.copy(root / "example/wrangler.jsonc", consumer)
    (consumer / "worker.ts").write_text('export { TenantDatabase, default } from "blobgres/server";\n')
    subprocess.run([wrangler, "deploy", "--dry-run", "--outdir", tmp / "packed-worker"],
                   cwd=consumer, env=env, check=True)
    # The quickstart's server, started from the packed package by Node.
    http_port = str(port())
    with (tmp / "dev.log").open("w") as log:
        server = start(["node", package / "bin/blobgres.mjs", "dev", "--port", http_port, "--pgwire-port", str(port())],
                       env, log, consumer)
    ready(server, "http://127.0.0.1:" + http_port + "/healthz")
    server.terminate()
    if server.wait():
        raise SystemExit("blobgres dev did not stop cleanly")

def verify(tmp):
    subprocess.run(["node", "build/build-dist.mjs", tmp / "dist"], check=True)
    if subprocess.call(["diff", "-r", "-x", "site", "dist", tmp / "dist"]):
        raise SystemExit("Client output differs. Run bun run build:dist and check dist.")

    # Use the example configuration without user .dev.vars, credentials or R2 state.
    example = tmp / "example"
    example.mkdir()
    for name in ["worker.ts", "wrangler.jsonc"]:
        shutil.copy(root / "example" / name, example)
    shutil.copy(root / "example/.dev.vars.example", example / ".dev.vars")
    for name in ["src", "node_modules"]:
        (tmp / name).symlink_to(root / name)
    env = dict(PATH=os.environ["PATH"], HOME=str(tmp), TMPDIR=str(tmp),
               CI="true", WRANGLER_SEND_METRICS="false", AWS_EC2_METADATA_DISABLED="true")
    wrangler = root / "node_modules/.bin/wrangler"
    subprocess.run([wrangler, "deploy", "--dry-run", "--outdir", tmp / "worker"],
                   cwd=example, env=env, check=True)
    check_package(tmp, env, wrangler)

    s3_port = str(port())
    env["S3_TEST_ENDPOINT"] = "http://127.0.0.1:" + s3_port
    with (tmp / "s3.log").open("w") as log:
        s3 = start(["docker", "run", "--rm", "--name", tmp.name, "-p", f"127.0.0.1:{s3_port}:9000",
                    "-e", "RUSTFS_ACCESS_KEY=test", "-e", "RUSTFS_SECRET_KEY=test-local",
                    "rustfs/rustfs:1.0.4"], os.environ, log)
    ready(s3, env["S3_TEST_ENDPOINT"] + "/health")
    http_port = str(port())
    env["BLOBGRES_URL"] = "http://127.0.0.1:" + http_port
    with (tmp / "wrangler.log").open("w") as log:
        worker = start([wrangler, "dev", "--local", "--ip", "127.0.0.1", "--port", http_port,
                        "--inspector-port", "0", "--persist-to", tmp / "state"],
                       env, log, example)
    ready(worker, env["BLOBGRES_URL"] + "/healthz")
    report = tmp / "tests.xml"
    tests = start(["bun", "--no-env-file", "test", "--timeout=30000", "--reporter=junit",
                   "--reporter-outfile", report], env)
    if tests.wait():
        raise SystemExit("Bun tests failed")
    check_report(report)

signal.signal(signal.SIGTERM, interrupted)
with tempfile.TemporaryDirectory(prefix="blobgres-verify-") as directory:
    tmp = Path(directory).resolve()
    try:
        verify(tmp)
    except BaseException:
        for log in tmp.glob("*.log"):
            print(log.name, log.read_text(errors="replace")[-3000:])
        raise
    finally:
        stop()
        subprocess.run(["docker", "stop", "-t", "2", tmp.name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
PY
