// Appended to the Cargo bootstrap. The base is data, never executed.
export const rustLint = String.raw`
import re, subprocess, tempfile, tomllib, shlex
from pathlib import Path

def split_args(value):
    depth = start = 0
    for i, ch in enumerate(value):
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif ch == "," and not depth:
            yield value[start:i].strip()
            start = i + 1
    if value[start:].strip():
        yield value[start:].strip()

# Preserve offsets, including nested block comments, escaped and raw literals.
token = re.compile(r'//[^\n]*|/\*|(?:br|cr|r)(#*)".*?"\1#*(?!#)|"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])\'', re.S)
def mask(source):
    result = list(source)
    pos = 0
    while match := token.search(source, pos):
        pos = match.end()
        if match[0] == "/*":
            depth = 1
            for marker in re.finditer(r"/\*|\*/", source[pos:]):
                depth += 1 if marker[0] == "/*" else -1
                if not depth:
                    pos += marker.end()
                    break
            else:
                raise ValueError("Unclosed comment")
        fill = " " if match[0].startswith("/") else "_"
        result[match.start():pos] = re.sub(r"[^\n]", fill, source[match.start():pos])
    return "".join(result)

def attributes(value, source, conditions=()):
    # Slice masked and original text together so sibling attributes cannot share a reason.
    cursor = 0
    for part in split_args(value):
        start = value.index(part, cursor)
        cursor = start + len(part)
        m = re.fullmatch(r"(allow|expect|cfg_attr)\s*\((.*)\)", part, re.S)
        if not m:
            continue
        args = m[2]
        original = source[start+m.start(2):start+m.end(2)]
        if m[1] == "cfg_attr":
            condition = next(split_args(args))
            end = args.index(condition) + len(condition)
            tail = args.find(",", end) + 1
            if tail:
                yield from attributes(args[tail:], original[tail:], conditions + (original[:end].strip(),))
            continue
        reason = re.search(r"\breason\s*=\s*(?=_)", args)
        why = ""
        if reason:
            literal = token.match(original, reason.end())
            if not literal:
                raise ValueError("Expected a Rust string literal for reason")
            text = literal[0]
            why = text[text.index('"') + 1:text.rindex('"')]
        for arg in split_args(args):
            if "=" not in arg:
                yield m[1], re.sub(r"\s", "", arg), conditions, why

def item_end(code, start):
    depth = 0
    for i in range(start, len(code)):
        char = code[i]
        if char == ";" and not depth:
            return i + 1
        if char in "{([":
            depth += 1
        if char in "})]":
            depth -= 1
            if char == "}" and not depth:
                return i + 1
    return len(code)

def toml_positions(lines):
    # Parse whole statements so quoted keys, dotted keys and multiline values
    # have the same meaning here as in the manifest. Never search value text.
    positions = {}
    table = ()
    pending = []
    for number, line in enumerate(lines, 1):
        if not pending:
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            start = number
        pending.append(line)
        try:
            statement = tomllib.loads("\n".join(pending))
        except tomllib.TOMLDecodeError:
            # The complete document has already passed tomllib validation.
            continue
        header = pending[0].lstrip().startswith("[")
        pending.clear()
        if header:
            table = ()
            while isinstance(statement, dict) and statement:
                key, statement = next(iter(statement.items()))
                table += (key,)
            positions[table] = start
        else:
            stack = [(table, statement)]
            while stack:
                prefix, fields = stack.pop()
                for key, value in fields.items():
                    path = prefix + (key,)
                    positions[path] = start
                    if isinstance(value, dict):
                        stack.append((path, value))
    return positions

def scan(path, source, targets, modules, platform, triple, configs):
    lines = source.splitlines()
    def entry(rule, kind, scope, line, condition="", reason=""):
        if not reason and line > 1:
            comment = re.match(r"\s*(?://|#)\s*reason:\s*(.+)", lines[line-2], re.I)
            if comment:
                reason = comment[1]
        return dict(file=path, line=line, rule=rule.replace("-", "_"), kind=kind,
                    scope=scope, condition=condition, reason=reason.strip(), targets=targets)
    if path.endswith(".rs"):
        code = mask(source)
        pattern = re.compile(r"#\s*(!?)\s*\[([^\]]*)\]")
        gates = []
        matches = list(pattern.finditer(code))
        blocks = []
        for mod in re.finditer(r"\bmod\s+(?:r#)?(\w+)\s*([{;])", code):
            parents = [name for name, start, end in blocks if start < mod.start() < end]
            if mod[2] == "{":
                blocks.append((mod[1], mod.start(), item_end(code, mod.start())))
            else:
                override = re.search(r'#\s*\[\s*path\s*=\s*(_+)\s*\]\s*(?:#\s*\[[^\]]*\]\s*)*(?:pub\s+)?$', code[:mod.start()])
                filename = source[override.start(1):override.end(1)].strip('"') if override else None
                modules.append((mod.start(), parents, mod[1], filename))
        for match in matches:
            gate = re.fullmatch(r"\s*cfg\s*\((.*)\)\s*", match[2], re.S)
            if gate:
                a, b = gate.span(1)
                expr = source[match.start(2)+a:match.start(2)+b]
                prefix = re.search(r"(?:#\s*\[[^\]]*\]\s*)+$", code[:match.start()])
                start = prefix.start() if prefix else match.start()
                if match[1]:
                    end = min((b for _, a, b in blocks if a < start < b), default=len(code))
                else:
                    end = item_end(code, match.end())
                gates.append((start, end, expr))
        def selected_at(pos, extra=()):
            conditions = [expr for a, b, expr in gates if a <= pos < b]
            conditions.extend(extra)
            names = [name for name in targets if all(enabled(c, configs[name]) for c in conditions)]
            return names, ", ".join(conditions)

        modules[:] = [(pos, parents, name, filename, selected_at(pos)[0])
                      for pos, parents, name, filename in modules]
        for match in matches:
            if not re.search(r"\b(allow|expect)\b", match[2]):
                continue
            start, end = match.span()
            parents = [(name, b) for name, a, b in blocks if a < start < b]
            if match[1]:
                stop = parents[-1][1] if parents else len(code)
                scope = "mod " + "::".join(name for name, _ in parents) if parents else "file"
            else:
                stop = item_end(code, end)
                header = re.sub(r"^(?:\s*#\s*\[[^\]]*\])*\s*", "", code[end:stop])
                scope = re.split(r"[\n{;(]", header)[0].strip()[:120] or "item"
                if parents:
                    scope = "::".join([name for name, _ in parents] + [scope])
            original = source[match.start(2):match.end(2)]
            for kind, rule, extra, why in attributes(match[2], original):
                selected, condition = selected_at(start, extra)
                if not selected:
                    continue
                item = entry(rule, kind, scope, code.count("\n",0,start)+1, condition, why)
                yield dict(item, targets=selected, start=len(source[:start].encode()), end=len(source[:stop].encode()))
        return
    data = tomllib.loads(source)
    positions = toml_positions(lines)
    if path.endswith("Cargo.toml"):
        for section, table in [("package", data), ("workspace", data.get("workspace", {}))]:
            for group, rules in table.get("lints", {}).items():
                if not isinstance(rules, dict):
                    continue
                for key, value in rules.items():
                    level = value.get("level") if isinstance(value, dict) else value
                    if level == "allow":
                        rule = key if group == "rust" else group+"::"+key
                        prefix = ("workspace",) if section == "workspace" else ()
                        line = positions[prefix + ("lints", group, key)]
                        yield entry(rule, "allow", section, line)
        return
    sections = []
    for section, table in data.get("target", {}).items():
        gate = re.fullmatch(r"cfg\((.*)\)", section)
        if section == triple or (gate and enabled(gate[1], platform)):
            sections.append((section, table))
    if not any("rustflags" in table for _, table in sections):
        sections.append(("build", data.get("build", {})))
    sections.append(("env", data.get("env", {})))
    for section, table in sections:
        for key, value in table.items():
            if key.lower() not in ("rustflags","cargo_encoded_rustflags","cargo_build_rustflags","rustdocflags"):
                continue
            if isinstance(value,dict):
                value = value["value"]
            flags = shlex.split(value.replace("\x1f", " ")) if isinstance(value,str) else value
            for m in re.finditer(r"(?:^|\s)(-A|--allow|--cap-lints)[ =]*([^\s]+)", " ".join(flags)):
                prefix = () if section in ("build", "env") else ("target",)
                yield entry(m[2], m[1], section+"."+key, positions[prefix + (section, key)])

def enabled(expr, cfg):
    expr = expr.strip()
    group = re.fullmatch(r"(not|all|any)\s*\((.*)\)",expr,re.S)
    if group:
        values = [enabled(x,cfg) for x in split_args(group[2])]
        if group[1] == "not":
            return not values[0]
        return all(values) if group[1]=="all" else any(values)
    return re.sub(r"\s*=\s*", "=", expr) in cfg

def collect(files, roots, platform, triple, configs, dependencies=None):
    # Follow declarations in each snapshot independently. Never execute base sources.
    result = []
    pending = [(path, targets, Path(path).parent) for path, targets in roots.items() if path in files]
    seen = set()
    while pending or dependencies:
        if not pending:
            # Keep compiler-discovered files (for example include!) in the current inventory.
            pending.extend((path, targets, Path(path).parent) for path, targets in dependencies.items()
                           if path in files)
            dependencies = None
            continue
        path, targets, folder = pending.pop()
        targets = sorted(name for name in targets if (path, name) not in seen)
        if not targets:
            continue
        seen.update((path, name) for name in targets)
        source = files[path]
        modules = []
        items = list(scan(path, source, targets, modules, platform, triple, configs))
        result.extend(items)
        for pos, parents, name, filename, selected in modules:
            directory = folder.joinpath(*parents, name)
            candidates = [directory.as_posix() + ".rs", (directory / "mod.rs").as_posix()]
            if filename:
                parent = directory.parent if parents else Path(path).parent
                candidates = [Path(os.path.normpath(parent / filename)).as_posix()]
                directory = Path(candidates[0]).parent
            for child in candidates:
                if child not in files or not selected:
                    continue
                pending.append((child, selected, directory))
                offset = len(source[:pos].encode())
                for item in items:
                    if item["start"] <= offset < item["end"]:
                        item.setdefault("modules", []).append(child)
                break
    return result

def lint_groups():
    groups = {}
    in_groups = False
    for line in cargo(["clippy-driver", "-W", "help"]).splitlines():
        if line.startswith("Lint groups "):
            in_groups = True
        elif line.startswith("Lint checks "):
            in_groups = False
        elif in_groups:
            row = re.fullmatch(r"\s*([\w:-]+)\s+([\w:-]+(?:,\s*[\w:-]+)*)\s*", line)
            if row:
                name = row[1].replace("-", "_")
                groups[name] = {member.strip().replace("-", "_") for member in row[2].split(",")}
    if "dead_code" not in groups.get("unused", ()):
        raise ValueError("Cannot read lint groups from clippy-driver")
    return groups

def covers(item, diagnostic, groups):
    if item["rule"] != diagnostic["rule"] and diagnostic["rule"] not in groups.get(item["rule"], ()):
        return False
    if not set(item["targets"]).intersection(diagnostic["targets"]):
        return False
    if "start" not in item:
        return True
    if item["file"] == diagnostic["file"]:
        return item["start"] <= diagnostic["start"] < item["end"]
    for child in item.get("modules", []):
        folder = Path(child).with_suffix("")
        if folder.name == "mod":
            folder = folder.parent
        if diagnostic["file"] == child or Path(diagnostic["file"]).is_relative_to(folder):
            return True
    return False

def compare(old, current):
    for item in current:
        for keys in [("file","rule","scope","condition","kind","targets"), ("file","rule")]:
            previous = next((x for x in old if all(x[k]==item[k] for k in keys)), None)
            if previous:
                old.remove(previous)
                if len(keys)==2:
                    item.update(status="expanded", previous=previous)
                else:
                    item.update(status="existing")
                break
        else:
            item.update(status="new")
    return [dict(x,status="removed") for x in old]

def cargo(args, cwd=None):
    run = subprocess.run(args, cwd=cwd, capture_output=True, text=True)
    if run.returncode:
        raise ValueError(run.stderr[-3000:]+run.stdout[-3000:])
    return run.stdout

def target_platform(files, opts, host):
    for i, opt in enumerate(opts):
        if opt == "--target":
            return opts[i+1]
        if opt.startswith("--target="):
            return opt.split("=", 1)[1]
    if os.environ.get("CARGO_BUILD_TARGET"):
        return os.environ["CARGO_BUILD_TARGET"]
    for folder in [Path.cwd(), *Path.cwd().parents]:
        if not folder.is_relative_to(root):
            break
        for file in (".cargo/config", ".cargo/config.toml"):
            config = files.get((folder / file).relative_to(root).as_posix())
            if config is None:
                continue
            target = tomllib.loads(config).get("build", {}).get("target")
            if isinstance(target, list):
                if len(target) != 1:
                    raise ValueError("Expected one Cargo target platform")
                target = target[0]
            if target:
                return target
            break
    return host

def baseline_features(opts, triple, same_platform):
    manifests = {path: text for path, text in base.items() if Path(path).name == "Cargo.toml"}
    if not manifests:
        return {}
    if same_platform and manifests == {p: s for p, s in inputs.items() if Path(p).name == "Cargo.toml"}:
        return None
    # Resolve the old package graph without compiling or loading project Cargo config.
    # Empty source files preserve target discovery, including workspace members.
    with tempfile.TemporaryDirectory() as directory:
        folder = Path(directory)
        for path in base:
            if path in manifests or path.endswith(".rs"):
                dest = folder / path
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_text(manifests.get(path, ""))
        cwd = folder / Path.cwd().relative_to(root)
        if not cwd.is_dir():
            return {}
        args = ["cargo", "tree", "--offline", "--target", triple, "--prefix", "none", "--format", "{p}|{f}"]
        values = ("--features", "-F", "--package", "-p", "--exclude", "--manifest-path")
        for i, opt in enumerate(opts):
            if opt in values:
                args.extend([opt, opts[i+1]])
            elif opt in ("--workspace", "--all-features", "--no-default-features"):
                args.append(opt)
            elif opt.startswith(("-F", "-p", "--features=", "--package=", "--exclude=", "--manifest-path=")):
                args.append(opt)
        features = {}
        for line in cargo(args, cwd).splitlines():
            row = re.fullmatch(r".+ v\S+ \((.+)\)\|(\S*)(?: \(\*\))?", line)
            if not row or not Path(row[1]).is_relative_to(folder):
                continue
            manifest = (Path(row[1]).relative_to(folder) / "Cargo.toml").as_posix()
            features.setdefault(manifest, set()).update(filter(None, row[2].split(",")))
        return features

def audit():
    command = sys.argv[2:]
    strict = command[-3:] == ["--", "-D", "warnings"] or command[-2:] == ["--", "-Dwarnings"]
    args = list(command)
    if strict:
        args.insert(args.index("--"), "--message-format=json")
    normal = subprocess.run(args, capture_output=True, text=True)
    log = normal.stderr + normal.stdout
    report = dict(normal=log, exceptions=[], suppressed=None, missing=[], complete=False)
    try:
        opts = command[:command.index("--")] if "--" in command else command
        host = cargo(["rustc", "-vV"]).split("host: ")[1].splitlines()[0]
        triple = target_platform(inputs, opts, host)
        base_triple = target_platform(base, opts, host)
        platform = set(cargo(["rustc", "--print", "cfg", "--target", triple]).splitlines())
        base_platform = platform
        if base_triple != triple:
            base_platform = set(cargo(["rustc", "--print", "cfg", "--target", base_triple]).splitlines())
        def probe(flags):
            output = cargo([*opts,"--message-format=json","--",*flags])
            events = [json.loads(line) for line in output.splitlines()]
            if not events or events[-1]["reason"] != "build-finished" or events[-1]["success"] is not True:
                raise ValueError("Incomplete Clippy JSON")
            return events
        denied = []
        if strict:
            messages = [json.loads(line) for line in normal.stdout.splitlines()]
            if not messages or messages[-1]["reason"] != "build-finished" or \
                    messages[-1]["success"] is not (normal.returncode == 0):
                raise ValueError("Incomplete strict Clippy report")
            rendered = []
            for event in messages:
                if event["reason"] != "compiler-message":
                    continue
                msg = event["message"]
                rendered.append(msg["rendered"] or msg["message"])
                if msg["level"] == "error":
                    denied.append(msg)
                elif msg["level"] == "warning":
                    raise ValueError("Unexpected strict warning")
            report["normal"] = normal.stderr + "".join(rendered)
            if normal.returncode != (101 if denied else 0) or re.search(r"^warning:(?! build failed, waiting)", normal.stderr, re.M):
                raise ValueError("Unexpected Cargo failure or warning")
        events = probe([])
        report["visible"] = []
        if strict:
            def finding(msg):
                code = msg["code"]["code"]
                spans = [s for s in msg["spans"] if s["is_primary"]]
                span = spans[0]
                path = Path(span["file_name"]).resolve().relative_to(root).as_posix()
                if not code or not msg["message"] or not span["line_start"]:
                    raise ValueError("Incomplete lint location")
                key = str(span["column_start"])
                if code == "clippy::too_many_arguments" and span["text"]:
                    declaration = re.search(r"\bfn\s+((?:r#)?\w+)", span["text"][0]["text"])
                    if declaration:
                        key += ":" + declaration[1]
                return dict(lint=code, file=path, line=span["line_start"],
                            key=key, message=msg["message"], severity="error")
            for event in events:
                if event["reason"] == "compiler-message" and event["message"]["level"] == "warning":
                    report["visible"].append(finding(event["message"]))
            remaining = report["visible"].copy()
            for msg in denied:
                remaining.remove(finding(msg))
            if bool(denied) != bool(report["visible"]):
                raise ValueError("Inconsistent Clippy diagnostics")
            report["strictExit"] = normal.returncode
        previous = baseline_features(opts, base_triple, base_triple == triple)
        configs = {}
        base_configs = {}
        active = {}
        dependencies = {}
        def include(path, name, inventory=active):
            path = path.resolve()
            if path.is_relative_to(root):
                names = inventory.setdefault(path.relative_to(root).as_posix(),[])
                if name not in names:
                    names.append(name)
        for event in events:
            if event["reason"] != "compiler-artifact":
                continue
            manifest_path = Path(event["manifest_path"]).resolve()
            if not manifest_path.is_relative_to(root):
                continue
            manifest = manifest_path.relative_to(root).as_posix()
            target = event["target"]
            test = event["profile"]["test"]
            name = target["name"]+":"+target["kind"][0]+(":test" if test else "")
            common = {"clippy", "test"} if test else {"clippy"}
            configs[name] = platform | common | {'feature="'+f+'"' for f in event["features"]}
            if previous is None:
                base_configs[name] = configs[name]
            elif manifest in previous:
                base_configs[name] = base_platform | common | {'feature="'+f+'"' for f in previous[manifest]}
            elif manifest in base:
                raise ValueError("Cannot resolve base features for " + manifest)
            include(Path(target["src_path"]),name)
            include(manifest_path, name)
            for file in event["filenames"]:
                dep = Path(file).with_suffix(".d")
                if not dep.exists() and dep.name.startswith("lib"):
                    dep = dep.with_name(dep.name[3:])
                if dep.exists():
                    for line in dep.read_text().splitlines():
                        if line.endswith(".rs:"):
                            include(Path(line[:-1]), name, dependencies)
            for folder in [Path.cwd(), *Path.cwd().parents]:
                for file in ["Cargo.toml",".cargo/config",".cargo/config.toml"]:
                    include(folder / file,name)
        if not configs:
            raise ValueError("No compiled targets")
        current = collect(inputs, active, platform, triple, configs, dependencies)
        report["exceptions"] = current
        base_roots = {path: [name for name in targets if name in base_configs] for path, targets in active.items()}
        old = collect(base, base_roots, base_platform, base_triple, base_configs)
        report["removed"] = compare(old, current)
        rules = set()
        for item in current:
            rule = item["rule"]
            if not re.fullmatch(r"(?:clippy::)?[a-zA-Z_]\w*",rule) or item["kind"]=="--cap-lints" or rule=="warnings":
                raise ValueError("Cannot measure "+rule)
            rules.add(rule)
        visible = set()
        for event in events:
            if event["reason"] == "compiler-message":
                msg = event["message"]
                visible.add((event["package_id"], msg["message"], str(msg["code"]), str(msg["spans"])))
        found = {}
        if rules:
            opts = [arg for i, arg in enumerate(opts) if opts[i-1] not in ("-j","--jobs")
                    and not re.fullmatch(r"-j\d*|--jobs(?:=.*)?",arg)]
            opts.append("--jobs=1")
            forced = probe(["--force-warn="+rule for rule in sorted(rules)])
            # Cargo emits messages before their artifact. Serial compilation keeps them together.
            for event in reversed(forced):
                if event["reason"] == "compiler-artifact":
                    test = event["profile"]["test"]
                if event["reason"]!="compiler-message":
                    continue
                msg = event["message"]
                if msg["level"]!="warning":
                    continue
                if (event["package_id"], msg["message"], str(msg["code"]), str(msg["spans"])) in visible:
                    continue
                rule = (msg["code"] or {}).get("code")
                if rule in ("unknown_lints","renamed_and_removed_lints"):
                    raise ValueError(msg["message"])
                if rule=="unfulfilled_lint_expectations":
                    continue
                target = event["target"]
                name = target["name"]+":"+target["kind"][0]+(":test" if test else "")
                spans = [s for s in msg["spans"] if s["is_primary"]]
                if not spans or not rule:
                    raise ValueError("Incomplete diagnostic")
                span = spans[0]
                path = Path(span["file_name"]).resolve().relative_to(root).as_posix()
                key = (rule,path,span["byte_start"],span["byte_end"],msg["message"])
                row = found.setdefault(key,dict(rule=rule,file=path,line=span["line_start"],
                    start=span["byte_start"],end=span["byte_end"],message=msg["message"],targets=[]))
                if name not in row["targets"]:
                    row["targets"].append(name)
        report.update(suppressed=len(found),diagnostics=list(found.values()),count=len(current))
        groups = None
        for item in current:
            why = item["reason"]
            missing = report["missing"]
            where = item["file"]+":"+str(item["line"])+" "+item["rule"]
            if not re.search(r"\w",why):
                missing.append(where+" reason required")
            if re.search("temporary|временн|remove when",why,re.I):
                if not re.search(r"remove when:\s*\w",why,re.I):
                    missing.append(where+" remove when: condition required")
                if groups is None and found:
                    groups = lint_groups()
                if not any(covers(item, d, groups) for d in found.values()):
                    missing.append(where+" remove obsolete temporary exception")
        report.update(complete=True)
    except Exception as error:
        report["unavailable"] = str(error)
    print(json.dumps(report, ensure_ascii=False))
    sys.exit(normal.returncode or int(not report["complete"] or bool(report["missing"])))

inputs = {path: (root / path).read_bytes().decode() for path in names
          if path.endswith((".rs","Cargo.toml","/.cargo/config","/.cargo/config.toml"))
          or path in (".cargo/config",".cargo/config.toml")}
audit()
`;
