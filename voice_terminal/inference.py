"""主语音推理策略：共享凭据、按请求边界切换，不重建语音或后台会话。"""
from __future__ import annotations
import asyncio
import os
import json
from dataclasses import replace

# MODEL_CAPABILITIES（模型能力登记）：精确供应方和模型，端点在消费时复核。
MODEL_CAPABILITIES = {
    ("deepseek", "deepseek-flash"): {"images": "files", "capacity": "deepseek"},
    ("minimax", "DeepSeek-Flash"): {"images": "inline", "capacity": "minimax"},
}


def model_capabilities(provider, model, base_url):
    """自定义旁路不得仅凭近似模型名取得官方文件能力。"""
    from urllib.parse import urlsplit
    capability = MODEL_CAPABILITIES.get((provider, model), {})
    endpoint = urlsplit(base_url)
    supported = (endpoint.scheme == "https" and (
        endpoint.hostname == "api.deepseek.com" and endpoint.path.rstrip("/") in {"", "/v1"} if provider == "deepseek" else
        endpoint.hostname == "api.minimax.cn" and endpoint.path.rstrip("/") == "/v1" if provider == "minimax" else False))
    return dict(capability) if supported else {}


def inference_config(config, backend: str):
    """backend（后端）：只有两种正式模型，旁路配置保持独立。"""
    if backend not in {"deepseek", "minimax"}:
        raise ValueError("推理后端无效")
    mini = backend == "minimax"
    return replace(config, provider=backend,
                   base_url="https://api.minimax.cn/v1" if mini else "https://api.deepseek.com",
                   model="DeepSeek-Flash" if mini else "deepseek-flash",
                   api_key_env="MINIMAX_API_KEY" if mini else "DEEPSEEK_API_KEY",
                   transport="responses", thinking="enabled",
                   reasoning_effort="low", allowed_reasoning=("off", "low"))


