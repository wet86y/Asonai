"""本地唤醒对照。仅使用模型附带的测试音频，绝不采集麦克风或派发动作。"""
from pathlib import Path
import sys
import tempfile
import json

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from scripts.probe_kws_recall import blocks, read_wav
from voice_terminal.asr.streaming_model import StreamingParaformer
from voice_terminal.asr.wake_match import TranscriptWake
from voice_terminal.kws.detector import KwsDetector


def main():
    import sherpa_onnx

    local = ROOT / ".local"
    model = local / "models/kws/sherpa-onnx-kws-zipformer-zh-en-3M"
    # 探索用词从样本中选取，不可当作独立唤醒词验证集。
    targets = dict(zip([f"zh_{i}" for i in range(7)] + ["en_0", "en_1"],
                       ["介绍", "问题", "深入", "法国", "女儿", "物价", "上市", "yellow", "child"], strict=True))
    audio = {key: read_wav(model / "test_wavs" / f"{key}.wav") + bytes(46080) for key in targets}
    tokens = sherpa_onnx.text2token([w.upper() for w in targets.values()], str(model / "tokens.txt"),
                                    "phone+ppinyin", lexicon=str(model / "en.phone"))
    rows = []
    with tempfile.TemporaryDirectory(dir=local / "temp") as work:
        for (key, word), parts in zip(targets.items(), tokens, strict=True):
            path = Path(work) / (key + ".txt")
            path.write_text(" ".join(parts) + " @WAKE\n", encoding="utf-8")
            for name, pcm in audio.items():
                old = KwsDetector(model_dir=model, keywords_file=path, keyword_label="WAKE",
                                  keywords_score=1.5, num_trailing_blanks=3, max_active_paths=8)
                tick = next(((offset + len(buf)) / 32 for offset, buf in blocks(pcm, 20)
                             if old.accept_pcm(buf)), None)
                rows.append({"样本": name, "词": word, "预期": name == key, "旧引擎": tick})
    asr = StreamingParaformer(local / "models/funasr/paraformer-zh-streaming", device="cpu")
    try:
        for stride in (480, 360):
            asr.configure_streaming(stride == 360)
            for name, pcm in audio.items():
                candidates = [(r, TranscriptWake([r["词"]])) for r in rows if r["样本"] == name]
                text = ""
                for offset, buf in blocks(pcm, stride):
                    if len(buf) != stride * 32:
                        break
                    delta = asr.infer(name, buf, False)
                    if not delta:
                        continue
                    text += delta
                    for row, matcher in candidates:
                        if matcher.accept(text):
                            row[str(stride)] = offset / 32 + stride
                asr.clear_turn(name)
    finally:
        asr.close()
    print(json.dumps({"单位": "从样本起点算起的音频毫秒，缺值为未命中", "结果": rows}, ensure_ascii=False))
    for method in ("旧引擎", "480", "360"):
        print(method, "命中词", [r["词"] for r in rows if r["预期"] and r.get(method)],
              "预期外命中", [(r["样本"], r["词"]) for r in rows if not r["预期"] and r.get(method)])


if __name__ == "__main__":
    main()
