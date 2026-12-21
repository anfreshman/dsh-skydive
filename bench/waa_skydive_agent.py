"""
Official WindowsAgentArena / OSWorld mm_agents adapter for dsh-skydive.

Bridges WAA/OSWorld's standard `predict(instruction, obs) -> (response, actions)`
loop directly into a running DeepSeek Harness `dsh-skydive` `/skydive/eval-frame`
endpoint (pure DeepSeek, Thinking OFF, minimalist streaming DSL -> pyautogui).

Usage inside Microsoft WindowsAgentArena (Docker / Azure):
    agent = SkydiveWaaAgent(dsh_base_url="http://host.docker.internal:19725/skydive")
    response, actions = agent.predict(instruction, obs)
"""

from __future__ import annotations

import base64
import json
import re
import urllib.request
from typing import Any, Dict, List, Optional, Tuple


SKYDIVE_WAA_SYSTEM = (
    "You are Skydive, an ultra-fast desktop GUI control agent running inside "
    "WindowsAgentArena / OSWorld.\n"
    "Coordinates are normalized integers x y in 0..1000 relative to the screenshot "
    "(0,0 = top-left, 1000,1000 = bottom-right).\n"
    "Output ONLY minimalist plain-text commands, ONE per line (no markdown, no JSON):\n"
    "  c x y              # left click\n"
    "  dc x y             # double click\n"
    "  rc x y             # right click\n"
    "  d x1 y1 x2 y2      # drag\n"
    "  s x y dy           # scroll vertical at (x,y) (negative=down, positive=up)\n"
    "  t <text>           # type text (no enter)\n"
    "  te <text>          # type text and press enter\n"
    "  k <combo>          # hotkey e.g. enter, tab, esc, ctrl+s, ctrl+a, ctrl+h, ctrl+g, alt+f4\n"
    "  w <ms>             # wait ms\n"
    "  done <summary>     # task visibly verified complete\n"
    "  fail <reason>      # task impossible\n"
)


def dsl_line_to_pyautogui(
    line: str,
    screen_w: int = 1920,
    screen_h: int = 1080,
) -> Optional[str]:
    """Translate one dsh-skydive minimalist DSL line to a WAA/OSWorld pyautogui action."""
    s = line.strip()
    if not s or s.startswith("#") or s.startswith("```"):
        return None
    parts = s.split(None, 1)
    cmd = parts[0].lower()
    rest = parts[1].strip() if len(parts) > 1 else ""

    def to_px(nx: float, ny: float) -> Tuple[int, int]:
        px = max(0, min(screen_w - 1, round((max(0.0, min(1000.0, nx)) / 1000.0) * screen_w)))
        py = max(0, min(screen_h - 1, round((max(0.0, min(1000.0, ny)) / 1000.0) * screen_h)))
        return px, py

    if cmd in ("done", "complete"):
        return "DONE"
    if cmd == "fail":
        return "FAIL"
    if cmd in ("w", "wait"):
        m = re.search(r"\d+", rest)
        sec = max(0.2, min(5.0, (int(m.group(0)) if m else 500) / 1000.0))
        return f"WAIT" if sec <= 0.6 else f"import time; time.sleep({sec:.2f})"
    if cmd in ("c", "click", "dc", "double_click", "rc", "right_click", "m", "move"):
        nums = re.findall(r"-?\d+(?:\.\d+)?", rest)
        if len(nums) < 2:
            return None
        px, py = to_px(float(nums[0]), float(nums[1]))
        if cmd in ("dc", "double_click"):
            return f"pyautogui.doubleClick({px}, {py})"
        if cmd in ("rc", "right_click"):
            return f"pyautogui.rightClick({px}, {py})"
        if cmd in ("m", "move"):
            return f"pyautogui.moveTo({px}, {py})"
        return f"pyautogui.click({px}, {py})"
    if cmd in ("d", "drag"):
        nums = re.findall(r"-?\d+(?:\.\d+)?", rest)
        if len(nums) < 4:
            return None
        x1, y1 = to_px(float(nums[0]), float(nums[1]))
        x2, y2 = to_px(float(nums[2]), float(nums[3]))
        return f"pyautogui.moveTo({x1}, {y1}); pyautogui.dragTo({x2}, {y2}, duration=0.35)"
    if cmd in ("s", "scroll"):
        nums = re.findall(r"-?\d+(?:\.\d+)?", rest)
        if len(nums) >= 3:
            px, py = to_px(float(nums[0]), float(nums[1]))
            dy = int(float(nums[2]))
            return f"pyautogui.moveTo({px}, {py}); pyautogui.scroll({dy * 120})"
        if len(nums) >= 1:
            return f"pyautogui.scroll({int(float(nums[0])) * 120})"
        return None
    if cmd in ("t", "type", "te"):
        if not rest:
            return None
        escaped = json.dumps(rest)
        if cmd == "te":
            return f"pyautogui.write({escaped}, interval=0.01); pyautogui.press('enter')"
        return f"pyautogui.write({escaped}, interval=0.01)"
    if cmd in ("k", "key", "hotkey"):
        if not rest:
            return None
        key_map = {
            "win": "winleft",
            "cmd": "command",
            "esc": "escape",
            "del": "delete",
            "pgup": "pageup",
            "pgdn": "pagedown",
            "return": "enter",
        }
        keys = [key_map.get(k.strip().lower(), k.strip().lower()) for k in rest.split("+") if k.strip()]
        if not keys:
            return None
        if len(keys) == 1:
            return f"pyautogui.press({json.dumps(keys[0])})"
        args = ", ".join(json.dumps(k) for k in keys)
        return f"pyautogui.hotkey({args})"
    return None