class InferenceRuntimeMixin:
    async def _reload_fixed_credentials(self, only_environment: str | None = None) -> None:
        """重试只读当前能力对应的凭据，不切换后端或重启其他组件。"""
        if self._model_registry is None:
            return
        credentials = await self._model_registry.runtime_fixed_credentials(only_environment=only_environment)
        os.environ.update(credentials)
        self._credential_overrides.update(credentials)

    def _bind_inference_client(self, candidate, *, observation_prepared=False):
        """在会话锁内把新客户端交给所有接收后续推理请求的对象。"""
        observation = getattr(getattr(self, "history", None), "screen_observation", None)
        if observation is not None:
            if observation_prepared:
                observation.bind_provider(candidate, prepared=True)
            else:
                observation.bind_provider(candidate)
        self.llm = candidate
        if self.controller:
            self.controller.llm = candidate
            self.controller.registry.supports_images = candidate.supports_images
            episode = getattr(self.controller, "episode", None)
            if episode:
                episode.provider = candidate

    def inference_snapshot(self):
        model = getattr(getattr(getattr(self, "config", None), "llm", None), "model", "deepseek-flash")
        mini = getattr(getattr(self.config, "llm", None), "provider", None) == "minimax"
        return {"backend": "minimax" if mini else "deepseek", "model": model,
                "dsh_sync_pending": getattr(self, "_minimax_dsh_sync_pending", False),
                "pending_backend": getattr(self, "_pending_inference", None),
                "reasoning_mode_selectable": True,
                "reasoning_effort": "low" if getattr(self, "reasoning_mode", "fast") == "deep" else "none"}

    async def switch_inference(self, backend: str, *, persist=True):
        from .providers.deepseek import DeepSeekClient
        if not hasattr(self, "_inference_lock"):
            self._inference_lock = asyncio.Lock()
        async with self._inference_lock:
            next_config = inference_config(self.config.llm, backend)
            key = self._api_key(next_config.api_key_env)
            if not key:
                raise ValueError("请先保存所选供应方的接口密钥。")
            current = self.llm
            if (current is not None and current.provider == backend and current.model == next_config.model
                    and current.base_url == next_config.base_url and current.api_key == key):
                if persist:
                    self.product_settings.save_inference({"backend": backend})
                return self.inference_snapshot()
            episode = getattr(self.controller, "episode", None)
            self._pending_inference = backend
            if episode:
                episode.inference_switch_pending = True
            candidate = None
            try:
                await self.bus.publish(self.snapshot())
                # 已派发请求及恢复继续使用原客户端；新的普通请求暂缓。
                while episode and (getattr(episode, "_dispatch_starting", False) or getattr(episode, "_recovery_starting", False)
                                   or getattr(episode, "_dispatch_task", None) is not None or episode.active_request is not None or episode.recovery_queue
                                   or getattr(episode, "heartbeat_recovery_queue", ())
                                   or "LLM_RETRY" in episode.pending):
                    if getattr(episode, "closed", False):
                        raise ValueError("会话已结束，请重新选择推理后端。")
                    await asyncio.sleep(.025)
                async with self._session_lock:
                    key = self._api_key(next_config.api_key_env)  # 等待期间可能保存了新凭据，安装前重新读取。
                    if not key:
                        raise ValueError("请先保存所选供应方的接口密钥。")
                    candidate = DeepSeekClient(base_url=next_config.base_url, model=next_config.model,
                        api_key=key, provider=backend, api_key_env=next_config.api_key_env,
                        thinking="enabled", reasoning_effort="low", allowed_reasoning=next_config.allowed_reasoning,
                        transport="responses", max_output_tokens=next_config.max_output_tokens,
                        timeout_ms=next_config.timeout_ms, protocol_recovery_limit=next_config.protocol_recovery_limit,
                        transport_retry_limit=next_config.transport_retry_limit)
                    candidate.set_session_id(getattr(self.conversation, "conversation_id", None))
                    configure_files = getattr(candidate, "configure_observation_files", None)
                    file_root = getattr(self.llm, "_observation_file_root", None)
                    if file_root is None:
                        data_root = getattr(self, "_runtime_data_dir", None) or getattr(getattr(self, "paths", None), "data", None)
                        file_root = data_root / "observations" if data_root is not None else None
                    if callable(configure_files) and file_root is not None:
                        configure_files(file_root)
                    observation = getattr(getattr(self, "history", None), "screen_observation", None)
                    prepare = getattr(observation, "prepare_provider", None)
                    if callable(prepare):
                        prepare(candidate)  # 失败只释放候选，不改变当前观察、设置或客户端。
                    if persist:
                        self.product_settings.save_inference({"backend": backend})
                    old = self.llm
                    self._bind_inference_client(candidate, observation_prepared=callable(prepare))
                    self.config = replace(self.config, llm=next_config)
                    if self.controller:
                        self.controller.set_reasoning_mode(self.reasoning_mode)
                    candidate = None
                    self.state.set_service("llm", "READY")
                    self._clear_service_error("llm")
                if old:
                    if episode and getattr(episode, "_compaction_provider", None) is old:
                        from .agent.context_compaction import cancel_compaction
                        await cancel_compaction(episode)
                    if (getattr(old, "_observation_files", None) is not None
                            and old._observation_files is getattr(self.llm, "_observation_files", None)):
                        old._observation_files = None  # 周期管理器已移交新客户端，旧客户端只关闭自身连接。
                    try:
                        await old.close()
                    except Exception:
                        pass  # 旧网络连接回收失败不改变已保存的选择。
            finally:
                if candidate:
                    await candidate.close()
                self._pending_inference = None
                if episode:
                    episode.inference_switch_pending = False
                    if episode.queue.empty():
                        episode.queue.put_nowait(True)  # 只唤醒已有待处理输入，不创造模型请求。
                await self.bus.publish(self.snapshot())
            return self.inference_snapshot()

    async def refresh_provider_credentials(self, registry, *, only_environment: str | None = None):
        """只更新后续网络请求；已开始的请求已持有自己的认证头。"""
        restored = await registry.runtime_fixed_credentials(only_environment=only_environment)
        # 启动时失效引用必须屏蔽继承的账号。热更新期间只替换已读回的新值。
        credentials = {name: key for name, key in restored.items() if key}
        os.environ.update(credentials)
        self._credential_overrides.update(credentials)
        if self.llm and self.config.llm.api_key_env in credentials:
            key = self._api_key(self.config.llm.api_key_env)
            if self.llm.api_key != key:
                observation = getattr(getattr(self, "history", None), "screen_observation", None)
                if observation is not None:
                    observation.invalidate()
                # 旧管理器仍持有旧凭据的回收回调；新凭据建立独立附件作用域。
                self.llm._observation_files = None
                self.llm.api_key = key
        elif credentials.get(self.config.llm.api_key_env):
            await self.switch_inference(self.config.llm.provider, persist=False)
        tts = getattr(self, "tts", None)
        for client in (tts, getattr(tts, "remote", None)):
            if client is not None and hasattr(client, "api_key") and credentials.get("MINIMAX_API_KEY"):
                update = getattr(client, "update_api_key", None)
                if update:
                    update(credentials["MINIMAX_API_KEY"])
                else:
                    client.api_key = credentials["MINIMAX_API_KEY"]
        if credentials.get("MINIMAX_API_KEY"):
            await self.sync_minimax_dsh()
        return frozenset(credentials)

    async def sync_minimax_dsh(self):
        """DSH 不可用时保留待同步状态，启动完成后重试。"""
        key = self._api_key("MINIMAX_API_KEY")
        if not key:
            return
        if not hasattr(self, "_minimax_sync_lock"):
            self._minimax_sync_lock = asyncio.Lock()
        async with self._minimax_sync_lock:
            try:
                from .paths import atomic_json
                marker = self.dsh.paths.config / "dsh-minimax-bootstrap.json"
                try:
                    version = json.loads(marker.read_text(encoding="utf-8")).get("bootstrap_version")
                    if type(version) is not int or version not in (0, 1, 2):
                        raise ValueError("MiniMax 初始化标记无效，保留原文件")
                except FileNotFoundError:
                    version = 0
                await self.dsh.bridge.sync_minimax(key, initialize=version != 2)
                if version != 2:
                    atomic_json(marker, {"bootstrap_version": 2})
                self._minimax_dsh_sync_pending = False
            except Exception:
                self._minimax_dsh_sync_pending = True
                task = getattr(self.dsh, "_credential_sync_task", None)
                if (task is None or task.done()) and not self.dsh._closing:
                    self.dsh._credential_sync_task = asyncio.create_task(self._retry_minimax_sync(), name="minimax-credential-sync")

    async def _retry_minimax_sync(self):
        """有限退避重试：不重启或取消任何 DSH（后台执行宿主）任务。"""
        for delay in (1, 2, 5, 15, 30):
            await asyncio.sleep(delay)
            if self.dsh._closing or not getattr(self, "_minimax_dsh_sync_pending", False):
                return
            await self.sync_minimax_dsh()
            await self.bus.publish(self.snapshot())
