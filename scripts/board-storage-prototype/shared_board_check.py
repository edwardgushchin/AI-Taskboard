"""Check the public CLI against an isolated shared board server."""

from argparse import ArgumentParser
from base64 import b64decode, b64encode
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from hashlib import sha256
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from shutil import which
from subprocess import DEVNULL, PIPE, Popen, run
from tempfile import TemporaryDirectory
from threading import Event, Thread
from time import monotonic, sleep
import json
import os
import secrets
import sys

from board_database import BoardDatabase
from scenarios import clients, run_scenarios
from server import LEASE_SECONDS, initialize, serve


CLI = Path(__file__).resolve().parents[2] / "src" / "cli" / "main.ts"


def cli_invocation(project, arguments, data, address, token):
    command = ["node", "--disable-warning=ExperimentalWarning", str(CLI), "--project", str(project), "--json", *arguments]
    env = os.environ.copy()
    env["LOCALAPPDATA"] = str(project.parent / "profile")
    if token:
        env["AI_TASKBOARD_SERVER_KEY"] = token
        env["AI_TASKBOARD_SERVER_URL"] = f"http://{address[0]}:{address[1]}"
    if data is not None:
        command.append("--stdin")
    return command, env


def cli(project, *arguments, data=None, address=None, token=None, expected=None):
    command, env = cli_invocation(project, arguments, data, address, token)
    process = run(
        command, input=json.dumps(data) if data is not None else None,
        capture_output=True, encoding="utf-8", env=env, timeout=70,
    )
    assert process.stdout.strip(), (arguments, process.returncode, process.stderr)
    result = json.loads(process.stdout)
    if expected:
        assert not result["ok"] and result["error"]["code"] == expected and process.returncode != 0, arguments
    else:
        assert result["ok"] and process.returncode == 0, (arguments, result.get("error"), process.stderr)
        return result["data"]


def local_fixture(root):
    root.joinpath("original").mkdir()
    project = root / "original"
    cli(project, "init")
    cli(project, "settings", data={"name": "Original board", "archiveAfterDays": None})
    lead = {"lead": "qa-engineer", "reason": "Exercise server import.", "stages": []}
    brief = {"actor": "user", "criteria": ["Preserve the card."], "expertTeam": {"work": lead, "review": lead}}
    first = cli(project, "create", data={**brief, "title": "Первое", "description": "Содержимое"})
    other = cli(project, "create", data={**brief, "title": "Dependency", "description": "Wait for the first card.",
                                        "dependencies": [first["id"]]})
    source = root / "original.txt"
    original = "Проверка\n".encode()
    source.write_bytes(original)
    first = cli(project, "attachment", "add", first["id"], data={"path": str(source)})
    first = cli(project, "cancel", first["id"], data={"revision": first["revision"], "reason": "Archive fixture"})
    assert cli(project, "archive", "cancelled")["count"] == 1
    goal_id = "00000000-0000-4000-8000-000000000003"
    goal = {"provider": "codex", "id": goal_id, "goal": {"status": "active", "objective": "Complete the imported goal"}}
    project.joinpath(".tasks", "manager-dialog.json").write_text(json.dumps(goal), encoding="utf-8")
    cli(project, "settings", data={"autoMode": True, "iterativeGoal": goal_id})
    cli(project, "auto-queue", data={"revision": 0, "paused": True, "order": [other["id"]], "hold": [other["id"]]})
    saved = project / ".tasks" / "manager-chat"
    saved.mkdir()
    entry = {
        "lane": "chat", "message": {"text": "Private question"},
        "items": [{"type": "agentMessage", "status": "completed", "phase": "final_answer", "text": "Private answer"}],
    }
    saved.joinpath("1700000000000-00000000-0000-4000-8000-000000000001.json").write_text(json.dumps(entry), encoding="utf-8")
    return project, first, other, original


def hashes(project):
    return {str(path.relative_to(project)): sha256(path.read_bytes()).hexdigest()
            for path in project.rglob("*") if path.is_file()}


