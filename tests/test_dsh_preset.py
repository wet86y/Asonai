from __future__ import annotations

import unittest
from pathlib import Path
import shutil
import tempfile

import yaml


class DshPresetTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(__file__).resolve().parents[1]
        self.preset_dir = self.root / "integrations/dsh/asonai/preset/shadow-agent"

    def test_preset_disables_bash_and_keeps_other_default_tools_and_subagents(self) -> None:
        class Loader(yaml.SafeLoader):
            pass

        Loader.add_constructor("tag:yaml.org,2002:js", lambda loader, node: loader.construct_scalar(node))
        rows = yaml.load(
            (self.preset_dir / "agent.cordis.yml").read_text(encoding="utf-8"),
            Loader=Loader,
        )
        by_id = {row["id"]: row for row in rows}
        self.assertTrue(by_id["persona"]["config"]["complete"])
        self.assertIn("普通 assistant（助手）正文只在 DSH UI（后台界面）中显示", by_id["persona"]["config"]["prefix"])
        self.assertIs(by_id["tool-bash"]["disabled"], True)
        self.assertEqual(by_id["tool-pwsh"]["disabled"], "process.platform !== 'win32'")
        for required in (
            "tool-bash", "tool-pwsh", "tool-fs", "tool-fs-search", "tool-jobs",
            "tool-skill", "voice-checklist-policy", "compaction", "tool-web", "tool-ask-user",
        ):
            self.assertIn(required, by_id)
        self.assertNotIn("tool-goal", by_id)
        self.assertNotIn("tool-todo", by_id, "项目状态工具独占语音预设，不挂载原生待办插件")
        delegated = by_id["delegation"]["config"]
        delegated_ids = {row["id"] for row in delegated}
        self.assertIn("tool-subagent", delegated_ids)
        self.assertIn("tool-subagent-control", delegated_ids)
        for retired in ("workflow-ptc", "tool-workflow", "tool-ralph"):
            self.assertNotIn(retired, delegated_ids)
        self.assertNotIn("workflowEngine", by_id["delegation"].get("isolate", {}))
        self.assertNotIn("workflow-worker-thread", delegated_ids)
        self.assertNotIn("restrict", (self.preset_dir / "agent.cordis.yml").read_text(encoding="utf-8").lower())

    def test_root_progress_is_bound_to_existing_receipts(self) -> None:
        plugin = self.root / "integrations/dsh/asonai/src"
        instructions = (plugin / "shared/checklist-policy.ts").read_text(encoding="utf-8")
        self.assertIn("+ taskStatusGuidance", (plugin / "bridge/checklists.ts").read_text(encoding="utf-8"))
        self.assertIn("同批发起的操作标为进行中，不计入已完成数量", instructions)
        self.assertIn("等回执后再调用，禁止猜测", instructions)
        self.assertIn('只提交 {"unchanged":true}（无新进展）', instructions)

    def test_bridge_bundle_and_managed_prompt_rules_exist(self) -> None:
        import json
        bundle = self.root / "integrations/dsh/asonai"
        manifest = json.loads((bundle / "package.json").read_text(encoding="utf-8"))
        declaration = json.loads((bundle / "components.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["name"], "@asonai/dsh-plugin")
        self.assertEqual(manifest["exports"]["."], "./lib/bridge/plugin.js")
        self.assertEqual(manifest["exports"]["./wake-tasks"], "./lib/wake-tasks/plugin.js")
        self.assertEqual(manifest["dsh"]["client"]["platform"], "web")
        self.assertEqual({component["id"] for component in declaration["components"]},
                         {"bridge", "wake-tasks", "client", "preset", "shared", "device-control", "presearch", "context-reuse", "subagents", "hybrid"})
        self.assertEqual(manifest["exports"]["./subagents"], "./lib/subagents/upstream/index.js")
        rules = (self.root / "config/dsh/shadow-agent.rules.md").read_text(encoding="utf-8")
        self.assertIn("子代理", rules)
        self.assertIn("publish_voice_information（语音投递）", rules)
        self.assertIn("选择用户提醒或模型引导", rules)

    def test_built_desktop_profile_contains_the_packaged_native_helper(self) -> None:
        import json
        from asonai.dsh.profile import build_profile

        bundle = self.root / "integrations/dsh/asonai"
        manifest = json.loads((bundle / "package.json").read_text(encoding="utf-8"))
        self.assertNotIn("native/win32/device-helper.ps1", manifest["files"])
        self.assertFalse((bundle / "native/win32/device-helper.ps1").exists())

        with tempfile.TemporaryDirectory(prefix="dsh-profile-helper-") as temporary:
            root = Path(temporary)
            program = root / "program"
            source_bundle = root / "bundles/asonai"
            destination = program / "config/dsh/profile"
            source_bundle.mkdir(parents=True)
            (program / "config/dsh").mkdir(parents=True)
            shutil.copy2(bundle / "package.json", source_bundle / "package.json")
            shutil.copy2(
                self.root / "config/dsh/web-profile.patch.yml",
                program / "config/dsh/web-profile.patch.yml",
            )

            build_profile(program, root / "bundles", destination)

            installed_helper = destination / "bundles/asonai/native/win32/device-helper.ps1"
            self.assertFalse(installed_helper.exists())

    def test_retired_desktop_script_is_removed_or_preserved_without_execution(self) -> None:
        import hashlib
        import json
        from asonai.dsh.profile import retire_desktop_script
        with tempfile.TemporaryDirectory(prefix="retired-desktop-") as temporary:
            root=Path(temporary)
            legacy=root/"bundles/asonai/native/win32/device-helper.ps1"
            legacy.parent.mkdir(parents=True)
            known=b"managed previous desktop helper\n"
            lock=root/"retirement.json"
            lock.write_text(json.dumps({"path":legacy.relative_to(root).as_posix(),"sha256":hashlib.sha256(known).hexdigest()}),encoding="utf-8")
            legacy.write_bytes(known.replace(b"\n",b"\r\n"))
            untouched=legacy.parent/"settings.json";untouched.write_bytes(b"user preferences")
            retire_desktop_script(root,lock)
            self.assertFalse(legacy.exists())
            legacy.write_bytes(b"modified local content")
            retire_desktop_script(root,lock)
            self.assertFalse(legacy.exists())
            self.assertEqual(legacy.with_suffix(".ps1.retired").read_bytes(),b"modified local content")
            self.assertEqual(untouched.read_bytes(),b"user preferences")

    def test_web_patch_selects_shadow_and_disables_session_upload(self) -> None:
        patch = yaml.safe_load((self.root / "config" / "dsh" / "web-profile.patch.yml").read_text(encoding="utf-8"))
        by_id = {row["id"]: row for row in patch}
        self.assertEqual(by_id["agent-preset-registry"]["config"]["default"], "shadow-agent")
        self.assertNotIn("agent-presets", by_id)
        self.assertTrue(by_id["session-log-deepseek"]["disabled"])


if __name__ == "__main__":
    unittest.main()