class SkydiveWaaAgent:
    """Drop-in WindowsAgentArena / OSWorld mm_agents compatible Skydive agent."""

    def __init__(
        self,
        dsh_base_url: str = "http://127.0.0.1:19725/skydive",
        cookie: str = "",
        screen_w: int = 1920,
        screen_h: int = 1080,
        max_actions_per_step: int = 3,
    ) -> None:
        self.dsh_base_url = dsh_base_url.rstrip("/")
        self.cookie = cookie
        self.screen_w = screen_w
        self.screen_h = screen_h
        self.max_actions_per_step = max_actions_per_step
        self.history: List[str] = []

    def reset(self, _logger: Any = None) -> None:
        self.history.clear()

    def predict(self, instruction: str, obs: Dict[str, Any]) -> Tuple[str, List[str]]:
        screenshot = obs.get("screenshot")
        if isinstance(screenshot, (bytes, bytearray)):
            img_b64 = base64.b64encode(screenshot).decode("ascii")
        elif isinstance(screenshot, str):
            img_b64 = screenshot
        else:
            return "missing_screenshot", ["WAIT"]

        a11y = str(obs.get("accessibility_tree") or "")[:2500]
        hist_str = "\n".join(self.history[-8:]) if self.history else "(none)"
        user_prompt = (
            f"GOAL: {instruction}\n"
            f"STEP: {len(self.history) + 1}\n"
            f"HISTORY:\n{hist_str}\n"
            + (f"A11Y_SNIPPET:\n{a11y}\n" if a11y else "")
            + "Output 1-3 minimalist commands now:"
        )

        payload = json.dumps({
            "images": [img_b64],
            "instruction": instruction,
            "system": SKYDIVE_WAA_SYSTEM,
            "userPrompt": user_prompt,
            "reasoningEffort": "off",
            "temperature": 0,
            "maxTokens": 140,
        }).encode("utf-8")

        headers = {"Content-Type": "application/json"}
        if self.cookie:
            headers["Cookie"] = self.cookie
        req = urllib.request.Request(f"{self.dsh_base_url}/eval-frame", data=payload, headers=headers, method="POST")
        is_local = any(h in self.dsh_base_url for h in ("127.0.0.1", "localhost", "::1"))
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({})) if is_local else urllib.request.build_opener()
        with opener.open(req, timeout=25) as resp:
            data = json.loads(resp.read().decode("utf-8"))

        raw = str(data.get("rawText") or "").strip()
        actions: List[str] = []
        for line in raw.splitlines():
            py_act = dsl_line_to_pyautogui(line, self.screen_w, self.screen_h)
            if not py_act:
                continue
            actions.append(py_act)
            if py_act in ("DONE", "FAIL") or len(actions) >= self.max_actions_per_step:
                break

        if not actions:
            actions = ["WAIT"]
        self.history.append(f"S{len(self.history) + 1}: {raw.replace(chr(10), ' ; ')[:140]}")
        return raw, actions