@contextmanager
def relay(target, on_reply=None):
    disconnected = Event()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            if disconnected.is_set():
                self.close_connection = True
                return
            upstream = HTTPConnection(*target, timeout=3)
            try:
                body = self.rfile.read(int(self.headers["Content-Length"]))
                upstream.request("POST", self.path, body, {"Authorization": self.headers["Authorization"]})
                result = upstream.getresponse()
                value = result.read()
                if on_reply and on_reply(self.path, result.status, body):
                    self.close_connection = True
                    return
                self.send_response(result.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(value)))
                self.end_headers()
                self.wfile.write(value)
            finally:
                upstream.close()

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as gateway:
        service = Thread(target=gateway.serve_forever, kwargs={"poll_interval": 0.05})
        service.start()
        try:
            yield gateway.server_address, disconnected
        finally:
            gateway.shutdown()
            service.join(timeout=5)


def wait_until(check, seconds):
    deadline = monotonic() + seconds
    while monotonic() < deadline:
        value = check()
        if value:
            return value
        sleep(0.1)
    raise AssertionError("Expected condition timed out.")


def check_worker_reconnection(worktree, address, token, admin, automatic=False):
    route = "boards/worker"
    card_id = "T-9008" if automatic else "T-9005"
    admin.call(route + "/tasks/new", id=card_id, title="Network recovery fixture")
    admin.call(route + "/tasks/assign", id=card_id, revision=1, assignee="operator")
    second_key = admin.call("server/accounts/key", user="operator", client="second-pc")["key"]
    options = {"id": card_id, "revision": 2, "executable": which("node")}
    suffix = "auto" if automatic else "manual"
    marker = worktree / f"started-{suffix}"
    release = worktree / f"release-{suffix}"
    finished = worktree / f"finished-{suffix}"
    script = worktree / f"recover-{suffix}.cjs"
    script.write_text(
        'const fs = require("node:fs");\n'
        f'fs.appendFileSync("{marker.name}", process.pid + "\\n");\n'
        'const timer = setInterval(() => {\n'
        f'  if (fs.existsSync("{release.name}")) {{\n'
        f'    fs.writeFileSync("{finished.name}", String(process.pid));\n'
        '    clearInterval(timer);\n'
        '  }\n'
        '}, 100);\n',
        encoding="utf-8",
    )
    options["args"] = [str(script)]
    if automatic:
        item = admin.call(route + "/auto/enqueue", id=card_id, revision=2)["item"]
        lease = admin.call(route + "/overview")["automation"] or admin.call(route + "/auto/acquire")
        options.update(item=item, autoFence=lease["fence"])

    resumed = Event()
    attempts = []

    def drop_resume(path, status, body):
        if path != "/" + route + "/tasks/resume" or status != 200:
            return False
        attempts.append(json.loads(body))
        if len(attempts) == 1:
            resumed.set()
            return True
        return False

    def card():
        return next(row for row in admin.call(route + "/snapshot") if row["id"] == card_id)

    with relay(address, drop_resume) as (gateway, disconnected), ThreadPoolExecutor(max_workers=1) as pool:
        worker = pool.submit(
            cli, worktree, "server-run", "worker", address=gateway, token=token,
            data=options,
        )
        try:
            wait_until(marker.exists, 6)
            assert card()["holder"] == "setup"
            disconnected.set()
            wait_until(lambda: card()["holder"] is None, LEASE_SECONDS + 4)
            assert (card()["state"], card()["execution_client"]) == ("in_progress", "setup")
            with clients(address, [second_key]) as (second,):
                second.call(route + "/tasks/start", expected=409, id=card_id, revision=3, run="different-machine")
            disconnected.clear()
            assert resumed.wait(9)
            assert card()["holder"] == "setup"
            wait_until(lambda: len(attempts) == 2, 7)
            assert attempts[0] == attempts[1] and attempts[0]["fence"] == 1
            for malformed in ("1", "1e0", "1a"):
                admin.call(route + "/tasks/resume", expected=400, **{**attempts[0], "fence": malformed})
        finally:
            release.touch()
            disconnected.clear()
        assert worker.result(timeout=8) == {"state": "review"}
    assert marker.read_text(encoding="utf-8").splitlines() == [finished.read_text()]
    assert card()["state"] == "review"
    history = admin.call(route + "/history", id=card_id, after=0)
    assert sum(event["kind"] == "resume" for event in history) == 1
    if automatic:
        queue = admin.call(route + "/overview")["queue"]
        assert next(row for row in queue if row["item"] == item)["state"] == "done"
    print(f"PASS: {suffix} CLI kept the same worker after a committed resume response was dropped")


