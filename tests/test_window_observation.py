"""Window observation tests（窗口观察测试）：合并图像、结构降级及窗口身份隔离。"""
import asyncio
import base64
import hashlib
import io
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from PIL import Image

from voice_terminal.devices.router import DeviceOutcomeUnknown, DeviceTargetChanged, DeviceUnavailable
from voice_terminal.devices.window_observation import observe_window


def fixture(*, structure_error=False, image_error=False, changed=False, corrupt=False):
    connection = SimpleNamespace(device_id="remote", connected=True, connection_generation=2, executor_generation=3)
    snapshot = {"windowId": 10, "processId": 20, "executablePath": "app.exe", "title": "App", "className": "App",
                "rect": {"x": 100, "y": 200, "width": 800, "height": 600}, "foreground": True,
                "treeHash": "tree", "shotHash": "old-shot", "elementCount": 1}
    stream = io.BytesIO()
    Image.new("RGB", (400, 300), "blue").save(stream, format="JPEG")
    raw = stream.getvalue()
    picture = {"data_base64": base64.b64encode(raw).decode(), "bytes": len(raw),
               "sha256": "0" * 64 if corrupt else hashlib.sha256(raw).hexdigest(), "width": 400, "height": 300,
               "source_width": 800, "source_height": 600, "capture_method": "print_window", "media_type": "image/jpeg",
               "jpeg_quality": 90, "captured_at": 1234.0}

    async def execute(**call):
        assert call["device_id"] == "remote"
        assert call["expected_connection"] == runtime.devices.connection("remote")
        if call["operation"] == "tree":
            if isinstance(structure_error, (str, dict)):
                return SimpleNamespace(status="failed", result=structure_error)
            if structure_error:
                raise DeviceOutcomeUnknown("界面自动化阻塞")
            result = {"snapshot": snapshot, "elements": [{"elementId": "1.2"}], "pixels": [], "structure_status": "available"}
        elif call["operation"] == "window.capture":
            if image_error:
                raise RuntimeError("窗口拒绝绘制捕获")
            result = {"snapshot": {**snapshot, "treeHash": "", "elementCount": 0,
                       "shotHash": "new-shot", "processId": 21 if changed else 20},
                      "image": picture if call["arguments"]["include_image"] else None}
        else:
            assert call["operation"] == "snapshot" and call["arguments"]["visualOnly"] is True
            result = {**snapshot, "treeHash": "", "elementCount": 0}
        return SimpleNamespace(status="succeeded", result=result)

    runtime = SimpleNamespace(devices=SimpleNamespace(connection=lambda _: connection),
                              execute_device_task=AsyncMock(side_effect=execute))
    payload = {"request_id": "observe-1", "window_id": 10, "max_elements": 100, "max_depth": 16, "include_pixels": False}
    return runtime, connection, payload


@pytest.mark.asyncio
async def test_shared_scene_does_not_write_device_receipts():
    runtime, connection, payload = fixture()
    runtime.devices.server_id = "server"
    async def transient(target, request_id, operation, arguments, **options):
        assert target == connection and request_id.startswith("scene-")
        result = await runtime.execute_device_task.side_effect(device_id="remote", expected_connection=target,
                                                               operation=operation, arguments=arguments)
        return SimpleNamespace(succeeded=True, result=result.result)
    runtime.device_router = SimpleNamespace(read_transient=AsyncMock(side_effect=transient))
    _, scene = await observe_window(runtime, connection, dict(payload, request_id="scene-fixture"),
                                    include_image=True, visual_only=False)
    assert scene["elements"] and scene["window_image"]
    assert runtime.device_router.read_transient.await_count == 2
    runtime.execute_device_task.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("error, expected", [
    ("私有内容 (PERMISSION_DENIED_TARGET_HIGHER)", "权限高于"),
    ({"code": "PERMISSION_DENIED_TARGET_UNKNOWN"}, "无法确认目标窗口"),
    ({"error": "私有内容 (PERMISSION_DENIED_HELPER_UNKNOWN)"}, "无法确认电脑控制组件"),
    ("私有内容 (PERMISSION_DENIED)", "具体权限原因未知"),
    ("私有内容 (UNRELATED)", "失败或超时"),
])
async def test_permission_diagnostics_keep_image_without_raw_error(error, expected):
    runtime, connection, payload = fixture(structure_error=error)
    runtime.device_router = SimpleNamespace(read_transient=AsyncMock(side_effect=RuntimeError("私有内容")))
    _, result = await observe_window(runtime, connection, payload, include_image=True, visual_only=False)
    assert expected in result["structure_error"]
    assert "仅供查看" in result["structure_error"] and "私有内容" not in result["structure_error"]
    assert result["window_image"] and "cua" not in result


