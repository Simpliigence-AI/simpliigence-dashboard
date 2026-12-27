#!/usr/bin/env python3
"""ADLC deep dive worker: runs the ADLC engine for the cockpit's "Deep Dive from code" panel.

The cockpit never runs a step itself. A person's action in the panel sets
ticket_code_dives.pending_action; this worker claims the row, does that one step with the
engine's own commands, writes what happened to ticket_code_dive_events, and leaves the dive
waiting for the next person. It applies a gate decision only when a person recorded it in the
cockpit (code_dive_decide checks that it is the assigned person); it never decides one.

Actions
    start            fetch the code (incident zip or repo, and the project repo), compare them by
                     content, index the chosen code, run readiness -> waits for the BA
    rerun_readiness  BA added or changed context: reject the open gate with it, analyse again
    apply_ba         apply the BA's decision -> approved: waits for the architect's scope
    analyse          impact (with the architect's names), investigation, design -> waits for the
                     architect / tech lead
    rerun_design     architect added or changed context: reject with it, redo the design. On an
                     imported analysis (taken from a saved run, no engine design yet) it is a full
                     analysis with the context instead
    apply_architect  apply the architect's decision -> approved: handed to the developer

Environment
    SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   the cockpit's database (service role)
    ANTHROPIC_API_KEY                         the engine's model key
    ADLC_HOME            engine state, on the service's disk (default /data/adlc)
    CODE_DIR             fetched code (default /data/code)
    SANDBOX_PUSH_TOKEN   sandbox repos: read, fix branches and pull requests, the sandbox deploy Action
    CODE_REPO_TOKEN      optional fallback reader (older incident/project repos); not needed for support tickets
    PROD_REPO_TOKEN      production repos: Contents, Pull requests, Actions and Workflows read/write
                         (the production deploy runs as a GitHub Action in the production repo)
    POLL_SECONDS         default 5
"""

import base64
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

import drift as drift_sync

ADLC_HOME = Path(os.environ.get("ADLC_HOME", "/data/adlc"))
CODE_DIR = Path(os.environ.get("CODE_DIR", "/data/code"))
WORKER_USER = "cockpit-worker"
POLL = int(os.environ.get("POLL_SECONDS", "5"))
MODEL = "claude-sonnet-5-5"
UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"


def log(msg: str) -> None:
    print(time.strftime("%H:%M:%S"), msg, flush=True)


# --- the cockpit's database ---------------------------------------------------------------


class Db:
    """The few calls the worker makes, over Supabase's REST API on the service role."""

    def __init__(self) -> None:
        self.url = os.environ["SUPABASE_URL"].rstrip("/")
        self.key = os.environ["SUPABASE_SERVICE_ROLE_KEY"]

    def _call(self, method: str, path: str, body=None, headers=None, raw=False):
        req = urllib.request.Request(
            self.url + path, method=method,
            data=None if body is None else json.dumps(body).encode(),
            headers={"apikey": self.key, "Authorization": f"Bearer {self.key}",
                     "Content-Type": "application/json", **(headers or {})})
        with urllib.request.urlopen(req, timeout=120) as r:
            data = r.read()
        if raw:
            return data
        return json.loads(data) if data else None

    def claim(self):
        rows = self._call("POST", "/rest/v1/rpc/code_dive_claim", {})
        return rows[0] if rows else None

    def update(self, dive_id: str, fields: dict) -> None:
        fields = {**fields, "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
        self._call("PATCH", f"/rest/v1/ticket_code_dives?id=eq.{dive_id}", fields,
                   {"Prefer": "return=minimal"})

    def event(self, dive: dict, kind: str, actor_type: str, body: str, data=None,
              actor: str | None = None, role: str = "worker") -> None:
        self._call("POST", "/rest/v1/ticket_code_dive_events", {
            "dive_id": dive["id"], "version": dive["version"], "kind": kind,
            "actor_type": actor_type, "actor": actor or (MODEL if actor_type == "ai" else WORKER_USER),
            "role": role, "body_md": body, "data": data or {}}, {"Prefer": "return=minimal"})

    def patch_event(self, event_id: str, data: dict) -> None:
        self._call("PATCH", f"/rest/v1/ticket_code_dive_events?id=eq.{event_id}", {"data": data},
                   {"Prefer": "return=minimal"})

    def events(self, dive_id: str) -> list[dict]:
        return self._call("GET", f"/rest/v1/ticket_code_dive_events?dive_id=eq.{dive_id}&order=created_at")

    def notify(self, dive_id: str) -> None:
        """Ask the cockpit to email whoever this deep dive now waits for (sent once per state)."""
        headers = {"apikey": self.key, "Content-Type": "application/json"}
        if not self.key.startswith("sb_"):
            headers["Authorization"] = f"Bearer {self.key}"
        req = urllib.request.Request(self.url + "/functions/v1/code-dive-notify", method="POST",
                                     data=json.dumps({"dive_id": dive_id}).encode(), headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                log(f"notify {dive_id[:8]}: {r.read().decode()[:200]}")
        except urllib.error.HTTPError as e:
            log(f"notify {dive_id[:8]} failed ({e.code}): {e.read().decode()[:300]}")
        except Exception as e:  # an email failure never stops the deep dive
            log(f"notify {dive_id[:8]} failed: {e}")

    def waiting_org(self) -> list[dict]:
        """Deep dives from the org: they change in the cockpit, not here, and an org analysis ends
        on its own. Emails for them are asked for here every minute (sent once per state)."""
        return self._call("GET", "/rest/v1/ticket_code_dives?select=id&source=eq.org&pending_action=is.null"
                          "&stage=in.(ba_gate,scope,architect_gate,developer,rejected,code_check)"
                          f"&updated_at=gte.{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() - 3 * 86400))}")

    def waiting(self) -> list[dict]:
        return self._call("GET", "/rest/v1/ticket_code_dives?select=id&pending_action=is.null"
                          "&or=(stage.in.(ba_gate,scope,architect_gate,developer,rejected),error.not.is.null)")

    def account(self, name: str) -> dict | None:
        rows = self._call("GET", "/rest/v1/concierge_accounts?select=name,dd_consent_by,dd_consent_on,"
                          f"dd_consent_ref&name=ilike.{urllib.parse.quote(name)}")
        return rows[0] if rows else None

    def notes(self, ticket_id: str) -> list[dict]:
        """The ticket's internal notes, oldest first: how the team steers the AI. Never the client's."""
        return self._call("GET", "/rest/v1/ticket_messages?select=from_name,from_email,body_text,received_at"
                          f"&ticket_id=eq.{urllib.parse.quote(ticket_id)}&direction=eq.internal_note"
                          "&order=received_at")

    def history(self, ticket_id: str) -> list[dict]:
        """The ticket's conversation, oldest first: the client's emails and the team's replies."""
        return self._call("GET", "/rest/v1/ticket_messages?select=direction,from_name,from_email,body_text,received_at"
                          f"&ticket_id=eq.{urllib.parse.quote(ticket_id)}&direction=in.(inbound,outbound)"
                          "&order=received_at")

    def prod_login(self, account: str) -> dict | None:
        """The account's saved production login (service role only). Used for production steps only."""
        return self._call("POST", "/rest/v1/rpc/prod_login_get", {"p_account_name": account}) or None

    def upload(self, path: str, data: bytes, content_type: str = "application/zip") -> None:
        req = urllib.request.Request(
            f"{self.url}/storage/v1/object/ticket-attachments/{urllib.parse.quote(path)}", method="POST", data=data,
            headers={"apikey": self.key, "Authorization": f"Bearer {self.key}", "Content-Type": content_type,
                     "x-upsert": "true"})
        with urllib.request.urlopen(req, timeout=300) as r:
            r.read()

    def download(self, path: str) -> bytes:
        return self._call("GET", f"/storage/v1/object/ticket-attachments/{urllib.parse.quote(path)}", raw=True)

    def add_requests(self, rows: list[dict]) -> None:
        self._call("POST", "/rest/v1/ticket_ai_requests", rows, {"Prefer": "return=minimal"})

    def ticket(self, ticket_id: str) -> dict:
        return self._call("GET", "/rest/v1/tickets?select=id,ticket_number,subject,description,account"
                          f"&id=eq.{urllib.parse.quote(ticket_id)}")[0]

    def account_tickets(self, account: str, exclude: str) -> list[dict]:
        """The same client account's other tickets, newest first (open and closed). Never another account's."""
        return self._call("GET", "/rest/v1/tickets?select=id,ticket_number,subject,description,status,resolution"
                          f"&account=eq.{urllib.parse.quote(account)}&id=neq.{urllib.parse.quote(exclude)}"
                          "&order=created_at.desc&limit=400")

    def notes_for(self, ticket_ids: list[str]) -> list[dict]:
        ids = ",".join(urllib.parse.quote(f'"{i}"') for i in ticket_ids)
        return self._call("GET", "/rest/v1/ticket_messages?select=ticket_id,from_name,from_email,body_text,received_at"
                          f"&ticket_id=in.({ids})&direction=eq.internal_note&order=received_at")

    def attachment(self, attachment_id: str) -> tuple[str, bytes]:
        row = self._call("GET", "/rest/v1/ticket_attachments?select=file_name,storage_path"
                         f"&id=eq.{urllib.parse.quote(attachment_id)}")[0]
        path = urllib.parse.quote(row["storage_path"])
        return row["file_name"], self._call("GET", f"/storage/v1/object/ticket-attachments/{path}", raw=True)

    def attachment_row(self, attachment_id: str, ticket_id: str) -> dict | None:
        rows = self._call("GET", "/rest/v1/ticket_attachments?select=id,file_name,content_type,size_bytes,storage_path"
                          f"&id=eq.{urllib.parse.quote(attachment_id)}&ticket_id=eq.{urllib.parse.quote(ticket_id)}")
        return rows[0] if rows else None


# --- the engine ---------------------------------------------------------------------------


def adlc(*args: str, check: bool = True) -> tuple[str, float]:
    started = time.monotonic()
    done = subprocess.run(["adlc", *args], capture_output=True, text=True, cwd=ADLC_HOME,
                          env={**os.environ, "ADLC_HOME": str(ADLC_HOME)})
    out = (done.stdout + done.stderr).strip()
    if check and done.returncode != 0:
        raise RuntimeError(f"adlc {' '.join(args[:2])} failed: {out[-1500:]}")
    return out, time.monotonic() - started


def git(cwd: Path, *args: str) -> str:
    done = subprocess.run(["git", "-c", "user.email=adlc-worker@cockpit", "-c", "user.name=ADLC worker",
                           *args], cwd=cwd, capture_output=True, text=True)
    if done.returncode != 0:
        raise RuntimeError(f"git {args[0]} failed: {done.stderr.strip()[-500:]}")
    return done.stdout.strip()


def ensure_engine_home() -> None:
    ADLC_HOME.mkdir(parents=True, exist_ok=True)
    config = ADLC_HOME / "adlc.toml"
    if not config.exists():
        config.write_text("# Applications are added by the worker, one per deep dive.\n")


def customer_of(account: str) -> str:
    """The engine customer for a Concierge account: its name as a slug. A name ending in
    "-demo" stays a demo customer, which the engine treats as invented data."""
    slug = re.sub(r"[^a-z0-9]+", "-", (account or "unassigned").lower()).strip("-")[:40]
    return slug or "unassigned"


def is_demo(customer: str) -> bool:
    return customer.endswith("-demo")


def setup_customer(customer: str, consent: dict | None) -> str:
    """Once per customer (and again if its consent is recorded later): the customer, and its
    policy with the investigation switched on and, for a real client, the consent to send its
    code to the model provider. A consent with basis "managed_services_agreement" is not a written
    consent: the code is sent under the managed-services agreement, as decided by the reviewer who
    started the support ticket's deep dive, and the policy says so. Returns the policy version new
    runs start under."""
    msa = bool(consent and consent.get("basis") == "managed_services_agreement")
    version = "1.4.0" if msa else ("1.3.0" if consent else "1.2.0")
    marker = ADLC_HOME / f".ready-{customer}-{version}"
    if marker.exists():
        return version
    if not any(ADLC_HOME.glob(f".ready-{customer}-*")):
        adlc("init", "--customer", customer, "--user", WORKER_USER)
    policy = ADLC_HOME / f"policy-{customer}-{version}.toml"
    adlc("policy", "baseline", "--customer", customer, "--enable", "analysis.investigate.repository",
         "--enable", "analysis.impact.judge_context", "--out", str(policy), "--user", WORKER_USER)
    text = re.sub(r'^version = "[^"]+"', f'version = "{version}"', policy.read_text(), count=1, flags=re.M)
    if consent:
        text += ("\n[handling.provider_consent]\n"
                 f"recorded_by = {json.dumps(consent['by'])}\nrecorded_on = {json.dumps(consent['on'])}\n"
                 + (f"reference = {json.dumps(consent['ref'])}\n" if consent.get("ref") else "")
                 + ('basis = "managed_services_agreement"\n' if msa else ""))
    policy.write_text(text)
    adlc("policy", "validate", str(policy), "--user", WORKER_USER)
    adlc("policy", "publish", str(policy), "--user", WORKER_USER)
    marker.write_text("1")
    return version


def ensure_application(app: str, customer: str, workspace: Path, consent: dict | None,
                       support: bool = False) -> None:
    """The engine application for one deep dive. A support ticket keeps the engine's questions
    within the ticket (readiness and investigation) until the reviewer's context widens them."""
    config = ADLC_HOME / "adlc.toml"
    if f'id = "{app}"' not in config.read_text():
        within = 'questions = "within_item"\n' if support else ""
        with config.open("a") as f:
            f.write(f'\n[[application]]\nid = "{app}"\ncustomer = "{customer}"\npack = "salesforce"\n'
                    f'workspace = "{workspace}"\nbase_ref = "main"\n{within}\n[application.ado]\n'
                    f'project = "Concierge"\narea_path = "Concierge"\n')
    version = setup_customer(customer, consent)
    adlc("policy", "activate", "--application", app, "--policy-id", "baseline",
         "--version", version, "--user", WORKER_USER)


def ensure_persona(customer: str, user: str, personas: str) -> None:
    adlc("personas", "assign", "--customer", customer, "--user", user, "--personas", personas)


def app_id(dive: dict) -> str:
    return "dive-" + dive["id"].replace("-", "")[:12]


def story_id(ticket: dict) -> str:
    return f"TICKET-{ticket['ticket_number']}"


def story_path(dive: dict, ticket: dict) -> Path:
    return ADLC_HOME / "fixtures" / customer_of(ticket.get("account")) / f"{story_id(ticket)}-{dive['id'][:8]}.json"


MAX_NOTES_CHARS = 8000


def notes_text(notes: list[dict]) -> str:
    """The ticket's internal notes as the engine reads them, newest kept when they are long."""
    lines = [f"{(n.get('from_name') or n.get('from_email') or 'team')} ({str(n.get('received_at') or '')[:10]}): "
             f"{(n.get('body_text') or '').strip()}" for n in notes if (n.get("body_text") or "").strip()]
    out: list[str] = []
    for line in reversed(lines):
        if sum(len(x) for x in out) + len(line) > MAX_NOTES_CHARS:
            break
        out.insert(0, line)
    return "\n\n".join(out)


STOP_WORDS = set("""about after again also been before being could does from have into just more need needs only other
over please same should some such than that their them then there these they this those under very want were what when
where which while will with would your client ticket issue request update change changes""".split())
MAX_EARLIER, MAX_EARLIER_CHARS = 5, 9000


def words(text: str) -> set[str]:
    return {w for w in re.findall(r"[a-z0-9_]{4,}", (text or "").lower()) if w not in STOP_WORDS}


def earlier_tickets(db: "Db", ticket: dict) -> str:
    """Up to five of the same account's earlier tickets (open or closed) most like this one, with their
    resolution and internal notes, so the AI uses what the team already knows before it asks.
    Only the same account: one client's tickets never reach another client's analysis."""
    account = (ticket.get("account") or "").strip()
    if not account:
        return ""
    subj, body = words(ticket.get("subject") or ""), words(ticket.get("description") or "")
    if not subj and not body:
        return ""
    scored = []
    for t in db.account_tickets(account, ticket["id"]):
        ts, tb = words(t.get("subject") or ""), words(t.get("description") or "")
        score = 3 * len(subj & ts) + len(subj & tb) + len(body & ts) + 0.5 * len(body & tb)
        if score >= 3:
            scored.append((score, t))
    top = [t for _, t in sorted(scored, key=lambda x: -x[0])[:MAX_EARLIER]]
    if not top:
        return ""
    notes: dict[str, list[dict]] = {}
    for n in db.notes_for([t["id"] for t in top]):
        notes.setdefault(n["ticket_id"], []).append(n)
    parts = []
    for t in top:
        block = (f"Ticket #{t.get('ticket_number')} ({t.get('status') or 'unknown status'}): {t.get('subject') or ''}\n"
                 f"{(t.get('description') or '').strip()[:1200]}")
        if (t.get("resolution") or "").strip():
            block += f"\nResolution: {t['resolution'].strip()[:800]}"
        text = notes_text(notes.get(t["id"]) or [])
        if text:
            block += f"\nInternal notes:\n{text[-1200:]}"
        parts.append(block)
    return "\n\n".join(parts)[:MAX_EARLIER_CHARS]


MAX_HISTORY_CHARS = 10000


def history_text(msgs: list[dict]) -> str:
    """The ticket's emails and replies, oldest first; when it is long, the newest are kept."""
    out = []
    for m in msgs:
        body = re.sub(r"\n{3,}", "\n\n", (m.get("body_text") or "").strip())
        if not body:
            continue
        who = "Client" if m.get("direction") == "inbound" else "Simpliigence"
        name = m.get("from_name") or m.get("from_email") or ""
        out.append(f"{who} ({name}, {str(m.get('received_at') or '')[:10]}):\n{body[:3000]}")
    text = "\n\n".join(out)
    return text[-MAX_HISTORY_CHARS:] if len(text) > MAX_HISTORY_CHARS else text


SUPPORT_GUIDE = (
    "This is a support ticket from {account}, a Salesforce managed-services client of Simpliigence "
    "(\"{account}\" is the client's name, not a place or a business unit). Support tickets carry no written "
    "acceptance criteria and are not user stories: judge whether the request says enough to act on and to check "
    "that it was done, and ask only for what is missing for that. The ticket may ask for work with no code change "
    "(a data load, a configuration or a user change). Before asking a question, look at the client's earlier "
    "tickets below: when one answers it, use that and name the ticket number, so the reviewer can check it. "
    "Never ask for acceptance criteria or observable outcomes: done means the change the ticket asks for works "
    "in Salesforce. Read the client's code before asking anything (the object and field XML, validation rules, "
    "flows, Apex): what a field, a lookup, a status or a picklist is today is in the code, not a question for "
    "the reviewer. Ask only what neither the ticket nor the code can answer. The ticket's client account is the "
    "org these repos come from, so the values in its metadata are the client's values. A design choice with a usual "
    "Salesforce answer (a validation rule applies to every channel, UI, API, imports and integrations; a plain "
    "error message naming the missing field) is not a question: take that answer, say so in the design, and the "
    "reviewer changes it at design review if needed. Respect Salesforce's metadata limits in every new or changed "
    "component: API names at most 40 characters (a custom field before __c, a validation rule, an Apex class or "
    "trigger) and 80 for flows, record types and permission sets; labels at most 40 (fields) or 80 (objects); "
    "help text 510; a validation rule formula 5,000 characters and its error message 255; a text field 255, a "
    "long text area up to 131,072; a picklist value 255; at most 40 lookup relationships per object. The fix is "
    "validated in the sandbox org (check-only deploy) before anyone reviews it. When the fix depends on something "
    "the repos do not hold (standard picklist values such as Asset Status are often not in the backup), do not "
    "assume it: raise an information request with the SOQL or the Setup page that shows it. Not everything has "
    "to be solved in the deployment. Field access for a new field: look in the repo first. If a permission set "
    "already grants access to this field or to other fields of the same object, extend that permission set in the "
    "fix. If none does, decide between a permission set and a manual step after the deploy (read/edit given on "
    "the profiles by hand, naming them), say which and why in the design; the reviewer or developer can choose "
    "the manual step instead, and then a missing permission set is not a blocking problem.")


SUPPORT_DONE = ("Support ticket: no written acceptance criteria. Done means the change the ticket asks for works in "
                "Salesforce as described, checked by the team on sandbox before it goes to production.")


def write_story(dive: dict, ticket: dict, contexts: list[dict], notes: list[dict] | None = None,
                db: "Db | None" = None) -> str:
    """The incident as the engine reads it. The BA's context is part of the requirement (it comes
    before the BA's approval), so it goes into the description. The architect / tech lead's
    context comes after that approval and must not change what was approved, so it goes into an
    additional field: the design reads it, and the engine's change guard does not count it."""
    kept: list[dict] = []
    for c in contexts:
        if (c.get("data") or {}).get("skip") or (c.get("data") or {}).get("realigned"):
            continue
        if (c.get("data") or {}).get("note_id"):
            continue  # saved as an internal note: it comes in with the notes below
        if c.get("data", {}).get("replace"):
            kept = [k for k in kept if k["role"] != c["role"]]
        kept.append(c)
    parts = [ticket.get("description") or ""]
    ba_ctx = [f"{c['actor']}: {c['body_md']}" for c in kept if c["role"] == "ba"]
    if not is_support(dive):
        parts += [f"Context added by {c['actor']} (BA):\n{c['body_md']}" for c in kept if c["role"] == "ba"]
    # A support ticket has no BA sign-off: the reviewer's context is a field, like the notes, so the
    # engine's change guard (which counts the description) does not ask for a fresh readiness.
    arch = [f"{c['actor']}: {c['body_md']}" for c in kept if c["role"] == "architect"]
    ext = f"{story_id(ticket)}-{dive['id'][:8]}"
    earlier, history = "", ""
    if db is not None and is_support(dive):
        try:
            earlier = earlier_tickets(db, ticket)
        except Exception as e:  # earlier tickets help; they never stop the step
            log(f"{dive['id'][:8]}: could not read earlier tickets: {e}")
        try:
            history = history_text(db.history(ticket["id"]))
        except Exception as e:
            log(f"{dive['id'][:8]}: could not read the ticket's history: {e}")
    points = ""
    if db is not None and is_support(dive):
        ev = next((e for e in reversed(db.events(dive["id"])) if e["kind"] == "readiness"), None)
        blocking = (((ev or {}).get("data") or {}).get("report") or {}).get("blocking") or []
        points = "\n".join(f"- {b.get('issue') or ''} {('(' + b['question'] + ')') if b.get('question') else ''}".strip()
                           for b in blocking if (b.get("kind") or "").lower().replace(" ", "_") != "acceptance_criteria_gap")
    path = story_path(dive, ticket)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "customer_id": customer_of(ticket.get("account")), "source": "fixture", "external_id": ext,
        "item_type": "Incident", "title": ticket.get("subject") or ext,
        "description": "\n\n".join(p for p in parts if p.strip()),
        "acceptance_criteria": SUPPORT_DONE if is_support(dive) else "", "state": "New", "area_path": "Concierge",
        "fields": {**({"How to read this ticket": SUPPORT_GUIDE.format(account=ticket.get("account") or "the client")}
                      if is_support(dive) else {"Client account": ticket.get("account") or ""}),
                   **({"Ticket history (emails and replies, oldest first)": history} if history else {}),
                   **({"Earlier tickets from the same client": earlier} if earlier else {}),
                   **({"Points readiness raised (settle each from the code first; ask only what the code "
                       "cannot answer)": points} if points else {}),
                   **({"Reviewer's answers and context": "\n".join(ba_ctx)} if ba_ctx and is_support(dive) else {}),
                   **({"Architect / tech lead context": "\n".join(arch)} if arch else {}),
                   # Internal notes: how the team steers the AI. A field (like the reviewer's context)
                   # so the engine's change guard does not count it as a new requirement.
                   **({"Internal notes from the team": notes_text(notes)} if notes and notes_text(notes) else {})}},
        indent=2))
    return ext