def check_worker(project, address, key, admin):
    admin.call("boards/new", id="worker")
    route = "boards/worker"
    for card_id in ("T-9003", "T-9004"):
        admin.call(route + "/tasks/new", id=card_id, title="Local process fixture")
        admin.call(route + "/tasks/assign", id=card_id, revision=1, assignee="operator")
    item = admin.call(route + "/auto/enqueue", id="T-9004", revision=2)["item"]
    assert admin.call(route + "/auto/enqueue", id="T-9004", revision=2)["item"] == item
    script = project.parent / "worker.cjs"
    script.write_text(
        'if (process.env.AI_TASKBOARD_SERVER_KEY) process.exit(2);\n'
        'require("node:fs").appendFileSync("worker.log", process.env.AI_TASKBOARD_EXECUTION_CARD + "\\n");\n',
        encoding="utf-8",
    )
    worktree = project.parent / "worker"
    worktree.mkdir()
    options = {"executable": which("node"), "args": [str(script)]}
    assert cli(worktree, "server-run", "worker", address=address, token=key,
               data={**options, "id": "T-9003", "revision": 2}) == {"state": "review"}
    assert cli(worktree, "server-drain", "worker", address=address, token=key, data=options) == {"completed": [item]}
    assert cli(worktree, "server-drain", "worker", address=address, token=key, data=options) == {"completed": []}
    assert worktree.joinpath("worker.log").read_text(encoding="utf-8").splitlines() == ["T-9003", "T-9004"]
    assert [card["state"] for card in admin.call(route + "/snapshot")] == ["review", "review"]
    assert admin.call(route + "/overview")["queue"][0]["state"] == "done"
    check_worker_reconnection(worktree, address, key, admin)
    check_worker_reconnection(worktree, address, key, admin, automatic=True)
    check_worker_crash(worktree, address, key, admin)
    # The crash test may outlast the server's idle HTTP connection timeout.
    admin.close()
    check_worker_revision(worktree, address, key, admin)
    state = project.parent.joinpath("profile", ".ai-taskboard", "shared-executions")
    assert not list(state.glob("*.json*"))
    print("PASS: CLI local worker and automatic queue run exactly once without inheriting the API key")


def create_recovery_card(admin, card):
    route = "boards/worker"
    admin.call(route + "/tasks/new", id=card, title="Recovery fixture")
    admin.call(route + "/tasks/assign", id=card, revision=1, assignee="operator")
    return route


def worker_is_alive(pid):
    probe = """
try {
    process.kill(Number(process.argv[1]), 0);
    console.log("alive");
} catch (error) {
    if (error.code !== "ESRCH") throw error;
    console.log("exited");
}
"""
    result = run(["node", "-e", probe, str(pid)], check=True, capture_output=True, text=True, timeout=5)
    return result.stdout.strip() == "alive"


