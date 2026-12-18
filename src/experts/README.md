# Board-owned expert packages

The builtin directory contains expert manifests, system prompts and original board workflows. catalog.json lists their stable IDs. library.json records source paths, SHA-256 and, for upstream skills, the pinned source commits. The library directory preserves supporting files and source licenses. First-party shared skills live under library/ai-taskboard and use the application MIT license.

The CLI reads bundled packages and skills from the installation. It materializes custom inline skills on their board when requested. Provider hooks, plugins and permission grants in upstream packages stay inactive. Runtime dependencies and service access remain environment requirements.
