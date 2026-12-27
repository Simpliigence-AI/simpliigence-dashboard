"""python3 -m unittest test_drift  (from this folder; local git repos stand in for GitHub)"""
import subprocess
import tempfile
import types
import unittest
from pathlib import Path

import drift
import worker

SRC = "force-app/main/default/"
FIELD = '<?xml version="1.0"?>\n<CustomField xmlns="http://soap.sforce.com/2006/04/metadata"><fullName>A__c</fullName>%s</CustomField>\n'
FLOW = '<?xml version="1.0"?>\n<Flow xmlns="http://soap.sforce.com/2006/04/metadata"><status>%s</status></Flow>\n'


def label(name, value):
    return f"    <labels>\n        <fullName>{name}</fullName>\n        <value>{value}</value>\n    </labels>\n"


def labels(*blocks):
    return drift.EMPTY_LABELS.replace("</CustomLabels>", "".join(blocks) + "</CustomLabels>")


PROD = {
    "classes/Mail.cls": "class Mail {\n  void send() { go(); }\n  void other() {}\n}\n", "classes/Mail.cls-meta.xml": "<ApexClass/>",
    "classes/Same.cls": "class Same {}", "lwc/card/card.js": "export default 1;\n", "lwc/card/card.html": "<template></template>",
    drift.LABELS: labels(label("One", "prod"), label("Two", "same"), label("New", "n")),
    "objects/X/fields/A__c.field-meta.xml": FIELD % "", "flows/F.flow-meta.xml": FLOW % "Active",
}
SAND = {
    "classes/Mail.cls": "class Mail {\n  /* void send() { go(); } */\n  void other() {}\n}\n", "classes/Mail.cls-meta.xml": "<ApexClass/>",
    "classes/Same.cls": "class Same {}", "classes/Wip.cls": "class Wip {}", "lwc/card/card.js": "export default 2;\n",
    "lwc/card/card.html": "<template></template>", "lwc/card/old.js": "// gone",
    drift.LABELS: labels(label("One", "sand"), label("Two", "same")),
    "objects/X/fields/A__c.field-meta.xml": FIELD % "<trackTrending>false</trackTrending>", "flows/F.flow-meta.xml": FLOW % "Draft",
}


def sh(cwd, *args):
    return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=cwd, check=True,
                          capture_output=True, text=True).stdout.strip()


def make_repo(root, files):
    root.mkdir()
    for path, text in {"sfdx-project.json": "{}", **{SRC + k: v for k, v in files.items()}}.items():
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text(text)
    sh(root, "init", "-q", "-b", "main")
    sh(root, "config", "receive.denyCurrentBranch", "ignore")
    sh(root, "config", "uploadpack.allowAnySHA1InWant", "true")
    sh(root, "add", "-A")
    sh(root, "commit", "-q", "-m", "backup")


class FakeDb:
    def __init__(self, scan, items):
        self.scan, self.items, self.syncs, self.new_scans = scan, items, {}, []

    def _call(self, method, path, body=None, headers=None, raw=False):
        if method == "PATCH" and "drift_syncs" in path:
            self.syncs[path.split("eq.")[1]].update(body)
        elif method == "POST" and "drift_scans" in path:
            self.new_scans.append(body)
        elif "drift_scans" in path:
            return [self.scan]
        elif "drift_syncs" in path:
            return [self.syncs[path.split("eq.")[1]]]
        elif "drift_items" in path:
            return [{"key": i["key"], "hash": i["hash"]} for i in self.items]