def check_worker_crash(worktree, address, key, admin):
    card = "T-9006"
    create_recovery_card(admin, card)
    started = worktree / "crash-started"
    release = worktree / "crash-release"
    script = worktree / "crash.cjs"
    script.write_text(
        'const fs = require("node:fs");\n'
        'fs.appendFileSync("crash-started", process.pid + "\\n");\n'
        'const timer = setInterval(() => { if (fs.existsSync("crash-release")) clearInterval(timer); }, 100);\n',
        encoding="utf-8",
    )
    options = {"id": card, "revision": 2, "executable": which("node"), "args": [str(script)]}
    args = ("server-run", "worker")
    command, env = cli_invocation(worktree, args, options, address, key)
    profile = worktree.parent.joinpath("profile", ".ai-taskboard", "shared-executions")
    with Popen(command, stdin=PIPE, stdout=DEVNULL, stderr=DEVNULL, env=env) as controller:
        try:
            controller.stdin.write(json.dumps(options).encode())
            controller.stdin.close()
            wait_until(started.exists, 10)
            active = wait_until(lambda: next(iter(profile.glob("*.active")), None), 5)
            assert active.read_text() == str(controller.pid)
            state = active.with_suffix("")
            worker_pid = wait_until(lambda: json.loads(state.read_text()).get("workerPid"), 5)
            assert started.read_text().splitlines() == [str(worker_pid)]
            cli(worktree, *args, address=address, token=key, expected="EXECUTION_ALREADY_LOCAL",
                data={**options, "revision": 3, "resumeLocal": True})
            controller.kill()
            assert controller.wait(timeout=8) != 0
            assert active.exists()
            if worker_is_alive(worker_pid):
                cli(worktree, *args, address=address, token=key, expected="EXECUTION_ALREADY_LOCAL",
                    data={**options, "revision": 3, "resumeLocal": True})
            assert started.read_text().splitlines() == [str(worker_pid)]
        finally:
            release.touch()
            if controller.poll() is None:
                controller.kill()
                controller.wait(timeout=8)
    wait_until(lambda: not worker_is_alive(worker_pid), 5)
    cli(worktree, *args, address=address, token=key, expected="EXECUTION_INTERRUPTED",
        data={**options, "revision": 3})
    result = cli(worktree, *args, address=address, token=key, data={**options, "revision": 3, "resumeLocal": True})
    assert result == {"state": "review"}
    worker_pids = started.read_text().splitlines()
    assert len(worker_pids) == 2 and worker_pids[0] != worker_pids[1]
    print("PASS: live controller blocked a duplicate; the same client recovered the stale controller file after crash")


def check_worker_revision(worktree, address, key, admin):
    card = "T-9007"
    route = create_recovery_card(admin, card)
    started = worktree / "revision-started"
    release = worktree / "revision-release"
    script = worktree / "revision.cjs"
    script.write_text(
        'const fs = require("node:fs");\n'
        'fs.appendFileSync("revision-started", "run\\n");\n'
        'const timer = setInterval(() => { if (fs.existsSync("revision-release")) clearInterval(timer); }, 100);\n',
        encoding="utf-8",
    )
    args = ("server-run", "worker")
    run_options = {"id": card, "revision": 2, "executable": which("node"), "args": [str(script)]}
    with ThreadPoolExecutor(max_workers=1) as pool:
        worker = pool.submit(cli, worktree, *args, address=address, token=key,
                             data=run_options, expected="REVISION_CONFLICT")
        try:
            wait_until(started.exists, 10)
            admin.call(route + "/tasks/edit", id=card, title="Concurrent title", revision=3)
        finally:
            release.touch()
        worker.result(timeout=12)
    for malformed in ("4", "4e0", "4a"):
        cli(worktree, *args, address=address, token=key, expected="INVALID_INPUT",
            data={**run_options, "revision": malformed})
    cli(worktree, *args, address=address, token=key, expected="REVISION_CONFLICT",
        data={**run_options, "revision": 3})
    assert cli(worktree, *args, address=address, token=key,
               data={**run_options, "revision": 4}) == {"state": "review"}
    assert started.read_text().splitlines() == ["run"]
    admin.close()
    assert next(row for row in admin.call(route + "/snapshot") if row["id"] == card)["title"] == "Concurrent title"
    print("PASS: the finished worker submitted with a freshly checked revision without running again")


def startup_fixture(admin, board):
    admin.call("boards/new", id=board)
    route = f"boards/{board}"
    admin.call(route + "/tasks/new", id="T-1", title="Startup fixture")
    admin.call(route + "/tasks/assign", id="T-1", revision=1, assignee="operator")
    return route


