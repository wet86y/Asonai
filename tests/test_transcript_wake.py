"""持续转写专用唤醒候选，不接入真实设备或模型。"""
import pytest

from voice_terminal.asr.wake_match import TranscriptWake


@pytest.mark.parametrize("phrase", ["七三", "妻三", "七，三"])
def test_first_hit_is_immediate_and_preserves_same_window_command(phrase):
    wake = TranscriptWake(["七三"])
    assert wake.accept("刚才讨论的" + phrase[:1]) is None
    text = "刚才讨论的" + phrase + "打开浏览器"
    hit = wake.accept(text)
    assert hit.keyword == "七三"
    assert text[:hit.start] == "刚才讨论的"
    assert text[hit.end:] == "打开浏览器"
    assert wake.accept(text + "。") is None
    assert wake.accept("七三") is None
    wake.reset()
    assert wake.accept("七三").end == 2


def test_only_configured_words_and_no_partial_english_words():
    wake = TranscriptWake(["小七", "hey claw"])
    assert wake.accept("打开浏览器") is None
    assert wake.accept("they claw") is None
    assert wake.accept("HEY CLAWS") is None
    assert wake.accept("hey") is None
    assert wake.accept("HEY claw打开浏览器").end == 8
    assert TranscriptWake([]).accept("小七") is None


def test_choose_first_longest_match_and_keep_state_local():
    first = TranscriptWake(["小七", "小七同学"])
    other = TranscriptWake(["小七"])
    assert first.accept("小七同学小七").keyword == "小七同学"
    assert other.accept("小七").start == 0


def test_homophone_inside_an_existing_phrase_does_not_consume_next_wake():
    wake = TranscriptWake(["七三"])
    assert wake.accept("下星期三开会") is None
    text = "下星期三开会，期三查天气"
    assert text[wake.accept(text).end:] == "查天气"