def gate_of(output: str) -> dict | None:
    m = re.search(r"--expected-version (\d+) --request (\S+) --evidence (\S+)", output)
    return {"version": m.group(1), "request": m.group(2), "evidence": m.group(3)} if m else None


def last_gate(db: Db, dive: dict) -> dict:
    for e in reversed(db.events(dive["id"])):
        if e.get("data", {}).get("gate"):
            return e["data"]["gate"]
    raise RuntimeError("no open gate request is recorded for this deep dive")


def spent(run_id: str, customer: str) -> float | None:
    out, _ = adlc("show", run_id, "--customer", customer, "--user", WORKER_USER, check=False)
    m = re.search(r"Spent on the model by this run: \$([0-9.]+)", out)
    return float(m.group(1)) if m else None


# --- code ---------------------------------------------------------------------------------


def sfdx_root(folder: Path) -> Path:
    """The folder of the SFDX project in what was given (a zip often wraps it in one folder)."""
    for marker in ("sfdx-project.json",):
        hits = sorted(folder.rglob(marker), key=lambda p: len(p.parts))
        if hits:
            return hits[0].parent
    hits = sorted((p for p in folder.rglob("force-app") if p.is_dir()), key=lambda p: len(p.parts))
    if hits:
        return hits[0].parent
    if any(folder.rglob("package.xml")):
        raise RuntimeError("the code is in metadata API format; convert it to SFDX source format first "
                           "(sf project convert mdapi) and attach it again")
    raise RuntimeError("no Salesforce project found in the code (no sfdx-project.json or force-app)")


READ_TOKENS = {"prod": ("PROD_REPO_TOKEN", "CODE_REPO_TOKEN"), "sandbox": ("SANDBOX_PUSH_TOKEN", "CODE_REPO_TOKEN"),
               "other": ("CODE_REPO_TOKEN", "SANDBOX_PUSH_TOKEN")}


def fetch_repo(url: str, branch: str | None, into: Path, kind: str = "other") -> Path:
    # Reading: a production repo with PROD_REPO_TOKEN, a sandbox repo with SANDBOX_PUSH_TOKEN. CODE_REPO_TOKEN
    # is only an optional fallback (and the token for the older incident/project repos).
    names = READ_TOKENS[kind]
    token = next((os.environ[n] for n in names if os.environ.get(n)), "")
    auth = url
    if token and url.startswith("https://github.com/"):
        auth = url.replace("https://", f"https://x-access-token:{token}@", 1)
    cmd = ["git", "clone", "--depth", "1"] + (["--branch", branch] if branch else []) + [auth, str(into)]
    done = subprocess.run(cmd, capture_output=True, text=True, env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    if done.returncode != 0:
        hint = ("" if token else f" (no {names[0]} on the worker: set it to a token that can read this repo)")
        raise RuntimeError(f"could not fetch {url}{hint}: {done.stderr.strip().replace(token or '#', '***')[-300:]}")
    return into


def as_commit(src: Path, repo: Path) -> str:
    """Copy the project into a fresh git repository and commit it; return its tree fingerprint
    (the same files give the same fingerprint, whatever their history)."""
    if repo.exists():
        shutil.rmtree(repo)
    shutil.copytree(src, repo, ignore=shutil.ignore_patterns(".git", ".sf", ".sfdx", "node_modules"))
    git(repo, "init", "-q", "-b", "main")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "snapshot")
    return git(repo, "rev-parse", "HEAD^{tree}")


def files_of(repo: Path) -> dict[str, str]:
    out = git(repo, "ls-tree", "-r", "HEAD")
    return {line.split("\t", 1)[1]: line.split()[2] for line in out.splitlines() if "\t" in line}


def account_repos_check(db: Db, dive: dict, base: Path) -> Path:
    """Verify the ticket against the account's production repo, then its sandbox repo. With no
    production repo, sandbox alone. Records the commit each was read at (the checkpoint) and the
    files where sandbox has drifted from production, for the reviewer."""
    fields: dict = {}
    prod = sandbox = None
    if dive.get("prod_repo_url"):
        raw = fetch_repo(dive["prod_repo_url"], dive.get("prod_repo_branch"), base / "prod_raw", "prod")
        fields["prod_commit"] = git(raw, "rev-parse", "HEAD")
        prod = sfdx_root(raw)
        fields["incident_fingerprint"] = as_commit(prod, base / "prod")
    if dive.get("sandbox_repo_url"):
        try:
            raw = fetch_repo(dive["sandbox_repo_url"], dive.get("sandbox_repo_branch"), base / "sandbox_raw", "sandbox")
            fields["sandbox_commit"] = git(raw, "rev-parse", "HEAD")
            sandbox = sfdx_root(raw)
            fields["project_fingerprint"] = as_commit(sandbox, base / "sandbox")
        except RuntimeError as e:
            if prod is None:
                raise
            db.event(dive, "code_check", "system", f"Sandbox repo not read: {e}")
    if prod is None and sandbox is None:
        raise RuntimeError("no code to analyse: the account has no production or sandbox repo")
    if prod is not None and sandbox is not None:
        a, b = files_of(base / "prod"), files_of(base / "sandbox")
        # Salesforce metadata only: backup reports and workflows differ in every pair of repos.
        drift = sorted(p for p in set(a) | set(b) if a.get(p) != b.get(p) and "force-app/" in f"/{p}")
        fields.update(code_same=not drift, code_diff_files=len(drift), drift_files=drift)
        summary = ("Production and sandbox have the same code."
                   if not drift else
                   f"Sandbox has drifted from production in {len(drift)} file{'s' if len(drift) != 1 else ''}. "
                   "Production's code is "
                   "used. The fix is still built on sandbox; the fix review flags any file it touches that differs.")
    elif prod is not None:
        summary = "Production's code is used. The sandbox repo could not be read, so drift is not known."
    else:
        summary = "The account has no production repo, so the sandbox repo's code is used alone."
    fields.update(code_source="prod_repo" if prod is not None else "sandbox_repo", code_summary=summary)
    db.update(dive["id"], fields)
    data = {k: v for k, v in fields.items() if k not in ("code_summary", "drift_files")}
    if fields.get("drift_files"):
        data["drift_files"] = fields["drift_files"][:50]
    db.event(dive, "code_check", "system", summary, data)
    return base / ("prod" if prod is not None else "sandbox")


def code_check(db: Db, dive: dict) -> Path:
    base = CODE_DIR / dive["id"]
    if base.exists():
        shutil.rmtree(base)
    base.mkdir(parents=True)
    if not dive.get("incident_attachment_id") and not dive.get("incident_repo_url") and (
            dive.get("prod_repo_url") or dive.get("sandbox_repo_url")):
        return account_repos_check(db, dive, base)
    incident = project = None
    if dive.get("incident_attachment_id"):
        name, data = db.attachment(dive["incident_attachment_id"])
        if not name.lower().endswith(".zip"):
            raise RuntimeError(f"the attached code must be a .zip ({name} is not)")
        (base / "incident.zip").write_bytes(data)
        with zipfile.ZipFile(base / "incident.zip") as z:
            for member in z.namelist():  # refuse paths that leave the folder
                if member.startswith("/") or ".." in Path(member).parts:
                    raise RuntimeError("the zip holds a path outside its folder")
            z.extractall(base / "incident_raw")
        incident = sfdx_root(base / "incident_raw")
        source = "incident_zip"
    elif dive.get("incident_repo_url"):
        incident = sfdx_root(fetch_repo(dive["incident_repo_url"], dive.get("incident_repo_branch"),
                                        base / "incident_raw"))
        source = "incident_repo"
    if dive.get("project_repo_url"):
        try:
            project = sfdx_root(fetch_repo(dive["project_repo_url"], dive.get("project_repo_branch"),
                                           base / "project_raw"))
        except RuntimeError as e:
            db.event(dive, "code_check", "system", f"Project repository not read: {e}")
            project = None
    if incident is None and project is None:
        raise RuntimeError("no code to analyse")
    fields: dict = {}
    if incident is not None:
        fields["incident_fingerprint"] = as_commit(incident, base / "incident")
    if project is not None:
        fields["project_fingerprint"] = as_commit(project, base / "project")
    if incident is not None and project is not None:
        a, b = files_of(base / "incident"), files_of(base / "project")
        diff = sum(1 for p in set(a) | set(b) if a.get(p) != b.get(p))
        fields.update(code_same=diff == 0, code_diff_files=diff)
        summary = ("The incident's code and the project repository are the same."
                   if diff == 0 else
                   f"The incident's code differs from the project repository in {diff} files. "
                   "The incident's code is used.")
    elif incident is not None:
        summary = "The incident's code is used (the account has no project repository)."
    else:
        source = "project_repo"
        summary = "The project repository is used (no code on the incident)."
    chosen = base / ("incident" if incident is not None else "project")
    fields.update(code_source=source, code_summary=summary)
    db.update(dive["id"], fields)
    db.event(dive, "code_check", "system", summary, {k: v for k, v in fields.items() if k != "code_summary"})
    return chosen


# --- steps --------------------------------------------------------------------------------


def readiness_report(out: str) -> dict | None:
    """The engine's readiness report as data (each blocking issue, its evidence and question), read
    from the report file it names in its output, so the panel and the email can list them. None if
    it cannot be read: the printed text is still kept."""
    m = re.search(r"^Report: (.+\.json)\s*$", out or "", re.M)
    if not m:
        return None
    path = Path(m.group(1).strip()).resolve()
    if not path.is_relative_to(ADLC_HOME.resolve()) or not path.is_file():
        return None
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def backfill_reports(db: Db) -> None:
    """Readiness results written before reports were kept as data get theirs added once."""
    for row in db._call("GET", "/rest/v1/ticket_code_dives?select=*&stage=eq.ba_gate&adlc_run_id=not.is.null"):
        ev = next((e for e in reversed(db.events(row["id"])) if e["kind"] == "readiness"), None)
        if ev and not (ev.get("data") or {}).get("report"):
            report = readiness_report(ev.get("body_md") or "")
            if report:
                db.patch_event(ev["id"], {**(ev.get("data") or {}), "report": report})
                log(f"readiness report added to {row['id'][:8]}")


def readiness_step(db: Db, dive: dict, ticket: dict, run_id: str | None, rerun_note: str | None = None,
                   fresh: bool = False):
    contexts = [e for e in db.events(dive["id"]) if e["kind"] == "context" and e.get("role") in ("ba", "architect")]
    ext = write_story(dive, ticket, contexts, db.notes(ticket["id"]), db=db)
    ensure_persona(customer_of(ticket.get("account")), dive["ba_email"], "ba")
    common = ["--fixtures", str(ADLC_HOME / "fixtures"), "--no-brain", "--no-comments", "--no-wiki",
              "--user", dive["ba_email"]]
    if run_id is None:
        out, took = adlc("readiness", ext, "--application", app_id(dive), "--source", "fixture", *common)
        m = re.search(rf"\b({UUID})\b is awaiting_gate", out)
        run_id = m.group(1) if m else None
    else:
        g = last_gate(db, dive)
        try:
            adlc("gate", run_id, "--reject", "--rationale", rerun_note or "Context added",
                 "--expected-version", g["version"], "--request", g["request"], "--evidence", g["evidence"],
                 "--application", app_id(dive), "--user", dive["ba_email"])
        except RuntimeError as e:  # a retry after a failed reanalyze: the gate is already rejected
            log(f"{dive['id'][:8]}: readiness gate not rejected again ({str(e)[:200]}); reanalysing")
        try:
            out, took = adlc("reanalyze", run_id, "--customer", customer_of(ticket.get("account")), *common)
        except RuntimeError as e:
            # A retry after a later step failed: readiness already ran again and the AI accepted the
            # requirement gate, so the run is past readiness. Carry on from the impact analysis.
            if is_support(dive) and "after its gate was rejected" in str(e):
                log(f"{dive['id'][:8]}: readiness is already done for this run; going on to the impact")
                analyse_step(db, dive, ticket, fresh=fresh)
                return
            raise
    verdict = re.search(r"^(READY|NOT READY).*$", out, re.M)
    gate = gate_of(out)
    db.event(dive, "readiness", "ai", out[:20000], {"gate": gate, "seconds": round(took, 1),
                                                    "verdict": verdict.group(0) if verdict else None,
                                                    "report": readiness_report(out)})
    support_goes_on = is_support(dive) and bool(gate)
    db.update(dive["id"], {"adlc_run_id": run_id, "stage": "ba_gate",
                           # A support ticket goes straight on to the analysis: the action stays open
                           # until it ends, so the ticket shows it running (and a restart is caught).
                           **({} if support_goes_on else {"pending_action": None}),
                           "readiness_verdict": verdict.group(0) if verdict else None,
                           "progress": None, "error": None, "cost_usd": spent(run_id, customer_of(ticket.get("account"))) if run_id else None})
    if is_support(dive) and gate:
        # No BA and no user story on a support ticket (Vivin, 23 Dec): the AI accepts the requirement
        # gate itself on the ticket text, whatever readiness says. What readiness found unclear goes
        # to the investigation as points to settle from the code; only what the code cannot answer
        # comes back to the reviewer, as an information request.
        dive = {**dive, "adlc_run_id": run_id}
        ensure_persona(customer_of(ticket.get("account")), WORKER_USER, "ba")
        out, _ = adlc("gate", run_id, "--approve", "--rationale", AI_ACCEPT, "--expected-version",
                      gate["version"], "--request", gate["request"], "--evidence", gate["evidence"],
                      "--application", app_id(dive), "--user", WORKER_USER)
        db.event(dive, "gate", "ai", AI_ACCEPT, {"approve": True, "engine": out[:2000]}, actor=WORKER_USER, role="ba")
        analyse_step(db, dive, ticket, fresh=fresh)