def check_unknown_launch(root, address, key, admin, automatic):
    mode = "automatic" if automatic else "manual"
    board = f"unknown-{mode}"
    route = startup_fixture(admin, board)
    project = root / board
    project.mkdir()
    worker = project / "unknown-worker.cjs"
    worker.write_text('require("node:fs").appendFileSync("launches", "worker\\n");\n', encoding="utf-8")
    preload = project / "abort-controller.mjs"
    preload.write_text("""
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const { spawn } = childProcess;
childProcess.spawn = function (program, args, options) {
    const worker = spawn(program, args, options);
    if (args.some(arg => arg.endsWith("unknown-worker.cjs")) && worker.pid) {
        appendFileSync(new URL("./spawned", import.meta.url), String(worker.pid));
        process.exit(91);
    }
    return worker;
};
syncBuiltinESMExports();
""", encoding="utf-8")
    options = {"id": "T-1", "revision": 2, "executable": which("node"), "args": [str(worker)]}
    if automatic:
        item = admin.call(route + "/auto/enqueue", id="T-1", revision=2)["item"]
        fence = admin.call(route + "/auto/acquire")["fence"]
        options.update(item=item, autoFence=fence)
    args = ("server-run", board)
    command, env = cli_invocation(project, args, options, address, key)
    env["NODE_OPTIONS"] = "--import=" + preload.as_uri()
    controller = run(command, input=json.dumps(options), env=env, text=True, capture_output=True, timeout=15)
    assert controller.returncode == 91, controller.stderr
    worker_pid = int(project.joinpath("spawned").read_text())
    wait_until(lambda: not worker_is_alive(worker_pid), 5)
    profile = project.parent.joinpath("profile", ".ai-taskboard", "shared-executions")
    active = next(path for path in profile.glob("*.active") if path.read_text() != "")
    state_path = active.with_suffix("")
    state = json.loads(state_path.read_text())
    assert state["phase"] == "launching" and "workerPid" not in state
    marker = project / "launches"
    before = marker.read_bytes() if marker.exists() else None
    for resume in (False, True):
        cli(project, *args, data={**options, "resumeLocal": resume}, address=address, token=key,
            expected="EXECUTION_LAUNCH_UNKNOWN")
        assert (marker.read_bytes() if marker.exists() else None) == before
        assert admin.call(route + "/snapshot")[0]["state"] == "in_progress"
    assert not active.exists() and json.loads(state_path.read_text()) == state
    if automatic:
        assert admin.call(route + "/overview")["queue"][0]["state"] == "started"
        assert cli(project, "server-drain", board, address=address, token=key, data=options) == {"completed": []}
    print(f"PASS: {mode} start was not repeated after the controller exited before saving its worker PID")


