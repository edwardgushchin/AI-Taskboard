// Appended only to the isolated Cargo bootstrap. The base is data, never executed.
export const rustLint = String.raw`
import re, subprocess, tomllib, shlex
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

def attributes(value, condition=""):
    for part in split_args(value):
        m = re.fullmatch(r"(allow|expect|cfg_attr)\s*\((.*)\)", part, re.S)
        if not m:
            continue
        args = list(split_args(m[2]))
        if m[1] == "cfg_attr":
            yield from attributes(",".join(args[1:]), ",".join(filter(None, [condition, args[0]])))
        else:
            for arg in args:
                if "=" not in arg:
                    yield m[1], re.sub(r"\s", "", arg), condition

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

def scan(path, source, targets):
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
        for match in matches:
            gate = re.fullmatch(r"\s*cfg\s*\((.*)\)\s*", match[2], re.S)
            if gate:
                a, b = gate.span(1)
                expr = source[match.start(2)+a:match.start(2)+b]
                prefix = re.search(r"(?:#\s*\[[^\]]*\]\s*)+$", code[:match.start()])
                start = prefix.start() if prefix else match.start()
                end = len(code) if match[1] else item_end(code, match.end())
                gates.append((start, end, expr))
        for match in matches:
            if not re.search(r"\b(allow|expect)\b", match[2]):
                continue
            start, end = match.span()
            original = source[start:end]
            # Recover literal cfg values and reasons only at real metadata positions.
            reason = re.search(r"\breason\s*=\s*(_+)", match[2])
            why = ""
            if reason:
                a,b = reason.span(1)
                why = source[match.start(2)+a:match.start(2)+b].strip('" ')
            stop = len(code) if match[1] else item_end(code, end)
            scope = "file" if match[1] else re.sub(r"^(?:\s*#\s*\[[^\]]*\])*\s*", "", code[end:stop])
            scope = re.split(r"[\n{;(]", scope)[0].strip()[:120] or "item"
            for kind, rule, condition in attributes(match[2]):
                if condition:
                    offset = match[2].find(condition)
                    if offset < 0:
                        raise ValueError("Unsupported nested cfg_attr")
                    condition = original[match.start(2)-start+offset:][:len(condition)]
                conditions = [expr for a, b, expr in gates if a <= start < b]
                if condition:
                    conditions.append(condition)
                condition = ", ".join(conditions)
                selected = [name for name in targets if all(enabled(c, configs[name]) for c in conditions)]
                if not selected:
                    continue
                item = entry(rule, kind, scope, code.count("\n",0,start)+1, condition, why)
                yield dict(item, targets=selected, start=len(source[:start].encode()), end=len(source[:stop].encode()))
        return
    data = tomllib.loads(source)
    def location(key):
        return next((i for i,s in enumerate(lines,1) if key in s and "=" in s and not s.lstrip().startswith("#")), 1)
    if path.endswith("Cargo.toml"):
        for section, table in [("package", data), ("workspace", data.get("workspace", {}))]:
            for group, rules in table.get("lints", {}).items():
                if not isinstance(rules, dict):
                    continue
                for key, value in rules.items():
                    level = value.get("level") if isinstance(value, dict) else value
                    if level == "allow":
                        rule = key if group == "rust" else group+"::"+key
                        yield entry(rule, "allow", section, location(key))
        return
    for section, table in [("build",data.get("build",{})), ("env", data.get("env",{})), *data.get("target",{}).items()]:
        for key, value in table.items():
            if key.lower() not in ("rustflags","cargo_encoded_rustflags","cargo_build_rustflags","rustdocflags"):
                continue
            if isinstance(value,dict):
                value = value["value"]
            flags = shlex.split(value.replace("\x1f", " ")) if isinstance(value,str) else value
            for m in re.finditer(r"(?:^|\s)(-A|--allow|--cap-lints)[ =]*([^\s]+)", " ".join(flags)):
                yield entry(m[2], m[1], section+"."+key, location(key))

def enabled(expr, cfg):
    expr = expr.strip()
    group = re.fullmatch(r"(not|all|any)\s*\((.*)\)",expr,re.S)
    if group:
        values = [enabled(x,cfg) for x in split_args(group[2])]
        if group[1] == "not":
            return not values[0]
        return all(values) if group[1]=="all" else any(values)
    return re.sub(r"\s*=\s*", "=", expr) in cfg

def collect(files, active):
    result = []
    for path, source in files.items():
        if path in active:
            result.extend(scan(path,source,active[path]))
    return result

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

def cargo(args):
    run = subprocess.run(args, capture_output=True, text=True)
    if run.returncode:
        raise ValueError(run.stderr[-3000:]+run.stdout[-3000:])
    return run.stdout

def audit():
    command = sys.argv[2:]
    normal = subprocess.run(command, capture_output=True, text=True)
    log = normal.stderr + normal.stdout
    report = dict(normal=log, exceptions=[], suppressed=None, missing=[], complete=False)
    try:
        opts = command[:command.index("--")] if "--" in command else command
        cfg_args = ["rustc", "--print", "cfg"]
        for i, opt in enumerate(opts):
            if opt == "--target":
                cfg_args.extend([opt, opts[i+1]])
            if opt.startswith("--target="):
                cfg_args.append(opt)
        cfg = set(cargo(cfg_args).splitlines()) | {"clippy"}
        def probe(flags):
            output = cargo([*opts,"--message-format=json","--",*flags])
            events = [json.loads(line) for line in output.splitlines()]
            if not events or not events[-1].get("success"):
                raise ValueError("Incomplete Clippy JSON")
            return events
        events = probe([])
        active = {}
        def include(path, name):
            path = path.resolve()
            if path.is_relative_to(root):
                names = active.setdefault(str(path.relative_to(root)),[])
                if name not in names:
                    names.append(name)
        for event in events:
            if event["reason"] != "compiler-artifact":
                continue
            target = event["target"]
            test = event["profile"]["test"]
            name = target["name"]+":"+target["kind"][0]+(":test" if test else "")
            configs[name] = cfg | ({"test"} if test else set()) | {'feature="'+f+'"' for f in event["features"]}
            include(Path(target["src_path"]),name)
            include(Path(event["manifest_path"]),name)
            for file in event["filenames"]:
                dep = Path(file).with_suffix(".d")
                if not dep.exists() and dep.name.startswith("lib"):
                    dep = dep.with_name(dep.name[3:])
                if dep.exists():
                    for line in dep.read_text().splitlines():
                        if line.endswith(".rs:"):
                            include(Path(line[:-1]),name)
            for folder in [Path.cwd(), *Path.cwd().parents]:
                for file in ["Cargo.toml",".cargo/config",".cargo/config.toml"]:
                    include(folder / file,name)
        if not configs:
            raise ValueError("No compiled targets")
        current = collect(inputs,active)
        report["exceptions"] = current
        report["removed"] = compare(collect(base,active),current)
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
                path = str(Path(span["file_name"]).resolve().relative_to(root))
                key = (rule,path,span["byte_start"],span["byte_end"],msg["message"])
                row = found.setdefault(key,dict(rule=rule,file=path,line=span["line_start"],
                    start=span["byte_start"],end=span["byte_end"],message=msg["message"],targets=[]))
                if name not in row["targets"]:
                    row["targets"].append(name)
        report.update(suppressed=len(found),diagnostics=list(found.values()),count=len(current))
        for item in current:
            why = item["reason"]
            missing = report["missing"]
            where = item["file"]+":"+str(item["line"])+" "+item["rule"]
            if not re.search(r"\w",why):
                missing.append(where+" reason required")
            if re.search("temporary|временн|remove when",why,re.I):
                if not re.search(r"remove when:\s*\w",why,re.I):
                    missing.append(where+" remove when: condition required")
                if not any(d["rule"] == item["rule"] and set(d["targets"]).intersection(item["targets"])
                           and ("start" not in item or (d["file"] == item["file"] and
                                item["start"] <= d["start"] < item["end"])) for d in found.values()):
                    missing.append(where+" remove obsolete temporary exception")
        report.update(complete=True)
    except Exception as error:
        report["unavailable"] = str(error)
    print(json.dumps(report, ensure_ascii=False))
    sys.exit(normal.returncode or int(not report["complete"] or bool(report["missing"])))

configs = {}
inputs = {path: (root / path).read_bytes().decode() for path in names
          if path.endswith((".rs","Cargo.toml","/.cargo/config","/.cargo/config.toml"))
          or path in (".cargo/config",".cargo/config.toml")}
audit()
`;