def apply_gate(db: Db, dive: dict, role: str) -> bool:
    p = dive.get("action_payload") or {}
    who = dive["ba_email"] if role == "ba" else dive["architect_email"]
    if (p.get("by") or "").lower() != (who or "").lower():
        raise RuntimeError("the decision was not made by the person assigned to this gate")
    g = last_gate(db, dive)
    if gate_recorded(db, dive, g):
        # A retry after a later part of this action failed: the engine already has this decision.
        return bool(p.get("approve"))
    # Support tickets: anyone with access can decide, so whoever took the reviewer seat gets the persona.
    ensure_persona(customer_of(db.ticket(dive["ticket_id"]).get("account")), who, "ba" if role == "ba" else "architect,qa")
    decision = ["--approve"] if p.get("approve") else ["--reject", "--rationale", p.get("note") or "Rejected"]
    out, _ = adlc("gate", dive["adlc_run_id"], *decision, "--expected-version", g["version"],
                  "--request", g["request"], "--evidence", g["evidence"],
                  "--application", app_id(dive), "--user", who)
    db.event(dive, "gate", "system", f"Engine recorded: {out.splitlines()[0] if out else ''}",
             {"engine": out[:2000], "request": g.get("request")})
    return bool(p.get("approve"))


def gate_recorded(db: Db, dive: dict, g: dict) -> bool:
    """The engine already recorded a decision on this gate request (by an earlier try of this action)."""
    return any(e["kind"] == "gate" and (e.get("data") or {}).get("request") == g.get("request")
               for e in db.events(dive["id"]))


def is_support(dive: dict) -> bool:
    return dive.get("flow") == "support"


AI_ACCEPT = ("Accepted by the AI on the ticket text (support ticket: no BA, no user story, no acceptance "
             "criteria). Anything readiness found unclear is settled from the code in the investigation; only "
             "what the code cannot answer is asked. The reviewer can still add context.")


def open_questions(investigation: str) -> list[str]:
    """The questions the engine's investigation printed: what the ticket does not decide."""
    m = re.search(r"^Questions the story does not decide:\n((?:- .*\n?)+)", investigation or "", re.M)
    return [q[2:].strip() for q in m.group(1).splitlines() if q.startswith("- ")] if m else []


def info_requests(investigation: str) -> list[dict]:
    """The engine's information requests (kind, question, why, SOQL), one JSON object per line."""
    m = re.search(r"^Information requests \(one JSON object per line\):\n((?:\{.*\}\n?)+)", investigation or "", re.M)
    out: list[dict] = []
    for line in (m.group(1).splitlines() if m else []):
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if isinstance(r, dict) and r.get("question") and r.get("kind") in ("data", "question", "file"):
            out.append({"kind": r["kind"], "question": str(r["question"])[:300], "why": str(r.get("why") or "")[:300],
                        "soql": str(r.get("soql") or "")[:1000] if r["kind"] == "data" else ""})
    return out


def analyse_step(db: Db, dive: dict, ticket: dict, fresh: bool = False) -> None:
    ensure_persona(customer_of(ticket.get("account")), dive["architect_email"], "architect,qa")
    run, app, fx = dive["adlc_run_id"], app_id(dive), str(ADLC_HOME / "fixtures")
    hints = [x for o in dive.get("scope_objects") or [] for x in ("--scope-object", o)]
    hints += [x for c in dive.get("scope_components") or [] for x in ("--component", c)]
    db.update(dive["id"], {"stage": "analysis", "progress": "Impact analysis"})
    try:
        out, took = adlc("architect", "impact", run, "--fixtures", fx, *hints, "--customer", customer_of(ticket.get("account")), "--user", dive["architect_email"])
    except RuntimeError as e:
        # The engine's change guard: the ticket the engine reads differs from the one accepted at
        # readiness (on a support ticket, an edit of the ticket's description). Nobody signs a
        # requirement on a support ticket, so start a fresh engine run on the ticket as it is now:
        # readiness, the AI's acceptance, then this impact again. Once only.
        if "impact analysis runs once" in str(e):
            # A retry after the impact already ran (a later part of this step failed): go on.
            investigate_step(db, dive, ticket)
            return
        if not is_support(dive) or fresh or "requirements changed" not in str(e):
            raise
        db.event(dive, "readiness", "system", "The ticket changed since the AI accepted it: starting a fresh "
                 "analysis run on the ticket as it is now.", {"fresh_run": True})
        readiness_step(db, dive, ticket, None, fresh=True)
        return
    db.event(dive, "impact", "ai", out[:20000], {"seconds": round(took, 1)})
    investigate_step(db, dive, ticket)


def investigate_step(db: Db, dive: dict, ticket: dict) -> None:
    run, fx = dive["adlc_run_id"], str(ADLC_HOME / "fixtures")
    db.update(dive["id"], {"stage": "analysis",
                           "progress": "Investigation: the model reads the code (up to 5 minutes)"})
    out, took = adlc("architect", "investigate", run, "--fixtures", fx, "--code", "--customer", customer_of(ticket.get("account")),
                     "--user", dive["architect_email"], check=False)
    db.event(dive, "investigation", "ai", out[:20000], {"seconds": round(took, 1)})
    questions = open_questions(out) if is_support(dive) else []
    requests = info_requests(out) if is_support(dive) else []
    if questions or requests:
        # Support ticket: each request is answered (saved as an internal note) or skipped on its own;
        # when none is open the analysis runs again with the answers, or goes on to the design.
        requests = requests or [{"kind": "question", "question": q, "why": "", "soql": ""} for q in questions]
        db.add_requests([{**r, "dive_id": dive["id"], "ticket_id": dive["ticket_id"], "round": dive["version"],
                          "status": "open"} for r in requests])
        db.event(dive, "info_request", "ai", "\n".join(f"- {r['question']}" for r in requests),
                 {"questions": [r["question"] for r in requests], "requests": requests})
        db.update(dive["id"], {"stage": "info_request", "pending_action": None, "progress": None,
                               "error": None, "cost_usd": spent(run, customer_of(ticket.get("account")))})
        return
    design_step(db, dive, ticket)


def design_step(db: Db, dive: dict, ticket: dict, rerun_note: str | None = None) -> None:
    run, fx = dive["adlc_run_id"], str(ADLC_HOME / "fixtures")
    if rerun_note is not None:
        contexts = [e for e in db.events(dive["id"]) if e["kind"] == "context" and e.get("role") in ("ba", "architect")]
        write_story(dive, ticket, contexts, db.notes(ticket["id"]), db=db)
        g = last_gate(db, dive)
        adlc("gate", run, "--reject", "--rationale", rerun_note, "--expected-version", g["version"],
             "--request", g["request"], "--evidence", g["evidence"], "--application", app_id(dive),
             "--user", dive["architect_email"])
    db.update(dive["id"], {"stage": "analysis", "progress": "Design"})
    try:
        out, took = adlc("architect", "design", run, "--fixtures", fx, "--code", "--no-brain", "--customer", customer_of(ticket.get("account")),
                         "--no-comments", "--no-wiki", "--user", dive["architect_email"])
    except RuntimeError as e:
        # A retry after the design was already drafted (a later part of this step failed): the
        # engine waits at the architecture gate. Take the gate from the run and carry on.
        if "a design is drafted at engineering_design" not in str(e):
            raise
        out, _ = adlc("show", run, "--customer", customer_of(ticket.get("account")), "--user", WORKER_USER)
        if not gate_of(out):
            raise
        took = 0.0
    handoff = next((ADLC_HOME / "architect" / customer_of(ticket.get("account"))).glob(f"*{dive['id'][:8]}*.design_handoff.md"), None)
    body = handoff.read_text() if handoff else out
    db.event(dive, "design", "ai", body[:30000], {"gate": gate_of(out), "seconds": round(took, 1)})
    db.update(dive["id"], {"stage": "architect_gate", "pending_action": None, "progress": None,
                           "error": None, "result_md": summary(db, dive, body), "cost_usd": spent(run, customer_of(ticket.get("account"))),
                           # the engine has designed it now: no longer an imported analysis
                           "imported_analysis_id": None, "imported_run_id": None,
                           "imported_saved_at": None, "imported_by": None})


# --- support tickets: the fix on a sandbox branch, the engine's review, the fix review -------


def run_version(run_id: str, customer: str) -> str:
    out, _ = adlc("show", run_id, "--customer", customer, "--user", WORKER_USER, check=False)
    m = re.search(r"\(version (\d+)\)", out)
    if not m:
        raise RuntimeError("could not read the run's version from the engine")
    return m.group(1)


def github_repo(url: str) -> tuple[str, str]:
    m = re.match(r"https://github\.com/([^/]+)/([^/]+?)(?:\.git)?/?$", url or "")
    if not m:
        raise RuntimeError(f"the sandbox repo is not a GitHub repository URL: {url}")
    return m.group(1), m.group(2)


def push_token() -> str:
    token = os.environ.get("SANDBOX_PUSH_TOKEN") or os.environ.get("CODE_REPO_TOKEN") or ""
    if not token:
        raise RuntimeError("no token to push to the sandbox repo: set SANDBOX_PUSH_TOKEN on the worker")
    return token


def github(method: str, path: str, body: dict | None = None, token: str | None = None):
    req = urllib.request.Request(
        "https://api.github.com" + path, method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {token or push_token()}", "Accept": "application/vnd.github+json",
                 "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "adlc-deep-dive-worker"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            data = r.read()
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"GitHub {method} {path}: {e.code} {e.read().decode(errors='replace')[:300]}")
    return json.loads(data) if data else None