def check_lost_start_reply(root, address, key, admin, automatic, transferred=False):
    mode = "transferred" if transferred else "automatic" if automatic else "manual"
    board = f"lost-{mode}"
    route = startup_fixture(admin, board)
    action = "auto/start" if automatic else "tasks/start"
    project = root / board
    project.mkdir()
    script = project / "worker.cjs"
    script.write_text('require("node:fs").appendFileSync("launches", "worker\\n");\n', encoding="utf-8")
    started = project / "launches"
    options = {"executable": which("node"), "args": [str(script)]}
    if automatic:
        item = admin.call(route + "/auto/enqueue", id="T-1", revision=2)["item"]
        arguments = ("server-drain", board)
        expected = {"completed": [item]}
        if transferred:
            admin.call("server/accounts/key", user="operator", client="new-owner")
    else:
        arguments = ("server-run", board)
        options.update(id="T-1", revision=2)
        expected = {"state": "review"}
    committed = Event()
    acquired_again = Event()
    requests = []
    acquisitions = []

    def drop_first_reply(path, status, body):
        if path == "/" + route + "/auto/acquire" and status == 200:
            data = json.loads(body)
            if "expectedFence" in data:
                acquisitions.append(data["expectedFence"])
                if len(acquisitions) == 1:
                    disconnected.set()
                    acquired_again.set()
                    return True
        if path != "/" + route + "/" + action or status != 200:
            return False
        requests.append(json.loads(body))
        if len(requests) == 1:
            disconnected.set()
            committed.set()
            return True
        return False

    with relay(address, drop_first_reply) as (gateway, disconnected), ThreadPoolExecutor(max_workers=1) as pool:
        result = pool.submit(cli, project, *arguments, address=gateway, token=key, data=options,
                             expected="AUTOMATION_OWNED" if transferred else None)
        try:
            assert committed.wait(10)
            card = admin.call(route + "/snapshot")[0]
            assert (card["state"], card["holder"], card["revision"]) == ("in_progress", "setup", 3)
            assert not started.exists()
            if automatic:
                admin.call(route + "/tasks/edit", id="T-1", title="Edited before start reply", revision=3)
                admin.call(route + "/settings/replace", revision=0, settings={"autoQueue": {"paused": True}})
                wait_until(lambda: admin.call(route + "/snapshot")[0]["holder"] is None, LEASE_SECONDS + 4)
                assert admin.call(route + "/overview")["automation"] is None
                disconnected.clear()
                assert acquired_again.wait(9)
                assert admin.call(route + "/overview")["automation"]["fence"] == requests[0]["fence"] + 1
                if transferred:
                    admin.call(route + "/auto/transfer", user="operator", client="new-owner")
                else:
                    wait_until(lambda: admin.call(route + "/overview")["automation"] is None, LEASE_SECONDS + 4)
                assert not started.exists()
        finally:
            disconnected.clear()
        receipt = result.result(timeout=25)
    if transferred:
        assert receipt is None and not started.exists() and len(requests) == 1
        assert admin.call(route + "/snapshot")[0]["state"] == "in_progress"
        assert admin.call(route + "/overview")["queue"][0]["state"] == "started"
        print("PASS: a lost automatic start reply did not launch the worker after ownership transferred")
        return
    assert receipt == expected
    assert len(requests) == 2 and requests[0]["run"] == requests[1]["run"]
    assert requests[0]["revision"] == requests[1]["revision"] == 2
    assert started.read_text().splitlines() == ["worker"]
    if automatic:
        assert acquisitions == [requests[0]["fence"]] * 2
        assert requests[1]["fence"] == requests[0]["fence"] + 2
        assert requests[1]["item"] == requests[0]["item"] == item
        assert admin.call(route + "/overview")["queue"][0]["state"] == "done"
    assert admin.call(route + "/snapshot")[0]["state"] == "review"
    history = admin.call(route + "/history", id="T-1", after=0)
    assert sum(event["kind"] == "start" for event in history) == 1
    print(f"PASS: {mode} start recovered a lost committed reply using the original run and launched once")


def check_imported_queue(admin, executor, card):
    route = "boards/imported"
    info = admin.call(route + "/overview")
    settings = info["settings"]
    assert info["goal"] == "Complete the imported goal"
    assert settings["autoQueue"]["paused"] and settings["autoQueue"]["held"] == [card["id"]]
    assert info["queue"] == [
        {"item": card["id"], "state": "pending", "task_id": card["id"], "task_revision": card["revision"]},
    ]
    id = card["id"]
    revision = card["revision"]
    executor.call(route + "/tasks/approve", expected=403, id=id, revision=revision)
    admin.call(route + "/tasks/approve", expected=409, id=id, revision=revision - 1)
    ready = admin.call(route + "/tasks/approve", id=id, revision=revision)["revision"]
    assigned = admin.call(route + "/tasks/assign", id=id, revision=ready, assignee="operator")["revision"]
    assert admin.call(route + "/tasks/start", expected=409, id=id, revision=assigned, run="imported") == {
        "error": "unfinished dependency",
    }
    ready = admin.call(route + "/tasks/edit", id=id, revision=assigned, dependencies=[])["revision"]
    lease = admin.call(route + "/auto/acquire")
    start = {"id": id, "item": id, "run": "imported", "revision": ready, **lease}
    admin.call(route + "/auto/start", expected=409, **start)
    controls = settings["autoQueue"]
    controls["paused"] = False
    new_settings = admin.call(route + "/settings/replace", revision=info["settings_revision"], settings=settings)
    admin.call(route + "/auto/start", expected=409, **start)
    controls["held"] = []
    admin.call(route + "/settings/replace", **new_settings, settings=settings)
    run = admin.call(route + "/auto/start", **start)
    assert admin.call(route + "/tasks/finish", id=id, run="imported", **run, autoFence=lease["fence"]) == {"state": "review"}
    assert admin.call(route + "/overview")["queue"][0]["state"] == "done"
    print("PASS: original goal and queue migrated; imported draft approved, assigned, unheld and executed")


