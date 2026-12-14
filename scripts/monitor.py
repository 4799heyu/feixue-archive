#!/usr/bin/env python3
"""监控许飞 / 厉娜的在线状态与最新微博。

流程：
1. 读取上次记录的「最后一条微博 ID」（本地 JSON 状态文件）。
2. 抓取每个人最新的 1 条微博。
3. 若最新 ID 与上次记录不同，说明发新微博了 → 追加一条 type="post" 记录到
   src/data/timeline.json，并更新状态文件。
4. 首次运行只记录基线，不会误报为新帖。

真实的抓取逻辑可用微博接口 / 爬虫替换 fetch_online_status / fetch_latest_weibo。
"""

from __future__ import annotations

import json
import os
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TIMELINE_PATH = ROOT / "src" / "data" / "timeline.json"
STATE_PATH = Path(__file__).resolve().parent / "last_weibo_ids.json"

USERS = {"xufei": "许飞", "lina": "厉娜"}
TEXT_LIMIT = 40


# --------------------------------------------------------------------------
# 模拟抓取层（替换成真实接口即可）
# --------------------------------------------------------------------------
def fetch_online_status(user_id: str) -> dict:
    """模拟获取在线状态。真实场景替换为接口调用。"""
    return {"user": user_id, "online": True, "checked_at": datetime.now().isoformat(timespec="seconds")}


def fetch_latest_weibo(user_id: str) -> dict:
    """模拟获取最新 1 条微博，返回 {id, text, published_at}。

    默认返回固定的“种子”微博（ID 稳定，不会误报）；
    设置环境变量 MONITOR_SIMULATE_NEW=1 时返回带时间戳的新 ID，用于演示发新帖。
    """
    now = datetime.now()
    if os.getenv("MONITOR_SIMULATE_NEW") == "1":
        return {
            "id": f"{user_id}-{now:%Y%m%d%H%M%S%f}",
            "text": f"今天也在认真生活呀～（{now:%H:%M} 自动生成的演示微博）",
            "published_at": now.strftime("%Y-%m-%d %H:%M:%S"),
        }
    return {
        "id": f"{user_id}-seed",
        "text": "这是历史微博，用于建立监控基线。",
        "published_at": "2026-12-10 20:00:00",
    }


# --------------------------------------------------------------------------
# 读写工具
# --------------------------------------------------------------------------
def load_json(path: Path, default):
    if not path.exists():
        return default
    with path.open(encoding="utf-8") as f:
        return json.load(f)


def save_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    tmp.replace(path)


def truncate(text: str, limit: int = TEXT_LIMIT) -> str:
    text = " ".join(text.split())
    return text if len(text) <= limit else text[:limit] + "…"


# --------------------------------------------------------------------------
# 发帖监控核心
# --------------------------------------------------------------------------
def append_post_record(timeline: dict, user_id: str, post: dict) -> dict:
    """把新微博追加为一条 type="post" 的时间轴记录。"""
    records = timeline.setdefault("records", [])
    next_id = max((r.get("id", 0) for r in records), default=0) + 1
    start = post.get("published_at") or datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    record = {
        "id": next_id,
        "person": user_id,
        "type": "post",
        "start": start,
        "end": start,
        "content": f"发了一条微博：{truncate(post.get('text', ''))}",
    }
    records.append(record)
    return record


def last_id_of(last) -> str | None:
    """兼容旧格式（纯字符串 ID）与新格式（{id, published_at}）。"""
    if isinstance(last, dict):
        return last.get("id")
    return last


def last_published_of(last) -> str | None:
    if isinstance(last, dict):
        return last.get("published_at")
    return None


def main() -> None:
    state = load_json(STATE_PATH, {})          # {user_id: {id, published_at}}
    timeline = load_json(TIMELINE_PATH, {"records": []})

    changed = False
    for user_id, name in USERS.items():
        status = fetch_online_status(user_id)
        print(f"[在线] {name}: {'在线' if status['online'] else '离线'}（{status['checked_at']}）")

        post = fetch_latest_weibo(user_id)
        last = state.get(user_id)
        last_id = last_id_of(last)

        # 首次运行：只建立基线，不当作新帖
        if last is None:
            state[user_id] = {"id": post["id"], "published_at": post.get("published_at")}
            changed = True
            print(f"[基线] {name}: 记录最后微博 ID = {post['id']}")
            continue

        if str(post["id"]) == str(last_id):
            print(f"[无变化] {name}: 最新微博 ID 仍为 {post['id']}")
            continue

        # ID 变了，但发布时间不晚于上次记录 → 视为旧数据 / 乱序返回，不当作新帖
        last_pub = last_published_of(last)
        if last_pub and post.get("published_at") and post["published_at"] <= last_pub:
            print(
                f"[忽略] {name}: 微博 {post['id']} 发布时间 {post['published_at']} "
                f"早于或等于上次记录 {last_pub}，按旧数据跳过"
            )
            continue

        # 发现新微博
        record = append_post_record(timeline, user_id, post)
        state[user_id] = {"id": post["id"], "published_at": post.get("published_at")}
        changed = True
        print(f"[新微博] {name}: ID {last_id} -> {post['id']}")
        print(f"         已写入 timeline.json（id={record['id']}）：{record['content']}")

    if changed:
        save_json(TIMELINE_PATH, timeline)
        save_json(STATE_PATH, state)
        print(f"[完成] 已更新 {TIMELINE_PATH.relative_to(ROOT)} 与状态文件")
    else:
        print("[完成] 无变化，未写入任何文件")


if __name__ == "__main__":
    main()