class Compare(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.base = Path(self.dir.name)
        make_repo(self.base / "p", PROD)
        make_repo(self.base / "s", SAND)
        self.items = {i["key"]: i for i in drift.compare(self.base / "p", self.base / "s")}

    def tearDown(self):
        self.dir.cleanup()

    def test_components(self):
        self.assertEqual(set(self.items), {"classes/Mail.cls", "classes/Wip.cls", "lwc/card", "labels/One", "labels/New",
                                           "objects/X/fields/A__c.field", "flows/F.flow"})
        self.assertTrue(all(i["comment"] for i in self.items.values()))

    def test_comments(self):
        self.assertIn("commented out in the sandbox", self.items["classes/Mail.cls"]["comment"])
        self.assertEqual(self.items["flows/F.flow"]["comment"], "Status is Active in production, Draft in the sandbox.")

    def test_what_can_be_picked(self):
        self.assertFalse(self.items["classes/Wip.cls"]["selectable"])
        self.assertTrue(self.items["objects/X/fields/A__c.field"]["no_effect"])
        self.assertFalse(self.items["objects/X/fields/A__c.field"]["selectable"])
        self.assertTrue(self.items["labels/New"]["selectable"])

    def test_quotes_are_not_comments(self):
        self.assertIn("https://a.b", drift.without_comments("x = 'https://a.b'; // note"))


class Sync(Compare):
    def setUp(self):
        super().setUp()
        self.calls, self.fail, self.changed = [], None, []
        self.scan = {"id": "scan", "account_key": "a", "account_name": "A", "prod_repo_url": "https://github.com/o/p",
                     "sandbox_repo_url": "https://github.com/o/s", "prod_repo_branch": None, "sandbox_repo_branch": None,
                     "prod_commit": "a" * 40}
        self.db = FakeDb(self.scan, list(self.items.values()))
        w = types.SimpleNamespace(**{k: getattr(worker, k) for k in ("git", "sfdx_root", "github_repo", "log")})
        w.CODE_DIR = self.base / "code"
        w.CODE_DIR.mkdir()
        w.push_token = lambda: "tok"
        w.ensure_repo_files = lambda *a, **k: None
        w.fetch_repo = lambda url, branch, into, kind: (sh(self.base, "clone", "-q", "--depth", "1", f"file://{self.base / url[-1]}", str(into)), into)[1]
        w.github = self.github
        w.github_graphql = lambda *a: None
        w.run_action = lambda *a: ({"html_url": "read"}, [f"drift {c}" for c in self.changed] + ["read done"], True)
        w.run_sandbox_workflow = self.deploy
        self.w, run = w, subprocess.run
        here = f"file://{self.base / 's'}"

        def local(cmd, **k):  # the token URL of the sandbox repo is the local one here
            return run([here if str(c).startswith("https://x-access-token") else c for c in cmd], **k)
        drift.subprocess = types.SimpleNamespace(run=local)

    def tearDown(self):
        drift.subprocess = subprocess
        super().tearDown()

    def github(self, method, path, body=None):
        self.calls.append((method, path, body))
        if method == "POST":
            self.head = body["head"]
            return {"number": 7, "html_url": "pr"}
        if method == "PUT":  # the merge
            sh(self.base / "s", "update-ref", "refs/heads/main", sh(self.base / "s", "rev-parse", self.head))
        return {"title": "t", "draft": True, "node_id": "n"}

    def deploy(self, sdb, job, owner, repo, base, commit, paths, check_only):
        self.calls.append(("CHECK" if check_only else "DEPLOY", repo, paths))
        return {"html_url": "run"}, "refused" if self.fail else "ok", not (self.fail == ("check" if check_only else "deploy"))

    def sync(self, sid, keys, undo=None):
        job = {"id": sid, "scan_id": "scan", "keys": keys, "undo_of": undo, "requested_by": "me@x.com", "status": "running"}
        self.db.syncs[sid] = job
        drift.run_sync(self.w, self.db, dict(job))
        return self.db.syncs[sid]

    def at_main(self, path):
        return sh(self.base / "s", "show", f"main:{SRC}{path}")

    def test_sync_then_undo(self):
        out = self.sync("sync0001", ["classes/Mail.cls", "labels/New", "lwc/card"])
        self.assertEqual(out["status"], "done", out)
        self.assertEqual(self.at_main("classes/Mail.cls"), PROD["classes/Mail.cls"].strip())
        text = self.at_main(drift.LABELS)
        self.assertIn("New", text)
        self.assertIn("sand", text)  # label One was not picked
        self.assertNotIn("old.js", sh(self.base / "s", "ls-tree", "-r", "--name-only", "main"))
        self.assertEqual([c[0] for c in self.calls if c[0] in ("CHECK", "DEPLOY")], ["CHECK", "DEPLOY"])
        self.assertEqual(next(c[2] for c in self.calls if c[0] == "DEPLOY"),
                         [SRC + "classes/Mail.cls", SRC + drift.LABELS, SRC + "lwc/card"])
        self.assertTrue(all("/o/s/" in c[1] for c in self.calls if c[0] in ("POST", "PUT", "PATCH")))
        back = self.sync("undo0001", ["classes/Mail.cls", "labels/New", "lwc/card"], undo="sync0001")
        self.assertEqual((back["status"], back["not_undone"]), ("done", ["labels/New"]))
        self.assertEqual(self.at_main("classes/Mail.cls"), SAND["classes/Mail.cls"].strip())
        self.assertIn("old.js", sh(self.base / "s", "ls-tree", "-r", "--name-only", "main"))

    def stopped(self, keys, words):
        before = sh(self.base / "s", "rev-parse", "main")
        with self.assertRaises(drift.Stopped) as e:
            self.sync("sync0002", keys)
        self.assertIn(words, str(e.exception))
        self.assertNotIn("DEPLOY", [c[0] for c in self.calls])
        self.assertEqual(sh(self.base / "s", "rev-parse", "main"), before)

    def test_refused_by_salesforce(self):
        self.fail = "check"
        self.stopped(["classes/Mail.cls"], "refused")
        self.assertIn(("PATCH", "/repos/o/s/pulls/7", {"state": "closed"}), self.calls)

    def test_changed_in_the_org(self):
        self.changed = [SRC + "classes/Mail.cls", ".sf/config.json"]
        self.stopped(["classes/Mail.cls"], "Someone changed these")

    def test_change_elsewhere_does_not_stop(self):
        self.changed = [SRC + "classes/Same.cls"]
        self.assertEqual(self.sync("sync0003", ["classes/Mail.cls"])["status"], "done")

    def test_list_out_of_date(self):
        (self.base / "p" / SRC / "classes/Mail.cls").write_text("class Mail {}")
        sh(self.base / "p", "commit", "-q", "-am", "newer")
        self.stopped(["classes/Mail.cls"], "changed in the repos")

    def test_undo_keeps_newer_work(self):
        self.sync("sync0004", ["classes/Mail.cls"])
        sh(self.base / "s", "reset", "-q", "--hard", "main")
        (self.base / "s" / SRC / "classes/Mail.cls").write_text("class Mail { int newer; }")
        sh(self.base / "s", "commit", "-q", "-am", "ticket work")
        with self.assertRaises(drift.Stopped) as e:
            self.sync("undo0004", ["classes/Mail.cls"], undo="sync0004")
        self.assertIn("lose that work", str(e.exception))


if __name__ == "__main__":
    unittest.main()