def check_review_rules(address, admin, executor, executor_key):
    route = "boards/reviewed"
    admin.call("boards/new", id="reviewed")
    admin.call(route + "/policy/grant", user="executor", role="manage")
    for number, mode in enumerate(("reviewer", "reviewer-human", "human")):
        id = f"T-91{number:02}"
        settings = admin.call(route + "/settings/replace", revision=number * 2, settings={"reviewMode": mode})
        admin.call(route + "/tasks/new", id=id, title="Review mode fixture")
        admin.call(route + "/tasks/assign", id=id, revision=1, assignee="executor")
        started = executor.call(route + "/tasks/start", id=id, run="local", revision=2)
        executor.call(route + "/tasks/finish", id=id, run="local", **started)
        revision = started["revision"] + 1
        if mode != "human":
            denied = admin.call(route + "/tasks/accept", expected=409, id=id, revision=revision)
            assert denied == {"error": "independent approval required"}
            executor.call(route + "/tasks/review-approve", expected=403, id=id, revision=revision)
            admin.call(route + "/tasks/review-approve", expected=409, id=id, revision=revision - 1)
            admin.call(route + "/tasks/review-approve", id=id, revision=revision)
            settings = admin.call(route + "/settings/replace", **settings,
                                  settings={"reviewMode": mode, "name": "Updated policy snapshot"})
            admin.call(route + "/tasks/accept", expected=409, id=id, revision=revision)
            admin.call(route + "/tasks/review-approve", id=id, revision=revision)
        else:
            admin.call(route + "/tasks/review-approve", expected=409, id=id, revision=revision)
            admin.call(route + "/settings/replace", **settings, settings={"reviewMode": mode})
        admin.call(route + "/tasks/accept", id=id, revision=revision)
        assert next(card for card in admin.call(route + "/snapshot") if card["id"] == id)["state"] == "done"
    print("PASS: independent and hybrid modes reject acceptance without current independent approval; human mode works")