@pytest.mark.asyncio
async def test_permission_diagnostics_survive_capture_failure():
    runtime, connection, payload = fixture(structure_error="PERMISSION_DENIED_TARGET_HIGHER", image_error=True)
    with pytest.raises(RuntimeError, match="权限高于.*截图不可用"):
        await observe_window(runtime, connection, payload, include_image=True, visual_only=False)


@pytest.mark.asyncio
async def test_window_picture_and_structure_share_target_and_map_image_coordinates():
    runtime, connection, payload = fixture()
    target, result = await observe_window(runtime, connection, payload, include_image=True, visual_only=False)
    assert target == connection
    assert result["snapshot"]["treeHash"] == "tree"
    assert result["snapshot"]["shotHash"] == "new-shot"
    assert result["window_image"]["screen_rect"] == result["snapshot"]["rect"]
    assert result["window_image"]["annotation"]["content_rect"] == {"x": 64, "y": 40, "width": 400, "height": 300}
    calls = runtime.execute_device_task.call_args_list
    assert [call.kwargs["operation"] for call in calls] == ["tree", "window.capture"]
    image_arguments = calls[1].kwargs["arguments"]
    assert image_arguments == {"window_id": 10, "include_image": True}
    assert "wholeScreen" not in image_arguments and "region" not in image_arguments


@pytest.mark.asyncio
async def test_failed_structure_returns_picture_and_valid_visual_observation():
    runtime, connection, payload = fixture(structure_error=True)
    _, result = await observe_window(runtime, connection, payload, include_image=True, visual_only=False)
    assert result["structure_status"] == "unavailable" and result["structure_error"]
    assert result["elements"] == [] and result["window_image"] is not None
    assert result["window_image"]["annotation"]["grid_interval"] == 100
    assert result["snapshot"]["processId"] == 20


@pytest.mark.asyncio
async def test_visual_action_recheck_skips_failed_accessibility_provider():
    runtime, connection, payload = fixture(structure_error=True)
    _, result = await observe_window(runtime, connection, payload, include_image=False, visual_only=True)
    assert result["snapshot"]["windowId"] == 10
    assert result["snapshot"]["processId"] == 20 and result["snapshot"]["shotHash"]
    assert not result["elements"]
    assert runtime.execute_device_task.call_args.kwargs["operation"] == "window.capture"
    assert runtime.execute_device_task.await_count == 1


@pytest.mark.asyncio
async def test_unavailable_or_corrupt_picture_keeps_structure_without_global_fallback():
    for options in [{"image_error": True}, {"corrupt": True}]:
        runtime, connection, payload = fixture(**options)
        _, result = await observe_window(runtime, connection, payload, include_image=True, visual_only=False)
        assert result["structure_status"] == "available"
        assert result["window_image"] is None and result["image_error"]
        assert runtime.execute_device_task.await_count == 2


@pytest.mark.asyncio
async def test_picture_from_replaced_window_is_not_combined_with_old_tree():
    runtime, connection, payload = fixture(changed=True)
    with pytest.raises(DeviceTargetChanged):
        await observe_window(runtime, connection, payload, include_image=True, visual_only=False)


@pytest.mark.asyncio
async def test_cancellation_does_not_trigger_new_capture_or_observation():
    runtime, connection, payload = fixture()
    runtime.execute_device_task.side_effect = asyncio.CancelledError()
    with pytest.raises(asyncio.CancelledError):
        await observe_window(runtime, connection, payload, include_image=True, visual_only=False)
    assert runtime.execute_device_task.await_count == 1


