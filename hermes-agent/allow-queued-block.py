from pathlib import Path

path = Path("/opt/hermes/plugins/kanban/dashboard/plugin_api.py")
source = path.read_text(encoding="utf-8")
old = """            elif s == "blocked":
                ok = kanban_db.block_task(conn, task_id, reason=payload.block_reason)
"""
new = """            elif s == "blocked":
                # The structured worker block verb accepts only ready/running.
                # Operators and external reconcilers must also be able to move
                # queued cards out of triage/todo/scheduled without claiming or
                # dispatching them first.
                current = kanban_db.get_task(conn, task_id)
                if current and current.status in ("triage", "todo", "scheduled"):
                    ok = _set_status_direct(conn, task_id, "blocked")
                else:
                    ok = kanban_db.block_task(conn, task_id, reason=payload.block_reason)
"""

handler = '    "blocked": lambda conn, tid, p: kanban_db.block_task(conn, tid, reason=getattr(p, "block_reason", None)),'
replacement = '    "blocked": lambda conn, tid, p: _block_queued_or_active(conn, tid, getattr(p, "block_reason", None)),'
helper = '\n\ndef _block_queued_or_active(conn, task_id, reason):\n    current = kanban_db.get_task(conn, task_id)\n    if current and current.status in ("triage", "todo", "scheduled"):\n        return _set_status_direct(conn, task_id, "blocked")\n    return kanban_db.block_task(conn, task_id, reason=reason)\n\n\n'

if source.count(old) == 1:
    patched = source.replace(old, new, 1)
elif source.count(handler) == 1 and source.count("_STATUS_HANDLERS: dict[str, Any] = {") == 1:
    patched = source.replace("_STATUS_HANDLERS: dict[str, Any] = {", helper + "_STATUS_HANDLERS: dict[str, Any] = {", 1).replace(handler, replacement, 1)
else:
    raise SystemExit("upstream queued-block patch point changed; refusing an unsafe image build")

compile(patched, str(path), "exec")
path.write_text(patched, encoding="utf-8")
