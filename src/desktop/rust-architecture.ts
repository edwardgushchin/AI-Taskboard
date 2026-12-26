// Executed only by the isolated Rust image. Profile rows are data, never Python source.
export const rustArchitecture = String.raw`
import graphlib
import json
import re
import subprocess

def require(condition, reason):
    if not condition:
        sys.exit("Incomplete Rust architecture check: " + reason)

library = None
packages = {}
modules = {}
public = set()
for row in sys.argv[3:]:
    require(re.fullmatch(r"[a-z]+(?: [A-Za-z_][A-Za-z_0-9-]*)+", row), "invalid rule: " + row)
    kind, name, *targets = row.split()
    if kind == "library" and library is None and not targets:
        library = name
    elif kind == "public" and not public:
        public.update([name, *targets])
    elif kind in ("package", "module"):
        rules = packages if kind == "package" else modules
        require(name not in rules, "duplicate rule: " + name)
        rules[name] = targets
    else:
        sys.exit("Invalid rule: " + row)
require(library in packages and modules, "expected library, package and module rules")
for rules in (packages, modules):
    for targets in rules.values():
        require(all(target in rules for target in targets), "unknown rule target")

errors = []
def check(graph, allowed):
    for source, edges in graph.items():
        for target, location in edges.items():
            if target not in allowed.get(source, []):
                errors.append(f"{location}: forbidden {source} -> {target}")
    try:
        # TopologicalSorter expects predecessors, so reverse its cycle for the report.
        graphlib.TopologicalSorter(graph).prepare()
    except graphlib.CycleError as cycle:
        errors.append("cycle: " + " -> ".join(reversed(cycle.args[1])))

manifest = pathlib.Path.cwd() / "Cargo.toml"
metadata = subprocess.check_output([
    "cargo", "metadata", "--offline", "--no-deps", "--format-version=1",
    "--manifest-path", manifest
], cwd="/tmp")
members = {p["name"]: p for p in json.loads(metadata)["packages"]}
require(library in members, "missing library package")
package_graph = {}
for name, package in members.items():
    location = str(pathlib.Path(package["manifest_path"]).relative_to(root))
    if name not in packages:
        errors.append(f"{location}: unknown package {name}")
    package_graph[name] = {
        dep["name"]: location for dep in package["dependencies"]
        if dep["kind"] != "dev" and dep["name"] in members
    }
check(package_graph, packages)
print("packages", json.dumps(package_graph, sort_keys=True), flush=True)
for error in errors:
    print(error, flush=True)
package_errors = len(errors)

package = members[library]
targets = [t for t in package["targets"] if "lib" in t["kind"]]
require(len(targets) == 1, "expected one lib target")
require(not any("custom-build" in t["kind"] for t in package["targets"]), "build script")
require(not package["features"].get("default"), "default features")
target = targets[0]
source = pathlib.Path(target["src_path"]).relative_to(root)
command = ["rustc", "--crate-type=lib", "--crate-name", target["name"],
           "--edition", target["edition"], "-Zunpretty=hir-tree", source]
version = subprocess.check_output(["rustc", "-V"], text=True)
require(version.startswith("rustc 1.92."), "unsupported HIR version " + version)

# The pinned compiler emits one owner per item. Only resolved local DefIds
# are edges. Ignore parent/child ownership records and the item's own HirIds.
owner = re.compile(r"^DefId\(0:\d+ ~ \w+\[\w+\](.*?)\) => OwnerNodes \{")
reference = re.compile(r"^\s+DefId\(0:\d+ ~ \w+\[\w+\]::([^:)]+)")
span = re.compile(r"^\s+span: (.+?:\d+:\d+): ")
visibility = re.compile(r"^                vis_span: (.+?):(\d+):(\d+): (\d+):(\d+) ")
graph = {}
references = {}
exports = {}
seen = False
with subprocess.Popen(command, cwd=root, env=dict(os.environ, RUSTC_BOOTSTRAP="1"),
                      stdout=subprocess.PIPE, text=True) as compiler:
    for line in compiler.stdout:
        if match := owner.match(line):
            seen = True
            path = match[1].split("::")[1:]
            name = path[0] if path else ""
            location = None
            kind = None
            alias = None
            single = False
            list_stem = False
            module_use = False
            segments = False
            continue
        require(seen, "unexpected HIR header")
        if line.startswith("                kind: ") and kind is None:
            kind = re.search(r"kind: (\w+)", line)[1]
        if single:
            alias = line.strip().split("#")[0]
            single = False
        if kind == "Use":
            if line.strip() == "ListStem,":
                list_stem = True
            if line.strip() == "Single(":
                single = True
            if line.strip() == "segments: [":
                segments = True
            if not segments and line.strip() == "Mod,":
                module_use = True
        if match := span.match(line):
            location = match[1]
            if len(path) == 1 and kind == "Mod" and name not in graph:
                graph[name] = {}
                if name not in modules:
                    errors.append(f"{location}: unknown module {name}")
        if len(path) > 1 and (match := reference.match(line)):
            dest = match[1]
            if dest != name:
                references.setdefault((name, dest), location)
        if len(path) == 1 and not list_stem and (match := visibility.match(line)):
            if match[2] == match[4] and int(match[5]) - int(match[3]) == 3:
                exported = (alias or "*") if kind == "Use" else name
                exports[exported] = location
                if kind == "Mod" or module_use or exported not in public:
                    errors.append(f"{location}: forbidden export {exported}")
    require(compiler.wait() == 0 and seen, "rustc could not resolve library paths")
for (name, dest), location in references.items():
    if name in graph and dest in graph:
        require(location, "missing reference location for " + dest)
        graph[name][dest] = location
check(graph, modules)
print("modules", json.dumps(graph, sort_keys=True))
print("exports", json.dumps(exports, sort_keys=True))
for error in errors[package_errors:]:
    print(error)
print("violations", len(errors))
sys.exit(int(bool(errors)))
`;