@pytest.mark.asyncio
async def test_executor_replacement_is_allowed_only_for_fresh_read_not_old_action_recheck():
    for fixed in [False, True]:
        runtime, connection, payload = fixture(structure_error=True)
        replacement = SimpleNamespace(**{**vars(connection), "executor_generation": 4})
        runtime.devices.connection = lambda _: replacement
        if fixed:
            payload.update(connection_generation=2, executor_generation=3)
            with pytest.raises(DeviceTargetChanged):
                await observe_window(runtime, connection, payload, include_image=True, visual_only=False)
        else:
            # 模拟原执行器失败，后续视觉请求使用新的执行器代次。
            original = runtime.execute_device_task.side_effect
            async def execute(**call):
                if call["operation"] == "tree":
                    raise DeviceOutcomeUnknown("原执行器失效")
                return await original(**call)
            runtime.execute_device_task.side_effect = execute
            target, result = await observe_window(runtime, connection, payload, include_image=True, visual_only=False)
            assert target.executor_generation == 4 and result["window_image"] is not None


@pytest.mark.asyncio
async def test_connection_replacement_never_reuses_old_window_handle_for_picture():
    runtime, connection, payload = fixture()
    replacement = SimpleNamespace(**{**vars(connection), "connection_generation": 9})
    runtime.devices.connection = lambda _: replacement
    runtime.execute_device_task.side_effect = DeviceOutcomeUnknown("连接被替换")
    with pytest.raises(DeviceTargetChanged):
        await observe_window(runtime, connection, payload, include_image=True, visual_only=False)
    assert runtime.execute_device_task.await_count == 1


@pytest.mark.asyncio
async def test_empty_tree_hash_is_normalized_for_later_visual_rechecks():
    runtime, connection, payload = fixture()
    original = runtime.execute_device_task.side_effect

    async def execute(**call):
        record = await original(**call)
        if call["operation"] == "tree":
            record.result = {**record.result, "structure_status": "empty", "elements": [],
                "snapshot": {**record.result["snapshot"], "treeHash": hashlib.sha256(b"").hexdigest(), "elementCount": 0}}
        return record

    runtime.execute_device_task.side_effect = execute
    _, result = await observe_window(runtime, connection, payload, include_image=True, visual_only=False)
    assert result["structure_status"] == "empty"
    assert result["snapshot"]["treeHash"] == ""
    assert result["window_image"] is not None


@pytest.mark.asyncio
async def test_gpu_window_image_maps_visible_frame_without_invisible_borders():
    runtime, connection, payload = fixture()
    original = runtime.execute_device_task.side_effect
    rect = {"x": 110, "y": 205, "width": 780, "height": 585}

    async def execute(**call):
        record = await original(**call)
        if call["operation"] == "window.capture":
            record.result["image"].update(capture_method="windows_graphics_capture", capture_rect=rect,
                                          source_width=780, source_height=585)
        return record

    runtime.execute_device_task.side_effect = execute
    _, result = await observe_window(runtime, connection, payload, include_image=True, visual_only=False)
    assert result["window_image"]["screen_rect"] == rect
    assert result["window_image"]["capture_method"] == "windows_graphics_capture"
    assert result["snapshot"]["rect"]["width"] == 800


@pytest.mark.asyncio
async def test_gpu_image_cannot_claim_pixels_outside_selected_window():
    runtime, connection, payload = fixture()
    original = runtime.execute_device_task.side_effect

    async def execute(**call):
        record = await original(**call)
        if call["operation"] == "window.capture":
            record.result["image"].update(capture_method="windows_graphics_capture",
                capture_rect={"x": 0, "y": 0, "width": 800, "height": 600})
        return record

    runtime.execute_device_task.side_effect = execute
    _, result = await observe_window(runtime, connection, payload, include_image=True, visual_only=False)
    assert result["window_image"] is None and result["image_error"]


@pytest.mark.asyncio
async def test_annotation_failure_keeps_valid_unmarked_frame_and_pixel_hash(monkeypatch):
    runtime, connection, payload = fixture(structure_error=True)

    def unavailable(_value):
        raise RuntimeError("独立夹具模拟标注组件失败")

    monkeypatch.setattr("voice_terminal.devices.window_observation.annotate_window_image", unavailable)
    _, result = await observe_window(runtime, connection, payload, include_image=True, visual_only=False)
    assert result["window_image"]["annotation_error"]
    assert "annotation" not in result["window_image"]
    assert not result["image_error"]
    assert result["snapshot"]["shotHash"] == "new-shot"