def push_fix(dive: dict, ticket: dict, patch: Path) -> dict:
    """Apply the engine's final patch to a fresh clone of the sandbox repo, on the ticket's fix
    branch, push it and open (or update) its pull request. The production repo is never written."""
    url, base_branch = dive["sandbox_repo_url"], dive.get("sandbox_repo_branch")
    owner, repo = github_repo(url)
    token = push_token()
    work = CODE_DIR / dive["id"] / "push"
    if work.exists():
        shutil.rmtree(work)
    auth = url.replace("https://", f"https://x-access-token:{token}@", 1)
    # Some history, so a three-way apply can find the older versions of the files the patch was built on.
    cmd = ["git", "clone", "--depth", "50"] + (["--branch", base_branch] if base_branch else []) + [auth, str(work)]
    done = subprocess.run(cmd, capture_output=True, text=True, env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    if done.returncode != 0:
        raise RuntimeError(f"could not clone the sandbox repo: {done.stderr.replace(token, '***')[-300:]}")
    base = base_branch or git(work, "rev-parse", "--abbrev-ref", "HEAD")
    branch = dive.get("fix_branch") or f"adlc/ticket-{ticket.get('ticket_number')}-{dive['id'][:8]}"
    git(work, "checkout", "-q", "-b", branch)
    rel = sfdx_root(work).relative_to(work)
    skipped = apply_patch(work, patch, "" if str(rel) == "." else str(rel))
    if skipped:
        log(f"{dive['id'][:8]}: already in the sandbox repo, left as is: {', '.join(skipped)}")
    if not git(work, "diff", "--cached", "--name-only"):
        # Every change is already on the base branch (an earlier attempt of this ticket was merged):
        # nothing new to push, the fix stands as it is.
        shutil.rmtree(work, ignore_errors=True)
        return {"fix_branch": branch, "fix_commit": git_head_sha(owner, repo, base),
                "fix_pr_url": dive.get("fix_pr_url"), "files": [], "already_there": skipped}
    git(work, "commit", "-q", "-m", f"Ticket #{ticket.get('ticket_number')}: {ticket.get('subject') or 'fix'}\n\n"
        f"Built by the ADLC engine from the reviewed design (deep dive {dive['id'][:8]}).")
    commit = git(work, "rev-parse", "HEAD")
    done = subprocess.run(["git", "push", "-q", "--force", "origin", f"HEAD:refs/heads/{branch}"], cwd=work,
                          capture_output=True, text=True, env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    if done.returncode != 0:
        raise RuntimeError(f"could not push the fix branch: {done.stderr.replace(token, '***')[-300:]}")
    pr_url = dive.get("fix_pr_url")
    if pr_url:
        # An earlier attempt's pull request that was merged or closed takes no more commits: open a new one.
        m = re.match(r"https://github\.com/[^/]+/[^/]+/pull/(\d+)", pr_url)
        try:
            if m and github("GET", f"/repos/{owner}/{repo}/pulls/{m.group(1)}", token=token).get("state") != "open":
                pr_url = None
        except RuntimeError as e:
            log(f"{dive['id'][:8]}: could not read {pr_url}: {e}")
    if not pr_url:
        pr = github("POST", f"/repos/{owner}/{repo}/pulls", {
            "title": f"Ticket #{ticket.get('ticket_number')}: {ticket.get('subject') or 'fix'}",
            "head": branch, "base": base, "draft": True,
            "body": ("Fix built by the ADLC engine from the design the reviewer approved in the Concierge "
                     "cockpit. Do not merge by hand: once the reviewer approves the fix there, it is deployed "
                     "to the sandbox org from this branch, and this pull request is merged when the developer "
                     "has confirmed it in the sandbox (the test plan).")})
        pr_url = pr["html_url"]
    files = [f for f in git(work, "diff", "--name-only", "HEAD~1", "HEAD").splitlines() if f.strip()]
    shutil.rmtree(work, ignore_errors=True)
    return {"fix_branch": branch, "fix_commit": commit, "fix_pr_url": pr_url, "files": files,
            **({"already_there": skipped} if skipped else {})}


def git_head_sha(owner: str, repo: str, branch: str) -> str:
    return github("GET", f"/repos/{owner}/{repo}/commits/{branch}")["sha"]


def split_patch(text: str) -> list[tuple[str, str]]:
    """The patch's per-file parts, as (path, part)."""
    parts = re.split(r"(?m)^(?=diff --git )", text)
    out = []
    for part in parts:
        m = re.match(r"diff --git a/(.+?) b/(.+)$", part.split("\n", 1)[0])
        if m:
            out.append((m.group(2), part))
    return out


def apply_patch(work: Path, patch: Path, directory: str) -> list[str]:
    """Apply the engine's patch to the base branch. The engine may have built against an older copy of
    the repo: when an earlier attempt of the same ticket is already merged, a file it adds already exists
    and a file it changes has moved on. So, file by file: what is already there is left as it is, a file
    the fix adds that exists already takes the fix's version, and a changed file is merged three ways.
    Returns the files that were already there. Raises only when a file can't be applied at all."""
    d = [f"--directory={directory}"] if directory else []
    whole = subprocess.run(["git", "apply", "--index", *d, str(patch)], cwd=work, capture_output=True, text=True)
    if whole.returncode == 0:
        return []
    skipped, failed = [], []
    for i, (path, part) in enumerate(split_patch(patch.read_text())):
        one = work.parent / f"part-{i}.patch"
        one.write_text(part if part.endswith("\n") else part + "\n")
        target = work / directory / path if directory else work / path
        run = lambda *a: subprocess.run(["git", "apply", *a, *d, str(one)], cwd=work, capture_output=True, text=True)
        if run("--index").returncode == 0:
            continue
        if run("--reverse", "--check").returncode == 0:
            skipped.append(path)
            continue
        if re.search(r"(?m)^new file mode", part) and target.exists():
            # The fix adds a file the base already has (from an earlier attempt): the fix's version wins.
            git(work, "rm", "-q", "-f", "--", str(target.relative_to(work)))
            if run("--index").returncode == 0:
                continue
            git(work, "checkout", "-q", "HEAD", "--", str(target.relative_to(work)))
        if run("--index", "--3way").returncode == 0:
            continue
        rel_path = str(target.relative_to(work))
        subprocess.run(["git", "checkout", "-q", "HEAD", "--", rel_path], cwd=work, capture_output=True)
        subprocess.run(["git", "reset", "-q", "--", rel_path], cwd=work, capture_output=True)
        # Last resort: the file as the fix built it (the version the engine started from, plus the fix).
        # This replaces what an earlier attempt of the ticket put in that file.
        blob = re.search(r"(?m)^index ([0-9a-f]+)\.\.", part)
        old = subprocess.run(["git", "cat-file", "-p", blob.group(1)], cwd=work, capture_output=True) if blob else None
        if old is not None and old.returncode == 0:
            keep = target.read_bytes() if target.exists() else None
            target.write_bytes(old.stdout)
            if run().returncode == 0:
                git(work, "add", "--", rel_path)
                continue
            if keep is not None:
                target.write_bytes(keep)
        failed.append(path)
    if failed:
        raise RuntimeError("the fix does not apply to the sandbox repo's current files: " + ", ".join(failed)
                           + ". " + whole.stderr.strip()[-400:])
    return skipped


def pr_comment(dive: dict, body: str) -> None:
    """A comment on the fix's pull request. Best effort: the ticket keeps the full record."""
    url = dive.get("fix_pr_url") or ""
    m = re.match(r"https://github\.com/([^/]+)/([^/]+)/pull/(\d+)", url)
    if not m:
        return
    try:
        github("POST", f"/repos/{m.group(1)}/{m.group(2)}/issues/{m.group(3)}/comments", {"body": body[:60000]})
    except Exception as e:  # never fail the step for a comment
        log(f"{dive['id'][:8]}: could not comment on {url}: {e}")


DEPLOY_WORKFLOW = "adlc-sandbox-deploy.yml"
WORKFLOW_SRC = Path(__file__).resolve().parent / "github" / DEPLOY_WORKFLOW
DEPLOY_WAIT = 75 * 60


def pr_parts(dive: dict) -> tuple[str, str, int]:
    m = re.match(r"https://github\.com/([^/]+)/([^/]+)/pull/(\d+)", dive.get("fix_pr_url") or "")
    if not m:
        raise RuntimeError("the fix has no pull request on the sandbox repo")
    return m.group(1), m.group(2), int(m.group(3))


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # the log URL is signed: fetch it without our token
        return None


def github_log(path: str, token: str | None = None) -> str:
    """A job's plain-text log (GitHub answers with a redirect to a signed URL)."""
    req = urllib.request.Request("https://api.github.com" + path, headers={
        "Authorization": f"Bearer {token or push_token()}", "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "adlc-deep-dive-worker"})
    try:
        with urllib.request.build_opener(_NoRedirect).open(req, timeout=60) as r:
            return r.read().decode(errors="replace")
    except urllib.error.HTTPError as e:
        if e.code not in (301, 302, 303, 307, 308) or not e.headers.get("Location"):
            return ""
        with urllib.request.urlopen(e.headers["Location"], timeout=60) as r:
            return r.read().decode(errors="replace")


def github_graphql(query: str, variables: dict) -> dict:
    out = github("POST", "/graphql", {"query": query, "variables": variables}) or {}
    if out.get("errors"):
        raise RuntimeError(f"GitHub: {out['errors'][0].get('message')}")
    return out.get("data") or {}


def ensure_deploy_workflow(owner: str, repo: str, base: str) -> None:
    """The sandbox deploy workflow on the sandbox repo's default branch, as this worker has it."""
    path = f"/repos/{owner}/{repo}/contents/.github/workflows/{DEPLOY_WORKFLOW}"
    want = WORKFLOW_SRC.read_text()
    try:
        cur = github("GET", f"{path}?ref={urllib.parse.quote(base)}")
    except RuntimeError as e:
        if ": 404 " not in str(e):
            raise
        cur = None
    if cur and base64.b64decode(cur.get("content") or "").decode(errors="replace") == want:
        return
    try:
        github("PUT", path, {"message": "ADLC: sandbox deploy workflow (deploys a reviewed fix to the sandbox org)",
                             "content": base64.b64encode(want.encode()).decode(), "branch": base,
                             **({"sha": cur["sha"]} if cur else {})})
    except RuntimeError as e:
        raise RuntimeError(f"could not add the sandbox deploy workflow to {owner}/{repo} ({e}). The sandbox push "
                           "token needs Workflows: read and write, and Actions: read and write, on this repo.")


NAME_LIMITS = (  # metadata folder, file suffix, max length of the API name (Salesforce limits)
    ("validationRules", ".validationRule-meta.xml", 40),
    ("fields", ".field-meta.xml", 43),  # 40 characters before __c
    ("recordTypes", ".recordType-meta.xml", 80),
    ("flows", ".flow-meta.xml", 80),
    ("classes", ".cls", 40),
    ("triggers", ".trigger", 40),
    ("permissionsets", ".permissionset-meta.xml", 80),
)


def too_long_names(paths: list[str]) -> list[str]:
    """API names in the changed files that Salesforce would refuse for their length."""
    out = []
    for p in paths:
        parts = p.split("/")
        for folder, suffix, limit in NAME_LIMITS:
            if len(parts) >= 2 and parts[-2] == folder and parts[-1].endswith(suffix):
                name = parts[-1][: -len(suffix)]
                if len(name) > limit:
                    out.append(f"{name} ({len(name)} characters, {p})")
    return out


def sandbox_changes(dive: dict) -> tuple[str, str, str, str, list[str], list[str]]:
    """The fix's pull request on the sandbox repo: owner, repo, base branch, head commit, the files to
    deploy and the files it deletes."""
    owner, repo, number = pr_parts(dive)
    pr = github("GET", f"/repos/{owner}/{repo}/pulls/{number}")
    base, commit = pr["base"]["ref"], pr["head"]["sha"]
    cmp = github("GET", f"/repos/{owner}/{repo}/compare/{urllib.parse.quote(base)}...{commit}")
    files = cmp.get("files") or []
    deploy = [f["filename"] for f in files if f.get("status") != "removed"]
    removed = [f["filename"] for f in files if f.get("status") == "removed"]
    return owner, repo, base, commit, deploy, removed


def run_sandbox_workflow(db: Db, dive: dict, owner: str, repo: str, base: str, commit: str, deploy: list[str],
                         check_only: bool) -> tuple[dict | None, str, bool]:
    """Run the sandbox repo's deploy workflow on the fix commit: a real deploy, or with check_only a
    validation (Salesforce compiles and checks the components, nothing is saved). Returns the run, its
    report (the ADLC-DEPLOY lines), and whether it passed."""
    what = "Validating the fix in the sandbox org (check only)" if check_only else "Deploying the fix to the sandbox org"
    if not deploy:
        raise RuntimeError("the fix changes no file that can be deployed")
    long_names = too_long_names(deploy)
    if long_names:
        # Salesforce refuses these; say so without a run, in words that can go back to the build.
        return None, ("API names longer than Salesforce allows (40 characters):\n"
                      + "\n".join(f"- {n}" for n in long_names)
                      + "\nShorten these API names to 40 characters or fewer."), False
    ensure_deploy_workflow(owner, repo, base)
    tag = f"{dive['id'][:8]}-{int(time.time())}" + ("-check" if check_only else "")
    for wait in (0, 10, 20, 30, 60):
        # A workflow file that was just added is not known to Actions for a little while: until then
        # the dispatch answers 404. Give it up to two minutes before reporting it.
        time.sleep(wait)
        try:
            github("POST", f"/repos/{owner}/{repo}/actions/workflows/{DEPLOY_WORKFLOW}/dispatches",
                   {"ref": base, "inputs": {"dive": tag, "ref": commit, "paths": "\n".join(deploy),
                                            "check_only": "true" if check_only else "false"}})
            break
        except RuntimeError as e:
            if ": 404 " not in str(e) or wait == 60:
                raise RuntimeError(f"{e}\nThe sandbox deploy workflow could not be started on {owner}/{repo}. Check that "
                                   "Actions is enabled on the repo and that SANDBOX_PUSH_TOKEN has Actions: read and write.")
    run, started = None, time.monotonic()
    while time.monotonic() - started < DEPLOY_WAIT:
        time.sleep(15)
        if run is None:
            runs = github("GET", f"/repos/{owner}/{repo}/actions/workflows/{DEPLOY_WORKFLOW}/runs"
                                 "?event=workflow_dispatch&per_page=30").get("workflow_runs") or []
            run = next((r for r in runs if tag in (r.get("display_title") or "")), None)
            if run is None:
                if time.monotonic() - started > 300:
                    raise RuntimeError(f"the sandbox deploy did not start on {owner}/{repo} (is Actions enabled?)")
                continue
            db.update(dive["id"], {"progress": f"{what}: {run['html_url']}"})
        run = github("GET", f"/repos/{owner}/{repo}/actions/runs/{run['id']}")
        if run.get("status") == "completed":
            break
    else:
        raise RuntimeError(f"the sandbox deploy took longer than {DEPLOY_WAIT // 60} minutes: {run and run.get('html_url')}")
    jobs = github("GET", f"/repos/{owner}/{repo}/actions/runs/{run['id']}/jobs").get("jobs") or []
    text = github_log(f"/repos/{owner}/{repo}/actions/jobs/{jobs[0]['id']}/logs") if jobs else ""
    lines = [l.split("ADLC-DEPLOY ", 1)[1] for l in text.splitlines()
             if "ADLC-DEPLOY " in l and "console.log" not in l and "lines.push" not in l]
    return run, "\n".join(lines) or "\n".join(text.splitlines()[-25:]), run.get("conclusion") == "success"


VALIDATE_TRIES = 2  # rebuilds sent back automatically when the fix does not validate


def validate_fix(db: Db, dive: dict) -> tuple[bool, str]:
    """Check-only deploy of the fix just built: what Salesforce refuses (names, references, types, Apex
    compile) is caught before anyone reviews it. Returns whether it passed, and the report."""
    db.update(dive["id"], {"progress": "Validating the fix in the sandbox org (check only, nothing is saved)"})
    owner, repo, base, commit, deploy, _ = sandbox_changes(dive)
    run, report, ok = run_sandbox_workflow(db, dive, owner, repo, base, commit, deploy, check_only=True)
    url = run["html_url"] if run else None
    db.event(dive, "sandbox_deploy", "system",
             (f"Validated in the sandbox org (check only, nothing saved) from commit {commit[:10]}"
              if ok else f"The fix did not validate in the sandbox org (check only, commit {commit[:10]})")
             + (f" ({url})" if url else "") + f".\n\n{report[:8000]}",
             {"ok": ok, "check_only": True, "run": url, "commit": commit})
    return ok, report


def sandbox_deploy_step(db: Db, dive: dict, ticket: dict) -> None:
    """Deploy the reviewed fix to the sandbox org, from the sandbox repo's own GitHub Action (the same
    JWT login as the nightly backup: this worker never holds a Salesforce login). Only the files the
    fix changed are deployed. The pull request is merged later, once the fix is confirmed in testing."""
    db.update(dive["id"], {"stage": "sandbox_deploy", "progress": "Deploying the fix to the sandbox org"})
    owner, repo, base, commit, deploy, removed = sandbox_changes(dive)
    run, report, ok = run_sandbox_workflow(db, dive, owner, repo, base, commit, deploy, check_only=False)
    url = run["html_url"] if run else "(not started)"
    if not ok:
        db.event(dive, "sandbox_deploy", "system", f"Sandbox deploy failed ({url}):\n{report[:8000]}",
                 {"ok": False, "run": url, "commit": commit})
        pr_comment(dive, f"### Sandbox deploy failed\n\nRun: {url}\n\n```\n{report[:20000]}\n```")
        raise RuntimeError(f"The sandbox deploy failed: {report[:1200]}\nRun: {url}\nFix what it "
                           "reports and Retry, or send the fix back to be built again with what must change.")
    note = (f"\n\nNot deployed (deleted by the fix, remove by hand in the sandbox): {', '.join(removed)}"
            if removed else "")
    db.event(dive, "sandbox_deploy", "system",
             f"Deployed to the sandbox org from commit {commit[:10]} ({url}).\n\n{report[:8000]}{note}",
             {"ok": True, "run": url, "commit": commit, "files": deploy, "removed": removed})
    pr_comment(dive, f"### Deployed to the sandbox org\n\nCommit {commit[:10]}, run {url}.\n\n"
                     f"**Components:**\n{deploy_list(deploy)}{note}\n\nThe developer now confirms the fix in "
                     "the sandbox (the test plan in the Concierge cockpit). This pull request is merged once that "
                     "passes.")
    db.update(dive["id"], {"sandbox_deploy_commit": commit, "sandbox_deploy_url": url})
    test_plan_step(db, {**dive, "sandbox_deploy_commit": commit}, ticket)


def merge_fix(db: Db, dive: dict) -> None:
    """Merge the fix's pull request once the developer confirmed it in the sandbox: the commit that was
    deployed and tested, nothing newer. A merge that fails is reported; the release goes on."""
    try:
        owner, repo, number = pr_parts(dive)
        pr = github("GET", f"/repos/{owner}/{repo}/pulls/{number}")
        if pr.get("merged"):
            return
        tested = dive.get("sandbox_deploy_commit")
        if tested and pr["head"]["sha"] != tested:
            raise RuntimeError(f"the branch moved after the sandbox deploy ({tested[:10]} was tested)")
        if pr.get("draft"):
            github_graphql("mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) "
                           "{ pullRequest { id } } }", {"id": pr["node_id"]})
        github("PUT", f"/repos/{owner}/{repo}/pulls/{number}/merge",
               {"merge_method": "squash", "sha": pr["head"]["sha"],
                "commit_title": f"{pr['title']} (#{number})"})
        db.event(dive, "sandbox_deploy", "system", f"Pull request merged after the sandbox tests passed: {pr['html_url']}",
                 {"ok": True, "merged": True})
    except Exception as e:
        db.event(dive, "sandbox_deploy", "system", f"Could not merge the pull request ({e}). Merge it by hand.",
                 {"ok": False, "merged": False})


# --- production (client support tickets) --------------------------------------------------------

PROD_WORKFLOW = "adlc-production.yml"
PROD_FILES = {f".github/workflows/{PROD_WORKFLOW}": Path(__file__).resolve().parent / "github" / PROD_WORKFLOW,
              ".github/adlc-report.js": Path(__file__).resolve().parent / "github" / "adlc-report.js"}
PROD_WAIT = 95 * 60


def prod_token() -> str:
    token = os.environ.get("PROD_REPO_TOKEN") or ""
    if not token:
        raise RuntimeError("no token for the production repo: set PROD_REPO_TOKEN on the worker (Contents, Pull "
                           "requests, Actions and Workflows: read and write, on the production repos only)")
    return token


def ensure_repo_files(owner: str, repo: str, base: str, files: dict[str, Path], token: str,
                      why: str = "production steps for support tickets") -> None:
    """The worker's copies of these files on the repo's default branch (added, or updated when changed)."""
    for path, src in files.items():
        want = src.read_text()
        api = f"/repos/{owner}/{repo}/contents/{path}"
        try:
            cur = github("GET", f"{api}?ref={urllib.parse.quote(base)}", token=token)
        except RuntimeError as e:
            if ": 404 " not in str(e):
                raise
            cur = None
        if cur and base64.b64decode(cur.get("content") or "").decode(errors="replace") == want:
            continue
        try:
            github("PUT", api, {"message": f"ADLC: {path} ({why})",
                                "content": base64.b64encode(want.encode()).decode(), "branch": base,
                                **({"sha": cur["sha"]} if cur else {})}, token=token)
        except RuntimeError as e:
            raise RuntimeError(f"could not add {path} to {owner}/{repo} ({e}). The repo's token needs "
                               "Contents and Workflows: read and write.")


def run_action(db: Db, dive: dict, owner: str, repo: str, base: str, workflow: str, inputs: dict, token: str,
               label: str, wait: int) -> tuple[dict, list[str], bool]:
    """Start a workflow on the repo's default branch and follow it to the end. Returns the run, the
    ADLC-PROD lines of its log, and whether it succeeded."""
    tag = f"{dive['id'][:8]}-{int(time.time())}"
    for pause in (0, 10, 20, 30, 60):
        time.sleep(pause)  # a workflow file that was just added answers 404 for a little while
        try:
            github("POST", f"/repos/{owner}/{repo}/actions/workflows/{workflow}/dispatches",
                   {"ref": base, "inputs": {**inputs, "dive": tag}}, token=token)
            break
        except RuntimeError as e:
            if ": 404 " not in str(e) or pause == 60:
                raise
    run, started = None, time.monotonic()
    while time.monotonic() - started < wait:
        time.sleep(15)
        if run is None:
            runs = github("GET", f"/repos/{owner}/{repo}/actions/workflows/{workflow}/runs"
                                 "?event=workflow_dispatch&per_page=30", token=token).get("workflow_runs") or []
            run = next((r for r in runs if tag in (r.get("display_title") or "")), None)
            if run is None:
                if time.monotonic() - started > 300:
                    raise RuntimeError(f"{label} did not start on {owner}/{repo} (is Actions enabled?)")
                continue
            db.update(dive["id"], {"progress": f"{label}: {run['html_url']}"})
        run = github("GET", f"/repos/{owner}/{repo}/actions/runs/{run['id']}", token=token)
        if run.get("status") == "completed":
            break
    else:
        raise RuntimeError(f"{label} took longer than {wait // 60} minutes: {run and run.get('html_url')}")
    jobs = github("GET", f"/repos/{owner}/{repo}/actions/runs/{run['id']}/jobs", token=token).get("jobs") or []
    text = github_log(f"/repos/{owner}/{repo}/actions/jobs/{jobs[0]['id']}/logs", token=token) if jobs else ""
    lines = [l.split("ADLC-PROD ", 1)[1].strip() for l in text.splitlines()
             if "ADLC-PROD " in l and "echo" not in l and "console.log" not in l and "lines.push" not in l
             and "sed " not in l and "stdout.write" not in l]
    if not lines and run.get("conclusion") != "success":
        lines = [f"problem {l.strip()}" for l in text.splitlines()[-20:]]
    return run, lines, run.get("conclusion") == "success"


def release_files(db: Db, dive: dict) -> tuple[list[str], list[str]]:
    """What the release deploys: the files the fix changed, as deployed to the sandbox."""
    ev = next((e for e in reversed(db.events(dive["id"]))
               if e["kind"] == "sandbox_deploy" and (e.get("data") or {}).get("files")), None)
    if not ev:
        raise RuntimeError("no sandbox deploy is recorded for this fix, so there is no file list for production")
    return list(ev["data"]["files"]), list(ev["data"].get("removed") or [])


def file_at(owner: str, repo: str, path: str, ref: str, token: str | None = None) -> str | None:
    try:
        cur = github("GET", f"/repos/{owner}/{repo}/contents/{urllib.parse.quote(path)}?ref={urllib.parse.quote(ref)}",
                     token=token)
    except RuntimeError as e:
        if ": 404 " in str(e):
            return None
        raise
    if isinstance(cur, list):
        return None
    if cur.get("encoding") == "base64":
        return base64.b64decode(cur.get("content") or "").decode(errors="replace")
    blob = github("GET", cur["git_url"].replace("https://api.github.com", ""), token=token)
    return base64.b64decode(blob.get("content") or "").decode(errors="replace")


def same_text(a: str | None, b: str | None) -> bool:
    norm = lambda t: "\n".join(l.rstrip() for l in (t or "").replace("\r\n", "\n").strip().splitlines())
    return (a is None) == (b is None) and norm(a) == norm(b)


def parse_prod(lines: list[str]) -> dict:
    out: dict = {"drift_live": [], "new": [], "problems": [], "test_failures": [], "coverage": [],
                 "status": None, "id": None, "tests_run": None, "tests_failed": None, "rollback": None}
    for l in lines:
        if l.startswith("drift-stat"):
            continue
        if l.startswith("drift "):
            out["drift_live"].append(l[6:])
        elif l.startswith("new "):
            out["new"].append(l[4:])
        elif l.startswith("problem "):
            out["problems"].append(l[8:])
        elif l.startswith("test-failure "):
            out["test_failures"].append(l[13:])
        elif l.startswith("coverage "):
            out["coverage"].append(l[9:])
        elif l.startswith("rollback "):
            parts = l.split()
            out["rollback"] = {"branch": parts[1], "commit": parts[2] if len(parts) > 2 else None}
        elif l.startswith("tests "):
            m = re.search(r"run=(\d+) failed=(\d+)", l)
            if m:
                out["tests_run"], out["tests_failed"] = int(m.group(1)), int(m.group(2))
        elif re.match(r"(validate|deploy|rollback) status=", l):
            m = re.search(r"status=(\S*) id=(\S*)", l)
            if m:
                out["status"], out["id"] = m.group(1), m.group(2) or None
    return out


PROD_MODE = os.environ.get("PROD_MODE", "off").strip().lower()  # off | check | deploy


def prod_allowed(step: str) -> None:
    """The worker-wide switch for production (Vivin, 23 Dec: nothing goes to production for now).
    off: the worker touches no production org. check: it may read and validate (check-only, nothing
    changes). deploy: it may also deploy and roll back, after a person approves on the ticket."""
    need = {"check": ("check", "deploy"), "deploy": ("deploy",)}[step]
    if PROD_MODE not in need:
        raise RuntimeError(
            f"Production is on hold on the worker (PROD_MODE={PROD_MODE}): "
            + ("no production check or deploy runs. Set PROD_MODE=check on the worker to allow the "
               "check-only validation, or deploy this release by hand from the release package."
               if step == "check" else
               "nothing is deployed or rolled back. Set PROD_MODE=deploy on the worker to allow it."))


def prod_check_step(db: Db, dive: dict, ticket: dict) -> None:
    """After the release approval: put the release on a branch of the production repo, read the listed
    components from production (rollback copy), check for drift, and validate in production with tests.
    Nothing changes in production. Then anyone with access to the ticket can approve the deploy."""
    if dive.get("prod_repo_url") or db.prod_login(ticket.get("account") or ""):
        prod_allowed("check")
    if not dive.get("prod_repo_url") and db.prod_login(ticket.get("account") or ""):
        return prod_check_login(db, dive, ticket)
    if not dive.get("prod_repo_url"):
        db.event(dive, "production", "system",
                 "This account has no production repo and no saved production login, so the production deploy is done "
                 "by hand: deploy the components in the release package, then resolve the ticket. (Add the production "
                 "login on the account page to have it checked and deployed from here.)", {"manual": True})
        db.update(dive["id"], {"stage": "developer", "pending_action": None, "progress": None, "error": None})
        return
    token = prod_token()
    owner, repo = github_repo(dive["prod_repo_url"])
    db.update(dive["id"], {"stage": "prod_check", "progress": "Production: preparing the release branch"})
    base = dive.get("prod_repo_branch") or github("GET", f"/repos/{owner}/{repo}", token=token)["default_branch"]
    ensure_repo_files(owner, repo, base, PROD_FILES, token)
    files, removed = release_files(db, dive)

    # The fix as merged in the sandbox repo, and the sandbox before it.
    s_owner, s_repo, s_number = pr_parts(dive)
    spr = github("GET", f"/repos/{s_owner}/{s_repo}/pulls/{s_number}")
    if not spr.get("merged") or not spr.get("merge_commit_sha"):
        raise RuntimeError(f"the sandbox pull request is not merged yet: {spr.get('html_url')}")
    merged = spr["merge_commit_sha"]
    before = github("GET", f"/repos/{s_owner}/{s_repo}/commits/{merged}")["parents"][0]["sha"]

    # Drift: production (its repo, as of the last backup) against what the fix was built on.
    drift_repo = []
    for f in files + removed:
        prod_now = file_at(owner, repo, f, base, token)
        built_on = file_at(s_owner, s_repo, f, before)
        if not same_text(prod_now, built_on):
            drift_repo.append({"path": f, "why": "not in production" if prod_now is None
                               else "not in sandbox before the fix" if built_on is None else "differs"})

    # The release branch on the production repo: production plus the fix's files.
    head = github("GET", f"/repos/{owner}/{repo}/git/ref/heads/{urllib.parse.quote(base)}", token=token)["object"]["sha"]
    tree = []
    for f in files:
        text = file_at(s_owner, s_repo, f, merged)
        if text is None:
            raise RuntimeError(f"{f} is not in the merged sandbox commit {merged[:10]}")
        blob = github("POST", f"/repos/{owner}/{repo}/git/blobs",
                      {"content": base64.b64encode(text.encode()).decode(), "encoding": "base64"}, token=token)
        tree.append({"path": f, "mode": "100644", "type": "blob", "sha": blob["sha"]})
    for f in removed:
        if file_at(owner, repo, f, base, token) is not None:
            tree.append({"path": f, "mode": "100644", "type": "blob", "sha": None})
    base_tree = github("GET", f"/repos/{owner}/{repo}/git/commits/{head}", token=token)["tree"]["sha"]
    new_tree = github("POST", f"/repos/{owner}/{repo}/git/trees", {"base_tree": base_tree, "tree": tree}, token=token)
    commit = github("POST", f"/repos/{owner}/{repo}/git/commits", {
        "message": f"Ticket #{ticket.get('ticket_number')}: {ticket.get('subject') or 'release'}\n\n"
                   f"Release for production from sandbox commit {merged[:10]} ({spr['html_url']}).",
        "tree": new_tree["sha"], "parents": [head]}, token=token)
    branch = dive.get("prod_release_branch") or f"adlc/release-{ticket.get('ticket_number')}-{dive['id'][:8]}"
    try:
        github("PATCH", f"/repos/{owner}/{repo}/git/refs/heads/{branch}", {"sha": commit["sha"], "force": True}, token=token)
    except RuntimeError as e:
        if ": 422 " not in str(e) and ": 404 " not in str(e):
            raise
        github("POST", f"/repos/{owner}/{repo}/git/refs", {"ref": f"refs/heads/{branch}", "sha": commit["sha"]}, token=token)
    pr_url = dive.get("prod_release_pr_url")
    if not pr_url:
        pr = github("POST", f"/repos/{owner}/{repo}/pulls", {
            "title": f"Release: ticket #{ticket.get('ticket_number')}: {ticket.get('subject') or ''}"[:250],
            "head": branch, "base": base, "draft": True,
            "body": (f"The production release of the fix in {spr['html_url']}, as approved in the Concierge cockpit. "
                     "The worker validates it in production and deploys it after the production approval there; "
                     "it merges this pull request after the deploy. Do not merge by hand.")}, token=token)
        pr_url = pr["html_url"]

    # Read, drift since the backup, rollback copy, and validation: in the production repo's Action.
    db.update(dive["id"], {"progress": "Production: reading the listed components, then validating with tests"})
    classes = [Path(f).stem for f in files if f.endswith(".cls")]
    tests = [c for c in classes if re.search(r"test", c, re.I)]
    apex = any(f.endswith((".cls", ".trigger")) for f in files)
    run, lines, ok = run_action(db, dive, owner, repo, base, PROD_WORKFLOW,
                                {"mode": "check", "ref": branch, "paths": "\n".join(files),
                                 "tests": ",".join(tests), "apex": "true" if apex else "false"},
                                token, "Production check", PROD_WAIT)
    r = parse_prod(lines)
    drift = drift_repo + [{"path": p, "why": "changed in production since the last backup"}
                          for p in r["drift_live"] if p not in {d["path"] for d in drift_repo}]
    valid = ok and r["status"] == "Succeeded" and bool(r["id"])
    body = [f"Production check ({run['html_url']}): validation {'passed' if valid else 'FAILED'}"
            + (f", tests {r['tests_run'] - (r['tests_failed'] or 0)}/{r['tests_run']} passed" if r["tests_run"] is not None else "")]
    body.append("Drift: none" if not drift else "Drift (production differs from what the fix was built on):\n"
                + "\n".join(f"- {d['path']}: {d['why']}" for d in drift))
    if r["new"]:
        body.append("New in this release (no earlier version, so a rollback cannot restore them): " + ", ".join(r["new"]))
    if removed:
        body.append("Deleted by the fix (not deployed; remove by hand in production): " + ", ".join(removed))
    if r["problems"] or r["test_failures"]:
        body.append("Problems:\n" + "\n".join(f"- {p}" for p in (r["problems"] + r["test_failures"])[:60]))
    if r["coverage"]:
        body.append("Coverage: " + ", ".join(r["coverage"]))
    text = "\n\n".join(body)
    db.event(dive, "production", "system", text[:20000], {
        "step": "check", "ok": valid, "run": run["html_url"], "validation_id": r["id"] if valid else None,
        "drift": drift, "new": r["new"], "removed": removed, "tests_run": r["tests_run"],
        "tests_failed": r["tests_failed"], "coverage": r["coverage"], "problems": r["problems"],
        "test_failures": r["test_failures"], "rollback": r["rollback"], "release_pr": pr_url})
    pr_comment(dive, f"### Production check\n\n{text[:20000]}")
    prod_pr_comment(pr_url, f"### Production check\n\n{text[:20000]}", token)
    db.update(dive["id"], {
        "stage": "prod_approval", "pending_action": None, "progress": None, "error": None,
        "prod_release_branch": branch, "prod_release_pr_url": pr_url,
        "prod_validation_id": r["id"] if valid else None, "prod_validation_ok": valid,
        "prod_drift": drift, "prod_rollback_branch": (r["rollback"] or {}).get("branch"),
        "prod_checked_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
    engine_release_from_check(db, dive, ticket)

def db_fields(db: Db, dive: dict) -> dict:
    """The dive's current row (fields written by earlier steps of this action)."""
    try:
        rows = db._call("GET", f"/rest/v1/ticket_code_dives?id=eq.{dive['id']}&select=*")
        return rows[0] if rows else {}
    except Exception:
        return {}


PIPELINE_USER = "production-check@cockpit"


def engine_release_from_check(db: Db, dive: dict, ticket: dict) -> None:
    """Support ticket: the production check's results become the engine's release evidence for this
    revision, then the engine prepares the release package. The stage stays at the production approval."""
    if not is_support(dive) or not dive.get("adlc_run_id"):
        return
    ev = next((e for e in reversed(db.events(dive["id"])) if e["kind"] == "production"
               and (e.get("data") or {}).get("step") == "check"), None)
    if not ev:
        return
    d = ev.get("data") or {}
    customer, run = customer_of(ticket.get("account")), dive["adlc_run_id"]
    ref = d.get("run") or (f"validation {d['validation_id']}" if d.get("validation_id") else "production check")
    ok = bool(d.get("ok"))
    ran = d.get("tests_run")
    items = [("check_only_deploy", ok, f"Validation (check-only deploy) in production: {'passed' if ok else 'failed'}"),
             ("apex_tests", ok and not d.get("tests_failed"),
              f"{ran - (d.get('tests_failed') or 0)}/{ran} tests passed in production" if ran is not None
              else "No Apex in this release: Salesforce runs no tests for it"),
             ("coverage", ok, ("Coverage: " + ", ".join(d.get("coverage") or [])) if d.get("coverage")
              else "No Apex in this release: no coverage applies")]
    # Recorded under the production check's own name: the engine never lets whoever built the change
    # (the worker's developer agent) release it, or vouch for its release evidence.
    who = PIPELINE_USER
    ensure_persona(customer, who, "release_manager")
    ensure_environment(app_id(dive))
    stage = dive_stage(db, dive)
    release_step(db, dive, ticket, stage=stage, previous=d.get("base_commit"))  # the package the evidence is for
    for req, good, detail in items:
        out, _ = adlc("release", "evidence", run, "--environment", "production", "--requirement", req,
             "--result", "pass" if good else "fail", "--reference", ref, "--detail", detail,
             "--customer", customer, "--user", who, check=False)
        log(f"{dive['id'][:8]}: release evidence {req}: {out.splitlines()[0] if out else ''}")
    release_step(db, dive, ticket, stage=stage, previous=d.get("base_commit"))


def dive_stage(db: Db, dive: dict) -> str:
    return (db_fields(db, dive).get("stage") or "prod_approval")


def engine_approve_release(db: Db, dive: dict, ticket: dict, who: str, note: str) -> None:
    """Support ticket: the person who approves the deploy to production also approves the engine's
    release package (the same decision). Already approved: nothing to do."""
    if not is_support(dive) or not dive.get("adlc_run_id"):
        return
    evs = db.events(dive["id"])
    rel = next((e for e in reversed(evs) if e["kind"] == "release"), None)
    if not rel or any(e["kind"] == "gate" and (e.get("data") or {}).get("release_approved") for e in evs):
        return
    a = (rel.get("data") or {}).get("approve")
    if not a or (rel.get("data") or {}).get("blocked"):
        raise RuntimeError("the engine's release package is blocked:\n" + (rel.get("body_md") or "")[-1500:])
    customer = customer_of(ticket.get("account"))
    ensure_persona(customer, who, "release_manager")
    flags = (["--request", a["request"]] if a.get("request") else []) + (["--evidence", a["evidence"]] if a.get("evidence") else [])
    out, _ = adlc("release", "approve", dive["adlc_run_id"], "--fixtures", str(ADLC_HOME / "fixtures"),
                  "--package-digest", a["digest"], "--expected-version", a["version"], *flags,
                  "--rationale", note or "Approved for production in the cockpit", "--customer", customer, "--user", who)
    db.event(dive, "gate", "system", f"Engine recorded the release approval: {out.splitlines()[0] if out else ''}",
             {"engine": out[:2000], "release_approved": True}, actor=who, role="approver")



def prod_pr_comment(url: str, body: str, token: str) -> None:
    m = re.match(r"https://github\.com/([^/]+)/([^/]+)/pull/(\d+)", url or "")
    if not m:
        return
    try:
        github("POST", f"/repos/{m.group(1)}/{m.group(2)}/issues/{m.group(3)}/comments", {"body": body[:60000]}, token=token)
    except Exception as e:
        log(f"could not comment on {url}: {e}")


def deploy_after_ready(db: Db, dive: dict, ticket: dict) -> None:
    """A person confirmed the fix is ready for production and asked for the deploy. The production check
    runs now, as part of the deploy: rollback copy, drift, validation with tests. With no drift and a
    passed validation it deploys straight away; otherwise it stops on the approval card, where drift needs
    a written reason and a failed validation goes back."""
    prod_allowed("deploy")
    prod_check_step(db, dive, ticket)
    now = {**dive, **db_fields(db, dive), "action_payload": dive.get("action_payload")}
    if now.get("prod_validation_ok") is None:
        return  # no production repo or login: the deploy is by hand (recorded by the check)
    if not now.get("prod_validation_ok") or not now.get("prod_validation_id"):
        db.event(now, "production", "system", "The validation in production failed, so nothing was deployed. "
                 "Look at the failures, then run the check again or send the fix back.", {"step": "deploy", "ok": False})
        return
    if now.get("prod_drift"):
        db.event(now, "production", "system", "Production differs from what the fix was built on, so nothing was "
                 "deployed. Look at the drift and approve with a reason, or send the fix back.", {"step": "deploy", "ok": False})
        return
    prod_deploy_step(db, now, ticket)


def prod_deploy_step(db: Db, dive: dict, ticket: dict) -> None:
    """Approved for production: quick-deploy exactly the validated package, then merge the release PR."""
    prod_allowed("deploy")
    p = dive.get("action_payload") or {}
    if not dive.get("prod_validation_ok") or not dive.get("prod_validation_id"):
        raise RuntimeError("there is no passed validation to deploy: run the production check again")
    engine_approve_release(db, dive, ticket, (p.get("by") or "").lower() or WORKER_USER, p.get("note") or "")
    if (dive.get("prod_rollback_branch") or "").startswith("storage:"):
        who = (p.get("by") or "").lower()
        db.update(dive["id"], {"stage": "prod_deploy", "progress": "Production: deploying the validated package"})
        r = prod_deploy_login(db, dive, ticket)
        if r["status"] != "Succeeded":
            text = "Production deploy failed. Salesforce left production as it was.\n\n" + \
                   "\n".join(f"- {x}" for x in (r["problems"] + r["test_failures"])[:60])
            db.event(dive, "production", "system", text[:20000], {"step": "deploy", "ok": False, "login": "saved"})
            db.update(dive["id"], {"stage": "prod_approval"})
            raise RuntimeError(text[:1500] + "\nRetry, run the production check again, or send the fix back.")
        text = (f"Deployed to production by {who or 'the approver'} with the saved login, deploy id {r['id']}.\n"
                "If it must be undone, Roll back redeploys the copy read from production before the deploy.")
        db.event(dive, "production", "system", text, {"step": "deploy", "ok": True, "login": "saved", "deploy_id": r["id"]})
        pr_comment(dive, f"### Deployed to production\n\n{text}")
        db.update(dive["id"], {"stage": "developer", "pending_action": None, "progress": None, "error": None,
                               "prod_deployed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                               "prod_deployed_by": who or None})
        return
    token = prod_token()
    owner, repo = github_repo(dive["prod_repo_url"])
    base = dive.get("prod_repo_branch") or github("GET", f"/repos/{owner}/{repo}", token=token)["default_branch"]
    db.update(dive["id"], {"stage": "prod_deploy", "progress": "Production: deploying the validated package"})
    run, lines, ok = run_action(db, dive, owner, repo, base, PROD_WORKFLOW,
                                {"mode": "deploy", "validation": dive["prod_validation_id"]},
                                token, "Production deploy", PROD_WAIT)
    r = parse_prod(lines)
    if not ok or r["status"] != "Succeeded":
        text = f"Production deploy failed ({run['html_url']}). Salesforce left production as it was.\n\n" + \
               "\n".join(f"- {x}" for x in (r["problems"] + r["test_failures"])[:60])
        db.event(dive, "production", "system", text[:20000], {"step": "deploy", "ok": False, "run": run["html_url"]})
        prod_pr_comment(dive.get("prod_release_pr_url") or "", f"### Production deploy failed\n\n{text}", token)
        db.update(dive["id"], {"stage": "prod_approval"})
        raise RuntimeError(text[:1500] + "\nRetry, run the production check again, or send the fix back.")
    who = (p.get("by") or "").lower()
    merged = ""
    try:
        m = re.match(r"https://github\.com/[^/]+/[^/]+/pull/(\d+)", dive.get("prod_release_pr_url") or "")
        if m:
            pr = github("GET", f"/repos/{owner}/{repo}/pulls/{m.group(1)}", token=token)
            if pr.get("draft"):
                github("POST", "/graphql", {"query": "mutation($id: ID!) { markPullRequestReadyForReview(input: "
                       "{pullRequestId: $id}) { pullRequest { id } } }", "variables": {"id": pr["node_id"]}}, token=token)
            github("PUT", f"/repos/{owner}/{repo}/pulls/{m.group(1)}/merge",
                   {"merge_method": "squash", "sha": pr["head"]["sha"]}, token=token)
            merged = " The release pull request is merged."
    except Exception as e:
        merged = f" The release pull request could not be merged ({e}); the nightly backup records production anyway."
    text = (f"Deployed to production by {who or 'the approver'} ({run['html_url']}), deploy id {r['id']}."
            f"{merged}\nIf it must be undone, Roll back redeploys the copy read from production before the deploy.")
    db.event(dive, "production", "system", text, {"step": "deploy", "ok": True, "run": run["html_url"], "deploy_id": r["id"]})
    pr_comment(dive, f"### Deployed to production\n\n{text}")
    prod_pr_comment(dive.get("prod_release_pr_url") or "", f"### Deployed to production\n\n{text}", token)
    db.update(dive["id"], {"stage": "developer", "pending_action": None, "progress": None, "error": None,
                           "prod_deployed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                           "prod_deployed_by": who or None})


def prod_rollback_step(db: Db, dive: dict, ticket: dict) -> None:
    """Deploy the copy read from production before the deploy. Components new in the release have no
    earlier version: they are listed for removal by hand."""
    prod_allowed("deploy")
    if (dive.get("prod_rollback_branch") or "").startswith("storage:"):
        db.update(dive["id"], {"progress": "Production: rolling back to the copy read before the deploy"})
        r, new = prod_rollback_login(db, dive, ticket)
        good = r["status"] == "Succeeded"
        text = (f"Rollback {'done' if good else 'FAILED'} with the saved login."
                + (f"\nNew in the release, remove by hand if needed: {', '.join(new)}" if new else "")
                + ("\n" + "\n".join(f"- {x}" for x in (r["problems"] + r["test_failures"])[:60]) if not good else ""))
        db.event(dive, "production", "system", text[:20000], {"step": "rollback", "ok": good, "login": "saved", "new": new})
        pr_comment(dive, f"### Production rollback\n\n{text}")
        if not good:
            raise RuntimeError(text[:1500])
        db.update(dive["id"], {"pending_action": None, "progress": None, "error": None,
                               "prod_rolled_back_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
        return
    token = prod_token()
    owner, repo = github_repo(dive["prod_repo_url"])
    base = dive.get("prod_repo_branch") or github("GET", f"/repos/{owner}/{repo}", token=token)["default_branch"]
    if not dive.get("prod_rollback_branch"):
        raise RuntimeError("no rollback copy was saved for this release")
    files, _ = release_files(db, dive)
    apex = any(f.endswith((".cls", ".trigger")) for f in files)
    db.update(dive["id"], {"progress": "Production: rolling back to the copy read before the deploy"})
    run, lines, ok = run_action(db, dive, owner, repo, base, PROD_WORKFLOW,
                                {"mode": "rollback", "ref": dive["prod_rollback_branch"], "paths": "\n".join(files),
                                 "apex": "true" if apex else "false"}, token, "Production rollback", PROD_WAIT)
    r = parse_prod(lines)
    good = ok and r["status"] == "Succeeded"
    text = (f"Rollback {'done' if good else 'FAILED'} ({run['html_url']})."
            + (f"\nNew in the release, remove by hand if needed: {', '.join(r['new'])}" if r["new"] else "")
            + ("\n" + "\n".join(f"- {x}" for x in (r["problems"] + r["test_failures"])[:60]) if not good else ""))
    db.event(dive, "production", "system", text[:20000], {"step": "rollback", "ok": good, "run": run["html_url"], "new": r["new"]})
    pr_comment(dive, f"### Production rollback\n\n{text}")
    if not good:
        raise RuntimeError(text[:1500])
    db.update(dive["id"], {"pending_action": None, "progress": None, "error": None,
                           "prod_rolled_back_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})


# --- production with a saved login (accounts with no production repo) ---------------------------

SF_PROJECT = {"packageDirectories": [{"path": "force-app", "default": True}], "sourceApiVersion": "62.0"}


def xml_esc(v: str) -> str:
    return v.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


class SfProd:
    """A Salesforce CLI session on the client's production org, from the account's saved production
    login, in a throwaway home folder that is deleted afterwards (nothing of the login stays on disk)."""

    def __init__(self, db: Db, account: str):
        login = db.prod_login(account)
        if not login:
            raise RuntimeError(f"no production login is saved for {account}: add it on the account page")
        self.login = login
        self.home = Path(tempfile.mkdtemp(prefix="sfprod-"))

    def __enter__(self) -> "SfProd":
        try:
            self._login()
            org = self.run(["data", "query", "--query", "SELECT IsSandbox, Name FROM Organization"])
            rec = ((org.get("result") or {}).get("records") or [{}])[0]
            if rec.get("IsSandbox") is not False:
                raise RuntimeError("the saved production login logs in to a sandbox, not production: nothing done")
            self.org_name = rec.get("Name") or ""
        except Exception:
            self.close()
            raise
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def close(self) -> None:
        shutil.rmtree(self.home, ignore_errors=True)

    def _env(self, extra: dict | None = None) -> dict:
        return {**os.environ, "HOME": str(self.home), "SF_DISABLE_TELEMETRY": "true", "SF_AUTOUPDATE_DISABLE": "true",
                "SF_USE_GENERIC_UNIX_KEYCHAIN": "true", **(extra or {})}

    def _login(self) -> None:
        l, secret = self.login, self.login.get("secret") or {}
        if l.get("auth") == "jwt":
            key = self.home / "server.key"
            key.write_text(secret.get("private_key") or "")
            key.chmod(0o600)
            done = subprocess.run(["sf", "org", "login", "jwt", "--client-id", secret.get("client_id") or "",
                                   "--jwt-key-file", str(key), "--username", l["username"], "--instance-url",
                                   l["login_url"], "--alias", "prod", "--json"],
                                  capture_output=True, text=True, env=self._env())
            key.unlink(missing_ok=True)
            if done.returncode != 0:
                raise RuntimeError(f"production login (JWT) failed: {self._message(done.stdout or done.stderr)}")
            return
        body = (f'<?xml version="1.0" encoding="utf-8"?><env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/">'
                f'<env:Body><n1:login xmlns:n1="urn:partner.soap.sforce.com"><n1:username>{xml_esc(l["username"])}</n1:username>'
                f'<n1:password>{xml_esc((secret.get("password") or "") + (secret.get("token") or ""))}</n1:password>'
                f'</n1:login></env:Body></env:Envelope>')
        req = urllib.request.Request(f"{l['login_url'].rstrip('/')}/services/Soap/u/62.0", method="POST", data=body.encode(),
                                     headers={"Content-Type": "text/xml; charset=UTF-8", "SOAPAction": "login"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                xml = r.read().decode()
        except urllib.error.HTTPError as e:
            xml = e.read().decode(errors="replace")
        fault = re.search(r"<faultstring>(.*?)</faultstring>", xml, re.S)
        sid = re.search(r"<sessionId>(.*?)</sessionId>", xml)
        server = re.search(r"<serverUrl>(.*?)</serverUrl>", xml)
        if fault or not sid or not server:
            raise RuntimeError(f"production login failed: {fault.group(1) if fault else 'no session'}")
        inst = re.match(r"https://[^/]+", server.group(1)).group(0)
        done = subprocess.run(["sf", "org", "login", "access-token", "--instance-url", inst, "--alias", "prod",
                               "--no-prompt", "--json"], capture_output=True, text=True,
                              env=self._env({"SF_ACCESS_TOKEN": sid.group(1)}))
        if done.returncode != 0:
            raise RuntimeError(f"production login failed: {self._message(done.stdout or done.stderr)}")

    @staticmethod
    def _message(out: str) -> str:
        try:
            return json.loads(out).get("message") or out[-300:]
        except ValueError:
            return out[-300:]

    def run(self, args: list[str], cwd: Path | None = None, check: bool = True) -> dict:
        done = subprocess.run(["sf", *args, "--target-org", "prod", "--json"], capture_output=True, text=True,
                              cwd=cwd, env=self._env())
        try:
            out = json.loads(done.stdout or "{}")
        except ValueError:
            out = {"status": done.returncode, "message": (done.stdout + done.stderr)[-500:]}
        if check and done.returncode != 0 and not out.get("result"):
            raise RuntimeError(f"sf {' '.join(args[:3])}: {out.get('message') or done.stderr[-300:]}")
        return out


def sf_result(out: dict) -> dict:
    """A Salesforce CLI deploy result, in the same shape as the production repo Action's report."""
    res = out.get("result") or {}
    d = res.get("details") or {}
    fails = d.get("componentFailures") or []
    fails = fails if isinstance(fails, list) else [fails]
    tr = d.get("runTestResult") or {}
    tfails = tr.get("failures") or []
    tfails = tfails if isinstance(tfails, list) else [tfails]
    cov = tr.get("codeCoverage") or []
    cov = cov if isinstance(cov, list) else [cov]
    coverage = []
    for c in cov:
        total, miss = int(c.get("numLocations") or 0), int(c.get("numLocationsNotCovered") or 0)
        if total:
            coverage.append(f"{c.get('name')} {round((total - miss) / total * 100)}%")
    problems = []
    for f in fails:
        line = f" (line {f.get('lineNumber')})" if f.get("lineNumber") else ""
        problems.append(f"{f.get('fileName') or f.get('fullName')}{line}: {f.get('problem')}")
    if not res.get("status") and out.get("message"):
        problems.append(out["message"])
    return {"status": res.get("status"), "id": res.get("id"), "problems": problems,
            "test_failures": [f"{t.get('name')}.{t.get('methodName')}: {t.get('message')}" for t in tfails],
            "coverage": coverage, "tests_run": int(tr["numTestsRun"]) if tr.get("numTestsRun") is not None else None,
            "tests_failed": int(tr.get("numFailures") or 0) if tr.get("numTestsRun") is not None else None}


def checkout(owner: str, repo: str, sha: str, into: Path) -> Path:
    """One commit of the sandbox repo, into a folder."""
    token = push_token()
    if into.exists():
        shutil.rmtree(into)
    into.mkdir(parents=True)
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
    for cmd in (["git", "init", "-q"], ["git", "remote", "add", "origin", f"https://x-access-token:{token}@github.com/{owner}/{repo}.git"],
                ["git", "fetch", "-q", "--depth", "1", "origin", sha], ["git", "checkout", "-q", "FETCH_HEAD"]):
        done = subprocess.run(cmd, cwd=into, capture_output=True, text=True, env=env)
        if done.returncode != 0:
            raise RuntimeError(f"could not fetch {owner}/{repo} at {sha[:10]}: {done.stderr.replace(token, '***')[-300:]}")
    if not (into / "sfdx-project.json").exists():
        (into / "sfdx-project.json").write_text(json.dumps(SF_PROJECT))
    return into


def prod_check_login(db: Db, dive: dict, ticket: dict) -> None:
    """The production check with the account's saved login: read the listed components from production
    (drift against what the fix was built on, and the rollback copy kept as a private file on the
    ticket), then validate the release in production with tests. Nothing changes in production."""
    files, removed = release_files(db, dive)
    s_owner, s_repo, s_number = pr_parts(dive)
    spr = github("GET", f"/repos/{s_owner}/{s_repo}/pulls/{s_number}")
    if not spr.get("merged") or not spr.get("merge_commit_sha"):
        raise RuntimeError(f"the sandbox pull request is not merged yet: {spr.get('html_url')}")
    merged = spr["merge_commit_sha"]
    before_sha = github("GET", f"/repos/{s_owner}/{s_repo}/commits/{merged}")["parents"][0]["sha"]
    work = CODE_DIR / dive["id"] / "prod"
    db.update(dive["id"], {"stage": "prod_check", "progress": "Production: logging in with the saved production login"})
    after = checkout(s_owner, s_repo, merged, work / "after")
    before = checkout(s_owner, s_repo, before_sha, work / "before")
    existing = [f for f in files if (before / f).exists()]
    new = [f for f in files if not (before / f).exists()]
    classes = [Path(f).stem for f in files if f.endswith(".cls")]
    tests = [c for c in classes if re.search(r"test", c, re.I)]
    apex = any(f.endswith((".cls", ".trigger")) for f in files)
    with SfProd(db, ticket.get("account") or "") as sf:
        db.update(dive["id"], {"progress": f"Production ({sf.org_name}): reading the listed components"})
        drift, got = [], set()
        if existing:
            args = ["project", "retrieve", "start", "--ignore-conflicts", "--wait", "30"]
            for f in existing:
                args += ["--source-dir", f]
            out = sf.run(args, cwd=before, check=False)
            if not out.get("result"):
                raise RuntimeError(f"could not read the listed components from production: {out.get('message')}")
            for f in ((out.get("result") or {}).get("files") or []):
                if f.get("state") not in ("Failed",) and f.get("filePath"):
                    got.add(os.path.relpath(f["filePath"], before) if os.path.isabs(f["filePath"]) else f["filePath"])
            changed = set(git(before, "-c", "core.quotepath=off", "diff", "--name-only", "--", *existing).splitlines())
            for f in existing:
                if f in changed:
                    drift.append({"path": f, "why": "differs"})
                elif not any(g == f or g.startswith(f.rsplit("/", 1)[0] + "/" + Path(f).name.split(".")[0]) for g in got):
                    drift.append({"path": f, "why": "not in production"})
        # The rollback copy: the production version of each listed component, as read just now.
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            z.write(before / "sfdx-project.json", "sfdx-project.json")
            for f in existing:
                if not any(d["path"] == f and d["why"] == "not in production" for d in drift):
                    z.write(before / f, f)
        tag = f"{dive['id'][:8]}-{int(time.time())}"
        copy_path = f"{ticket['id']}/adlc-rollback-{tag}.zip"
        db.upload(copy_path, buf.getvalue())
        db.update(dive["id"], {"progress": f"Production ({sf.org_name}): validating with tests (nothing changes)"})
        args = ["project", "deploy", "validate", "--wait", "80"]
        for f in files:
            args += ["--source-dir", f]
        if tests:
            args += ["--test-level", "RunSpecifiedTests"] + [x for t in tests for x in ("--tests", t)]
        elif apex:
            args += ["--test-level", "RunLocalTests"]
        r = sf_result(sf.run(args, cwd=after, check=False))
        org = sf.org_name
    shutil.rmtree(work, ignore_errors=True)
    valid = r["status"] == "Succeeded" and bool(r["id"])
    new_all = new + [d["path"] for d in drift if d["why"] == "not in production"]
    body = [f"Production check on {org} with the saved login: validation {'passed' if valid else 'FAILED'}"
            + (f", tests {r['tests_run'] - (r['tests_failed'] or 0)}/{r['tests_run']} passed" if r["tests_run"] is not None else "")]
    body.append("Drift: none" if not drift else "Drift (production differs from what the fix was built on):\n"
                + "\n".join(f"- {d['path']}: {d['why']}" for d in drift))
    if new_all:
        body.append("New in production with this release (a rollback cannot restore them): " + ", ".join(new_all))
    if removed:
        body.append("Deleted by the fix (not deployed; remove by hand in production): " + ", ".join(removed))
    if r["problems"] or r["test_failures"]:
        body.append("Problems:\n" + "\n".join(f"- {p}" for p in (r["problems"] + r["test_failures"])[:60]))
    if r["coverage"]:
        body.append("Coverage: " + ", ".join(r["coverage"]))
    text = "\n\n".join(body)
    db.event(dive, "production", "system", text[:20000], {
        "step": "check", "ok": valid, "login": "saved", "validation_id": r["id"] if valid else None, "drift": drift,
        "new": new_all, "removed": removed, "tests_run": r["tests_run"], "tests_failed": r["tests_failed"],
        "coverage": r["coverage"], "problems": r["problems"], "test_failures": r["test_failures"],
        "rollback": {"file": copy_path}, "base_commit": before_sha})
    pr_comment(dive, f"### Production check\n\n{text[:20000]}")
    db.update(dive["id"], {
        "stage": "prod_approval", "pending_action": None, "progress": None, "error": None,
        "prod_validation_id": r["id"] if valid else None, "prod_validation_ok": valid, "prod_drift": drift,
        "prod_rollback_branch": f"storage:{copy_path}",
        "prod_checked_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
    engine_release_from_check(db, dive, ticket)


def prod_deploy_login(db: Db, dive: dict, ticket: dict) -> dict:
    proj = Path(tempfile.mkdtemp(prefix="sfproj-"))
    (proj / "sfdx-project.json").write_text(json.dumps(SF_PROJECT))
    try:
        with SfProd(db, ticket.get("account") or "") as sf:
            return sf_result(sf.run(["project", "deploy", "quick", "--job-id", dive["prod_validation_id"], "--wait", "80"],
                                    cwd=proj, check=False))
    finally:
        shutil.rmtree(proj, ignore_errors=True)


def prod_rollback_login(db: Db, dive: dict, ticket: dict) -> tuple[dict, list[str]]:
    copy = (dive.get("prod_rollback_branch") or "").removeprefix("storage:")
    proj = Path(tempfile.mkdtemp(prefix="sfroll-"))
    try:
        with zipfile.ZipFile(io.BytesIO(db.download(copy))) as z:
            for n in z.namelist():
                if n.startswith("/") or ".." in n:
                    raise RuntimeError(f"unexpected path in the rollback copy: {n}")
            z.extractall(proj)
        files, _ = release_files(db, dive)
        present = [f for f in files if (proj / f).exists()]
        if not present:
            raise RuntimeError("the rollback copy holds none of the released components (they are all new)")
        args = ["project", "deploy", "start", "--wait", "80"]
        for f in present:
            args += ["--source-dir", f]
        if any(f.endswith((".cls", ".trigger")) for f in present):
            args += ["--test-level", "RunLocalTests"]
        with SfProd(db, ticket.get("account") or "") as sf:
            return sf_result(sf.run(args, cwd=proj, check=False)), [f for f in files if f not in present]
    finally:
        shutil.rmtree(proj, ignore_errors=True)


def deploy_list(files: list[str]) -> str:
    """The changed files, grouped as the components to deploy from sandbox to production."""
    comps: dict[str, list[str]] = {}
    for f in files:
        parts = f.split("/")
        i = parts.index("default") if "default" in parts else -1
        kind = parts[i + 1] if 0 <= i < len(parts) - 1 else "other"
        name = parts[i + 2] if 0 <= i < len(parts) - 2 else parts[-1]
        name = re.sub(r"(\.[A-Za-z]+)?-meta\.xml$|\.(cls|trigger|js|html|css|xml)$", "", name)
        if kind == "objects" and len(parts) > i + 4:
            name = f"{parts[i + 2]}.{re.sub(r'\..*$', '', parts[i + 4])}"
            kind = f"objects/{parts[i + 3]}"
        comps.setdefault(kind, [])
        if name not in comps[kind]:
            comps[kind].append(name)
    return "\n".join(f"- **{k}**: {', '.join(v)}" for k, v in sorted(comps.items())) or "- (no files)"


def drift_overlap(files: list[str], drift: list[str]) -> list[str]:
    """The fix's files that are among the files where sandbox and production differ (paths may be
    relative to different roots, so a match is one path ending with the other)."""
    return [f for f in files if any(f == d or f.endswith("/" + d) or d.endswith("/" + f) for d in drift)]


def build_step(db: Db, dive: dict, ticket: dict, note: str | None = None, realigned: bool = False,
               sent_back: bool = False, auto: int = 0) -> None:
    """Build the fix on the sandbox repo (never production), then the engine's independent review."""
    if not dive.get("sandbox_repo_url"):
        db.event(dive, "build", "system", "No sandbox repo on the account: the fix is not built. Add the "
                 "sandbox repo, then ask for the build.")
        db.update(dive["id"], {"stage": "drift_blocked", "pending_action": None, "progress": None, "error": None})
        return
    if dive.get("code_same") is False and not realigned and not dive.get("fix_branch"):
        # Not a stop (Vivin, 23 Dec): the fix is built on sandbox anyway. The fix review flags any file
        # the fix touches that differs, and production keeps its own mandatory drift check.
        db.event(dive, "build", "system",
                 f"Sandbox differs from production in {dive.get('code_diff_files')} files. Building the fix on "
                 "sandbox anyway; any file it touches that differs is flagged at the fix review.")
    customer, run = customer_of(ticket.get("account")), dive["adlc_run_id"]
    reviewer = dive["architect_email"]
    attempt = int(dive.get("fix_attempt") or 0) + 1
    db.update(dive["id"], {"stage": "build", "progress": "Building the fix: the developer agent edits a "
                           "copy of the code (up to 15 minutes)", "fix_attempt": attempt})
    if note is not None:
        # Sent back by the reviewer: the note goes into the ticket the engine reads, and the run
        # goes back to implementation.
        contexts = [e for e in db.events(dive["id"]) if e["kind"] == "context" and e.get("role") in ("ba", "architect")]
        contexts.append({"role": "architect", "actor": reviewer, "body_md": f"Fix review: {note}", "data": {}})
        write_story(dive, ticket, contexts, db.notes(ticket["id"]), db=db)
        if not sent_back:
            try:
                adlc("run", "send-back", run, "--to", "implementation", "--reason", note,
                     "--expected-version", run_version(run, customer), "--customer", customer, "--user", reviewer)
            except RuntimeError as e:
                # The run is already back at implementation (a retry after a send-back that went through,
                # or a rebuild that failed before its review): build again from there.
                if "a run at implementation cannot be sent back to implementation" not in str(e):
                    raise
                log(f"{dive['id'][:8]}: run already at implementation; building again")
    ensure_persona(customer, WORKER_USER, "developer")
    if note is None and dive.get("fix_branch") and dive.get("fix_pr_url"):
        # A retry after a later part of this action failed: the fix is already built and pushed.
        # Take the engine's review if it ran, or run it now.
        shown, _ = adlc("reviewer", "show", run, "--customer", customer, "--user", reviewer, check=False)
        head = re.search(r"^Review (\d+) of implementation attempt \d+: (\w+)", shown, re.M)
        if not head:
            shown, _ = adlc("reviewer", "review", run, "--fixtures", str(ADLC_HOME / "fixtures"), "--code",
                            "--customer", customer, "--user", reviewer)
            head = re.search(r"^Review (\d+) of implementation attempt \d+: (\w+)", shown, re.M)
            db.event(dive, "review", "ai", shown[:20000], {})
        db.update(dive["id"], {"stage": "fix_review", "pending_action": None, "progress": None, "error": None,
                               "fix_attempt": attempt - 1,
                               "review_number": int(head.group(1)) if head else None,
                               "review_verdict": head.group(2).lower() if head else None})
        return
    ensure_persona(customer, WORKER_USER, "developer")
    out, took = adlc("developer", "implement", run, "--fixtures", str(ADLC_HOME / "fixtures"), "--customer", customer, "--user", WORKER_USER)
    out2, _ = adlc("developer", "complete", run, "--customer", customer, "--user", WORKER_USER)
    m = re.search(r"^Patch: (.+)$", out2, re.M)
    if not m or not Path(m.group(1).strip()).is_file():
        raise RuntimeError("the engine did not write a patch for the fix (did the agent change anything?)")
    db.event(dive, "build", "ai", (out + "\n\n" + out2)[:20000], {"seconds": round(took, 1), "attempt": attempt})
    db.update(dive["id"], {"progress": "Pushing the fix branch to the sandbox repo"})
    pushed = push_fix(dive, ticket, Path(m.group(1).strip()))
    files = pushed.pop("files", [])
    already = pushed.pop("already_there", [])
    if already:
        db.event(dive, "build", "system", "Already in the sandbox repo from an earlier attempt, so left as it is: "
                 + ", ".join(already), {"already_there": already})
    if files:
        db.event(dive, "pull_request", "system",
                 f"Fix pushed to {pushed['fix_branch']} ({pushed['fix_commit'][:10]}) on the sandbox repo: {pushed['fix_pr_url']}",
                 {**pushed, "files": files})
    drifted = drift_overlap(files, dive.get("drift_files") or [])
    if drifted:
        db.event(dive, "build", "system",
                 "This fix touches files where sandbox differs from production: " + ", ".join(drifted)
                 + ". Check them at the fix review: the sandbox version may not be what production runs.",
                 {"drift_overlap": drifted})
    db.update(dive["id"], {**pushed})
    # Check-only deploy before anyone reviews it: what Salesforce refuses goes straight back to the build.
    valid, report = validate_fix(db, {**dive, **pushed})
    if not valid and auto < VALIDATE_TRIES:
        why = ("The fix did not validate in the sandbox org (check-only deploy). Fix exactly these errors and "
               "keep everything else:\n" + report[:3000])
        db.event(dive, "build", "system", f"Sent back to the build automatically (try {auto + 1} of {VALIDATE_TRIES}): "
                 "the fix did not validate in Salesforce.", {"auto_send_back": True})
        adlc("reviewer", "review", run, "--fixtures", str(ADLC_HOME / "fixtures"), "--code", "--customer", customer,
             "--user", reviewer, check=False)  # the engine sends back only a reviewed attempt
        return build_step(db, {**dive, **pushed, "fix_attempt": attempt}, ticket, note=why, auto=auto + 1)
    db.update(dive["id"], {"progress": "Independent review: a separate agent reads the change"})
    out, took = adlc("reviewer", "review", run, "--fixtures", str(ADLC_HOME / "fixtures"), "--code", "--customer", customer, "--user", reviewer)
    head = re.search(r"^Review (\d+) of implementation attempt \d+: (\w+)", out, re.M)
    db.event(dive, "review", "ai", out[:20000], {"seconds": round(took, 1)})
    pr_comment({**dive, **pushed},
               f"### Fix attempt {attempt} · commit {pushed['fix_commit'][:10]}\n\n"
               f"**Components changed (deploy these from sandbox to production once released):**\n{deploy_list(files)}\n\n"
               + (f"**Sandbox differs from production in files this fix touches:** {', '.join(drifted)}\n\n" if drifted else "")
               + ("**Validated in the sandbox org (check-only deploy).**\n\n" if valid else
                  f"**Did NOT validate in the sandbox org (check-only deploy):**\n```\n{report[:4000]}\n```\n\n")
               + f"**Independent AI review (ADLC engine): {head.group(2) if head else 'see the ticket'}**\n\n"
               f"```\n{out[:20000]}\n```\n\n"
               "The reviewer decides in the Concierge cockpit (Fix review). Once approved, the fix is deployed "
               "to the sandbox org and merged after the developer confirms it there.")
    db.update(dive["id"], {"stage": "fix_review", "pending_action": None, "progress": None, "error": None,
                           "review_number": int(head.group(1)) if head else None,
                           "review_verdict": head.group(2).lower() if head else None,
                           "cost_usd": spent(run, customer_of(ticket.get("account")))})


def apply_fix_review(db: Db, dive: dict) -> None:
    """The reviewer approved the fix. A blocked engine review is overridden with their reason, then the
    fix is deployed to the sandbox org (a retry after a failed deploy goes straight to the deploy)."""
    p = dive.get("action_payload") or {}
    if (p.get("by") or "").lower() != (dive.get("architect_email") or "").lower():
        raise RuntimeError("the fix review was not decided by the reviewer")
    if dive.get("stage") == "sandbox_deploy":
        sandbox_deploy_step(db, dive, db.ticket(dive["ticket_id"]))
        return
    if dive.get("review_verdict") != "passed" and dive.get("review_number"):
        ensure_persona(customer_of(db.ticket(dive["ticket_id"]).get("account")), dive["architect_email"], "architect,qa")
        out, _ = adlc("reviewer", "override", dive["adlc_run_id"], "--review", str(dive["review_number"]),
                      "--rationale", p.get("note") or "Accepted by the reviewer",
                      "--customer", customer_of(db.ticket(dive["ticket_id"]).get("account")),
                      "--user", dive["architect_email"])
        db.event(dive, "gate", "system", f"Engine recorded the override: {out.splitlines()[0] if out else ''}",
                 {"engine": out[:2000]})
    sandbox_deploy_step(db, dive, db.ticket(dive["ticket_id"]))


SCENARIO = re.compile(r"^\s+\[[^\]]*\]\s+(S\d+) \(([^,]+), ([^)]+)\) (.*)$", re.M)
EVIDENCE = re.compile(r"^\s+\[(pass|FAILED|MISSING)\s*\] (\S+): (.*?)(?:  (\S.*))?$", re.M)


def test_plan_step(db: Db, dive: dict, ticket: dict) -> None:
    """The engine's tester designs the scenarios for the reviewed change; people run them."""
    customer, run, reviewer = customer_of(ticket.get("account")), dive["adlc_run_id"], dive["architect_email"]
    db.update(dive["id"], {"stage": "testing", "progress": "Test plan: the tester writes the scenarios"})
    ensure_persona(customer, reviewer, "qa")
    out, took = adlc("tester", "plan", run, "--fixtures", str(ADLC_HOME / "fixtures"), "--code", "--customer", customer, "--user", reviewer)
    plan = re.search(r"^Test plan (\d+):", out, re.M)
    scenarios = [{"id": m.group(1), "kind": m.group(2), "priority": m.group(3), "title": m.group(4).strip()}
                 for m in SCENARIO.finditer(out)]
    db.event(dive, "test_plan", "ai", out[:30000], {"seconds": round(took, 1), "scenarios": scenarios,
                                                     "plan": int(plan.group(1)) if plan else None})
    db.update(dive["id"], {"stage": "testing", "pending_action": None, "progress": None, "error": None,
                           "test_plan_number": int(plan.group(1)) if plan else None, "cost_usd": spent(run, customer_of(ticket.get("account")))})


def record_tests(db: Db, dive: dict, ticket: dict) -> None:
    """Record what the developer saw for each scenario, with its evidence. A failure sends the fix back
    to be built again; when every scenario passed or was waived, the AI checks the evidence."""
    p = dive.get("action_payload") or {}
    customer, run, plan = customer_of(ticket.get("account")), dive["adlc_run_id"], str(dive["test_plan_number"])
    who = (p.get("by") or "").lower()
    if testing_completed(db, dive):
        # A retry after a later part of this action failed: testing is already complete in the engine.
        after_testing(db, dive, ticket)
        return
    ensure_persona(customer, who, "qa")
    for r in p.get("results") or []:
        files = len(r.get("attachments") or [])
        note = (r.get("note") or "") + (f" [{files} evidence file(s) on the ticket]" if files else "")
        adlc("tester", "record", run, "--plan", plan, "--scenario", r["scenario"], "--result", r["result"],
             "--note", note.strip(), "--customer", customer, "--user", who)
    failed = [r for r in p.get("results") or [] if r["result"] == "fail"]
    if failed:
        why = "; ".join(f"{r['scenario']}: {r.get('note')}" for r in failed)
        adlc("tester", "rework", run, "--plan", plan, "--rationale", why, "--customer", customer,
             "--user", dive["architect_email"])
        db.update(dive["id"], {"evidence_gaps": None})
        build_step(db, dive, ticket, note=f"Tests failed: {why}", sent_back=True)
        return
    finish_testing(db, dive, ticket, who)


def latest_results(db: Db, dive: dict) -> tuple[str, list[dict], dict[str, dict]]:
    """The current test plan, its scenarios, and the latest result recorded for each."""
    evs = db.events(dive["id"])
    plan_ev = next((e for e in reversed(evs) if e["kind"] == "test_plan"), None) or {}
    scenarios = (plan_ev.get("data") or {}).get("scenarios") or []
    latest: dict[str, dict] = {}
    for e in evs:
        d = e.get("data") or {}
        if e["kind"] == "test_result" and d.get("results") and d.get("plan") == dive.get("test_plan_number"):
            for r in d["results"]:
                latest[r["scenario"]] = {**r, "by": e.get("actor")}
    return plan_ev.get("body_md") or "", scenarios, latest


def finish_testing(db: Db, dive: dict, ticket: dict, who: str, accepted: str | None = None) -> None:
    if testing_completed(db, dive):
        after_testing(db, dive, ticket)
        return
    """Testing completes when every scenario passed or was waived and the AI check of the evidence found
    no gap (or the reviewer accepted the gaps). Then the pull request is merged and the release prepared."""
    customer, run, plan = customer_of(ticket.get("account")), dive["adlc_run_id"], str(dive["test_plan_number"])
    plan_text, scenarios, latest = latest_results(db, dive)
    open_ = [s["id"] for s in scenarios if (latest.get(s["id"]) or {}).get("result") not in ("pass", "waived")]
    if open_:
        # not every scenario is recorded yet (or one is blocked): testing stays open
        db.update(dive["id"], {"pending_action": None, "progress": None, "error": None, "evidence_gaps": None})
        return
    if accepted is None:
        db.update(dive["id"], {"progress": "AI check: reading the test evidence against the plan and the ticket"})
        checks, took = evidence_check(db, dive, ticket, plan_text, scenarios, latest)
        gaps = [c for c in checks if c["verdict"] != "supported"]
        body = "\n".join(f"{c['scenario']}: {c['verdict']}. {c['reason']}" for c in checks)
        db.event(dive, "evidence_check", "ai", body[:20000], {"checks": checks, "gaps": len(gaps), "seconds": round(took, 1)})
        if gaps:
            db.update(dive["id"], {"pending_action": None, "progress": None, "error": None, "evidence_gaps": True})
            return
    out, _ = adlc("tester", "complete", run, "--fixtures", str(ADLC_HOME / "fixtures"), "--plan", plan, "--customer", customer, "--user", who or WORKER_USER,
                  check=False)
    done = bool(re.search(r"^Plan \d+ completed:", out, re.M))
    db.event(dive, "test_result", "system", out[:5000], {"plan": dive["test_plan_number"], "completed": done})
    if not done:
        db.update(dive["id"], {"pending_action": None, "progress": None, "error": None})
        return
    after_testing(db, dive, ticket)


def testing_completed(db: Db, dive: dict) -> bool:
    return any(e["kind"] == "test_result" and (e.get("data") or {}).get("completed")
               and (e.get("data") or {}).get("plan") == dive.get("test_plan_number") for e in db.events(dive["id"]))


def after_testing(db: Db, dive: dict, ticket: dict) -> None:
    """Testing is complete: merge the tested commit, then wait for the ready-for-production confirmation (support) or the release."""
    db.update(dive["id"], {"evidence_gaps": False})
    merge_fix(db, dive)
    if is_support(dive):
        # The engine approves a production release only with production evidence (a check-only
        # deploy, Apex tests, coverage). So the production check (validate with tests, drift) runs
        # first, its results go to the engine as that evidence, and the one decision left is the
        # deploy to production, which also records the engine's release approval.
        # Vivin, 23 Dec: no production step runs by itself. The ticket waits for a person to confirm the
        # fix is ready for production (name stamped, note on the ticket); the production check then runs
        # as part of the deploy that a person asks for (deploy_after_ready).
        db.update(dive["id"], {"stage": "prod_approval", "pending_action": None, "progress": None,
                               "error": None, "prod_validation_ok": None, "prod_validation_id": None})
        summary = ready_summary(db, dive)
        db.event(dive, "context", "system", "Tested in the sandbox and merged. Waiting for a person to confirm "
                 "the fix is ready for production. Nothing has been sent to production.\n\n" + summary["text"],
                 {"ready_summary": summary})
        return
    release_step(db, dive, ticket)


STEP_HINT = re.compile(r"\b(manual(ly)?|by hand|after (the )?deploy(ment)?|post[- ]deploy(ment)?|profiles?\b.*(access|read|edit)|"
                       r"(access|read|edit).*\bprofiles?)\b", re.I)


def ready_summary(db: Db, dive: dict) -> dict:
    """What the ready-for-production confirmation shows and what goes into the ticket's resolution: the
    components the fix deploys (and deletes), and the steps after the deploy that were agreed: from the
    design, and from what the reviewers wrote when they decided."""
    deploy, removed = [], []
    try:
        _, _, _, _, deploy, removed = sandbox_changes(dive)
    except Exception as e:
        log(f"{dive['id'][:8]}: components from the pull request event ({e})")
        ev = next((e for e in reversed(db.events(dive["id"])) if e["kind"] == "pull_request"), None)
        deploy = ((ev or {}).get("data") or {}).get("files") or []
    events = db.events(dive["id"])
    steps: list[str] = []
    design = next((e for e in reversed(events) if e["kind"] == "design"), None)
    for line in ((design or {}).get("body_md") or "").splitlines():
        t = line.strip(" -*#\t")
        if 15 < len(t) < 400 and STEP_HINT.search(t) and t not in steps:
            steps.append(t)
    for e in events:
        note = ((e.get("data") or {}).get("note") or "").strip()
        if e["kind"] == "gate" and e.get("actor_type") == "human" and note and STEP_HINT.search(note) and note not in steps:
            steps.append(note)
    comps = deploy_list(deploy)
    text = (f"Components to deploy to production:\n{comps}"
            + (f"\n\nDeleted by the fix (remove by hand in production): {', '.join(removed)}" if removed else "")
            + ("\n\nAfter the deploy:\n" + "\n".join(f"- {x}" for x in steps) if steps else ""))
    return {"files": deploy, "removed": removed, "components_md": comps, "steps": steps, "text": text}


EVIDENCE_MODEL = os.environ.get("EVIDENCE_MODEL", "claude-sonnet-5-6")
IMAGE_TYPES = {"image/png", "image/jpeg", "image/gif", "image/webp"}
TEXT_FILE = re.compile(r"\.(txt|csv|log|json|md|xml|html?)$", re.I)
MAX_IMAGES, MAX_IMAGE_BYTES, MAX_TEXT_CHARS = 12, 4_500_000, 8000
EVIDENCE_SYSTEM = (
    "You check a developer's test evidence for a Salesforce fix before it may go to production. For each "
    "scenario that is marked pass, decide from the evidence alone whether it shows the scenario's expected "
    "result was reached on the sandbox: supported (the note or files show the expected outcome), weak (some "
    "evidence, but it does not show the expected result, or shows a different record, step or outcome), or "
    "missing (no evidence that bears on the scenario). Do not assume anything the evidence does not show. "
    "Waived scenarios are not judged. Give a short, specific reason, saying what is missing. Answer with JSON "
    'only: {"scenarios": [{"scenario": "S1", "verdict": "supported|weak|missing", "reason": "..."}]}')


def anthropic_messages(system: str, content: list[dict], max_tokens: int = 4000) -> str:
    key = os.environ.get("ANTHROPIC_API_KEY") or ""
    if not key:
        raise RuntimeError("ANTHROPIC_API_KEY is not set on the worker")
    req = urllib.request.Request("https://api.anthropic.com/v1/messages", method="POST",
                                 data=json.dumps({"model": EVIDENCE_MODEL, "max_tokens": max_tokens, "system": system,
                                                  "messages": [{"role": "user", "content": content}]}).encode(),
                                 headers={"x-api-key": key, "anthropic-version": "2023-06-01",
                                          "content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            out = json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"model call failed ({e.code}): {e.read().decode(errors='replace')[:300]}")
    return "".join(b.get("text", "") for b in out.get("content") or [] if b.get("type") == "text")


def evidence_check(db: Db, dive: dict, ticket: dict, plan_text: str, scenarios: list[dict],
                   latest: dict[str, dict]) -> tuple[list[dict], float]:
    """The AI reads each passed scenario's note and files (screenshots as images, small text files as
    text) against the test plan and the ticket. Nothing else is sent: no other file, no org access."""
    started = time.monotonic()
    content: list[dict] = [{"type": "text", "text":
        f"Ticket #{ticket.get('ticket_number')}: {ticket.get('subject') or ''}\n\n{(ticket.get('description') or '')[:4000]}"
        f"\n\nTest plan:\n{plan_text[:15000]}"}]
    images = 0
    judged = []
    for sc in scenarios:
        r = latest[sc["id"]]
        if r["result"] == "waived":
            content.append({"type": "text", "text": f"\nScenario {sc['id']} ({sc['title']}): waived ({r.get('note') or ''}). Not judged."})
            continue
        judged.append(sc["id"])
        content.append({"type": "text", "text": f"\nScenario {sc['id']} ({sc['title']}): marked pass by {r.get('by') or 'the developer'}."
                                                f"\nDeveloper's note: {r.get('note') or '(none)'}"})
        for att in r.get("attachments") or []:
            row = db.attachment_row(att, ticket["id"])
            if not row:
                continue
            ctype, name, size = (row.get("content_type") or "").lower(), row["file_name"], row.get("size_bytes") or 0
            if ctype in IMAGE_TYPES and size <= MAX_IMAGE_BYTES and images < MAX_IMAGES:
                _, data = db.attachment(att)
                content.append({"type": "text", "text": f"Screenshot for {sc['id']}: {name}"})
                content.append({"type": "image", "source": {"type": "base64", "media_type": ctype,
                                                             "data": base64.b64encode(data).decode()}})
                images += 1
            elif TEXT_FILE.search(name) and size <= 2_000_000:
                _, data = db.attachment(att)
                content.append({"type": "text", "text": f"File for {sc['id']}: {name}\n{data.decode(errors='replace')[:MAX_TEXT_CHARS]}"})
            else:
                content.append({"type": "text", "text": f"File for {sc['id']}: {name} ({ctype or 'unknown type'}), not read."})
    if not judged:
        return [], time.monotonic() - started
    text = anthropic_messages(EVIDENCE_SYSTEM, content)
    m = re.search(r"\{.*\}", text, re.S)
    try:
        rows = json.loads(m.group(0))["scenarios"] if m else []
    except (ValueError, KeyError, TypeError):
        rows = []
    by_id = {str(r.get("scenario")): r for r in rows if isinstance(r, dict)}
    checks = []
    for sid in judged:
        r = by_id.get(sid) or {}
        verdict = r.get("verdict") if r.get("verdict") in ("supported", "weak", "missing") else "weak"
        checks.append({"scenario": sid, "verdict": verdict,
                       "reason": str(r.get("reason") or "The AI check gave no answer for this scenario.")[:600]})
    return checks, time.monotonic() - started


def ensure_environment(app: str) -> None:
    """The production environment a support ticket's release goes to (a reference only: the
    platform deploys nothing)."""
    config = ADLC_HOME / "adlc.toml"
    text = config.read_text()
    start = text.find(f'id = "{app}"')
    if start < 0:
        raise RuntimeError(f"application {app} is not registered")
    nxt = text.find("[[application]]", start)
    block = text[start: nxt if nxt >= 0 else len(text)]
    if "[[application.environments]]" in block:
        return
    anchor = text.find('area_path = "Concierge"\n', start)
    if anchor < 0 or (nxt >= 0 and anchor > nxt):
        raise RuntimeError(f"cannot find where to add the environment to {app}")
    at = anchor + len('area_path = "Concierge"\n')
    config.write_text(text[:at] + '\n[[application.environments]]\nname = "production"\nkind = "production"\n' + text[at:])


def release_step(db: Db, dive: dict, ticket: dict, stage: str = "release_review", previous: str | None = None) -> None:
    """The engine's release package for production: components, evidence, risks, recovery."""
    customer, run = customer_of(ticket.get("account")), dive["adlc_run_id"]
    db.update(dive["id"], {"stage": stage, "progress": "Release package for production"})
    ensure_environment(app_id(dive))
    ensure_persona(customer, dive["architect_email"], "release_manager")
    prev_sha = previous or dive.get("prod_commit") or ""
    prev = ["--previous-revision", prev_sha] if re.fullmatch(r"[0-9a-f]{40}", prev_sha) else []
    out, _ = adlc("release", "prepare", run, "--fixtures", str(ADLC_HOME / "fixtures"), "--environment", "production", *prev, "--customer", customer,
                  "--user", dive["architect_email"])
    digest = re.search(r"^Digest:\s+(\S+)", out, re.M)
    ask = re.search(r"--package-digest (\S+) --expected-version (\d+)(?: --request (\S+))?(?: --evidence (\S+))?", out)
    evidence = [{"id": m.group(2), "title": m.group(3), "status": m.group(1).lower(), "reference": m.group(4)}
                for m in EVIDENCE.finditer(out)]
    blocked = "BLOCKED" in out or ask is None
    if digest and digest.group(1) != dive.get("release_digest"):
        pr_comment(dive, f"### Release package for production ({digest.group(1)[:19]})\n\n"
                         "What to deploy from sandbox to production, the evidence it needs, risks and recovery, "
                         "as the ADLC engine prepared it. The reviewer approves it in the Concierge cockpit.\n\n"
                         f"```\n{out[:30000]}\n```")
    db.event(dive, "release", "ai", out[:30000], {
        "evidence": evidence, "blocked": blocked,
        "approve": {"digest": ask.group(1), "version": ask.group(2), "request": ask.group(3),
                    "evidence": ask.group(4)} if ask else None})
    db.update(dive["id"], {"stage": stage, "pending_action": None, "progress": None, "error": None,
                           "release_digest": digest.group(1) if digest else None, "release_blocked": blocked})


def record_evidence(db: Db, dive: dict, ticket: dict) -> None:
    p = dive.get("action_payload") or {}
    customer, run = customer_of(ticket.get("account")), dive["adlc_run_id"]
    who = (p.get("by") or "").lower()
    ensure_persona(customer, who, "release_manager")
    for e in p.get("items") or []:
        adlc("release", "evidence", run, "--environment", "production", "--requirement", e["requirement"],
             "--result", e["result"], "--reference", e["reference"], "--detail", e.get("detail") or "",
             "--customer", customer, "--user", who)
    release_step(db, dive, ticket)


def apply_release(db: Db, dive: dict, ticket: dict) -> None:
    p = dive.get("action_payload") or {}
    if (p.get("by") or "").lower() != (dive.get("architect_email") or "").lower():
        raise RuntimeError("the release was not decided by the reviewer")
    ev = next((e for e in reversed(db.events(dive["id"])) if e["kind"] == "release" and (e.get("data") or {}).get("approve")), None)
    a = (ev or {}).get("data", {}).get("approve") if ev else None
    if not a:
        raise RuntimeError("no release package is waiting for approval")
    flags = (["--request", a["request"]] if a.get("request") else []) + (["--evidence", a["evidence"]] if a.get("evidence") else [])
    out, _ = adlc("release", "approve", dive["adlc_run_id"], "--fixtures", str(ADLC_HOME / "fixtures"), "--package-digest", a["digest"],
                  "--expected-version", a["version"], *flags, "--rationale", p.get("note") or "Approved in the cockpit",
                  "--customer", customer_of(ticket.get("account")), "--user", dive["architect_email"])
    db.event(dive, "gate", "system", f"Engine recorded: {out.splitlines()[0] if out else ''}", {"engine": out[:2000]})
    prod_check_step(db, dive, ticket)


def summary(db: Db, dive: dict, design: str) -> str:
    """What the ticket shows: the code used, the verdict, the components and the fix."""
    evs = db.events(dive["id"])
    pick = lambda kind: next((e["body_md"] for e in reversed(evs) if e["kind"] == kind), "") or ""
    impact, inv = pick("impact"), pick("investigation")
    deps = re.search(r"Directly affected:\n(.*?)\n\n", impact, re.S)
    verdict = re.search(r"^Verdict: (.*)$", inv, re.M)
    sec = lambda t: (re.search(rf"^## {t}\n(.*?)(?=^## |\Z)", design, re.S | re.M) or [None, ""])[1].strip()
    comps = "\n".join(re.sub(r" \[.*$", "", l) for l in (deps.group(1).splitlines() if deps else []))
    return (f"**Code:** {dive.get('code_summary') or ''}\n\n**Readiness:** {dive.get('readiness_verdict') or ''}\n\n"
            f"### Components affected\n{comps}\n\n### What the code shows\n"
            f"{verdict.group(1) if verdict else ''}\n\n### Fix\n{sec('Summary')}\n\n{sec('Changes')}\n\n"
            f"### Risks\n{sec('Risks')}\n\n### Open questions\n{sec('Open questions')}\n")


def handle(db: Db, dive: dict) -> None:
    try:
        dispatch(db, dive)
    except RuntimeError as e:
        # The engine's change guard, at any step: the ticket differs from what the AI accepted at
        # readiness (an edit of the ticket). Nobody signs requirements on a support ticket, so a fresh
        # engine run on the ticket as it is now replaces it, once; the reviewer then sees the new analysis.
        if not is_support(dive) or "requirements changed" not in str(e):
            raise
        if dive.get("fix_branch"):
            raise RuntimeError("The ticket was edited after the fix was built, so the engine will not go on with "
                               "it. Undo the edit (or put it in an internal note instead) and Retry.") from e
        ticket = db.ticket(dive["ticket_id"])
        db.event(dive, "readiness", "system", "The ticket changed since the AI accepted it: starting a fresh "
                 "analysis run on the ticket as it is now.", {"fresh_run": True})
        db.update(dive["id"], {"stage": "readiness", "progress": "Fresh analysis of the changed ticket"})
        readiness_step(db, dive, ticket, None, fresh=True)


def dispatch(db: Db, dive: dict) -> None:
    action = dive["pending_action"]
    ticket = db.ticket(dive["ticket_id"])
    note = (dive.get("action_payload") or {}).get("text")
    log(f"{dive['id'][:8]} #{ticket['ticket_number']}: {action}")
    if action != "start" and dive.get("adlc_run_id"):
        # Owners can be changed on the ticket at any time: the engine must know the current ones
        # before they act, or it refuses their decision.
        customer = customer_of(ticket.get("account"))
        for who, personas in ((dive.get("ba_email"), "ba"), (dive.get("architect_email"), "architect,qa")):
            if who:
                ensure_persona(customer, who, personas)
    if action == "start":
        db.update(dive["id"], {"stage": "code_check", "progress": "Fetching and comparing the code"})
        customer = customer_of(ticket.get("account"))
        acc = db.account(ticket.get("account") or "") if ticket.get("account") else None
        consent = ({"by": acc["dd_consent_by"], "on": str(acc["dd_consent_on"])[:10], "ref": acc.get("dd_consent_ref")}
                   if acc and acc.get("dd_consent_by") and acc.get("dd_consent_on") else None)
        if consent is None and not is_demo(customer):
            if not is_support(dive):
                raise RuntimeError("The client's written consent to send its code to the model provider is not "
                                   "recorded for this account. Record it on the account page (the date and the "
                                   "agreement's reference), then retry.")
            # A managed-services support ticket: the code is sent under the managed-services
            # agreement, recorded as such under the reviewer who started the deep dive. Never as
            # a written consent nobody entered.
            consent = {"by": dive.get("architect_email") or WORKER_USER,
                       "on": time.strftime("%Y-%m-%d", time.gmtime()),
                       "ref": "Managed-services agreement (no separate consent recorded)",
                       "basis": "managed_services_agreement"}
        workspace = code_check(db, dive)
        ensure_application(app_id(dive), customer, workspace, consent, support=is_support(dive))
        # No word search index: the engine keeps a client's code text only in a hosted, encrypted
        # store, and an incident is judged as written. Impact and the investigation read the code
        # from its commit.
        db.update(dive["id"], {"stage": "readiness", "progress": "Readiness: the model reads the incident"})
        readiness_step(db, dive, ticket, None)
    elif action == "rerun_readiness":
        db.update(dive["id"], {"stage": "readiness", "progress": "Readiness again, with the new context"})
        readiness_step(db, dive, ticket, dive["adlc_run_id"], f"Context added: {note}")
    elif action == "apply_ba":
        approved = apply_gate(db, dive, "ba")
        if approved and is_support(dive):
            analyse_step(db, dive, ticket)  # a support ticket has no scope step
        else:
            db.update(dive["id"], {"stage": "scope" if approved else "rejected", "pending_action": None,
                                   "progress": None, "error": None})
    elif action == "answer_info":
        contexts = [e for e in db.events(dive["id"]) if e["kind"] == "context" and e.get("role") in ("ba", "architect")]
        write_story(dive, ticket, contexts, db.notes(ticket["id"]), db=db)
        # The impact is done (the engine has moved on to design): the investigation reads the
        # code again with the reviewer's answer in the ticket.
        investigate_step(db, dive, ticket)
    elif action == "skip_info":
        design_step(db, dive, ticket)
    elif action == "analyse":
        analyse_step(db, dive, ticket)
    elif action == "rerun_design" and dive.get("imported_analysis_id"):
        # The design shown came from a saved analysis; the engine has no design gate to reject.
        # Run the normal analysis from the scope, with the architect's context in the incident.
        contexts = [e for e in db.events(dive["id"]) if e["kind"] == "context" and e.get("role") in ("ba", "architect")]
        write_story(dive, ticket, contexts, db.notes(ticket["id"]), db=db)
        analyse_step(db, dive, ticket)
    elif action == "rerun_design":
        design_step(db, dive, ticket, f"Context added: {note}")
    elif action == "apply_architect":
        approved = apply_gate(db, dive, "architect")
        if approved and is_support(dive):
            build_step(db, dive, ticket)
        else:
            db.update(dive["id"], {"stage": "developer" if approved else "rejected", "pending_action": None,
                                   "progress": None, "error": None})
    elif action == "build_fix":
        p = dive.get("action_payload") or {}
        build_step(db, dive, ticket, note=None if p.get("realigned") else p.get("note"),
                   realigned=bool(p.get("realigned")))
    elif action == "apply_fix_review":
        apply_fix_review(db, dive)
    elif action == "record_tests":
        record_tests(db, dive, ticket)
    elif action == "accept_evidence":
        p = dive.get("action_payload") or {}
        if (p.get("by") or "").lower() != (dive.get("architect_email") or "").lower():
            raise RuntimeError("the evidence gaps were not accepted by the reviewer")
        finish_testing(db, dive, ticket, (p.get("by") or "").lower(), accepted=p.get("note") or "accepted")
    elif action == "record_evidence":
        record_evidence(db, dive, ticket)
    elif action == "apply_release":
        apply_release(db, dive, ticket)
    elif action == "recheck_prod":
        prod_check_step(db, dive, ticket)
    elif action == "deploy_prod":
        if (dive.get("action_payload") or {}).get("after_ready") and not dive.get("prod_validation_id"):
            deploy_after_ready(db, dive, ticket)
        else:
            prod_deploy_step(db, dive, ticket)
    elif action == "rollback_prod":
        prod_rollback_step(db, dive, ticket)
    else:
        raise RuntimeError(f"unknown action {action}")


def recover_interrupted(db: Db) -> None:
    """At start-up: a step this worker had taken but never finished was cut off by a restart (a redeploy,
    an env change). Report it on the ticket with Retry, instead of leaving it looking busy for 20 minutes
    or, after a crash, stuck with nothing to press. Assumes one worker instance."""
    rows = db._call("GET", "/rest/v1/ticket_code_dives?select=*&source=eq.code&claimed_at=not.is.null"
                    "&or=(pending_action.not.is.null,stage.eq.analysis)") or []
    for dive in rows:
        # A step can be cut off after it already cleared its action (the analysis that follows the AI's
        # acceptance on a support ticket, before this fix): it is retried as the analysis.
        action = dive.get("pending_action") or "analyse"
        text = (f"The worker restarted while this step was running ({dive.get('progress') or action}), "
                "so it did not finish. Press Retry to run it again.")
        db.event(dive, "error", "system", text, {"action": action, "payload": dive.get("action_payload")})
        db.update(dive["id"], {"pending_action": None, "progress": None, "claimed_at": None, "error": text})
        db.notify(dive["id"])
        log(f"recovered interrupted step on {dive['id']}: {action}")


def main() -> None:
    db = Db()
    ensure_engine_home()
    log("ADLC deep dive worker ready")
    try:
        recover_interrupted(db)
    except Exception as e:
        log(f"recovering interrupted steps failed: {e}")
    try:
        drift_sync.recover(sys.modules[__name__], db)
    except Exception as e:
        log(f"recovering drift jobs failed: {e}")
    try:
        backfill_reports(db)
    except Exception as e:
        log(f"readiness report backfill failed: {e}")
    try:  # catch up: anyone a deep dive is waiting for, who has not had an email yet
        for row in db.waiting():
            db.notify(row["id"])
    except Exception as e:
        log(f"catch-up notifications failed: {e}")
    next_org = 0.0
    while True:
        if time.monotonic() >= next_org:
            next_org = time.monotonic() + 60
            try:
                for row in db.waiting_org():
                    db.notify(row["id"])
            except Exception as e:
                log(f"org deep dive notifications failed: {e}")
        dive = None
        try:
            dive = db.claim()
            if dive is None:
                try:  # nothing waits on a ticket: the next drift comparison or sync
                    if drift_sync.next_job(sys.modules[__name__], db):
                        continue
                except Exception as e:
                    log(f"drift job failed: {e}")
                time.sleep(POLL)
                continue
            handle(db, dive)
            db.update(dive["id"], {"claimed_at": None})  # free for the next person's action
            db.notify(dive["id"])
        except Exception as e:  # report on the ticket, never fail silently
            log(f"error: {e}\n{traceback.format_exc()}")
            if dive is not None:
                try:
                    db.update(dive["id"], {"pending_action": None, "progress": None, "claimed_at": None,
                                           "error": str(e)[:2000]})
                    db.event(dive, "error", "system", str(e)[:4000],
                             {"action": dive.get("pending_action"), "payload": dive.get("action_payload")})
                    db.notify(dive["id"])
                except Exception:
                    log("could not record the error on the ticket")
            time.sleep(POLL)


if __name__ == "__main__":
    main()
