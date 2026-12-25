"""流式转写唤醒。只匹配专用词表，不向模型提交文本。"""

from dataclasses import dataclass
import re


def _inside_phrase(text: str, start: int) -> bool:
    """近音候选不从已有词的中间切入，如“星期三”中的“期三”。"""
    from pypinyin.phrases_dict import phrases_dict

    return any(text[left:start + 1] in phrases_dict for left in range(max(0, start - 3), start))


@dataclass(frozen=True)
class WakeHit:
    keyword: str  # 配置的唤醒词
    start: int  # 本次累计转写中的起点
    end: int  # 命中后的首个字符位置
    score: float  # 相似度


class TranscriptWake:
    """每个输入窗口独立持有。传入累计文本，首个有效命中后由调用者显式重置。"""

    def __init__(self, keywords, *, threshold: float = 0.85):
        from ..vendor.asr_hotword import PhonemeCorrector

        self.words = tuple(dict.fromkeys(w.strip() for w in keywords if w.strip()))
        self.patterns = {}
        chinese = []
        for word in self.words:
            pieces = re.findall(r"[a-zA-Z0-9]+|[^\s，。！？、,.!?]", word)
            if not pieces:
                raise ValueError("唤醒词不能为空或只包含标点")
            pattern = r"[\s，。！？、,.!?]*".join(map(re.escape, pieces))
            if word[0].isascii() and word[0].isalnum():
                pattern = r"(?<![a-zA-Z0-9])" + pattern
            if word[-1].isascii() and word[-1].isalnum():
                pattern += r"(?![a-zA-Z0-9])"
            self.patterns[word] = re.compile(pattern, re.I)
            if re.fullmatch(r"[\u4e00-\u9fff]+", word):
                chinese.append(word)
        self.matcher = None
        if chinese:
            self.matcher = PhonemeCorrector(threshold=threshold, similar_threshold=threshold)
            self.matcher.update_hotwords("\n".join(chinese))
        self.reset()

    def reset(self):
        self.hit = None

    def accept(self, text: str) -> WakeHit | None:
        if self.hit or not text.strip() or not self.words:
            return None
        hits = [WakeHit(word, m.start(), m.end(), 1.0)
                for word, pattern in self.patterns.items() if (m := pattern.search(text))]
        if self.matcher:
            for origin, word, score in self.matcher.correct(text, k=len(self.words)).similars:
                if origin == word or len(origin) != len(word):
                    continue  # 原文精确命中已由上面的词表处理。
                for m in re.finditer(re.escape(origin), text):
                    if not _inside_phrase(text, m.start()):
                        hits.append(WakeHit(word, m.start(), m.end(), score))
                        break
        if hits:
            self.hit = min(hits, key=lambda h: (h.start, -h.score, -h.end))
        return self.hit