@pytest.mark.asyncio
@pytest.mark.parametrize("structure_error", [False, True])
async def test_auto_image_encodes_only_for_visual_fallback(structure_error):
    runtime, connection, payload = fixture(structure_error=structure_error)
    payload.update(auto_image=True, include_image=True)
    _, result = await observe_window(runtime, connection, payload, include_image=True, visual_only=False)
    captures = [call.kwargs for call in runtime.execute_device_task.await_args_list
                if call.kwargs["operation"] == "window.capture"]
    assert len(captures) == 1
    assert captures[0]["arguments"]["include_image"] is structure_error
    assert (result["window_image"] is not None) is structure_error
    assert result["snapshot"]["shotHash"] == "new-shot"


@pytest.mark.asyncio
async def test_visual_binding_uses_same_device_identity_without_reopening_tree():
    runtime, connection, payload = fixture(structure_error=True)
    proof = {"origin": "b" * 32, "generation": "a" * 32, "activity": {"windowId": 10, "sources": []}}
    read = AsyncMock(return_value=proof)
    runtime.device_router = SimpleNamespace(read_transient=read)
    _, result = await observe_window(runtime, connection, payload, include_image=True, visual_only=True)
    assert result["cua"] == proof and result["window_image"]
    assert runtime.execute_device_task.await_count == 1
    target, _, operation, args = read.await_args.args
    assert operation == "cua.visual" and target is connection
    assert set(args) == {"windowId", "processId", "executablePath", "title", "className", "rect"}
    assert args == {k:result["snapshot"][k] for k in args}
    read.side_effect = DeviceUnavailable("操作未派发 (PERMISSION_DENIED_TARGET_HIGHER)")
    _, denied = await observe_window(runtime, connection, payload, include_image=True, visual_only=True)
    assert "权限高于" in denied["structure_error"] and "仅供查看" in denied["structure_error"]
    assert "cua" not in denied and denied["window_image"]
    read.side_effect = DeviceTargetChanged("换代")
    with pytest.raises(DeviceTargetChanged):
        await observe_window(runtime, connection, payload, include_image=True, visual_only=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("has_child", [False, True])
async def test_window_patterns_alone_do_not_replace_canvas_image(has_child):
    runtime, connection, payload = fixture()
    execute = runtime.execute_device_task.side_effect

    async def read(**kwargs):
        record = await execute(**kwargs)
        if kwargs["operation"] == "tree":
            nodes = [{"controlType": "Window", "patterns": ["window", "transform"], "name": "App"}]
            if has_child:
                nodes.append({"controlType": "Button", "name": "提交"})
            record.result["elements"] = nodes
        return record

    runtime.execute_device_task.side_effect = read
    payload.update(auto_image=True, include_image=True)
    _, result = await observe_window(runtime, connection, payload, include_image=True, visual_only=False)
    assert (result["window_image"] is None) is has_child
    assert result["structure_status"] == ("available" if has_child else "empty")
    assert bool(result["elements"]) is has_child


@pytest.mark.asyncio
async def test_monitor_region_uses_fixed_screen_and_cannot_fall_back_to_a_window():
    from voice_terminal.devices.window_observation import capture_window_packet
    runtime, connection, *_ = fixture()
    region = dict(x=10, y=20, width=40, height=30, reference_width=100, reference_height=100)

    async def capture(**kwargs):
        assert kwargs["arguments"] == {"monitor_id": "screen-2", "include_image": True, "region": region}
        packet = await runtime.execute_device_task(**kwargs)
        packet.result["snapshot"]["monitor_id"] = "screen-2"
        packet.result["image"]["capture_method"] = "monitor"
        packet.result["image"]["capture_rect"] = packet.result["snapshot"]["rect"]
        return packet

    packet = await capture_window_packet(capture, connection, None, region=region, monitor_id="screen-2")
    assert packet["capture_scope"] == "region"
    assert packet["attachments"][0]["role"] == "monitor"
    with pytest.raises(RuntimeError, match="显示器"):
        await capture_window_packet(runtime.execute_device_task, connection, None, monitor_id="screen-2")