def check_migration(database, root):
    admin_key = secrets.token_urlsafe(32)
    initialize(database, [("operator", 1)], [("operator", "setup", admin_key)])
    # Exercise startup on a database initialized before recovery receipts existed.
    storage = database if isinstance(database, BoardDatabase) else BoardDatabase(database)
    storage.run(lambda db: db.execute("DROP TABLE auto_lease_recovery"))
    project, first, other, original = local_fixture(root)
    before = hashes(project)
    with serve(database) as address, clients(address, [admin_key]) as (admin,):
        admin.call("boards/new", id="imported")
        admin.call("boards/new", id="other")
        admin.call("server/accounts/user", user="executor")
        executor_key = admin.call("server/accounts/key", user="executor", client="pc")["key"]
        with clients(address, [executor_key]) as (executor,):
            admin.call("boards/imported/policy/grant", user="executor", role="execute")
            executor.call("boards/imported/stage-object", expected=403, sha256="bad")
            executor.call("boards/other/changes", expected=404, after=0)
            admin.call("boards/imported/import", expected=400, manifest="e30=", sha256="bad")
            assert admin.call("boards/imported/snapshot") == []
            request = {"address": address, "token": admin_key}
            receipt = cli(project, "server-import", "imported", **request)
            assert cli(project, "server-import", "imported", **request) == receipt
            assert receipt["cards"] == 2 and receipt["attachments"] == 1
            cards = admin.call("boards/imported/snapshot")
            assert executor.call("boards/imported/snapshot") == cards
            assert [(card["id"], card["state"], card["archived"]) for card in cards] == [
                (first["id"], "cancelled", True), (other["id"], "draft", False),
            ]
            assert cards[1]["payload"]["dependencies"] == [first["id"]]
            assert "cancel" in {event["action"] for event in cards[0]["payload"]["history"]}
            assert cards[0]["payload"]["description"] == "Содержимое"
            checksum = next(iter(cards[0]["payload"]["attachmentObjects"].values()))
            data = executor.call("boards/imported/attachment", sha256=checksum)
            assert b64decode(data["content"]) == original
            admin.call("boards/other/attachment", expected=404, sha256=checksum)
            new_content = b"server-side attachment"
            new_checksum = sha256(new_content).hexdigest()
            payload = {
                "id": other["id"], "revision": cards[1]["revision"], "name": "evidence.txt",
                "sha256": new_checksum, "content": b64encode(new_content).decode("ascii"),
            }
            executor.call("boards/imported/tasks/attach", expected=403, **payload)
            admin.call("boards/imported/tasks/attach", expected=400, **{**payload, "name": "../evidence.txt"})
            admin.call("boards/imported/tasks/attach", **payload)
            admin.call("boards/imported/tasks/attach", expected=409, **payload)
            assert b64decode(executor.call("boards/imported/attachment", sha256=new_checksum)["content"]) == new_content
            assert executor.call("boards/imported/overview")["settings"]["name"] == "Original board"
            assert [change["kind"] for change in executor.call("boards/imported/changes", after=0)][-2:] == ["import", "attach"]
            updated = next(card for card in admin.call("boards/imported/snapshot") if card["id"] == other["id"])
            check_imported_queue(admin, executor, updated)
            check_review_rules(address, admin, executor, executor_key)

            consent = executor.call("boards/imported/private/consent")["consent"]
            source = "00000000-0000-4000-8000-000000000002"
            migration = {"source": source, "user": "executor", "client": "pc", "consent": consent}
            result = cli(project, "server-import-chat", "imported", data=migration, **request)
            assert cli(project, "server-import-chat", "imported", data=migration, **request) == result
            assert result["messages"] == 2
            assert admin.call("boards/imported/private/poll", after=0) == []
            assert [(row["body"], row["sender_kind"]) for row in executor.call("boards/imported/private/poll", after=0)] == [
                ("Private question", "user"), ("Private answer", "manager"),
            ]

            manager_key = executor.call("boards/imported/manager/open")["key"]
            with clients(address, [manager_key]) as (manager,):
                denied = {"id": "T-9000", "title": "Permission test"}
                manager.call("boards/imported/tasks/new", expected=403, **denied)
                admin.call("boards/imported/policy/grant", user="executor", role="manage", permissions=["card.create"])
                executor.call("boards/imported/tasks/new", id="T-9001", title="Direct allowed")
                manager.call("boards/imported/tasks/new", **denied)
                manager.call("boards/imported/tasks/cancel", expected=403, id="T-9000", revision=1)
                admin.call("boards/imported/policy/grant", user="executor", role="execute")
                manager.call("boards/imported/tasks/new", expected=403, id="T-9002", title="Demotion test")
                admin.call("server/accounts/revoke", user="executor", client="pc")
                executor.call("boards", expected=401)
                manager.call("boards/imported/snapshot", expected=401)
        check_worker(project, address, admin_key, admin)
        for automatic in (False, True):
            check_unknown_launch(root, address, admin_key, admin, automatic)
            check_lost_start_reply(root, address, admin_key, admin, automatic)
        check_lost_start_reply(root, address, admin_key, admin, automatic=True, transferred=True)
    assert hashes(project) == before
    assert cli(project, "show", other["id"])["status"] == "draft"
    print("PASS: CLI migration, archive, history, settings, attachments, private import, scoped manager and key revocation")


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--postgres", action="store_true")
    parser.add_argument("--lifecycle", action="store_true")
    args = parser.parse_args()
    if args.postgres:
        dsn = os.environ.get("AI_TASKBOARD_POSTGRES_DSN")
        if not dsn:
            parser.error("Set AI_TASKBOARD_POSTGRES_DSN to an empty disposable database.")
    print(f"Python {sys.version.split()[0]} | {'PostgreSQL' if args.postgres else 'SQLite'}")
    with TemporaryDirectory(prefix="shared-board-check-") as folder:
        root = Path(folder)
        database = BoardDatabase(dsn=dsn) if args.postgres else root / "board.sqlite"
        if args.lifecycle:
            run_scenarios(database)
        else:
            check_migration(database, root)
    assert not root.exists()


if __name__ == "__main__":
    main()
